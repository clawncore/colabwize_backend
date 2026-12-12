import logger from "../monitoring/logger";
import { prisma } from "../lib/prisma";

/** Plain text the AI chat is allowed to see from one manuscript. */
export const MANUSCRIPT_EXCERPT_CHARS = 6000;

/**
 * Turn a client payload into a short plain-text excerpt.
 * Tiptap JSON is reduced to its text nodes so image data never reaches the model.
 */
export function plainExcerpt(
  raw: string | null | undefined,
  maxChars = MANUSCRIPT_EXCERPT_CHARS,
): string {
  if (!raw) return "";
  const cap = Math.min(Math.max(Math.floor(maxChars), 1), 12000);
  const source = raw.trim();
  if (!source) return "";

  let text = source;
  if (source.startsWith("{") || source.startsWith("[")) {
    const parts: string[] = [];
    const scan = source.length > 250000 ? source.slice(0, 250000) : source;
    const re = /"text"\s*:\s*"((?:\\.|[^"\\])*)"/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(scan))) {
      parts.push(
        match[1]
          .replace(/\\n/g, " ")
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, "\\"),
      );
      if (parts.join(" ").length >= cap) break;
    }
    if (parts.length > 0) text = parts.join(" ");
  }

  const normalized = text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (normalized.length <= cap) return normalized;

  const head = Math.floor(cap * 0.7);
  const tail = cap - head - 5;
  return `${normalized.slice(0, head)}\n...\n${normalized.slice(-tail)}`;
}

/**
 * Read a capped plain-text excerpt inside Postgres.
 * The JSON column, including embedded images, is not sent to the API.
 */
export async function loadManuscriptExcerpt(
  projectId: string,
  maxChars = MANUSCRIPT_EXCERPT_CHARS,
): Promise<string> {
  if (!projectId) return "";
  const cap = Math.min(Math.max(Math.floor(maxChars), 1), 12000);

  try {
    const rows = await prisma.$queryRaw<Array<{ excerpt: string | null }>>`
      SELECT left(
        coalesce(
          (
            SELECT string_agg(t.v #>> '{}', ' ')
            FROM jsonb_path_query(
              COALESCE(p.content, '{}'::jsonb),
              CAST('$.**.text' AS jsonpath)
            ) AS t(v)
          ),
          ''
        ),
        CAST(${cap} AS int)
      ) AS excerpt
      FROM projects p
      WHERE p.id::text = ${projectId}
    `;
    const excerpt = (rows[0]?.excerpt || "").replace(/\s+/g, " ").trim();
    if (excerpt) return excerpt.slice(0, cap);
  } catch (error) {
    logger.warn("Manuscript text excerpt query failed", { projectId, error });
  }

  try {
    const rows = await prisma.$queryRaw<Array<{ excerpt: string | null }>>`
      SELECT left(COALESCE(p.content::text, ''), CAST(${cap} AS int)) AS excerpt
      FROM projects p
      WHERE p.id::text = ${projectId}
    `;
    return plainExcerpt(rows[0]?.excerpt || "", cap);
  } catch (error) {
    logger.warn("Manuscript prefix excerpt query failed", { projectId, error });
    return "";
  }
}
