/**
 * Compile citations the way a bibliography engine does: the document keeps
 * ids, the library keeps the records, and a CSL style produces the strings
 * at compile time. The editor's painted label is not the source.
 */
import fs from "fs";
import path from "path";
import CSL from "citeproc";
import { prisma } from "../../lib/prisma";
import { normalizeToCSL, type CSLItem } from "../../utils/cslNormalization";
import { getCslStyleFile } from "../templates/csl";
import type { CanonicalDocument, CitationRun, Reference } from "../cdm";

type CiteprocEngine = {
  updateItems: (ids: string[]) => void;
  appendCitationCluster: (citation: {
    citationID: string;
    citationItems: { id: string }[];
    properties: { noteIndex: number };
  }) => Array<[number, string, string]>;
  makeBibliography: () =>
    | false
    | [{ entry_ids: string[][] }, string[]];
};

function readCslAsset(fileName: string): string {
  const candidates = [
    path.join(__dirname, "../../assets/csl", fileName),
    path.join(process.cwd(), "src/assets/csl", fileName),
    path.join(process.cwd(), "dist/assets/csl", fileName),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(`CSL asset not found: ${fileName}`);
  }
  return fs.readFileSync(found, "utf8");
}

function stripTags(value: string): string {
  return value
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function walkCitations(node: unknown, out: CitationRun[]): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walkCitations(child, out);
    return;
  }
  const record = node as { type?: string; citationId?: string };
  if (record.type === "citation" && typeof record.citationId === "string" && record.citationId) {
    out.push(record as CitationRun);
  }
  for (const value of Object.values(record)) walkCitations(value, out);
}

function rowToCsl(row: {
  id: string;
  title: string;
  authors: unknown;
  author: string | null;
  year: number | null;
  type: string | null;
  doi: string | null;
  url: string | null;
  volume: string | null;
  issue: string | null;
  pages: string | null;
  publisher: string | null;
  journal: string | null;
}, citationId: string): CSLItem {
  const item = normalizeToCSL({
    id: citationId,
    type: row.type,
    title: row.title,
    author: row.authors ?? row.author,
    year: row.year,
    DOI: row.doi,
    URL: row.url,
    volume: row.volume,
    issue: row.issue,
    page: row.pages,
    publisher: row.publisher,
    "container-title": row.journal,
  });
  item.id = citationId;
  if (row.doi) item.DOI = row.doi;
  if (row.url) item.URL = row.url;
  if (row.journal) item["container-title"] = row.journal;
  return item;
}

/**
 * Format every in-text citation and rebuild the reference list from CSL items.
 * Ids with no item keep the text already on the node.
 */
export function applyCompiledCitations(
  doc: CanonicalDocument,
  items: CSLItem[],
  styleId = "apa",
): CanonicalDocument {
  const next = structuredClone(doc) as CanonicalDocument;
  const cites: CitationRun[] = [];
  walkCitations(next.body, cites);
  if (cites.length === 0 || items.length === 0) return next;

  const byId = new Map(items.map((item) => [item.id, item]));
  const cited = cites.filter((cite) => byId.has(cite.citationId));
  if (cited.length === 0) return next;

  const styleFile = getCslStyleFile(styleId) ?? getCslStyleFile("apa");
  if (!styleFile) throw new Error(`No CSL style for "${styleId}"`);
  const styleXml = readCslAsset(styleFile);
  const localeXml = readCslAsset("locales-en-US.xml");

  const sys = {
    retrieveLocale: () => localeXml,
    retrieveItem: (id: string) => byId.get(id),
  };
  const engine = new (CSL as { Engine: new (...args: unknown[]) => CiteprocEngine }).Engine(
    sys,
    styleXml,
    "en-US",
  ) as CiteprocEngine;

  const orderedIds = [...new Set(cited.map((cite) => cite.citationId))];
  engine.updateItems(orderedIds);

  const labels: string[] = [];
  cited.forEach((cite, index) => {
    const updated = engine.appendCitationCluster({
      citationID: `cite-${index}`,
      citationItems: [{ id: cite.citationId }],
      properties: { noteIndex: 0 },
    });
    if (Array.isArray(updated)) {
      for (const row of updated) {
        if (Array.isArray(row) && typeof row[0] === "number" && typeof row[1] === "string") {
          labels[row[0]] = stripTags(row[1]);
        }
      }
    }
  });
  cited.forEach((cite, index) => {
    if (labels[index]) cite.text = labels[index];
    cite.status = "resolved";
  });

  const bibliography = engine.makeBibliography();
  const compiledRefs: Reference[] = [];
  if (bibliography) {
    const [params, entries] = bibliography;
    params.entry_ids.forEach((idGroup, index) => {
      const id = idGroup[0];
      const item = id ? byId.get(id) : undefined;
      if (!id || !item) return;
      const text = stripTags(entries[index] ?? "");
      compiledRefs.push({
        id,
        raw: text,
        refText: text,
        cslJson: item as unknown as Record<string, unknown>,
        ...(item.DOI ? { doi: String(item.DOI) } : {}),
        ...(item.URL ? { url: String(item.URL) } : {}),
      });
    });
  }
  if (compiledRefs.length > 0) {
    next.references = compiledRefs;
  }
  next.settings = { ...next.settings, cslStyle: (styleId as CanonicalDocument["settings"]["cslStyle"]) || "apa" };
  return next;
}

/** Load the project's library and compile the document against it. */
export async function compileDocumentCitations(
  doc: CanonicalDocument,
  projectId: string,
  styleId = "apa",
): Promise<CanonicalDocument> {
  const cites: CitationRun[] = [];
  walkCitations(doc.body, cites);
  const wanted = [...new Set(cites.map((cite) => cite.citationId).filter(Boolean))];
  if (wanted.length === 0) return doc;

  const rows = await prisma.citation.findMany({
    where: { project_id: projectId, id: { in: wanted } },
  });
  const items = rows.map((row: {
    id: string;
    title: string;
    authors: unknown;
    author: string | null;
    year: number | null;
    type: string | null;
    doi: string | null;
    url: string | null;
    volume: string | null;
    issue: string | null;
    pages: string | null;
    publisher: string | null;
    journal: string | null;
  }) => rowToCsl(row, row.id));
  return applyCompiledCitations(doc, items, styleId);
}
