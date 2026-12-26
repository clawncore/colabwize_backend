import { v4 as uuidv4 } from "uuid";
import { prisma } from "../lib/prisma";
import { getSupabaseAdminClient } from "../lib/supabase/client";
import { R2Storage } from "./r2Storage";
import { PdfService } from "./pdfService";
import { VectorStoreService } from "./vectorStoreService";
import {
  pdfChatLimitsForUser,
  pdfChatOpenToFree,
  type PdfChatLimits,
} from "./pdfChatLimits";

/** An error with an HTTP status and a code the app can act on. */
export class PdfIngestError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly meta?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PdfIngestError";
  }
}

export interface PdfQuota {
  limits: PdfChatLimits;
  totalCount: number;
  /** Null when no project was given. */
  projectCount: number | null;
}

function storagePathFor(userId: string, documentId: string): string {
  return `${userId}/${documentId}.pdf`;
}

/** Makes sure the project is the user's own before anything is attached to it. */
async function assertOwnProject(userId: string, projectId: string): Promise<void> {
  const project = await prisma.project.findFirst({
    where: { id: projectId, user_id: userId },
    select: { id: true },
  });
  if (!project) {
    throw new PdfIngestError(404, "PROJECT_NOT_FOUND", "That project was not found.");
  }
}

export async function getPdfQuota(userId: string, projectId?: string | null): Promise<PdfQuota> {
  const limits = await pdfChatLimitsForUser(userId);
  const [totalCount, projectCount] = await Promise.all([
    prisma.pdfDocument.count({ where: { user_id: userId } }),
    projectId
      ? prisma.pdfDocument.count({ where: { user_id: userId, project_id: projectId } })
      : Promise.resolve(null),
  ]);
  return { limits, totalCount, projectCount };
}

/** Throws the right error if this account may not add another paper. */
export function assertCanAddPaper(quota: PdfQuota, hasProject: boolean): void {
  const { limits, totalCount, projectCount } = quota;
  if (limits.plan !== "premium" && !pdfChatOpenToFree()) {
    throw new PdfIngestError(403, "PDF_CHAT_LOCKED", "PDF Chat is only available on the Premium plan.");
  }
  if (hasProject && projectCount !== null && projectCount >= limits.maxPerProject) {
    throw new PdfIngestError(
      403,
      "PDF_PROJECT_LIMIT_REACHED",
      `This project already has ${limits.maxPerProject} papers, the most your ${limits.plan} plan allows per project. Remove one or add this paper to another project.`,
      { limit: limits.maxPerProject },
    );
  }
  if (totalCount >= limits.maxDocuments) {
    throw new PdfIngestError(
      403,
      "PDF_LIMIT_REACHED",
      `You have reached the limit of ${limits.maxDocuments} papers for your ${limits.plan} plan. Remove one to add another.`,
      { limit: limits.maxDocuments },
    );
  }
}

async function storeFile(path: string, buffer: Buffer): Promise<void> {
  if (R2Storage.enabled()) {
    await R2Storage.put(path, buffer, "application/pdf");
    return;
  }
  const client = await getSupabaseAdminClient();
  if (!client) throw new Error("Database admin client not configured");
  const { data: buckets } = await client.storage.listBuckets();
  if (!buckets?.find((bucket) => bucket.name === "uploads")) {
    await client.storage.createBucket("uploads", { public: false, fileSizeLimit: 10485760 });
  }
  const { error } = await client.storage
    .from("uploads")
    .upload(path, buffer, { contentType: "application/pdf", upsert: true });
  if (error) throw new Error(`Failed to upload to storage: ${error.message}`);
}

async function removeFile(path: string): Promise<void> {
  if (R2Storage.enabled()) {
    await R2Storage.delete(path);
  }
  // Older papers may still sit in Supabase Storage.
  const client = await getSupabaseAdminClient();
  if (client) {
    await client.storage.from("uploads").remove([path]).catch(() => undefined);
  }
}

async function removeVectors(userId: string, documentId: string): Promise<void> {
  await prisma.$executeRaw`
    DELETE FROM documents
    WHERE metadata->>'documentId' = ${documentId} AND metadata->>'userId' = ${userId}
  `;
}

export interface IngestInput {
  userId: string;
  buffer: Buffer;
  filename: string;
  projectId?: string | null;
  sourceUrl?: string | null;
}

/**
 * Checks the limits, then saves the PDF, reads its text and indexes it for chat.
 * If anything fails after saving, everything is rolled back so the paper does not
 * use up a slot.
 */
export async function ingestPdf(input: IngestInput): Promise<{ documentId: string }> {
  const { userId, buffer, filename } = input;
  const projectId = input.projectId || null;

  if (projectId) await assertOwnProject(userId, projectId);

  const quota = await getPdfQuota(userId, projectId);
  assertCanAddPaper(quota, Boolean(projectId));

  if (buffer.length > quota.limits.maxFileMB * 1024 * 1024) {
    throw new PdfIngestError(
      403,
      "FILE_SIZE_EXCEEDED",
      `That file is larger than the ${quota.limits.maxFileMB} MB limit for your ${quota.limits.plan} plan.`,
      { limit: quota.limits.maxFileMB },
    );
  }

  const text = await PdfService.extractText(buffer);
  if (text.trim().length < 50) {
    throw new PdfIngestError(
      422,
      "PDF_NO_TEXT",
      "We could not find any text in this PDF. It may be a scan, so it cannot be searched.",
    );
  }

  const documentId = uuidv4();
  const path = storagePathFor(userId, documentId);
  let rowCreated = false;

  try {
    await storeFile(path, buffer);

    const now = new Date();
    await prisma.pdfDocument.create({
      data: {
        id: documentId,
        filename,
        user_id: userId,
        project_id: projectId,
        source_url: input.sourceUrl ?? null,
        status: "processing",
        created_at: now,
        updated_at: now,
      },
    });
    rowCreated = true;

    // Tagging the chunks with the project lets that project's chat use this paper too.
    const chunks = await PdfService.chunkText(text, {
      documentId,
      filename,
      userId,
      type: "paper",
      ...(projectId ? { projectId } : {}),
    });
    await VectorStoreService.storeDocuments(chunks);

    await prisma.pdfDocument.update({
      where: { id: documentId },
      data: { status: "ready", updated_at: new Date() },
    });
    return { documentId };
  } catch (error) {
    await Promise.allSettled([
      removeFile(path),
      removeVectors(userId, documentId),
      rowCreated ? prisma.pdfDocument.delete({ where: { id: documentId } }) : Promise.resolve(),
    ]);
    throw error;
  }
}

/** Removes a paper for good: the file, its search index and its record. */
export async function deletePdf(userId: string, documentId: string): Promise<boolean> {
  const pdf = await prisma.pdfDocument.findFirst({
    where: { id: documentId, user_id: userId },
    select: { id: true },
  });
  if (!pdf) return false;
  await removeVectors(userId, documentId);
  await removeFile(storagePathFor(userId, documentId));
  await prisma.pdfDocument.delete({ where: { id: documentId } });
  return true;
}
