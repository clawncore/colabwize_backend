import logger from "../monitoring/logger";
import { SupabaseStorageService } from "./supabaseStorageService";

/**
 * Screenshots on feedback. The database stores a storage reference
 * (`feedback-storage:<userId>/<file>`), never a URL: URLs expire, and a free-text URL
 * field would let anyone put an arbitrary link in front of the admin team.
 */
export const FEEDBACK_ATTACHMENT_PREFIX = "feedback-storage:";
export const MAX_FEEDBACK_ATTACHMENTS = 4;
export const FEEDBACK_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export const MAX_FEEDBACK_IMAGE_BYTES = 5 * 1024 * 1024;

/** Returns the references if every one is an upload owned by this user, otherwise null. */
export function validateAttachmentRefs(value: unknown, userId: string | null): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_FEEDBACK_ATTACHMENTS) return null;
  if (value.length === 0) return [];
  if (!userId) return null;
  const ownPrefix = `${FEEDBACK_ATTACHMENT_PREFIX}${userId}/`;
  const refs: string[] = [];
  for (const ref of value) {
    if (typeof ref !== "string" || !ref.startsWith(ownPrefix) || ref.includes("..")) return null;
    refs.push(ref);
  }
  return refs;
}

/** Short-lived links for display. References that cannot be signed are dropped, not fatal. */
export async function signAttachmentUrls(refs: string[] | null | undefined): Promise<string[]> {
  if (!refs?.length) return [];
  const signed = await Promise.all(
    refs.map(async (ref) => {
      if (!ref.startsWith(FEEDBACK_ATTACHMENT_PREFIX)) return null;
      try {
        return await SupabaseStorageService.createSignedUrl(ref.slice(FEEDBACK_ATTACHMENT_PREFIX.length), 3600);
      } catch (error) {
        logger.warn("Could not sign a feedback screenshot", { error });
        return null;
      }
    }),
  );
  return signed.filter((url): url is string => Boolean(url));
}
