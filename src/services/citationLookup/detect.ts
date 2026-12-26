/**
 * Classifies what the user typed into the citation box.
 */
import type { DetectedQuery } from "./types";

const DOI_RE = /\b(10\.\d{4,9}\/[^\s"<>]+)/i;
const ARXIV_NEW_RE = /^(?:arxiv:\s*)?(\d{4}\.\d{4,5})(?:v\d+)?$/i;
const ARXIV_URL_RE = /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?\/?$/i;
const PATENT_RE = /^(US|EP|WO|JP|CN|KR|GB|DE|FR|CA|AU|RU|IN|BR)[\s-]*([A-Z]{0,2}[\d][\d\s,./-]*\d)\s*([A-Z]\d?)?$/i;
const GOOGLE_PATENT_URL_RE = /^https?:\/\/patents\.google\.com\/patent\/([A-Z]{2}[A-Z0-9]+)/i;
const BARE_DOMAIN_RE = /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?:[/?#]\S*)?$/i;

/** Strip trailing punctuation that commonly sticks to pasted DOIs. */
function cleanDoi(doi: string): string {
  return doi.replace(/[.,;:!?)\]}'"]+$/, "");
}

export function isValidIsbn(digits: string): boolean {
  if (/^\d{13}$/.test(digits)) {
    if (!/^97[89]/.test(digits)) return false;
    let sum = 0;
    for (let i = 0; i < 13; i++) sum += Number(digits[i]) * (i % 2 === 0 ? 1 : 3);
    return sum % 10 === 0;
  }
  if (/^\d{9}[\dX]$/i.test(digits)) {
    let sum = 0;
    for (let i = 0; i < 10; i++) {
      const ch = digits[i].toUpperCase();
      const value = ch === "X" ? 10 : Number(ch);
      sum += value * (10 - i);
    }
    return sum % 11 === 0;
  }
  return false;
}

/** Normalise a patent number: "US 11,894,512 B2" -> "US11894512B2". */
export function normalizePatentNumber(raw: string): string | null {
  const match = raw.trim().match(PATENT_RE);
  if (!match) return null;
  const country = match[1].toUpperCase();
  const digits = match[2].replace(/[\s,./-]/g, "").toUpperCase();
  const numericPart = digits.replace(/^[A-Z]+/, "");
  if (numericPart.length < 6) return null;
  const kind = (match[3] ?? "").toUpperCase();
  return `${country}${digits}${kind}`;
}

export function detectQuery(input: string): DetectedQuery {
  const query = input.trim();

  // arXiv identifiers resolve through their DataCite DOI.
  const arxivUrl = query.match(ARXIV_URL_RE);
  if (arxivUrl) return { kind: "doi", value: `10.48550/arXiv.${arxivUrl[1]}` };
  const arxivId = query.match(ARXIV_NEW_RE);
  if (arxivId) return { kind: "doi", value: `10.48550/arXiv.${arxivId[1]}` };

  // DOI (bare, "doi:" prefixed, or doi.org URL)
  const doiMatch = query.match(DOI_RE);
  if (doiMatch && (!/^https?:\/\//i.test(query) || /^https?:\/\/(dx\.)?doi\.org\//i.test(query))) {
    return { kind: "doi", value: cleanDoi(doiMatch[1]) };
  }

  // ISBN (with optional "ISBN" prefix, hyphens, spaces)
  const isbnCandidate = query.replace(/^isbn(?:-1[03])?:?\s*/i, "").replace(/[\s-]/g, "");
  if (isValidIsbn(isbnCandidate)) {
    return { kind: "isbn", value: isbnCandidate.toUpperCase() };
  }

  // Patents (number or Google Patents URL)
  const googlePatent = query.match(GOOGLE_PATENT_URL_RE);
  if (googlePatent) {
    const normalized = normalizePatentNumber(googlePatent[1]);
    if (normalized) return { kind: "patent", value: normalized };
  }
  const patent = normalizePatentNumber(query);
  if (patent) return { kind: "patent", value: patent };

  // URLs
  if (/^https?:\/\//i.test(query)) return { kind: "url", value: query };
  if (!/\s/.test(query) && BARE_DOMAIN_RE.test(query)) {
    return { kind: "url", value: `https://${query}` };
  }

  return { kind: "text", value: query };
}
