import type { AcademicPaper } from "../semanticScholarService";
import { normalizeDoi } from "./doi";
import type { QueryIntent } from "./queryIntent";
import { keywordTokens } from "./queryIntent";

export interface RetrievedPaper extends AcademicPaper {
  sourceRank: number;
}

export type PaperSort = "relevance" | "citations" | "year";

export interface PaperView {
  offset?: number;
  limit?: number;
  yearFrom?: number;
  yearTo?: number;
  openAccess?: boolean;
  /** Every word must appear in an author name. */
  author?: string;
  sort?: PaperSort;
  /** Database ids, first item is the one the reader wants papers from first. */
  sourcePreference?: string[];
}

const SHORT_TITLE = 12;

export function titleKey(title: string): string {
  return title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\b(the|a|an)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokensOf(value: string): string[] {
  return titleKey(value)
    .split(" ")
    .filter((token) => token.length > 1);
}

function jaccard(left: string[], right: string[]): number {
  if (left.length === 0 || right.length === 0) return 0;
  const rightSet = new Set(right);
  let overlap = 0;
  const leftSet = new Set(left);
  for (const token of leftSet) {
    if (rightSet.has(token)) overlap += 1;
  }
  return overlap / (leftSet.size + rightSet.size - overlap);
}

function queryTokens(intent: QueryIntent): string[] {
  if (intent.kind === "doi") return [];
  if (intent.kind === "title") return tokensOf(intent.title);
  if (intent.kind === "author_year") return tokensOf(intent.author);
  return keywordTokens(intent.keywords || intent.raw).length
    ? keywordTokens(intent.keywords || intent.raw)
    : tokensOf(intent.raw);
}

function coverage(needles: string[], paper: RetrievedPaper): number {
  if (needles.length === 0) return 0;
  const haystack = new Set(
    tokensOf(`${paper.title} ${paper.abstract || ""} ${(paper.authors || []).join(" ")}`),
  );
  let hits = 0;
  for (const token of needles) {
    if (haystack.has(token)) hits += 1;
  }
  return hits / needles.length;
}

function comparedTitle(intent: QueryIntent): string {
  if (intent.kind === "title") return intent.title;
  if (intent.kind === "keywords") return intent.keywords;
  if (intent.kind === "doi") return "";
  return intent.raw;
}

/**
 * 0–100 match score with reserved bands:
 * 100 exact DOI, exact title, or author+year, 80–94 close title, 0–74 related.
 * An exact paper cannot be outranked by a more cited partial match.
 */
export function scorePaper(paper: RetrievedPaper, intent: QueryIntent): number {
  const doi = normalizeDoi(paper.doi);
  if (intent.kind === "doi" && doi === intent.doi) return 100;

  const needles = queryTokens(intent);
  const titleSimilarity = jaccard(needles, tokensOf(paper.title));
  const expected = comparedTitle(intent);
  const exactTitle = expected.length > 0 && titleKey(paper.title) === titleKey(expected);

  if (intent.kind === "author_year") {
    const author = intent.author.toLowerCase();
    const authorHit = (paper.authors || []).some((name) => name.toLowerCase().includes(author));
    const yearHit = paper.year === intent.year;
    if (authorHit && yearHit) return 100;
    if (exactTitle && yearHit) return 100;
    if (authorHit) return 86;
  }

  if (exactTitle) return 100;

  if (titleSimilarity >= 0.85) {
    return Math.min(94, 80 + Math.round(((titleSimilarity - 0.85) / 0.15) * 14));
  }

  const covered = coverage(needles, paper);
  const positionScore = 1 / (1 + Math.max(0, paper.sourceRank));
  const citationScore = Math.log10(1 + Math.max(0, paper.citationCount || 0)) / 6;
  let score = titleSimilarity * 40 + covered * 28 + positionScore * 4 + citationScore * 2;
  if (paper.retracted) score = Math.max(0, score - 8);
  return Math.round(Math.max(0, Math.min(74, score)));
}

function groupKey(paper: RetrievedPaper): string | null {
  if (!paper.title?.trim()) return null;
  const doi = normalizeDoi(paper.doi);
  if (doi) return `doi:${doi}`;
  const key = titleKey(paper.title);
  if (!key) return null;
  if (key.length < SHORT_TITLE) return `title:${key}:${paper.year || 0}`;
  return `title:${key}`;
}

function bestYear(years: number[]): number {
  const valid = years.filter((year) => year >= 1800 && year <= 2100);
  if (valid.length === 0) return 0;
  const counts = new Map<number, number>();
  for (const year of valid) counts.set(year, (counts.get(year) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
}

function mergePeerReviewed(group: RetrievedPaper[]): boolean | null {
  let sawTrue = false;
  let sawFalse = false;
  for (const paper of group) {
    if (paper.peerReviewed === true) sawTrue = true;
    else if (paper.peerReviewed === false) sawFalse = true;
  }
  if (sawTrue) return true;
  if (sawFalse) return false;
  return null;
}

function mergeGroup(group: RetrievedPaper[], intent: QueryIntent): AcademicPaper {
  const primary = [...group].sort((a, b) => a.sourceRank - b.sourceRank)[0];
  const doi = group.map((paper) => normalizeDoi(paper.doi)).find((value) => value) || undefined;
  const title = group.reduce(
    (best, paper) => (paper.title.trim().length > best.length ? paper.title.trim() : best),
    group[0].title.trim(),
  );
  const authors = group.reduce(
    (best, paper) => ((paper.authors?.length || 0) > best.length ? paper.authors : best),
    group[0].authors || [],
  );
  const abstracts = group
    .map((paper) => paper.abstract?.trim())
    .filter((abstract): abstract is string => Boolean(abstract));
  const abstract = abstracts.sort((a, b) => b.length - a.length)[0];
  const withVenue = group
    .filter((paper) => paper.venue?.trim())
    .sort((a, b) => (b.citationCount || 0) - (a.citationCount || 0));
  const venue = withVenue[0]?.venue?.trim();
  const openAccessPdf = group.map((paper) => paper.openAccessPdf).find((url) => url);
  const openAccess = group.some((paper) => paper.openAccess || paper.openAccessPdf);
  const citationCount = Math.max(...group.map((paper) => paper.citationCount || 0));
  const publicationTypes = [...new Set(group.flatMap((paper) => paper.publicationTypes || []))];
  const sourceRank = Math.min(...group.map((paper) => paper.sourceRank));
  const merged: RetrievedPaper = {
    ...primary,
    id: doi || primary.id,
    externalId: primary.externalId || primary.id,
    doi,
    title,
    authors,
    year: bestYear(group.map((paper) => paper.year)),
    abstract,
    url: openAccessPdf || group.map((paper) => paper.url).find((url) => url) || (doi ? `https://doi.org/${doi}` : primary.url),
    citationCount,
    openAccessPdf,
    openAccess,
    venue,
    journal: venue,
    retracted: group.some((paper) => paper.retracted),
    peerReviewed: mergePeerReviewed(group),
    publicationTypes: publicationTypes.length ? publicationTypes : undefined,
    source: primary.source,
    sourceRank,
  };
  merged.relevanceScore = scorePaper(merged, intent);
  const { sourceRank: _rank, ...publicPaper } = merged;
  return publicPaper;
}

/** Collapse the same work across databases, then rank by match quality. */
export function dedupeAndRank(papers: RetrievedPaper[], intent: QueryIntent): AcademicPaper[] {
  const groups = new Map<string, RetrievedPaper[]>();
  for (const paper of papers) {
    const key = groupKey(paper);
    if (!key) continue;
    const existing = groups.get(key);
    if (existing) existing.push(paper);
    else groups.set(key, [paper]);
  }

  const merged = [...groups.values()].map((group) => mergeGroup(group, intent));
  merged.sort((a, b) => {
    const byScore = (b.relevanceScore || 0) - (a.relevanceScore || 0);
    if (byScore !== 0) return byScore;
    const byCitations = (b.citationCount || 0) - (a.citationCount || 0);
    if (byCitations !== 0) return byCitations;
    return (b.year || 0) - (a.year || 0);
  });
  return merged.slice(0, 80);
}

function authorFilterTokens(author?: string): string[] {
  if (!author) return [];
  return author
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1);
}

function authorMatches(authors: string[] | undefined, tokens: string[]): boolean {
  const blob = (authors || []).join(" ").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  return tokens.every((token) => blob.includes(token));
}

function inYearRange(year: number, yearFrom?: number, yearTo?: number): boolean {
  if (!yearFrom && !yearTo) return true;
  if (!year || year < 1800) return false;
  if (yearFrom && year < yearFrom) return false;
  if (yearTo && year > yearTo) return false;
  return true;
}

export function filterAndSort(papers: AcademicPaper[], view: PaperView = {}): AcademicPaper[] {
  const yearFrom = view.yearFrom;
  const yearTo = view.yearTo;
  let filtered = papers.filter((paper) => inYearRange(paper.year, yearFrom, yearTo));
  const authorTokens = authorFilterTokens(view.author);
  if (authorTokens.length) {
    filtered = filtered.filter((paper) => authorMatches(paper.authors, authorTokens));
  }
  if (view.openAccess) {
    filtered = filtered.filter((paper) => paper.openAccess || Boolean(paper.openAccessPdf));
  }

  const sort = view.sort ?? "relevance";
  const preference = view.sourcePreference || [];
  return [...filtered].sort((a, b) => {
    if (sort === "citations") {
      const byCitations = (b.citationCount || 0) - (a.citationCount || 0);
      if (byCitations !== 0) return byCitations;
      return (b.relevanceScore || 0) - (a.relevanceScore || 0);
    }
    if (sort === "year") {
      const aYear = a.year || 0;
      const bYear = b.year || 0;
      if (aYear === 0 && bYear !== 0) return 1;
      if (bYear === 0 && aYear !== 0) return -1;
      if (bYear !== aYear) return bYear - aYear;
      return (b.relevanceScore || 0) - (a.relevanceScore || 0);
    }
    const aStrong = (a.relevanceScore || 0) >= 80;
    const bStrong = (b.relevanceScore || 0) >= 80;
    if (aStrong !== bStrong) return aStrong ? -1 : 1;
    if (!aStrong && !bStrong) {
      const byPreference = preferenceRank(a.source, preference) - preferenceRank(b.source, preference);
      if (byPreference !== 0) return byPreference;
    }
    const byScore = (b.relevanceScore || 0) - (a.relevanceScore || 0);
    if (byScore !== 0) return byScore;
    const byPreference = preferenceRank(a.source, preference) - preferenceRank(b.source, preference);
    if (byPreference !== 0) return byPreference;
    return (b.citationCount || 0) - (a.citationCount || 0);
  });
}

function preferenceRank(source: string | undefined, preference: string[]): number {
  if (!preference.length || !source) return preference.length + 1;
  const index = preference.indexOf(source);
  return index < 0 ? preference.length : index;
}

export function applySearchView(papers: AcademicPaper[], view: PaperView = {}): AcademicPaper[] {
  const sorted = filterAndSort(papers, view);
  const offset = Math.max(0, view.offset ?? 0);
  const limit = view.limit ?? sorted.length;
  return sorted.slice(offset, offset + limit);
}
