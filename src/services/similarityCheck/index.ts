/**
 * Free similarity checker.
 *
 * Two stages run side by side:
 *   - Same wording: a run of words from each sentence is searched as an exact
 *     phrase. A match is only reported when a source confirmed it.
 *   - Paraphrase: the most related Wikipedia articles and paper abstracts are
 *     fetched and compared sentence by sentence, first by shared vocabulary
 *     and then by meaning (see ./paraphrase). Sources the first stage found
 *     are read in full too, so the reworded rest of a partly copied sentence
 *     can be traced to the same paper.
 * Nothing is estimated or invented. What the check does NOT cover is told to
 * the user in the response (`searched`) and on the page.
 */
import {
  fetchSourceTexts,
  findParaphrases,
  type EmbedFn,
  type FetchCandidatesFn,
  type FetchSourceTextsFn,
} from "./paraphrase";
import { getDefaultSearchers } from "./sources";
import {
  findQuotedRanges,
  findReferencesStart,
  hasEnoughContent,
  isInside,
  queryWord,
  splitSentences,
  tokenize,
} from "./text";
import type {
  PhraseHit,
  SearchedSource,
  SimilarityMatch,
  SimilarityReport,
  SourceInfo,
  SourceRef,
  SourceSearcher,
  SourceSummary,
} from "./types";

export * from "./types";

const WINDOW_WORDS = 12;
const LONG_SENTENCE_WORDS = 26;
const DEFAULT_MAX_WINDOWS = 36;
const CONCURRENCY = 6;
const REQUEST_TIMEOUT_MS = 7000;
const DEFAULT_DEADLINE_MS = 25000;
const MAX_ALSO_FOUND = 2;
/** A sentence mostly covered by same-wording matches is not also checked for paraphrase. */
const EXACT_SHARE_SKIPS_PARAPHRASE = 0.6;
const MIN_PARAPHRASE_PIECE = 3;

const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 3000;
const cache = new Map<string, { at: number; hits: PhraseHit[] }>();

function cacheGet(key: string): PhraseHit[] | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return entry.hits;
}

function cacheSet(key: string, hits: PhraseHit[]): void {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { at: Date.now(), hits });
}

export function clearSimilarityCache(): void {
  cache.clear();
}

interface WindowTask {
  sentenceIndex: number;
  /** Global token index of the sentence's first word */
  sentenceFrom: number;
  sentenceNorm: string[];
  /** Offsets relative to the sentence */
  windowStart: number;
  windowEnd: number;
  phrase: string;
}

interface RawMatch {
  from: number;
  to: number;
  source: SourceInfo;
}

export interface CheckOptions {
  searchers?: SourceSearcher[];
  maxWindows?: number;
  deadlineMs?: number;
  /** Set false to skip the paraphrase stage */
  paraphrase?: boolean;
  paraphraseDeps?: { fetch?: FetchCandidatesFn; embed?: EmbedFn; fetchSources?: FetchSourceTextsFn };
}

async function runPool<T>(items: T[], size: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const runners = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

function pickEvenly<T>(items: T[], limit: number): T[] {
  if (items.length <= limit) return items;
  const picked: T[] = [];
  for (let i = 0; i < limit; i++) {
    picked.push(items[Math.floor((i * items.length) / limit)]);
  }
  return picked;
}

export async function checkSimilarity(text: string, options: CheckOptions = {}): Promise<SimilarityReport> {
  const searchers = options.searchers ?? getDefaultSearchers();
  const maxWindows = options.maxWindows ?? DEFAULT_MAX_WINDOWS;
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;

  const allTokens = tokenize(text);
  const refStart = findReferencesStart(text);
  const tokens = refStart >= 0 ? allTokens.filter((t) => t.start < refStart) : allTokens;
  const quoted = findQuotedRanges(text);
  const sentences = splitSentences(text, tokens);

  const eligible = sentences
    .map((span, sentenceIndex) => ({ span, sentenceIndex }))
    .filter(({ span }) => span.to - span.from + 1 >= WINDOW_WORDS);

  const windows: WindowTask[] = [];
  for (const { span, sentenceIndex } of eligible) {
    const sentenceTokens = tokens.slice(span.from, span.to + 1);
    const sentenceNorm = sentenceTokens.map((t) => t.norm);
    const starts = [0];
    if (sentenceTokens.length >= LONG_SENTENCE_WORDS) starts.push(sentenceTokens.length - WINDOW_WORDS);
    for (const windowStart of starts) {
      const windowTokens = sentenceTokens.slice(windowStart, windowStart + WINDOW_WORDS);
      const words = windowTokens.map(queryWord).filter(Boolean);
      if (words.length < WINDOW_WORDS - 2 || !hasEnoughContent(words)) continue;
      windows.push({
        sentenceIndex,
        sentenceFrom: span.from,
        sentenceNorm,
        windowStart,
        windowEnd: windowStart + WINDOW_WORDS,
        phrase: words.join(" "),
      });
    }
  }
  const selected = pickEvenly(windows, maxWindows);

  const deadline = AbortSignal.timeout(deadlineMs);
  const stats = new Map<string, { attempts: number; failures: number }>();
  for (const s of searchers) stats.set(s.id, { attempts: 0, failures: 0 });
  const checkedSentences = new Set<number>();
  const raw: RawMatch[] = [];
  const sourceRefs = new Map<string, { ref: SourceRef; hits: number }>();

  const exactStage = runPool(selected, CONCURRENCY, async (task) => {
    if (deadline.aborted) return;
    let anySucceeded = false;
    await Promise.all(
      searchers.map(async (searcher) => {
        const key = `${searcher.id}|${task.sentenceNorm.join(" ")}|${task.windowStart}`;
        let hits = cacheGet(key);
        if (hits === null) {
          const stat = stats.get(searcher.id)!;
          if (searcher.maxQueries !== undefined && stat.attempts >= searcher.maxQueries) return;
          stat.attempts++;
          try {
            hits = await searcher.search(
              {
                sentenceNorm: task.sentenceNorm,
                windowStart: task.windowStart,
                windowEnd: task.windowEnd,
                phrase: task.phrase,
              },
              AbortSignal.any([deadline, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
            );
            cacheSet(key, hits);
          } catch {
            stat.failures++;
            return;
          }
        }
        anySucceeded = true;
        for (const hit of hits) {
          const from = task.sentenceFrom + hit.runStart;
          raw.push({ from, to: from + hit.runLength - 1, source: hit.source });
          if (hit.ref) {
            const entry = sourceRefs.get(hit.source.url) ?? { ref: hit.ref, hits: 0 };
            entry.hits++;
            sourceRefs.set(hit.source.url, entry);
          }
        }
      }),
    );
    if (anySucceeded) checkedSentences.add(task.sentenceIndex);
  });

  const paraphraseInput = sentences
    .map((span, index) => ({
      index,
      span,
      start: tokens[span.from].start,
      end: tokens[span.to].end,
    }))
    .filter((s) => !isInside(quoted, s.start, s.end))
    .map((s) => ({ index: s.index, text: text.slice(s.start, s.end) }));

  // Sources that share wording with the text are the likeliest origin of the reworded parts too
  const exactSourceTexts = async () => {
    await exactStage;
    const refs = [...sourceRefs.values()].sort((a, b) => b.hits - a.hits).map((e) => e.ref);
    if (refs.length === 0) return [];
    return (options.paraphraseDeps?.fetchSources ?? fetchSourceTexts)(refs, deadline);
  };

  const paraphraseStage =
    options.paraphrase === false || paraphraseInput.length === 0
      ? Promise.resolve(null)
      : findParaphrases(paraphraseInput, deadline, {
          fetch: options.paraphraseDeps?.fetch,
          embed: options.paraphraseDeps?.embed,
          extraCandidates: exactSourceTexts,
        }).catch(() => null);

  const [, paraphraseResult] = await Promise.all([exactStage, paraphraseStage]);

  // Merge overlapping exact ranges into single matches
  raw.sort((a, b) => a.from - b.from || b.to - a.to);
  const merged: Array<{ from: number; to: number; sources: SourceInfo[] }> = [];
  for (const r of raw) {
    const last = merged[merged.length - 1];
    if (last && r.from <= last.to + 1) {
      last.to = Math.max(last.to, r.to);
      if (!last.sources.some((s) => s.url === r.source.url)) last.sources.push(r.source);
    } else {
      merged.push({ from: r.from, to: r.to, sources: [r.source] });
    }
  }

  const exactCovered = new Set<number>();
  const exactMatches: SimilarityMatch[] = merged.map((m) => {
    const start = tokens[m.from].start;
    const end = tokens[m.to].end;
    const isQuoted = isInside(quoted, start, end);
    if (!isQuoted) for (let t = m.from; t <= m.to; t++) exactCovered.add(t);
    return {
      id: "",
      kind: "exact",
      start,
      end,
      text: text.slice(start, end),
      words: m.to - m.from + 1,
      quoted: isQuoted,
      source: m.sources[0],
      alsoFoundIn: m.sources.slice(1, 1 + MAX_ALSO_FOUND),
    };
  });

  // A paraphrase covers the parts of its sentence that same-wording matches did not already cover
  const exactAny = new Set<number>();
  for (const m of merged) for (let t = m.from; t <= m.to; t++) exactAny.add(t);
  const paraphraseCovered = new Set<number>();
  const paraphraseMatches: SimilarityMatch[] = [];
  for (const hit of paraphraseResult?.hits ?? []) {
    const span = sentences[hit.index];
    const length = span.to - span.from + 1;
    let exactInSentence = 0;
    for (let t = span.from; t <= span.to; t++) if (exactAny.has(t)) exactInSentence++;
    if (exactInSentence / length >= EXACT_SHARE_SKIPS_PARAPHRASE) continue;

    const pieces: Array<{ from: number; to: number }> = [];
    let pieceStart = -1;
    for (let t = span.from; t <= span.to + 1; t++) {
      const free = t <= span.to && !exactAny.has(t);
      if (free && pieceStart < 0) pieceStart = t;
      if (!free && pieceStart >= 0) {
        if (t - pieceStart >= MIN_PARAPHRASE_PIECE) pieces.push({ from: pieceStart, to: t - 1 });
        pieceStart = -1;
      }
    }
    for (const piece of pieces) {
      for (let t = piece.from; t <= piece.to; t++) paraphraseCovered.add(t);
      const start = tokens[piece.from].start;
      const end = tokens[piece.to].end;
      paraphraseMatches.push({
        id: "",
        kind: "paraphrase",
        start,
        end,
        text: text.slice(start, end),
        words: piece.to - piece.from + 1,
        quoted: false,
        source: hit.source,
        alsoFoundIn: [],
        sourceText: hit.sourceText,
        similarity: Math.round((hit.cosine ?? hit.lexical) * 100),
      });
    }
  }

  const matches = [...exactMatches, ...paraphraseMatches]
    .sort((a, b) => a.start - b.start)
    .map((m, i) => ({ ...m, id: `m${i + 1}` }));

  const bySource = new Map<string, SourceSummary>();
  for (const m of matches) {
    if (m.quoted) continue;
    for (const s of [m.source, ...m.alsoFoundIn]) {
      const entry = bySource.get(s.url) ?? { ...s, matchCount: 0, matchedWords: 0 };
      entry.matchCount += 1;
      entry.matchedWords += m.words;
      bySource.set(s.url, entry);
    }
  }

  const totalWords = tokens.length;
  const percent = (n: number) => {
    if (totalWords === 0 || n === 0) return 0;
    return Math.max(1, Math.round((n / totalWords) * 100));
  };
  const matchedWords = new Set([...exactCovered, ...paraphraseCovered]).size;

  const searched: SearchedSource[] = searchers.map((s) => {
    const stat = stats.get(s.id)!;
    return {
      id: s.id,
      label: s.label,
      available: !(stat.attempts > 0 && stat.failures / stat.attempts > 0.5),
    };
  });

  return {
    totalWords,
    matchedWords,
    similarityPercent: percent(matchedWords),
    exactWords: exactCovered.size,
    exactPercent: percent(exactCovered.size),
    paraphraseWords: paraphraseCovered.size,
    paraphrasePercent: percent(paraphraseCovered.size),
    paraphraseCheck: paraphraseResult === null ? "off" : paraphraseResult.usedEmbeddings === false ? "wording" : "meaning",
    sentencesTotal: eligible.length,
    sentencesChecked: checkedSentences.size,
    referencesExcluded: refStart >= 0,
    matches,
    sources: [...bySource.values()].sort((a, b) => b.matchedWords - a.matchedWords),
    searched,
  };
}
