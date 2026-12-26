/**
 * Snapshot helpers for a frozen review round.
 * Quote matching follows the same rule as src/utils/reviewAnchors.ts:
 * an exact offset hit wins; otherwise the quote is searched and the hit
 * nearest the original offset is kept. Each accept re-reads the live text,
 * so earlier deletions do not shift later stored offsets.
 */

export type JsonNode = {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: JsonNode[];
};

export type ReviewStructure = {
  columns: 1 | 2;
  layout: "flow" | "nodes";
  sections: { title: string; role: string }[];
  supervisorName?: string | null;
  supervisorEmail?: string | null;
  coverNote?: string | null;
};

export function walk(node: JsonNode | undefined, visit: (node: JsonNode) => void): void {
  if (!node) return;
  visit(node);
  node.content?.forEach((child) => walk(child, visit));
}

export function atomLabel(node: JsonNode): string {
  if (node.type === "hardBreak") return "\n";
  if (node.type === "citation") {
    const text = node.attrs?.text;
    return typeof text === "string" && text.length > 0 ? text : "[cite]";
  }
  return "";
}

export function plainText(node: JsonNode | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.text || "";
  if (node.type === "hardBreak" || node.type === "citation") return atomLabel(node);
  if (!node.content) return "";
  return node.content.map((child) => plainText(child)).join("");
}

export function findByReviewId(doc: JsonNode, id: string): JsonNode | null {
  let found: JsonNode | null = null;
  walk(doc, (node) => {
    if (!found && node.attrs?.reviewId === id) found = node;
  });
  return found;
}

export function imradRole(title: string): string {
  const text = title.toLowerCase();
  if (text.includes("abstract")) return "abstract";
  if (text.includes("introduc")) return "introduction";
  if (text.includes("method") || text.includes("material")) return "methods";
  if (text.includes("result") || text.includes("finding")) return "results";
  if (text.includes("discuss") || text.includes("conclusion")) return "discussion";
  if (text.includes("reference") || text.includes("bibliograph")) return "references";
  return "other";
}

export function extractStructure(doc: JsonNode, columnsHint?: number): ReviewStructure {
  const sections: ReviewStructure["sections"] = [];
  let columns: 1 | 2 = columnsHint === 2 ? 2 : 1;
  let layout: ReviewStructure["layout"] = "flow";
  walk(doc, (node) => {
    if (node.type === "columnLayout") {
      columns = 2;
      layout = "nodes";
    }
    if (node.type === "heading") {
      const title = plainText(node).replace(/\s+/g, " ").trim();
      if (title) sections.push({ title, role: imradRole(title) });
    }
  });
  return { columns, layout, sections };
}

export function locateQuote(
  text: string,
  start: number,
  end: number,
  quote: string,
): { start: number; end: number } | null {
  if (!quote) return null;
  if (start >= 0 && end >= start && end <= text.length && text.slice(start, end) === quote) {
    return { start, end };
  }
  const hits: number[] = [];
  let from = 0;
  while (from <= text.length) {
    const at = text.indexOf(quote, from);
    if (at < 0) break;
    hits.push(at);
    from = at + 1;
    if (hits.length > 20) break;
  }
  if (hits.length === 0) return null;
  const preferred = hits.reduce((best, at) =>
    Math.abs(at - start) < Math.abs(best - start) ? at : best,
  );
  return { start: preferred, end: preferred + quote.length };
}
