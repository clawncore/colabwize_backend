/**
 * DOI + article search lookups.
 *  - DOI: doi.org content negotiation returns CSL-JSON for Crossref, DataCite
 *    (arXiv, Zenodo, ...) and other registration agencies.
 *  - Title search: Crossref REST API.
 */
import axios from "axios";
import { cleanText } from "./names";
import { LookupError, type CslItemData, type CslName } from "./types";

const TIMEOUT_MS = 9000;

function userAgent(): string {
  const mailto = process.env.CROSSREF_MAILTO || "support@colabwize.com";
  return `ColabWizeCitationTool/1.0 (https://app.colabwize.com; mailto:${mailto})`;
}

interface RawName {
  given?: string;
  family?: string;
  name?: string;
  literal?: string;
}

function mapNames(raw: unknown): CslName[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const names: CslName[] = [];
  for (const entry of raw as RawName[]) {
    if (!entry) continue;
    const family = cleanText(entry.family);
    const given = cleanText(entry.given);
    const literal = cleanText(entry.literal ?? entry.name);
    if (family && given) names.push({ family, given });
    else if (family) names.push({ literal: family });
    else if (literal) names.push({ literal });
  }
  return names.length ? names : undefined;
}

function firstString(value: unknown): string | undefined {
  if (Array.isArray(value)) return cleanText(typeof value[0] === "string" ? value[0] : undefined);
  return cleanText(typeof value === "string" ? value : undefined);
}

function pickDate(raw: Record<string, unknown>): CslItemData["issued"] {
  for (const key of ["issued", "published-print", "published-online", "published", "created"]) {
    const date = raw[key] as { "date-parts"?: unknown[][] } | undefined;
    const parts = date?.["date-parts"]?.[0];
    if (Array.isArray(parts) && typeof parts[0] === "number") {
      return { "date-parts": [parts.filter((p): p is number => typeof p === "number")] };
    }
  }
  return undefined;
}

const TYPE_MAP: Record<string, string> = {
  "journal-article": "article-journal",
  "proceedings-article": "paper-conference",
  "book-chapter": "chapter",
  "reference-entry": "entry-encyclopedia",
  "posted-content": "article",
  monograph: "book",
  "edited-book": "book",
  "reference-book": "book",
  "book-series": "book",
  "book-set": "book",
  report: "report",
  "report-series": "report",
  dissertation: "thesis",
  dataset: "dataset",
  component: "article",
  standard: "standard",
  peerreview: "review",
  "peer-review": "review",
  other: "document",
};

/** Normalise a CSL-JSON (or Crossref-shaped) record into a clean CslItemData. */
export function normalizeWork(raw: Record<string, unknown>, fallbackId: string): CslItemData {
  const rawType = typeof raw.type === "string" ? raw.type : "article-journal";
  const type = TYPE_MAP[rawType] ?? rawType;
  const doi = typeof raw.DOI === "string" ? raw.DOI : undefined;

  const item: CslItemData = {
    id: fallbackId,
    type,
    title: firstString(raw.title),
    author: mapNames(raw.author),
    editor: mapNames(raw.editor),
    issued: pickDate(raw),
    "container-title": firstString(raw["container-title"]),
    volume: firstString(raw.volume),
    issue: firstString(raw.issue),
    page: firstString(raw.page),
    publisher: firstString(raw.publisher),
    "publisher-place": firstString(raw["publisher-place"]),
    edition: firstString(raw.edition),
    DOI: doi,
    URL: doi ? `https://doi.org/${doi}` : firstString(raw.URL),
    ISBN: firstString(raw.ISBN),
    abstract: undefined,
  };

  // Preprints (arXiv etc.) carry the server name in `publisher`; CSL styles
  // expect it as the container for type "article".
  if (type === "article" && !item["container-title"] && item.publisher) {
    item["container-title"] = item.publisher;
  }

  // Drop undefined keys so the payload stays clean.
  return Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined)) as unknown as CslItemData;
}

export async function lookupDoi(doi: string): Promise<CslItemData> {
  const encoded = doi.split("/").map(encodeURIComponent).join("/");
  try {
    const res = await axios.get<Record<string, unknown>>(`https://doi.org/${encoded}`, {
      headers: {
        Accept: "application/vnd.citationstyles.csl+json",
        "User-Agent": userAgent(),
      },
      timeout: TIMEOUT_MS,
      maxRedirects: 5,
    });
    if (!res.data || typeof res.data !== "object" || !res.data.title) {
      throw new LookupError("We found that DOI but it has no citable metadata.");
    }
    return normalizeWork({ ...res.data, DOI: res.data.DOI ?? doi }, `doi_${doi}`);
  } catch (err) {
    if (err instanceof LookupError) throw err;
    if (axios.isAxiosError(err) && err.response?.status === 404) {
      throw new LookupError(`No record found for DOI ${doi}. Check it for typos.`);
    }
    throw new LookupError("The DOI service didn't respond. Please try again in a moment.", 502);
  }
}

export async function searchCrossref(text: string, rows = 5): Promise<CslItemData[]> {
  try {
    const res = await axios.get<{ message?: { items?: Record<string, unknown>[] } }>(
      "https://api.crossref.org/works",
      {
        params: {
          "query.bibliographic": text,
          rows,
          select: "DOI,title,author,editor,issued,published-print,published-online,container-title,volume,issue,page,type,publisher,URL",
        },
        headers: { "User-Agent": userAgent() },
        timeout: TIMEOUT_MS,
      },
    );
    const items = res.data?.message?.items ?? [];
    return items
      .map((work, i) => normalizeWork(work, `cr_${i}_${String(work.DOI ?? i)}`))
      .filter((item) => Boolean(item.title));
  } catch {
    throw new LookupError("The article search service didn't respond. Please try again.", 502);
  }
}
