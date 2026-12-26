/**
 * Types for the free citation lookup service. Items are returned as CSL-JSON
 * so the frontend can feed them straight into a CSL (citeproc) engine.
 */

export interface CslName {
  family?: string;
  given?: string;
  suffix?: string;
  /** Used for organisations / single-field names. */
  literal?: string;
}

export interface CslDate {
  "date-parts"?: number[][];
  literal?: string;
}

export interface CslItemData {
  id: string;
  type: string;
  title?: string;
  author?: CslName[];
  editor?: CslName[];
  issued?: CslDate;
  accessed?: CslDate;
  submitted?: CslDate;
  "container-title"?: string;
  volume?: string;
  issue?: string;
  page?: string;
  edition?: string;
  publisher?: string;
  "publisher-place"?: string;
  DOI?: string;
  URL?: string;
  ISBN?: string;
  number?: string;
  authority?: string;
  genre?: string;
  medium?: string;
  abstract?: string;
  language?: string;
  /** ColabWize extension: patent country code ("US") and kind code ("B2"). */
  "x-country"?: string;
  "x-kind"?: string;
}

export type QueryKind = "doi" | "isbn" | "url" | "patent" | "text";

export type SourceHint = "auto" | "journal" | "book" | "web" | "patent" | "report";

export interface DetectedQuery {
  kind: QueryKind;
  /** Normalised identifier (DOI, ISBN-13/10, URL, patent number) or the raw text. */
  value: string;
}

export interface LookupResult {
  kind: QueryKind;
  items: CslItemData[];
  /** Where the metadata came from, shown to the user for transparency. */
  source: string;
  warnings: string[];
}

/** Thrown for expected, user-facing lookup failures (not found, unreadable page). */
export class LookupError extends Error {
  public readonly status: number;

  constructor(message: string, status = 404) {
    super(message);
    this.name = "LookupError";
    this.status = status;
  }
}
