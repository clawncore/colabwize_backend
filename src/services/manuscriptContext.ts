import { prisma } from "../lib/prisma";
import logger from "../monitoring/logger";

/**
 * Turns the user's own manuscript ("our paper") into structured, budgeted context
 * for the PDF research agent. Unlike a head/tail excerpt, this keeps the outline and
 * picks the passages that matter for the current question.
 */

export type ManuscriptBlockKind = "heading" | "paragraph" | "list" | "quote" | "table";

export interface ManuscriptBlock {
  kind: ManuscriptBlockKind;
  /** Nearest heading above this block ("" before the first heading). */
  section: string;
  level?: number;
  text: string;
}

export interface Manuscript {
  id: string;
  title: string;
  description?: string;
  wordCount: number;
  citationStyle?: string;
  blocks: ManuscriptBlock[];
}

interface JsonNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: JsonNode[];
}

const MAX_BLOCK_CHARS = 900;
const MAX_BLOCKS = 4000;

const STOP_WORDS = new Set([
  "about", "above", "after", "again", "also", "among", "because", "been", "before", "being",
  "between", "both", "could", "does", "doing", "during", "each", "from", "further", "have",
  "having", "here", "into", "just", "more", "most", "much", "other", "over", "paper", "same",
  "should", "some", "such", "than", "that", "their", "them", "then", "there", "these", "they",
  "this", "those", "through", "under", "until", "very", "were", "what", "when", "where",
  "which", "while", "will", "with", "would", "your", "our", "claim", "support", "study",
]);

const CLAIM_SIGNALS =
  /\b(we (argue|show|find|propose|demonstrate|claim|hypothes[ie]s[ez]?)|this (paper|study|article|thesis|work) (argues|shows|finds|proposes|demonstrates|examines|investigates)|our (findings|results|analysis|argument|claim)|results (show|suggest|indicate)|(it is|we) (argue|conclude|contend)|in conclusion|hypothesis|thesis statement|research question)\b/i;

function inlineText(node: JsonNode | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak") return " ";
  if (!Array.isArray(node.content)) return "";
  return node.content.map(inlineText).join("");
}

function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function htmlToBlocks(html: string): ManuscriptBlock[] {
  const blocks: ManuscriptBlock[] = [];
  let section = "";
  const parts = html.split(/(?=<h[1-6][\s>])|<\/p>|<\/li>|<\/h[1-6]>|<br\s*\/?>/i);
  for (const part of parts) {
    const heading = /^<h([1-6])[\s>]/i.exec(part);
    const text = squash(part.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&"));
    if (!text) continue;
    if (heading) {
      section = text;
      blocks.push({ kind: "heading", section, level: Number(heading[1]), text });
    } else {
      blocks.push({ kind: "paragraph", section, text });
    }
    if (blocks.length >= MAX_BLOCKS) break;
  }
  return blocks;
}

/** Walks Tiptap/ProseMirror JSON (or legacy HTML) into flat, section-labelled blocks. */
export function manuscriptToBlocks(content: unknown): ManuscriptBlock[] {
  if (typeof content === "string") return htmlToBlocks(content);
  if (!content || typeof content !== "object") return [];

  const blocks: ManuscriptBlock[] = [];
  let section = "";

  const push = (kind: ManuscriptBlockKind, text: string, level?: number) => {
    const clean = squash(text);
    if (!clean || blocks.length >= MAX_BLOCKS) return;
    blocks.push({ kind, section, text: clean, ...(level ? { level } : {}) });
  };

  const visit = (node: JsonNode) => {
    switch (node.type) {
      case "heading": {
        const text = squash(inlineText(node));
        if (!text) return;
        section = text;
        const level = Number(node.attrs?.level) || 2;
        blocks.push({ kind: "heading", section, level, text });
        return;
      }
      case "paragraph":
        push("paragraph", inlineText(node));
        return;
      case "blockquote":
        push("quote", inlineText({ content: node.content }));
        return;
      case "bulletList":
      case "orderedList":
      case "taskList": {
        const items = (node.content ?? []).map((item) => squash(inlineText(item))).filter(Boolean);
        if (items.length) push("list", items.map((item) => `- ${item}`).join(" "));
        return;
      }
      case "table": {
        const rows = (node.content ?? [])
          .map((row) => (row.content ?? []).map((cell) => squash(inlineText(cell))).join(" | "))
          .filter(Boolean);
        if (rows.length) push("table", rows.join(" ; "));
        return;
      }
      case "codeBlock":
      case "image":
        return;
      default:
        if (Array.isArray(node.content)) node.content.forEach(visit);
    }
  };

  visit(content as JsonNode);
  return blocks;
}

function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z][a-z0-9-]{3,}/g) ?? []).filter((w) => !STOP_WORDS.has(w));
}

function clip(text: string, max = MAX_BLOCK_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function renderBlock(block: ManuscriptBlock): string {
  const text = clip(block.text);
  return block.kind === "heading" ? `${"#".repeat(Math.min(block.level ?? 2, 4))} ${text}` : text;
}

export function manuscriptOutline(blocks: ManuscriptBlock[], limit = 40): string[] {
  return blocks
    .filter((b) => b.kind === "heading")
    .slice(0, limit)
    .map((b) => `${"  ".repeat(Math.max(0, Math.min((b.level ?? 1) - 1, 3)))}- ${clip(b.text, 120)}`);
}

/**
 * Builds the MANUSCRIPT block for the model. Short drafts are included whole; longer ones get the
 * outline, the opening (abstract/intro), passages that declare claims, and the passages most
 * related to the question — always in document order and within the character budget.
 */
export function buildManuscriptContext(
  manuscript: Manuscript,
  queries: string[],
  budget = 7000,
): string {
  const { blocks } = manuscript;
  const header = [
    `Title: ${manuscript.title}`,
    manuscript.description ? `Description: ${clip(squash(manuscript.description), 300)}` : "",
    `Length: ~${manuscript.wordCount.toLocaleString("en-US")} words`,
    manuscript.citationStyle ? `Citation style: ${manuscript.citationStyle}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  const outline = manuscriptOutline(blocks);
  const outlineText = outline.length ? `\nOutline:\n${outline.join("\n")}\n` : "";
  const bodyBudget = Math.max(1000, budget - header.length - outlineText.length - 40);

  if (blocks.length === 0) {
    return `${header}\n\n(The manuscript has no written text yet.)`;
  }

  const rendered = blocks.map(renderBlock);
  const totalChars = rendered.reduce((sum, r) => sum + r.length + 1, 0);

  let body: string;
  if (totalChars <= bodyBudget) {
    body = rendered.join("\n");
  } else {
    const terms = new Set(queries.flatMap(tokenize));
    const scored = blocks.map((block, index) => {
      if (block.kind === "heading") return { index, score: -1, len: rendered[index].length };
      const words = new Set(tokenize(block.text));
      let hits = 0;
      for (const term of terms) if (words.has(term)) hits += 1;
      const claim = CLAIM_SIGNALS.test(block.text) ? 2 : 0;
      const sectionHit = tokenize(block.section).some((w) => terms.has(w)) ? 1 : 0;
      return { index, score: hits * 2 + claim + sectionHit, len: rendered[index].length };
    });

    const chosen = new Set<number>();
    let used = 0;
    const take = (index: number): boolean => {
      if (chosen.has(index)) return true;
      const cost = rendered[index].length + 1;
      if (used + cost > bodyBudget) return false;
      chosen.add(index);
      used += cost;
      return true;
    };

    // Opening of the draft (abstract / introduction), capped at ~22% of the budget.
    const openingCap = bodyBudget * 0.22;
    let openingUsed = 0;
    for (let i = 0; i < blocks.length && openingUsed < openingCap; i += 1) {
      if (blocks[i].kind === "heading") continue;
      if (!take(i)) break;
      openingUsed += rendered[i].length + 1;
    }

    const ranked = scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index);
    for (const { index } of ranked) take(index);

    // Fill leftover space with the closing paragraphs (conclusions / discussion).
    for (let i = blocks.length - 1; i >= 0 && used < bodyBudget * 0.95; i -= 1) {
      if (blocks[i].kind === "heading") continue;
      if (!take(i)) break;
    }

    const ordered = [...chosen].sort((a, b) => a - b);
    const lines: string[] = [];
    let lastSection: string | null = null;
    let previous = -1;
    for (const index of ordered) {
      const block = blocks[index];
      if (block.section !== lastSection && block.section) {
        lines.push(`## ${clip(block.section, 120)}`);
        lastSection = block.section;
      }
      if (previous !== -1 && index - previous > 1) lines.push("[…]");
      lines.push(rendered[index]);
      previous = index;
    }
    body = lines.join("\n");
  }

  return `${header}\n${outlineText}\nContent:\n${body}`;
}

/** Loads a manuscript the user owns; returns null when missing or not theirs. */
export async function loadManuscript(
  projectId: string,
  userId: string,
): Promise<Manuscript | null> {
  try {
    const project = await prisma.project.findFirst({
      where: { id: projectId, user_id: userId },
      select: {
        id: true,
        title: true,
        description: true,
        content: true,
        word_count: true,
        citation_style: true,
      },
    });
    if (!project) return null;
    const blocks = manuscriptToBlocks(project.content);
    const counted = blocks.reduce((sum, b) => sum + (b.text.match(/\S+/g)?.length ?? 0), 0);
    return {
      id: project.id,
      title: project.title,
      description: project.description ?? undefined,
      wordCount: project.word_count || counted,
      citationStyle: project.citation_style ?? undefined,
      blocks,
    };
  } catch (error) {
    logger.warn("Manuscript load failed", {
      projectId,
      error: error instanceof Error ? error.message : "unknown",
    });
    return null;
  }
}

export interface ManuscriptSummary {
  id: string;
  title: string;
  wordCount: number;
  updatedAt: string;
}

/** Lean list for the "Your paper" picker. */
export async function listManuscripts(userId: string): Promise<ManuscriptSummary[]> {
  const rows = await prisma.project.findMany({
    where: { user_id: userId, NOT: { status: "archived" } },
    select: { id: true, title: true, word_count: true, updated_at: true },
    orderBy: { updated_at: "desc" },
    take: 50,
  });
  return rows.map((row: { id: string; title: string; word_count: number | null; updated_at: Date }) => ({
    id: row.id,
    title: row.title,
    wordCount: row.word_count ?? 0,
    updatedAt: row.updated_at.toISOString(),
  }));
}
