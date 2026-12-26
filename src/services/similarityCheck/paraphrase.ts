/**
 * Paraphrase stage of the similarity checker.
 *
 * Exact phrase search cannot find reworded text, so this stage works the
 * other way round:
 *   1. Build a short keyword query per sentence (names and rare terms first)
 *      and find the most related Wikipedia articles and Europe PMC abstracts.
 *      Sources the exact stage already found are added too, so a sentence that
 *      copies only part of a paper can be compared with the whole paper.
 *   2. Split those texts into sentences and shortlist, for each sentence of
 *      the document, the source sentences that share the most rare words.
 *   3. Compare the shortlist by meaning with sentence embeddings.
 * A pair only counts when both the shared vocabulary and the meaning are
 * close, which keeps "same topic, different statement" from matching.
 */
import { SecretsService } from "../secrets-service";
import { normalizeWord, stripHtml } from "./text";
import type { SourceInfo, SourceRef } from "./types";

const USER_AGENT = "ColabWize-SimilarityChecker/1.0 (https://colabwize.com)";
const MAX_QUERIES = 8;
const QUERY_WORDS = 4;
const WIKI_PAGES_PER_QUERY = 3;
const MAX_WIKI_PAGES = 6;
const MAX_ABSTRACTS = 8;
const MAX_ARTICLE_CHARS = 40000;
const MAX_FULLTEXT_CHARS = 60000;
const FULLTEXT_TIMEOUT_MS = 6000;
const SOURCE_CACHE_TTL_MS = 60 * 60 * 1000;
const SOURCE_CACHE_MAX = 200;
const SHORTLIST = 5;
const MIN_SENTENCE_WORDS = 8;
const MAX_SENTENCES = 60;

/**
 * Calibrated on text-embedding-3-small. Reworded Wikipedia sentences scored
 * 0.70 to 0.89; same-topic sentences making a different point stayed under
 * 0.6. A pair counts when the meaning is clearly close, or when it is fairly
 * close and the two sentences also share most of their rare words.
 */
export const MIN_LEXICAL = 0.2;
export const MIN_COSINE = 0.72;
export const MIN_COSINE_WITH_OVERLAP = 0.66;
export const OVERLAP_FOR_LOWER_COSINE = 0.5;
const MIN_CANDIDATE_WORDS = 4;
/** Without embeddings only near-copies with light word changes are reported. */
export const LEXICAL_ONLY_MIN = 0.6;

const STOPWORDS = new Set(
  (
    "a about above after again against all also although am among an and any are as at be because been before being below " +
    "between both but by can could did do does doing down during each either few for from further had has have having he " +
    "her here hers herself him himself his how however i if in into is it its itself just later like may me might more most " +
    "much must my myself no nor not now of off often on once only or other our ours ourselves out over own same shall she " +
    "should so some such than that the their theirs them themselves then there these they this those through thus to too " +
    "under until up upon us usually very was we were what when where whether which while who whom whose why will with " +
    "within without would yet you your yours yourself yourselves typically generally usually majority many several various"
  ).split(" "),
);

/** Common words that make poor search terms even though they are long. */
const GENERIC = new Set(
  (
    "important significant significantly understanding contributions contribution revolutionary accomplished approach " +
    "associated association development developing developed various numerous different particular including include " +
    "includes example examples process processes system systems research study studies result results known best " +
    "central figure first decades modern number large small major crucial role complex consisting necessary living " +
    "create created made make making played play plays well thus therefore also later early nature things another"
  ).split(" "),
);

/** Light suffix stripping so "utilized" and "utilize", "sugars" and "sugar" compare equal. */
export function stem(word: string): string {
  let w = word;
  if (w.length <= 4) return w;
  const rules: Array<[string, string]> = [
    ["ational", "ate"], ["ization", "ize"], ["ations", "ate"], ["ation", "ate"], ["ities", "ity"],
    ["ments", "ment"], ["ness", ""], ["ingly", ""], ["edly", ""], ["ing", ""], ["ies", "y"],
    ["ied", "y"], ["es", ""], ["ed", ""], ["ly", ""],
  ];
  for (const [suffix, replacement] of rules) {
    if (w.endsWith(suffix) && w.length - suffix.length >= 3) {
      w = w.slice(0, -suffix.length) + replacement;
      break;
    }
  }
  if (w === word && w.endsWith("s") && !w.endsWith("ss") && w.length > 4) w = w.slice(0, -1);
  if (w.length > 4 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

export function contentStems(text: string): string[] {
  return text
    .split(/[\s\-–—]+/)
    .map(normalizeWord)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w))
    .map(stem);
}

/** Remove parenthetical asides, footnote marks and pronunciation guides that break comparisons. */
export function cleanSourceText(text: string): string {
  return text
    .replace(/\s*\[[^\]]{0,40}\]/g, "")
    .replace(/\s*\([^()]{0,120}\)/g, "")
    .replace(/\s+([,.;:])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export interface DocSentence {
  /** Index into the caller's sentence list */
  index: number;
  text: string;
}

export interface CandidateSentence {
  /** Cleaned text used for comparing */
  text: string;
  /** The sentence as the source wrote it, shown to the user */
  display: string;
  source: SourceInfo;
}

export interface ParaphraseHit {
  index: number;
  source: SourceInfo;
  sourceText: string;
  /** Meaning similarity 0..1, or null when embeddings were unavailable */
  cosine: number | null;
  lexical: number;
}

export type EmbedFn = (texts: string[], signal: AbortSignal) => Promise<number[][] | null>;
export type FetchCandidatesFn = (queries: string[], signal: AbortSignal) => Promise<CandidateSentence[]>;
export type FetchSourceTextsFn = (refs: SourceRef[], signal: AbortSignal) => Promise<CandidateSentence[]>;

/* --------------------------------- queries -------------------------------- */

/**
 * One short query per sentence: names first (capitalised words that are not
 * just starting the sentence), then long, rare-looking words. Generic words
 * like "important" or "development" are pushed down, so the search lands on
 * the main article rather than loosely related ones.
 */
export function buildQueries(sentences: string[]): string[] {
  const docCounts = new Map<string, number>();
  for (const s of sentences) {
    for (const raw of s.split(/[\s\-–—/]+/)) {
      const w = normalizeWord(raw);
      if (w) docCounts.set(w, (docCounts.get(w) ?? 0) + 1);
    }
  }

  const picked =
    sentences.length <= MAX_QUERIES
      ? sentences
      : Array.from({ length: MAX_QUERIES }, (_, i) => sentences[Math.floor((i * sentences.length) / MAX_QUERIES)]);

  const queries: string[] = [];
  for (const sentence of picked) {
    const raws = sentence.split(/[\s\-–—/]+/).map((r) => r.replace(/[^A-Za-z0-9\u00C0-\u024F']/g, ""));
    const scores = new Map<string, { word: string; score: number; pos: number }>();
    raws.forEach((raw, i) => {
      const word = normalizeWord(raw);
      if (word.length < 3 || STOPWORDS.has(word) || /^\d+$/.test(word)) return;
      const capitalised = /^[A-Z]/.test(raw);
      const nextCapitalised = /^[A-Z]/.test(raws[i + 1] ?? "");
      const isName = capitalised && (i > 0 || nextCapitalised);
      let score = 1 + Math.log(word.length);
      if (isName) score *= 2.5;
      if (GENERIC.has(word)) score *= 0.3;
      score += 0.5 * ((docCounts.get(word) ?? 1) - 1);
      const key = stem(word);
      const existing = scores.get(key);
      if (!existing || existing.score < score) scores.set(key, { word: raw, score, pos: existing?.pos ?? i });
    });
    const top = [...scores.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, QUERY_WORDS)
      .sort((a, b) => a.pos - b.pos)
      .map((e) => e.word);
    if (top.length >= 3) {
      const q = top.join(" ");
      if (!queries.includes(q)) queries.push(q);
    }
  }
  return queries;
}

/* ------------------------------- retrieval -------------------------------- */

async function getJson(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { signal, headers: { "User-Agent": USER_AGENT, Accept: "application/json" } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

export function splitSourceSentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/)
    .map((s) => s.trim())
    .filter((s) => {
      const n = s.split(" ").length;
      return n >= 6 && n <= 90;
    });
}

function toCandidates(text: string, source: SourceInfo): CandidateSentence[] {
  return splitSourceSentences(text)
    .map((display) => ({ display, text: cleanSourceText(display), source }))
    .filter((c) => c.text.split(" ").length >= 6);
}

function wikipediaSource(title: string): SourceInfo {
  return {
    title,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`,
    type: "encyclopedia",
    site: "Wikipedia",
  };
}

async function wikipediaArticle(title: string, signal: AbortSignal): Promise<CandidateSentence[]> {
  const params = new URLSearchParams({
    action: "query", prop: "extracts", explaintext: "1", redirects: "1",
    titles: title, format: "json", formatversion: "2",
  });
  try {
    const data = (await getJson(`https://en.wikipedia.org/w/api.php?${params}`, signal)) as {
      query?: { pages?: Array<{ title: string; extract?: string }> };
    };
    const page = data.query?.pages?.[0];
    if (!page?.extract) return [];
    return toCandidates(page.extract.slice(0, MAX_ARTICLE_CHARS), wikipediaSource(page.title));
  } catch {
    return [];
  }
}

async function wikipediaCandidates(queries: string[], signal: AbortSignal): Promise<CandidateSentence[]> {
  // Titles named in the text, returned by several queries, or ranked first are the most relevant
  const queryStems = new Set(queries.flatMap((q) => q.split(/\s+/).map((w) => stem(normalizeWord(w)))));
  const namedInText = (title: string) => {
    const words = title.replace(/\s*\(.*?\)/g, "").split(/[\s\-–]+/).map((w) => stem(normalizeWord(w))).filter(Boolean);
    return words.length > 0 && words.every((w) => queryStems.has(w) || STOPWORDS.has(w));
  };
  const scores = new Map<string, number>();
  await Promise.all(
    queries.map(async (q) => {
      const params = new URLSearchParams({
        action: "query", list: "search", srsearch: q, srnamespace: "0",
        srlimit: String(WIKI_PAGES_PER_QUERY), srprop: "", format: "json", formatversion: "2",
      });
      try {
        const data = (await getJson(`https://en.wikipedia.org/w/api.php?${params}`, signal)) as {
          query?: { search?: Array<{ title: string }> };
        };
        (data.query?.search ?? []).forEach((r, rank) => {
          if (/\(disambiguation\)$/i.test(r.title)) return;
          const bonus = scores.has(r.title) ? 0 : namedInText(r.title) ? 2 * WIKI_PAGES_PER_QUERY : 0;
          scores.set(r.title, (scores.get(r.title) ?? 0) + (WIKI_PAGES_PER_QUERY - rank) + bonus);
        });
      } catch {
        // one failed query should not sink the others
      }
    }),
  );
  const titles = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_WIKI_PAGES).map(([t]) => t);
  const pages = await Promise.all(titles.map((t) => wikipediaArticle(t, signal)));
  return pages.flat();
}

interface EuropePmcRecord {
  id: string;
  source: string;
  pmcid?: string;
  title?: string;
  doi?: string;
  pubYear?: string;
  abstractText?: string;
  journalInfo?: { journal?: { title?: string } };
}

function europePmcSource(r: EuropePmcRecord): SourceInfo {
  const journal = r.journalInfo?.journal?.title;
  return {
    title: (r.title ?? "Untitled article").replace(/\.$/, ""),
    url: r.doi ? `https://doi.org/${r.doi}` : `https://europepmc.org/article/${r.source}/${r.id}`,
    type: "research",
    site: journal ? `${journal}${r.pubYear ? `, ${r.pubYear}` : ""}` : "Europe PMC",
  };
}

async function europePmcCandidates(queries: string[], signal: AbortSignal): Promise<CandidateSentence[]> {
  const seen = new Set<string>();
  const out: CandidateSentence[] = [];
  await Promise.all(
    queries.map(async (q) => {
      const params = new URLSearchParams({ query: q, format: "json", resultType: "core", pageSize: "2", synonym: "false" });
      try {
        const data = (await getJson(`https://www.ebi.ac.uk/europepmc/webservices/rest/search?${params}`, signal)) as {
          resultList?: { result?: EuropePmcRecord[] };
        };
        for (const r of data.resultList?.result ?? []) {
          if (!r.abstractText || seen.has(r.id) || seen.size >= MAX_ABSTRACTS) continue;
          seen.add(r.id);
          out.push(...toCandidates(stripHtml(r.abstractText), europePmcSource(r)));
        }
      } catch {
        // ignore and keep the rest
      }
    }),
  );
  return out;
}

export const fetchCandidates: FetchCandidatesFn = async (queries, signal) => {
  const [wiki, pmc] = await Promise.all([wikipediaCandidates(queries, signal), europePmcCandidates(queries, signal)]);
  return [...wiki, ...pmc];
};

const sourceTextCache = new Map<string, { at: number; sentences: CandidateSentence[] }>();

/** Full text (open access) or abstract for papers and articles the exact stage found. */
export const fetchSourceTexts: FetchSourceTextsFn = async (refs, signal) => {
  const parts = await Promise.all(
    refs.slice(0, 4).map(async (ref): Promise<CandidateSentence[]> => {
      const key = ref.kind === "wikipedia" ? `w|${ref.title}` : `e|${ref.source}|${ref.id}`;
      const cached = sourceTextCache.get(key);
      if (cached && Date.now() - cached.at < SOURCE_CACHE_TTL_MS) return cached.sentences;
      const sentences = await fetchSourceText(ref, signal);
      if (sentences.length > 0) {
        if (sourceTextCache.size >= SOURCE_CACHE_MAX) {
          const oldest = sourceTextCache.keys().next().value;
          if (oldest !== undefined) sourceTextCache.delete(oldest);
        }
        sourceTextCache.set(key, { at: Date.now(), sentences });
      }
      return sentences;
    }),
  );
  return parts.flat();
};

async function fetchSourceText(ref: SourceRef, signal: AbortSignal): Promise<CandidateSentence[]> {
  if (ref.kind === "wikipedia") return wikipediaArticle(ref.title, signal);
  let record: EuropePmcRecord | undefined;
  try {
    const params = new URLSearchParams({
      query: `EXT_ID:${ref.id} AND SRC:${ref.source}`,
      format: "json",
      resultType: "core",
      pageSize: "1",
    });
    const data = (await getJson(`https://www.ebi.ac.uk/europepmc/webservices/rest/search?${params}`, signal)) as {
      resultList?: { result?: EuropePmcRecord[] };
    };
    record = data.resultList?.result?.[0];
  } catch {
    return [];
  }
  if (!record) return [];
  const source = europePmcSource(record);
  const abstract = record.abstractText ? toCandidates(stripHtml(record.abstractText), source) : [];
  if (!record.pmcid) return abstract;

  // The full text endpoint can take 15 seconds or more, so it gets a short budget
  try {
    const response = await fetch(`https://www.ebi.ac.uk/europepmc/webservices/rest/${record.pmcid}/fullTextXML`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(FULLTEXT_TIMEOUT_MS)]),
      headers: { "User-Agent": USER_AGENT },
    });
    if (!response.ok) return abstract;
    const xml = await response.text();
    const body = xml
      .replace(/<ref-list[\s\S]*?<\/ref-list>/g, " ")
      .replace(/<(table-wrap|fig|xref)[\s\S]*?<\/\1>/g, " ")
      .replace(/<\/(p|title|sec)>/g, ". ")
      .replace(/<[^>]+>/g, " ");
    const full = toCandidates(stripHtml(body).slice(0, MAX_FULLTEXT_CHARS), source);
    return full.length > 0 ? full : abstract;
  } catch {
    return abstract;
  }
}

/* -------------------------------- embeddings ------------------------------- */

export const openAiEmbed: EmbedFn = async (texts, signal) => {
  const apiKey = await SecretsService.getOpenAiApiKey();
  if (!apiKey || texts.length === 0) return null;
  const response = await fetch("https://api.openai.com/v1/embeddings", {
    method: "POST",
    signal,
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "text-embedding-3-small", input: texts }),
  });
  if (!response.ok) return null;
  const body = (await response.json()) as { data?: Array<{ index: number; embedding: number[] }> };
  if (!body.data || body.data.length !== texts.length) return null;
  return [...body.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
};

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/* --------------------------------- matching -------------------------------- */

/** IDF-weighted overlap of content words, normalised so short fragments do not score high by default. */
export function lexicalScore(a: Set<string>, b: Set<string>, idf: Map<string, number>): number {
  let shared = 0;
  let wa = 0;
  let wb = 0;
  for (const s of a) {
    const w = idf.get(s) ?? 1;
    wa += w;
    if (b.has(s)) shared += w;
  }
  for (const s of b) wb += idf.get(s) ?? 1;
  const denom = Math.sqrt(wa * wb);
  return denom === 0 ? 0 : shared / denom;
}

export function qualifies(cos: number | null, lexical: number): boolean {
  if (cos === null) return lexical >= LEXICAL_ONLY_MIN;
  return cos >= MIN_COSINE || (cos >= MIN_COSINE_WITH_OVERLAP && lexical >= OVERLAP_FOR_LOWER_COSINE);
}

export interface FindOptions {
  fetch?: FetchCandidatesFn;
  embed?: EmbedFn;
  /** More candidates that only become known later (e.g. sources the exact stage found) */
  extraCandidates?: () => Promise<CandidateSentence[]>;
}

export async function findParaphrases(
  sentences: DocSentence[],
  signal: AbortSignal,
  deps: FindOptions = {},
): Promise<{ hits: ParaphraseHit[]; usedEmbeddings: boolean | null }> {
  const getCandidates = deps.fetch ?? fetchCandidates;
  const embed = deps.embed ?? openAiEmbed;

  const eligible = sentences.filter((s) => s.text.split(/\s+/).length >= MIN_SENTENCE_WORDS);
  const docSentences =
    eligible.length <= MAX_SENTENCES
      ? eligible
      : Array.from({ length: MAX_SENTENCES }, (_, i) => eligible[Math.floor((i * eligible.length) / MAX_SENTENCES)]);
  if (docSentences.length === 0) return { hits: [], usedEmbeddings: null };

  const queries = buildQueries(docSentences.map((s) => s.text));
  const [found, extra] = await Promise.all([
    queries.length > 0 ? getCandidates(queries, signal) : Promise.resolve([]),
    deps.extraCandidates ? deps.extraCandidates().catch(() => []) : Promise.resolve([]),
  ]);
  const seenText = new Set<string>();
  const candidates = [...extra, ...found].filter((c) => {
    const key = `${c.source.url}|${c.text}`;
    if (seenText.has(key)) return false;
    seenText.add(key);
    return true;
  });
  if (candidates.length === 0) return { hits: [], usedEmbeddings: null };

  const docSets = docSentences.map((s) => new Set(contentStems(s.text)));
  const candSets = candidates.map((c) => new Set(contentStems(c.text)));
  const df = new Map<string, number>();
  for (const set of [...docSets, ...candSets]) for (const s of set) df.set(s, (df.get(s) ?? 0) + 1);
  const total = docSets.length + candSets.length;
  const idf = new Map<string, number>();
  for (const [s, n] of df) idf.set(s, Math.log(1 + total / n));

  const shortlists = docSets.map((set) =>
    candSets
      .map((cs, ci) => ({ ci, lexical: cs.size >= MIN_CANDIDATE_WORDS ? lexicalScore(set, cs, idf) : 0 }))
      .filter((x) => x.lexical >= MIN_LEXICAL)
      .sort((a, b) => b.lexical - a.lexical)
      .slice(0, SHORTLIST),
  );

  const neededCandidates = [...new Set(shortlists.flat().map((x) => x.ci))];
  if (neededCandidates.length === 0) return { hits: [], usedEmbeddings: null };

  let vectors: number[][] | null = null;
  try {
    vectors = await embed([...docSentences.map((s) => s.text), ...neededCandidates.map((ci) => candidates[ci].text)], signal);
  } catch {
    vectors = null;
  }
  const candVector = new Map<number, number[]>();
  if (vectors) neededCandidates.forEach((ci, k) => candVector.set(ci, vectors![docSentences.length + k]));

  const hits: ParaphraseHit[] = [];
  shortlists.forEach((list, di) => {
    let best: ParaphraseHit | null = null;
    for (const { ci, lexical } of list) {
      const cos = vectors ? cosine(vectors[di], candVector.get(ci)!) : null;
      if (!qualifies(cos, lexical)) continue;
      const rank = cos ?? lexical;
      if (!best || rank > (best.cosine ?? best.lexical)) {
        best = { index: docSentences[di].index, source: candidates[ci].source, sourceText: candidates[ci].display, cosine: cos, lexical };
      }
    }
    if (best) hits.push(best);
  });

  return { hits, usedEmbeddings: vectors !== null };
}
