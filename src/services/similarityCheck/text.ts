/**
 * Text helpers for the free similarity checker: tokenising, sentence
 * splitting, quote detection and reference-list trimming.
 */

export interface WordToken {
  /** The word exactly as written */
  text: string;
  /** Lowercased letters and digits only, used for comparing */
  norm: string;
  start: number;
  end: number;
}

export interface SentenceSpan {
  /** Index of the first token (inclusive) */
  from: number;
  /** Index of the last token (inclusive) */
  to: number;
}

const ABBREVIATIONS = new Set([
  "e.g.", "i.e.", "et", "al.", "fig.", "figs.", "vs.", "dr.", "mr.", "mrs.", "ms.", "prof.",
  "no.", "eq.", "approx.", "etc.", "cf.", "inc.", "ltd.", "st.", "vol.", "pp.", "p.", "ed.",
]);

const STOPWORDS = new Set([
  "the", "and", "that", "this", "with", "from", "have", "were", "which", "their", "there",
  "been", "would", "could", "should", "about", "into", "than", "then", "them", "these",
  "those", "when", "where", "while", "what", "also", "such", "other", "more", "most",
]);

export function normalizeWord(word: string): string {
  return word
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

export function tokenize(text: string): WordToken[] {
  const tokens: WordToken[] = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const norm = normalizeWord(m[0]);
    if (!norm) continue;
    tokens.push({ text: m[0], norm, start: m.index, end: m.index + m[0].length });
  }
  return tokens;
}

/** Split tokens into sentences. Paragraph breaks always end a sentence. */
export function splitSentences(text: string, tokens: WordToken[]): SentenceSpan[] {
  const spans: SentenceSpan[] = [];
  let from = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const next = tokens[i + 1];
    if (!next) {
      spans.push({ from, to: i });
      break;
    }
    const gap = text.slice(tok.end, next.start);
    const paragraphBreak = /\n\s*\n/.test(gap);
    const endsSentence = /[.!?]["”’')\]]*$/.test(tok.text);
    const abbreviation = ABBREVIATIONS.has(tok.text.toLowerCase().replace(/^[("“']+/, ""));
    const startsNew = /^["“'(\[]?[A-Z0-9]/.test(next.text);
    if (paragraphBreak || (endsSentence && !abbreviation && startsNew)) {
      spans.push({ from, to: i });
      from = i + 1;
    }
  }
  return spans;
}

/** Character ranges that sit inside quotation marks. */
export function findQuotedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const re = /[“"]([^”"]{12,}?)[”"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}

export function isInside(ranges: Array<[number, number]>, start: number, end: number): boolean {
  return ranges.some(([a, b]) => start >= a && end <= b);
}

/**
 * If the text has a References / Bibliography heading on its own line near
 * the end, return the index where that section starts. Otherwise -1.
 */
export function findReferencesStart(text: string): number {
  const re = /^[ \t]*(references|reference list|bibliography|works cited)[ \t]*:?[ \t]*$/gim;
  let last = -1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > text.length * 0.3) last = m.index;
  }
  return last;
}

/** True if a window has enough distinctive words to be worth searching. */
export function hasEnoughContent(words: string[]): boolean {
  const content = words.filter((w) => w.length >= 5 && !STOPWORDS.has(w.toLowerCase()));
  return content.length >= 4;
}

/** The query form of a token: keeps letters, digits, apostrophes and hyphens. */
export function queryWord(token: WordToken): string {
  return token.text.replace(/[^A-Za-z0-9\u00C0-\u024F'’-]/g, "").replace(/^[-'’]+|[-'’]+$/g, "");
}

/** Longest run of identical words shared by two word lists. */
export function longestCommonRun(
  a: string[],
  b: string[]
): { aStart: number; length: number } {
  let best = 0;
  let bestEnd = 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) {
          best = cur[j];
          bestEnd = i;
        }
      }
    }
    prev = cur;
  }
  return { aStart: bestEnd - best, length: best };
}

const ENTITIES: Record<string, string> = {
  "&quot;": '"',
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&#039;": "'",
  "&#39;": "'",
  "&nbsp;": " ",
};

export function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&(quot|amp|lt|gt|nbsp|#0?39);/g, (e) => ENTITIES[e] ?? e);
}
