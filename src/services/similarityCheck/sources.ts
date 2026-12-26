/**
 * Real search backends for the free similarity checker. Both are public APIs
 * that need no key:
 *   - Wikipedia (encyclopedia articles)
 *   - Europe PMC (full text of open access biomedical and life science papers)
 */
import { longestCommonRun, normalizeWord, stripHtml } from "./text";
import type { PhraseHit, SearchInput, SourceSearcher } from "./types";

const USER_AGENT = "ColabWize-SimilarityChecker/1.0 (https://colabwize.com)";

/** If a phrase shows up in more articles than this it is common wording, not a copy. */
const WIKIPEDIA_COMMON_LIMIT = 8;
const EUROPEPMC_COMMON_LIMIT = 15;
/** Shared words needed before a Wikipedia snippet counts as the same wording. */
const MIN_SHARED_WORDS = 8;

async function getJson(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    signal,
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

interface WikipediaResponse {
  query?: {
    searchinfo?: { totalhits?: number };
    search?: Array<{ title: string; snippet: string }>;
  };
}

export const wikipediaSearcher: SourceSearcher = {
  id: "wikipedia",
  label: "Wikipedia",
  async search(input: SearchInput, signal: AbortSignal): Promise<PhraseHit[]> {
    const params = new URLSearchParams({
      action: "query",
      list: "search",
      srsearch: `"${input.phrase}"`,
      srnamespace: "0",
      srlimit: "3",
      srprop: "snippet",
      format: "json",
      formatversion: "2",
    });
    const data = (await getJson(
      `https://en.wikipedia.org/w/api.php?${params.toString()}`,
      signal
    )) as WikipediaResponse;

    const total = data.query?.searchinfo?.totalhits ?? 0;
    if (total === 0 || total > WIKIPEDIA_COMMON_LIMIT) return [];

    const hits: PhraseHit[] = [];
    for (const result of data.query?.search ?? []) {
      const snippetWords = stripHtml(result.snippet)
        .split(/\s+/)
        .map(normalizeWord)
        .filter(Boolean);
      const run = longestCommonRun(input.sentenceNorm, snippetWords);
      if (run.length < MIN_SHARED_WORDS) continue;
      hits.push({
        source: {
          title: result.title,
          url: `https://en.wikipedia.org/wiki/${encodeURIComponent(result.title.replace(/ /g, "_"))}`,
          type: "encyclopedia",
          site: "Wikipedia",
        },
        ref: { kind: "wikipedia", title: result.title },
        runStart: run.aStart,
        runLength: run.length,
      });
    }
    return hits;
  },
};

interface EuropePmcResponse {
  hitCount?: number;
  resultList?: {
    result?: Array<{
      id: string;
      source: string;
      title?: string;
      doi?: string;
      pubYear?: string;
      journalTitle?: string;
    }>;
  };
}

export const europePmcSearcher: SourceSearcher = {
  id: "europepmc",
  label: "Europe PMC open access papers",
  async search(input: SearchInput, signal: AbortSignal): Promise<PhraseHit[]> {
    const params = new URLSearchParams({
      query: `"${input.phrase}"`,
      format: "json",
      resultType: "lite",
      pageSize: "3",
      synonym: "false",
    });
    const data = (await getJson(
      `https://www.ebi.ac.uk/europepmc/webservices/rest/search?${params.toString()}`,
      signal
    )) as EuropePmcResponse;

    const total = data.hitCount ?? 0;
    if (total === 0 || total > EUROPEPMC_COMMON_LIMIT) return [];

    const runLength = input.windowEnd - input.windowStart;
    return (data.resultList?.result ?? []).slice(0, 2).map((r) => ({
      source: {
        title: (r.title ?? "Untitled article").replace(/\.$/, ""),
        url: r.doi ? `https://doi.org/${r.doi}` : `https://europepmc.org/article/${r.source}/${r.id}`,
        type: "research" as const,
        site: r.journalTitle ? `${r.journalTitle}${r.pubYear ? `, ${r.pubYear}` : ""}` : "Europe PMC",
      },
      ref: { kind: "europepmc" as const, id: r.id, source: r.source },
      runStart: input.windowStart,
      runLength,
    }));
  },
};

interface BraveResponse {
  web?: { results?: Array<{ title: string; url: string; description?: string; extra_snippets?: string[] }> };
}

/** Wider web through the Brave Search API. Only used when BRAVE_SEARCH_API_KEY is set. */
export function braveSearcher(apiKey: string): SourceSearcher {
  return {
    id: "web",
    label: "the public web (Brave Search)",
    maxQueries: 12,
    async search(input: SearchInput, signal: AbortSignal): Promise<PhraseHit[]> {
      const params = new URLSearchParams({ q: `"${input.phrase}"`, count: "5", extra_snippets: "true" });
      const response = await fetch(`https://api.search.brave.com/res/v1/web/search?${params.toString()}`, {
        signal,
        headers: { Accept: "application/json", "X-Subscription-Token": apiKey },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = (await response.json()) as BraveResponse;

      const hits: PhraseHit[] = [];
      for (const result of data.web?.results ?? []) {
        const snippet = [result.description ?? "", ...(result.extra_snippets ?? [])].join(" ");
        const words = stripHtml(snippet).split(/\s+/).map(normalizeWord).filter(Boolean);
        const run = longestCommonRun(input.sentenceNorm, words);
        if (run.length < MIN_SHARED_WORDS) continue;
        let site = "Web page";
        try {
          site = new URL(result.url).hostname.replace(/^www\./, "");
        } catch {
          // keep the generic label
        }
        hits.push({
          source: { title: stripHtml(result.title), url: result.url, type: "web", site },
          runStart: run.aStart,
          runLength: run.length,
        });
        if (hits.length >= 2) break;
      }
      return hits;
    },
  };
}

export function getDefaultSearchers(): SourceSearcher[] {
  const searchers: SourceSearcher[] = [wikipediaSearcher, europePmcSearcher];
  const braveKey = process.env.BRAVE_SEARCH_API_KEY;
  if (braveKey) searchers.push(braveSearcher(braveKey));
  return searchers;
}
