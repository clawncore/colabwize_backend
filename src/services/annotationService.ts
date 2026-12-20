import { createHash, randomUUID } from "crypto";
import { Prisma } from "@prisma/client";
import { initializePrisma } from "../lib/prisma-async";
import logger from "../monitoring/logger";

/** File rows that only anchor annotations on papers read from a URL or DOI. Not real uploads. */
export const EXTERNAL_FILE_PREFIX = "external://";

export const MAX_ANNOTATIONS_PER_FILE = 2000;

export interface AnnotationData {
    fileId: string;
    userId: string;
    content?: string;
    type: string; // 'highlight' | 'note'
    color?: string;
    coordinates: any;
}

export interface AnnotationSyncItem {
    id?: string;
    type: string;
    content?: string | null;
    color?: string | null;
    coordinates: Prisma.InputJsonValue;
}

const SAFE_ID = /^[A-Za-z0-9_-]{8,100}$/;

/** Per-user anchor id for a paper key, so two people reading the same DOI never share a row. */
export function externalFileId(userId: string, key: string): string {
    return `ext-${createHash("sha256").update(`${userId}\n${key}`).digest("hex").slice(0, 32)}`;
}

export class AnnotationService {
    /**
     * The File row annotations hang off. A file the user uploaded is used as-is; anything else
     * (a DOI, URL or title) gets a private anchor row for this user.
     */
    private static async resolveFileId(fileKey: string, userId: string): Promise<{ id: string; owned: boolean }> {
        const prisma = await initializePrisma();
        const owned = await prisma.file.findFirst({ where: { id: fileKey, user_id: userId }, select: { id: true } });
        if (owned) return { id: owned.id, owned: true };
        return { id: externalFileId(userId, fileKey), owned: false };
    }

    private static async ensureAnchor(fileKey: string, userId: string): Promise<string> {
        const resolved = await this.resolveFileId(fileKey, userId);
        if (resolved.owned) return resolved.id;
        const prisma = await initializePrisma();
        await prisma.file.upsert({
            where: { id: resolved.id },
            update: {},
            create: {
                id: resolved.id,
                user_id: userId,
                file_name: `Research paper: ${fileKey.substring(0, 60)}`,
                file_path: `${EXTERNAL_FILE_PREFIX}${userId}/${resolved.id}`,
                file_type: "application/pdf",
                file_size: 0,
                metadata: { source: "external_citation", key: fileKey.substring(0, 500) },
            },
        });
        return resolved.id;
    }

    /**
     * Get all annotations for a specific file. Also returns this user's rows from before anchors
     * were per-user (stored under the raw key).
     */
    static async getFileAnnotations(fileKey: string, userId: string) {
        try {
            const { id } = await this.resolveFileId(fileKey, userId);
            const prisma = await initializePrisma();
            return await prisma.annotation.findMany({
                where: { user_id: userId, file_id: { in: id === fileKey ? [id] : [id, fileKey] } },
                orderBy: { created_at: "asc" },
            });
        } catch (error: any) {
            logger.error("Error fetching annotations", { fileKey, userId, error: error.message });
            throw error;
        }
    }

    /**
     * Replace this user's annotations on a file with the given set. The reader keeps the full set
     * client-side (with undo), so saving the whole set keeps edits and deletions in step.
     */
    static async replaceFileAnnotations(fileKey: string, userId: string, items: AnnotationSyncItem[]) {
        if (items.length > MAX_ANNOTATIONS_PER_FILE) {
            throw new Error(`Too many annotations (max ${MAX_ANNOTATIONS_PER_FILE})`);
        }
        const prisma = await initializePrisma();
        const fileId = await this.ensureAnchor(fileKey, userId);
        const legacyIds = fileId === fileKey ? [fileId] : [fileId, fileKey];

        // Keep the client's ids unless one is malformed, repeated, or already used by someone else.
        const wanted = items.map((item) => item.id).filter((id): id is string => !!id && SAFE_ID.test(id));
        const foreign = wanted.length
            ? await prisma.annotation.findMany({
                  where: { id: { in: wanted }, NOT: { user_id: userId, file_id: { in: legacyIds } } },
                  select: { id: true },
              })
            : [];
        const taken = new Set(foreign.map((row) => row.id));
        const seen = new Set<string>();
        const rows: Prisma.AnnotationCreateManyInput[] = items.map((item) => {
            let id = item.id && SAFE_ID.test(item.id) && !taken.has(item.id) && !seen.has(item.id) ? item.id : randomUUID();
            if (seen.has(id)) id = randomUUID();
            seen.add(id);
            return {
                id,
                file_id: fileId,
                user_id: userId,
                type: item.type,
                content: item.content ?? null,
                color: item.color ?? null,
                coordinates: item.coordinates,
            };
        });

        try {
            await prisma.$transaction([
                prisma.annotation.deleteMany({ where: { user_id: userId, file_id: { in: legacyIds } } }),
                prisma.annotation.createMany({ data: rows }),
            ]);
            return { fileId, count: rows.length };
        } catch (error: any) {
            logger.error("Error replacing annotations", { fileKey, userId, error: error.message });
            throw error;
        }
    }

    /**
     * Create a new annotation
     */
    static async createAnnotation(data: AnnotationData) {
        try {
            const fileId = await this.ensureAnchor(data.fileId, data.userId);
            const prisma = await initializePrisma();
            return await prisma.annotation.create({
                data: {
                    file_id: fileId,
                    user_id: data.userId,
                    content: data.content,
                    type: data.type,
                    color: data.color,
                    coordinates: data.coordinates,
                },
            });
        } catch (error: any) {
            logger.error("Error creating annotation", { fileId: data.fileId, userId: data.userId, error: error.message });
            throw error;
        }
    }

    /**
     * Update an existing annotation
     */
    static async updateAnnotation(id: string, userId: string, content?: string) {
        try {
            const prisma = await initializePrisma();
            return await prisma.annotation.update({
                where: {
                    id,
                    user_id: userId,
                },
                data: {
                    content,
                    updated_at: new Date(),
                },
            });
        } catch (error: any) {
            logger.error("Error updating annotation", { id, userId, error: error.message });
            throw error;
        }
    }

    /**
     * Delete an annotation
     */
    static async deleteAnnotation(id: string, userId: string) {
        try {
            const prisma = await initializePrisma();
            await prisma.annotation.delete({
                where: {
                    id,
                    user_id: userId,
                },
            });
            return true;
        } catch (error: any) {
            logger.error("Error deleting annotation", { id, userId, error: error.message });
            throw error;
        }
    }
}
