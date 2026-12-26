/**
 * Free citation lookup: turns a DOI / ISBN / URL / patent number / title into
 * CSL-JSON metadata from real public sources. Nothing is ever fabricated —
 * when a source can't be resolved a LookupError is thrown.
 */
import { lookupIsbn, searchBooks } from "./books";
import { lookupDoi, searchCrossref } from "./crossref";
import { detectQuery } from "./detect";
import { lookupPatent } from "./patents";
import { isYouTubeUrl, lookupUrl, lookupYouTube } from "./webpage";
import { LookupError, type CslItemData, type LookupResult, type SourceHint } from "./types";

export * from "./types";
export { detectQuery } from "./detect";

const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 500;
const cache = new Map<string, { at: number; result: LookupResult }>();

function cacheGet(key: string): LookupResult | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  return hit.result;
}

function cacheSet(key: string, result: LookupResult): void {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { at: Date.now(), result });
}

function freshId(item: CslItemData, prefix: string): CslItemData {
  return { ...item, id: `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}` };
}

async function resolve(query: string, hint: SourceHint): Promise<LookupResult> {
  const detected = detectQuery(query);

  switch (detected.kind) {
    case "doi": {
      const item = await lookupDoi(detected.value);
      return { kind: "doi", items: [item], source: "Crossref / DataCite", warnings: [] };
    }
    case "isbn": {
      const { item, source } = await lookupIsbn(detected.value);
      return { kind: "isbn", items: [item], source, warnings: [] };
    }
    case "patent": {
      const item = await lookupPatent(detected.value);
      return { kind: "patent", items: [item], source: "Google Patents", warnings: [] };
    }
    case "url": {
      const page = isYouTubeUrl(detected.value)
        ? await lookupYouTube(detected.value)
        : await lookupUrl(detected.value);
      // Scholarly publisher pages advertise a DOI — prefer the registry record.
      if (page.doi) {
        try {
          const item = await lookupDoi(page.doi);
          return { kind: "url", items: [item], source: "Crossref / DataCite (via page DOI)", warnings: [] };
        } catch {
          // fall back to scraped page metadata
        }
      }
      return { kind: "url", items: [page.item], source: "Web page metadata", warnings: page.warnings };
    }
    case "text": {
      if (detected.value.length < 3) {
        throw new LookupError("Type a DOI, ISBN, URL, patent number or a few words of the title.", 400);
      }
      if (hint === "patent") {
        throw new LookupError("Patents can be looked up by number (e.g. US11894512B2) or a Google Patents link.", 400);
      }
      if (hint === "web") {
        throw new LookupError("Paste the full web address (URL) of the page you want to cite.", 400);
      }
      if (hint === "book") {
        const items = await searchBooks(detected.value);
        if (!items.length) throw new LookupError("No books matched that search. Try the ISBN or different keywords.");
        return {
          kind: "text",
          items,
          source: "Open Library",
          warnings: ["Book search shows the first publication year. Check the edition you used, or look it up by ISBN."],
        };
      }
      const items = await searchCrossref(detected.value);
      if (!items.length) throw new LookupError("No articles matched that search. Try a DOI or more of the title.");
      return { kind: "text", items, source: "Crossref", warnings: [] };
    }
  }
}

export async function lookupCitation(query: string, hint: SourceHint = "auto"): Promise<LookupResult> {
  const key = `${hint}::${query.trim().toLowerCase()}`;
  const cached = cacheGet(key);
  if (cached) {
    // Re-issue ids so repeated lookups of the same source don't collide client-side.
    return { ...cached, items: cached.items.map((item) => freshId(item, item.type.slice(0, 4))) };
  }
  const result = await resolve(query.trim(), hint);
  cacheSet(key, result);
  return { ...result, items: result.items.map((item) => freshId(item, item.type.slice(0, 4))) };
}
