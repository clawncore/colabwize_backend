import * as Y from "yjs";
import { generateJSON } from "@tiptap/html";
import { TiptapTransformer } from "@hocuspocus/transformer";
import { prisma } from "../../lib/prisma";
import logger from "../../monitoring/logger";
import {
  dedupeTiptapContent,
  getCollabExtensions,
} from "./hocuspocus-server";

function wordCount(content: unknown): number {
  let text = "";
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const record = node as { type?: string; text?: string; content?: unknown[] };
    if (record.type === "text" && record.text) text += `${record.text} `;
    if (Array.isArray(record.content)) record.content.forEach(walk);
  };
  walk(content);
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function asTiptap(content: unknown): Record<string, unknown> {
  const extensions = getCollabExtensions();
  if (typeof content === "string") {
    try {
      return generateJSON(content, extensions) as Record<string, unknown>;
    } catch (error) {
      logger.error("Collab snapshot could not read HTML content", {
        error: error instanceof Error ? error.message : "unknown",
      });
      return { type: "doc", content: [{ type: "paragraph" }] };
    }
  }
  if (content && typeof content === "object") {
    return content as Record<string, unknown>;
  }
  return { type: "doc", content: [{ type: "paragraph" }] };
}

/** Yjs bytes for a project, built from the manuscript already in Postgres. */
export async function manuscriptToYUpdate(
  projectId: string,
): Promise<Uint8Array | null> {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { content: true },
  });
  if (!project) return null;
  const ydoc = TiptapTransformer.extensions(getCollabExtensions() as never).toYdoc(
    asTiptap(project.content),
    "default",
  );
  return Y.encodeStateAsUpdate(ydoc);
}

/**
 * Write a PartyServer room back to Postgres. A blank room cannot replace a
 * manuscript that already has text. Returns skipped when that guard fires.
 */
export async function saveYUpdate(
  projectId: string,
  update: Uint8Array,
): Promise<"saved" | "skipped" | "missing"> {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, update);
  let content = TiptapTransformer.extensions(getCollabExtensions() as never).fromYdoc(
    ydoc,
    "default",
  );
  const deduped = dedupeTiptapContent(content);
  content = deduped.content;
  const words = wordCount(content);

  if (words === 0) {
    const existing = await prisma.project.findUnique({
      where: { id: projectId },
      select: { word_count: true },
    });
    if (!existing) return "missing";
    if ((existing.word_count ?? 0) > 20) {
      logger.warn("Skipped blank PartyServer snapshot", {
        projectId,
        storedWords: existing.word_count,
      });
      return "skipped";
    }
  }

  const stored = await prisma.project.updateMany({
    where: { id: projectId },
    data: {
      content: content as object,
      word_count: words,
      updated_at: new Date(),
    },
  });
  return stored.count === 0 ? "missing" : "saved";
}
