import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import logger from "../monitoring/logger";

interface RecycledItem {
  id: string;
  user_id: string;
  item_type: string;
  item_data: Prisma.JsonValue;
  deleted_at: Date;
  expires_at: Date;
  restored_at: Date | null;
}

interface RecycleBinStats {
  totalItems: number;
  expiredItems: number;
  restoredItems: number;
  daysUntilPurge: number;
}

type DbClient = Prisma.TransactionClient | typeof prisma;
type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as JsonRecord;
  }
  return {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asDate(value: unknown): Date | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value;
  }
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return null;
}

function asJson(value: unknown): Prisma.InputJsonValue | undefined {
  if (value === undefined) {
    return undefined;
  }
  return value as Prisma.InputJsonValue;
}

function decodeYdoc(value: unknown): Buffer | undefined {
  if (typeof value === "string" && value.length > 0) {
    return Buffer.from(value, "base64");
  }
  const record = asRecord(value);
  if (record.type === "Buffer" && Array.isArray(record.data)) {
    return Buffer.from(record.data as number[]);
  }
  return undefined;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export class RecycleBinService {
  /**
   * Get all recycled items for a user
   */
  static async getUserRecycledItems(
    userId: string,
    itemType?: string
  ): Promise<RecycledItem[]> {
    try {
      await this.deleteExpiredItemsForUser(userId);

      const whereClause: Prisma.RecycledItemWhereInput = {
        user_id: userId,
        restored_at: null,
      };

      if (itemType) {
        whereClause.item_type = itemType;
      }

      const items = await prisma.recycledItem.findMany({
        where: whereClause,
        orderBy: {
          deleted_at: "desc",
        },
      });

      return items;
    } catch (error) {
      logger.error("Error getting user recycled items:", error);
      throw error;
    }
  }

  /**
   * Restore an item from the recycle bin
   */
  static async restoreItem(
    userId: string,
    recycledItemId: string
  ): Promise<RecycledItem> {
    try {
      const item = await prisma.recycledItem.findFirst({
        where: {
          id: recycledItemId,
          user_id: userId,
          restored_at: null,
        },
      });

      if (!item) {
        throw new Error("Item not found or already restored");
      }

      return await prisma.$transaction(async (tx) => {
        await this.restoreOriginalItem(item, tx);
        return tx.recycledItem.update({
          where: {
            id: recycledItemId,
          },
          data: {
            restored_at: new Date(),
          },
        });
      });
    } catch (error) {
      logger.error("Error restoring item:", error);
      throw error;
    }
  }

  /**
   * Permanently delete an item from the recycle bin
   */
  static async permanentlyDeleteItem(
    userId: string,
    recycledItemId: string
  ): Promise<void> {
    try {
      const item = await prisma.recycledItem.findFirst({
        where: {
          id: recycledItemId,
          user_id: userId,
          restored_at: null,
        },
      });

      if (!item) {
        throw new Error("Item not found or already processed");
      }

      await prisma.recycledItem.delete({
        where: {
          id: recycledItemId,
        },
      });
    } catch (error) {
      logger.error("Error permanently deleting item:", error);
      throw error;
    }
  }

  /**
   * Get recycle bin statistics for a user
   */
  static async getRecycleBinStats(userId: string): Promise<RecycleBinStats> {
    try {
      await this.deleteExpiredItemsForUser(userId);
      const now = new Date();

      const totalItems = await prisma.recycledItem.count({
        where: {
          user_id: userId,
          restored_at: null,
        },
      });

      const expiredItems = await prisma.recycledItem.count({
        where: {
          user_id: userId,
          restored_at: null,
          expires_at: {
            lt: now,
          },
        },
      });

      const restoredItems = await prisma.recycledItem.count({
        where: {
          user_id: userId,
          restored_at: {
            not: null,
          },
        },
      });

      const earliestExpiration = await prisma.recycledItem.findFirst({
        where: {
          user_id: userId,
          restored_at: null,
        },
        orderBy: {
          expires_at: "asc",
        },
        select: {
          expires_at: true,
        },
      });

      const daysUntilPurge = earliestExpiration
        ? Math.ceil(
          (earliestExpiration.expires_at.getTime() - now.getTime()) /
          (1000 * 60 * 60 * 24)
        )
        : 0;

      return {
        totalItems,
        expiredItems,
        restoredItems,
        daysUntilPurge,
      };
    } catch (error) {
      logger.error("Error getting recycle bin stats:", error);
      throw error;
    }
  }

  /**
   * Set user's retention period for recycle bin items
   */
  static async setUserRetentionPeriod(
    userId: string,
    retentionPeriod: number
  ): Promise<void> {
    try {
      await prisma.user.update({
        where: {
          id: userId,
        },
        data: {
          retention_period: retentionPeriod,
        },
      });
    } catch (error) {
      logger.error("Error setting user retention period:", error);
      throw error;
    }
  }

  /**
   * Get user's retention period for recycle bin items
   */
  static async getUserRetentionPeriod(userId: string): Promise<number> {
    try {
      const user = await prisma.user.findUnique({
        where: {
          id: userId,
        },
        select: {
          retention_period: true,
        },
      });

      return user?.retention_period || 28;
    } catch (error) {
      logger.error("Error getting user retention period:", error);
      throw error;
    }
  }

  /**
   * Snapshot a project and the related rows needed to restore it later.
   */
  static async buildProjectSnapshot(
    projectId: string
  ): Promise<Prisma.InputJsonValue | null> {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
    });

    if (!project) {
      return null;
    }

    const [citations, documentVersions] = await Promise.all([
      prisma.citation.findMany({ where: { project_id: projectId } }),
      prisma.documentVersion.findMany({ where: { project_id: projectId } }),
    ]);

    return {
      id: project.id,
      title: project.title,
      description: project.description,
      status: project.status,
      content: project.content,
      outline: project.outline,
      word_count: project.word_count,
      file_path: project.file_path,
      file_type: project.file_type,
      citation_style: project.citation_style,
      due_date: toIso(project.due_date),
      workspace_id: project.workspace_id,
      linked_library: project.linked_library,
      assignment_id: project.assignmentId,
      created_at: toIso(project.created_at),
      ydoc_base64: project.ydoc
        ? Buffer.from(project.ydoc).toString("base64")
        : null,
      citations: citations.map((citation) => ({
        id: citation.id,
        title: citation.title,
        author: citation.author,
        authors: citation.authors,
        year: citation.year,
        type: citation.type,
        doi: citation.doi,
        url: citation.url,
        volume: citation.volume,
        issue: citation.issue,
        pages: citation.pages,
        publisher: citation.publisher,
        journal: citation.journal,
        citation_count: citation.citation_count,
        source: citation.source,
        abstract: citation.abstract,
        formatted_citations: citation.formatted_citations,
        raw_reference_text: citation.raw_reference_text,
        ieee_number: citation.ieee_number,
        themes: citation.themes,
        matrix_notes: citation.matrix_notes,
        vault_verified: citation.vault_verified,
        provider: citation.provider,
        providerId: citation.providerId,
        rawMetadata: citation.rawMetadata,
        identifiers: citation.identifiers,
        attachments: citation.attachments,
        tags: citation.tags,
        isFavorite: citation.isFavorite,
        readingStatus: citation.readingStatus,
        authenticityScore: citation.authenticityScore,
        is_reliable: true,
        created_at: toIso(citation.created_at),
      })),
      document_versions: documentVersions.map((version) => ({
        id: version.id,
        user_id: version.user_id,
        content: version.content,
        version: version.version,
        word_count: version.word_count,
        created_at: toIso(version.created_at),
      })),
    } as Prisma.InputJsonValue;
  }

  /**
   * Add an item to the recycle bin
   */
  static async addItemToRecycleBin(
    userId: string,
    itemType: string,
    itemData: Prisma.InputJsonValue
  ): Promise<RecycledItem> {
    try {
      const retentionPeriod = await this.getUserRetentionPeriod(userId);

      const deletedAt = new Date();
      const expiresAt = new Date(deletedAt);
      expiresAt.setDate(expiresAt.getDate() + retentionPeriod);

      const recycledItem = await prisma.recycledItem.create({
        data: {
          user_id: userId,
          item_type: itemType,
          item_data: itemData,
          deleted_at: deletedAt,
          expires_at: expiresAt,
        },
      });

      return recycledItem;
    } catch (error) {
      logger.error("Error adding item to recycle bin:", error);
      throw error;
    }
  }

  /**
   * Restore the original item based on its type
   */
  private static async restoreOriginalItem(
    item: RecycledItem,
    db: DbClient
  ): Promise<void> {
    try {
      switch (item.item_type) {
        case "project":
        case "document":
          await this.restoreProject(item, db);
          break;
        case "certificate":
          await this.restoreCertificate(item, db);
          break;
        case "template":
          await this.restoreTemplate(item);
          break;
        case "citation":
          await this.restoreCitation(item, db);
          break;
        case "api_key":
          await this.restoreApiKey(item);
          break;
        default:
          throw new Error(`Cannot restore item type: ${item.item_type}`);
      }
    } catch (error) {
      logger.error(
        `Error restoring original item of type ${item.item_type}:`,
        error
      );
      throw error;
    }
  }

  /**
   * Restore a project from the recycle bin
   */
  private static async restoreProject(
    item: RecycledItem,
    db: DbClient
  ): Promise<void> {
    const projectData = asRecord(item.item_data);
    const originalId = asOptionalString(projectData.id);

    if (originalId) {
      const existing = await db.project.findUnique({
        where: { id: originalId },
      });
      if (existing) {
        throw new Error("Project already exists and cannot be restored");
      }
    }

    let workspaceId = asOptionalString(projectData.workspace_id);
    if (workspaceId) {
      const workspace = await db.workspace.findUnique({
        where: { id: workspaceId },
      });
      if (!workspace) {
        workspaceId = null;
      }
    }

    let assignmentId = asOptionalString(projectData.assignment_id);
    if (assignmentId) {
      const assignment = await db.assignment.findUnique({
        where: { id: assignmentId },
      });
      if (!assignment) {
        assignmentId = null;
      }
    }

    const restoredProject = await db.project.create({
      data: {
        ...(originalId ? { id: originalId } : {}),
        user_id: item.user_id,
        title: asString(projectData.title, "Restored Project"),
        description: asOptionalString(projectData.description) ?? "",
        status: asString(projectData.status, "active"),
        content: asJson(projectData.content) ?? {},
        outline: asJson(projectData.outline),
        word_count: asNumber(projectData.word_count, 0),
        file_path: asOptionalString(projectData.file_path),
        file_type: asOptionalString(projectData.file_type),
        citation_style: asOptionalString(projectData.citation_style),
        due_date: asDate(projectData.due_date),
        workspace_id: workspaceId,
        linked_library: asOptionalString(projectData.linked_library),
        assignmentId,
        ydoc: decodeYdoc(projectData.ydoc_base64 ?? projectData.ydoc),
        ...(asDate(projectData.created_at)
          ? { created_at: asDate(projectData.created_at) as Date }
          : {}),
      },
    });

    const citations = Array.isArray(projectData.citations)
      ? projectData.citations
      : [];
    for (const rawCitation of citations) {
      await this.createCitationFromSnapshot(
        db,
        item.user_id,
        restoredProject.id,
        asRecord(rawCitation)
      );
    }

    const versions = Array.isArray(projectData.document_versions)
      ? projectData.document_versions
      : [];
    for (const rawVersion of versions) {
      const versionData = asRecord(rawVersion);
      const versionId = asOptionalString(versionData.id);
      if (versionId) {
        const existingVersion = await db.documentVersion.findUnique({
          where: { id: versionId },
        });
        if (existingVersion) {
          continue;
        }
      }

      await db.documentVersion.create({
        data: {
          ...(versionId ? { id: versionId } : {}),
          project_id: restoredProject.id,
          user_id: asOptionalString(versionData.user_id) ?? item.user_id,
          content: asJson(versionData.content) ?? {},
          version: asNumber(versionData.version, 1),
          word_count: asNumber(versionData.word_count, 0),
          ...(asDate(versionData.created_at)
            ? { created_at: asDate(versionData.created_at) as Date }
            : {}),
        },
      });
    }
  }

  /**
   * Restore a certificate from the recycle bin
   */
  private static async restoreCertificate(
    item: RecycledItem,
    db: DbClient
  ): Promise<void> {
    const certificateData = asRecord(item.item_data);
    const originalId = asOptionalString(certificateData.id);
    const filePath = asOptionalString(certificateData.file_path);

    if (!filePath) {
      throw new Error("Certificate file path is missing and cannot be restored");
    }

    if (originalId) {
      const existing = await db.certificate.findUnique({
        where: { id: originalId },
      });
      if (existing) {
        throw new Error("Certificate already exists and cannot be restored");
      }
    }

    let projectId = asOptionalString(certificateData.project_id);
    if (projectId) {
      const project = await db.project.findUnique({
        where: { id: projectId },
      });
      if (!project) {
        projectId = null;
      }
    }

    await db.certificate.create({
      data: {
        ...(originalId ? { id: originalId } : {}),
        user_id: item.user_id,
        project_id: projectId,
        title: asString(certificateData.title, "Restored Certificate"),
        file_name: asString(
          certificateData.file_name,
          asString(certificateData.title, "certificate")
        ),
        file_path: filePath,
        file_size: asNumber(certificateData.file_size, 0),
        status: asString(certificateData.status, "issued"),
        certificate_type: asString(
          certificateData.certificate_type,
          "authorship"
        ),
        metadata: asJson(certificateData.metadata),
        ...(asDate(certificateData.created_at)
          ? { created_at: asDate(certificateData.created_at) as Date }
          : {}),
      },
    });
  }

  /**
   * Restore a template from the recycle bin
   */
  private static async restoreTemplate(item: RecycledItem): Promise<void> {
    const templateData = item.item_data;
    logger.info(`Would restore template: ${JSON.stringify(templateData)}`);
    throw new Error("Template restore is not supported");
  }

  /**
   * Restore a citation from the recycle bin
   */
  private static async restoreCitation(
    item: RecycledItem,
    db: DbClient
  ): Promise<void> {
    const citationData = asRecord(item.item_data);
    const projectId = asOptionalString(citationData.project_id);
    if (!projectId) {
      throw new Error("Citation project is missing and cannot be restored");
    }

    const project = await db.project.findUnique({
      where: { id: projectId },
    });
    if (!project) {
      throw new Error("Citation project no longer exists");
    }

    await this.createCitationFromSnapshot(
      db,
      item.user_id,
      projectId,
      citationData
    );
  }

  private static async createCitationFromSnapshot(
    db: DbClient,
    userId: string,
    projectId: string,
    citationData: JsonRecord
  ): Promise<void> {
    const citationId = asOptionalString(citationData.id);
    if (citationId) {
      const existing = await db.citation.findUnique({
        where: { id: citationId },
      });
      if (existing) {
        return;
      }
    }

    await db.citation.create({
      data: {
        ...(citationId ? { id: citationId } : {}),
        user_id: userId,
        project_id: projectId,
        title: asString(citationData.title, "Restored Citation"),
        author: asOptionalString(citationData.author) ?? "Unknown Author",
        authors: asJson(citationData.authors),
        year: asNumber(citationData.year, new Date().getFullYear()),
        type: asString(citationData.type, "journal"),
        doi: asOptionalString(citationData.doi),
        url: asOptionalString(citationData.url),
        volume: asOptionalString(citationData.volume),
        issue: asOptionalString(citationData.issue),
        pages: asOptionalString(citationData.pages),
        publisher: asOptionalString(citationData.publisher),
        journal: asOptionalString(citationData.journal),
        citation_count:
          typeof citationData.citation_count === "number"
            ? citationData.citation_count
            : null,
        source: asOptionalString(citationData.source),
        abstract: asOptionalString(citationData.abstract),
        formatted_citations: asJson(citationData.formatted_citations),
        raw_reference_text: asOptionalString(citationData.raw_reference_text),
        ieee_number:
          typeof citationData.ieee_number === "number"
            ? citationData.ieee_number
            : null,
        themes: asJson(citationData.themes),
        matrix_notes: asOptionalString(citationData.matrix_notes),
        vault_verified: asBoolean(citationData.vault_verified, true),
        provider: asOptionalString(citationData.provider) ?? "manual",
        providerId: asOptionalString(citationData.providerId),
        rawMetadata: asJson(citationData.rawMetadata),
        identifiers: asJson(citationData.identifiers),
        attachments: asJson(citationData.attachments),
        tags: asJson(citationData.tags),
        isFavorite: asBoolean(citationData.isFavorite, false),
        readingStatus: asOptionalString(citationData.readingStatus) ?? "unread",
        authenticityScore:
          typeof citationData.authenticityScore === "number"
            ? citationData.authenticityScore
            : 0,
        ...(asDate(citationData.created_at)
          ? { created_at: asDate(citationData.created_at) as Date }
          : {}),
      },
    });
  }

  /**
   * Restore an API key from the recycle bin
   */
  private static async restoreApiKey(item: RecycledItem): Promise<void> {
    const apiKeyData = item.item_data;
    logger.info(`Would restore API key: ${JSON.stringify(apiKeyData)}`);
    throw new Error("API key restore is not supported");
  }

  /**
   * Delete expired items from the recycle bin and return count
   */
  static async deleteExpiredItems(): Promise<number> {
    try {
      const result = await prisma.recycledItem.deleteMany({
        where: {
          expires_at: {
            lt: new Date(),
          },
          restored_at: null,
        },
      });

      logger.info(
        `Deleted ${result.count} expired items from recycle bin`
      );

      return result.count;
    } catch (error) {
      logger.error("Error deleting expired items:", error);
      throw error;
    }
  }

  static async deleteExpiredItemsForUser(userId: string): Promise<number> {
    const result = await prisma.recycledItem.deleteMany({
      where: {
        user_id: userId,
        expires_at: {
          lt: new Date(),
        },
        restored_at: null,
      },
    });
    return result.count;
  }

  /**
   * Schedule automatic cleanup of expired items
   */
  static async scheduleCleanup(): Promise<void> {
    setInterval(
      async () => {
        try {
          await this.deleteExpiredItems();
        } catch (error) {
          logger.error("Error in scheduled recycle bin cleanup:", error);
        }
      },
      60 * 60 * 1000
    );

    logger.info("Recycle bin cleanup scheduler started");
  }
}
