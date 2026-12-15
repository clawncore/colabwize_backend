import { prisma } from "../../lib/prisma";
import { CitationMatcher, type CitationPair } from "./citationMatcher";
import type { ExtractedCitation, ExtractedReference } from "../../audit/types";

type Author = { family?: string; given?: string; literal?: string };

export interface LibraryCitation {
  id: string;
  title: string;
  authors: string;
  year: number | null;
  doi: string | null;
  url: string | null;
  journal: string | null;
  abstract: string | null;
  raw: string;
}

function authorLine(authors: unknown, fallback: string | null): string {
  if (Array.isArray(authors) && authors.length > 0) {
    return authors
      .map((author) => {
        const row = author as Author;
        if (row.literal) return row.literal;
        return [row.family, row.given].filter(Boolean).join(", ");
      })
      .filter(Boolean)
      .join("; ");
  }
  return fallback || "";
}

function recordLine(row: LibraryCitation): string {
  return [row.authors, row.year ? `(${row.year})` : "", row.title, row.journal, row.doi]
    .filter(Boolean)
    .join(". ");
}

function matchBibliography(text: string, bibliography: ExtractedReference[]): CitationPair["reference"] {
  const doi = CitationMatcher.extractDOI(text)?.toLowerCase();
  const number = text.trim().match(/^(?:\[(\d+)\]|\((\d+)\))$/);
  const authorYear = text.trim().match(/^\(?([\p{L}][\p{L}\p{M}\x27’.-]*)\s*(?:et al\.)?\s*,\s*((?:19|20)\d{2}[a-z]?)\)?$/iu);
  const matches = bibliography.map((reference, index) => ({ reference, index })).filter(({ reference }) => {
    if (doi) return CitationMatcher.extractDOI(reference.doi || reference.text)?.toLowerCase() === doi;
    if (number) {
      const label = reference.text.match(/^\s*(?:\[(\d+)\]|(\d+)\.)\s*/);
      return Boolean(label && (label[1] || label[2]) === (number[1] || number[2]));
    }
    if (!authorYear) return false;
    const refAuthor = reference.text.match(/^\s*(?:\[\d+\]\s*|\d+\.\s*)?([^,]+),/)?.[1].trim().toLowerCase();
    const refYear = reference.text.match(/\(((?:19|20)\d{2}[a-z]?)\)/i)?.[1];
    return refAuthor === authorYear[1].toLowerCase() && refYear?.toLowerCase() === authorYear[2].toLowerCase();
  });
  if (matches.length !== 1) return null;
  const { reference, index } = matches[0];
  return {
    rawText: reference.text,
    index,
    extractedTitle: CitationMatcher.extractTitle(reference.text) ?? undefined,
    extractedAuthor: CitationMatcher.extractAuthor(reference.text) ?? undefined,
    extractedYear: CitationMatcher.extractYear(reference.text) ?? undefined,
    extractedDOI: CitationMatcher.extractDOI(reference.doi || reference.text) ?? undefined,
  };
}

/** Join structured citations by library id and resolve unlinked citations conservatively. */
export async function resolveLibraryPairs(
  projectId: string,
  citations: ExtractedCitation[],
  bibliography: ExtractedReference[] = [],
): Promise<CitationPair[]> {
  const ids = [...new Set(citations.map((cite) => cite.citationId).filter((id): id is string => Boolean(id)))];
  const rows = ids.length
    ? await prisma.citation.findMany({ where: { project_id: projectId, id: { in: ids } } })
    : [];
  const byId = new Map<string, LibraryCitation>(rows.map((row: {
    id: string;
    title: string;
    authors: unknown;
    author: string | null;
    year: number | null;
    doi: string | null;
    url: string | null;
    journal: string | null;
    abstract: string | null;
  }) => {
    const record: LibraryCitation = {
      id: row.id,
      title: row.title,
      authors: authorLine(row.authors, row.author),
      year: row.year,
      doi: row.doi,
      url: row.url,
      journal: row.journal,
      abstract: row.abstract,
      raw: "",
    };
    record.raw = recordLine(record);
    return [row.id, record];
  }));

  return citations.map((cite) => {
    const library: LibraryCitation | undefined = cite.citationId ? byId.get(cite.citationId) : undefined;
    return {
      inline: {
        text: cite.text,
        start: cite.start,
        end: cite.end,
        patternType: cite.citationId ? "LIBRARY_ID" : "UNLINKED",
        context: cite.text,
        citationId: cite.citationId,
      },
      reference: library
        ? {
            rawText: library.raw,
            index: 0,
            extractedTitle: library.title,
            extractedAuthor: library.authors.split(";")[0]?.split(",")[0]?.trim(),
            extractedYear: library.year ?? undefined,
            extractedDOI: library.doi ?? undefined,
            libraryId: library.id,
            journal: library.journal ?? undefined,
            abstract: library.abstract ?? undefined,
          }
        : cite.citationId ? null : matchBibliography(cite.text, bibliography),
    };
  });
}
