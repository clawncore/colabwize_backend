export type SourceType = "encyclopedia" | "research" | "web";

export interface SourceInfo {
  title: string;
  url: string;
  type: SourceType;
  /** Human readable name of the place we found it, e.g. "Wikipedia" */
  site: string;
}

/** How to fetch the full text of a source later (internal, never sent to the browser). */
export type SourceRef =
  | { kind: "wikipedia"; title: string }
  | { kind: "europepmc"; id: string; source: string };

/** A place in the sentence where a searcher found the same wording. */
export interface PhraseHit {
  source: SourceInfo;
  ref?: SourceRef;
  /** Offset into the sentence's word list where the shared wording starts */
  runStart: number;
  /** Number of shared words */
  runLength: number;
}

export interface SearchInput {
  /** Words of the whole sentence, normalised for comparing */
  sentenceNorm: string[];
  /** Which words of the sentence to search for (start inclusive, end exclusive) */
  windowStart: number;
  windowEnd: number;
  /** The window as query words, punctuation stripped */
  phrase: string;
}

export interface SourceSearcher {
  id: "wikipedia" | "europepmc" | "web";
  /** Most lookups this source may make per check (paid APIs) */
  maxQueries?: number;
  label: string;
  search(input: SearchInput, signal: AbortSignal): Promise<PhraseHit[]>;
}

export interface SimilarityMatch {
  id: string;
  /** "exact": same wording found. "paraphrase": a source sentence with the same meaning. */
  kind: "exact" | "paraphrase";
  /** Character offsets into the text that was submitted */
  start: number;
  end: number;
  text: string;
  words: number;
  /** True when the matching words sit inside quotation marks */
  quoted: boolean;
  source: SourceInfo;
  alsoFoundIn: SourceInfo[];
  /** For paraphrase matches: the source sentence it resembles */
  sourceText?: string;
  /** For paraphrase matches: meaning similarity, 0 to 100 */
  similarity?: number;
}

export interface SourceSummary extends SourceInfo {
  matchCount: number;
  matchedWords: number;
}

export interface SearchedSource {
  id: SourceSearcher["id"];
  label: string;
  /** False when most or all lookups to this source failed */
  available: boolean;
}

export interface SimilarityReport {
  totalWords: number;
  /** Words covered by any counted match (same wording or paraphrase) */
  matchedWords: number;
  similarityPercent: number;
  exactWords: number;
  exactPercent: number;
  paraphraseWords: number;
  paraphrasePercent: number;
  /**
   * "meaning": paraphrases were compared by meaning (embeddings).
   * "wording": only near-copies with light word changes could be found.
   * "off": the paraphrase stage did not run or failed.
   */
  paraphraseCheck: "meaning" | "wording" | "off";
  sentencesTotal: number;
  sentencesChecked: number;
  /** True when a References or Bibliography section was left out */
  referencesExcluded: boolean;
  matches: SimilarityMatch[];
  sources: SourceSummary[];
  searched: SearchedSource[];
}
