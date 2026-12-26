import { normalizeDoi } from "./doi";

export type QueryIntent =
  | { kind: "doi"; doi: string; raw: string }
  | { kind: "title"; title: string; raw: string }
  | { kind: "author_year"; author: string; year: number; raw: string }
  | { kind: "keywords"; keywords: string; raw: string };

const TOPIC_WORDS = new Set([
  "learning",
  "network",
  "networks",
  "model",
  "models",
  "system",
  "systems",
  "analysis",
  "review",
  "study",
  "using",
  "based",
  "approach",
  "method",
  "methods",
  "detection",
  "prediction",
  "neural",
  "deep",
  "machine",
  "language",
  "paper",
  "towards",
]);

/** A query that is only a DOI, not a DOI mentioned inside a longer sentence. */
export function parseQueryIntent(raw: string): QueryIntent {
  const query = raw.trim().replace(/\s+/g, " ");
  if (!query) return { kind: "keywords", keywords: "", raw: "" };

  const doi = standaloneDoi(query) || labeledDoi(query);
  if (doi) return { kind: "doi", doi, raw: query };

  const quoted = query.match(/^["“](.+)["”]$/);
  if (quoted && quoted[1].trim()) {
    return { kind: "title", title: quoted[1].trim(), raw: query };
  }

  const authorYear = query.match(
    /^([A-Za-z][A-Za-z.'\-]+(?:\s+[A-Za-z][A-Za-z.'\-]+){0,3})(?:\s+et\s+al\.?)?,?\s+((?:19|20)\d{2})$/,
  );
  if (authorYear) {
    const author = authorYear[1].trim();
    const looksLikeTopic = author
      .split(/\s+/)
      .some((word) => TOPIC_WORDS.has(word.toLowerCase()));
    if (!looksLikeTopic) {
      return { kind: "author_year", author, year: Number(authorYear[2]), raw: query };
    }
  }

  const words = query.split(" ").filter(Boolean);
  if (words.length >= 6 || query.includes(":")) {
    return { kind: "title", title: query, raw: query };
  }

  return { kind: "keywords", keywords: query, raw: query };
}

function standaloneDoi(query: string): string | null {
  const stripped = query.replace(/^doi:\s*/i, "").trim();
  const fromUrl = stripped.match(/^https?:\/\/(?:dx\.)?doi\.org\/(10\.\d{4,9}\/\S+)$/i);
  if (fromUrl) return normalizeDoi(fromUrl[1]);
  if (/^10\.\d{4,9}\/\S+$/.test(stripped)) return normalizeDoi(stripped);
  return null;
}

/**
 * A DOI written as a doi.org link, a `doi:` label, or the last token of a
 * citation. A DOI mentioned in the middle of a sentence stays a keyword.
 */
function labeledDoi(query: string): string | null {
  const fromUrl = query.match(/doi\.org\/(10\.\d{4,9}\/[^\s"'<>]+)/i);
  if (fromUrl) return normalizeDoi(fromUrl[1]);
  const labeled = query.match(/\bdoi:\s*(10\.\d{4,9}\/[^\s"'<>]+)/i);
  if (labeled) return normalizeDoi(labeled[1]);
  const trailing = query.match(/(?:^|\s)(10\.\d{4,9}\/[^\s"'<>]+)\s*$/i);
  if (trailing) return normalizeDoi(trailing[1]);
  return null;
}

const STOP_WORDS = new Set([
  "the",
  "a",
  "an",
  "of",
  "and",
  "or",
  "for",
  "in",
  "on",
  "to",
  "with",
  "from",
  "by",
  "at",
  "as",
  "is",
  "are",
  "was",
  "be",
  "this",
  "that",
]);

export function keywordTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length > 1 && !STOP_WORDS.has(token))
    .slice(0, 8);
}

function escapeQuotes(value: string): string {
  return value.replace(/["\\]/g, " ").replace(/\s+/g, " ").trim();
}

export function arxivQuery(
  intent: QueryIntent,
  yearFrom?: number,
  yearTo?: number,
): string {
  let core: string;
  if (intent.kind === "title") {
    core = `ti:"${escapeQuotes(intent.title)}"`;
  } else if (intent.kind === "author_year") {
    core = `au:"${escapeQuotes(intent.author)}"`;
  } else if (intent.kind === "doi") {
    core = `all:${escapeQuotes(intent.doi)}`;
  } else {
    const tokens = keywordTokens(intent.keywords || intent.raw);
    core = tokens.length
      ? tokens.map((token) => `all:${token}`).join(" AND ")
      : `all:${escapeQuotes(intent.raw)}`;
  }

  if (yearFrom || yearTo) {
    const start = `${yearFrom ?? 1900}01010000`;
    const end = `${yearTo ?? 2100}12312359`;
    core += ` AND submittedDate:[${start} TO ${end}]`;
  }
  return core;
}

export function pubmedTerm(
  intent: QueryIntent,
  yearFrom?: number,
  yearTo?: number,
): string {
  let core: string;
  if (intent.kind === "title") {
    core = `"${intent.title.replace(/"/g, "")}"[Title]`;
  } else if (intent.kind === "author_year") {
    core = `${intent.author.replace(/[^\w\s.'-]/g, " ").trim()}[Author]`;
  } else if (intent.kind === "doi") {
    core = `${intent.doi}[AID]`;
  } else {
    const tokens = keywordTokens(intent.keywords || intent.raw);
    core = tokens.length
      ? tokens.map((token) => `${token}[Title/Abstract]`).join(" AND ")
      : intent.raw;
  }

  if (yearFrom || yearTo) {
    core += ` AND ${yearFrom ?? 1800}:${yearTo ?? 2100}[pdat]`;
  }
  return core;
}

/** Text to send to relevance-ranked APIs (Semantic Scholar, OpenAlex, Crossref, IEEE, DOAJ). */
export function relevanceQuery(intent: QueryIntent): string {
  if (intent.kind === "doi") return intent.doi;
  if (intent.kind === "title") return intent.title;
  if (intent.kind === "author_year") return intent.author;
  return intent.keywords || intent.raw;
}
