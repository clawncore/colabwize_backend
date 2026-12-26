import { SemanticScholarService, AcademicPaper } from "./semanticScholarService";
import { OpenAlexService } from "./openAlexService";
import { ArxivService } from "./arxivService";
import { PubmedService } from "./pubmedService";
import { IEEEService } from "./ieeeService";
import { DOAJService } from "./doajService";
import { CrossRefService } from "./crossRefService";
import logger from "../monitoring/logger";
import { arxivQuery, parseQueryIntent, pubmedTerm, relevanceQuery, type QueryIntent } from "./paperSearch/queryIntent";
import { dedupeAndRank, filterAndSort, type PaperSort, type RetrievedPaper } from "./paperSearch/rankPapers";
import { normalizeDoi } from "./paperSearch/doi";
import {
    clearPaperSearchCache,
    getSharedCached,
    paperSearchCacheKey,
    paperSearchCacheStats,
    setSharedCached,
} from "./paperSearch/searchCache";

const PER_SOURCE = 12;
const SOURCE_TIMEOUT_MS = 8000;

export interface PaperSearchOptions {
    limit?: number;
    offset?: number;
    yearFrom?: number;
    yearTo?: number;
    openAccess?: boolean;
    author?: string;
    sort?: PaperSort;
    sourcePreference?: string[];
}

export interface PaperSearchPage {
    papers: AcademicPaper[];
    total: number;
    offset: number;
    limit: number;
}

export class AcademicSearchService {
    /**
     * Search papers across the academic databases and return one ranked page.
     * `limit` is the page size. Filters and paging are applied to the merged pool.
     */
    static async searchPapers(query: string, limit: number = 50, options?: PaperSearchOptions): Promise<AcademicPaper[]> {
        const page = await this.searchPage(query, { ...options, limit: options?.limit ?? limit });
        return page.papers;
    }

    static async searchPage(query: string, options: PaperSearchOptions = {}): Promise<PaperSearchPage> {
        const intent = parseQueryIntent(query);
        const limit = clamp(options.limit ?? 20, 1, 50);
        const offset = clamp(options.offset ?? 0, 0, 1000);
        const intentYear = intent.kind === "author_year" ? intent.year : undefined;
        const yearFrom = options.yearFrom ?? intentYear;
        const yearTo = options.yearTo ?? intentYear;

        if (!query.trim()) {
            return { papers: [], total: 0, offset, limit };
        }

        const pool = await this.getPool(query, intent, yearFrom, yearTo);
        const visible = filterAndSort(pool, {
            yearFrom,
            yearTo,
            openAccess: options.openAccess,
            author: options.author,
            sort: options.sort,
            sourcePreference: options.sourcePreference,
        });

        return {
            papers: visible.slice(offset, offset + limit),
            total: visible.length,
            offset,
            limit,
        };
    }

    static clearCache(): void {
        clearPaperSearchCache();
    }

    static getCacheStats(): { size: number; maxEntries: number; ttlMs: number } {
        return paperSearchCacheStats();
    }

    /** Find a real paper that can support a statement. */
    static async findEvidenceForClaim(claim: string): Promise<AcademicPaper[]> {
        return this.searchPapers(claim, 5);
    }

    private static async getPool(
        query: string,
        intent: QueryIntent,
        yearFrom?: number,
        yearTo?: number,
    ): Promise<AcademicPaper[]> {
        const normalized = query.toLowerCase().trim().replace(/\s+/g, " ");
        const key = paperSearchCacheKey(
            intent.kind === "doi"
                ? `doi:${intent.doi}`
                : `${normalized}|${yearFrom ?? ""}|${yearTo ?? ""}`,
        );

        const cached = await getSharedCached(key);
        if (cached) {
            logger.info(`[AcademicSearchService] Cache hit for "${normalized.slice(0, 60)}"`);
            return cached;
        }

        let retrieved: RetrievedPaper[] = [];
        if (intent.kind === "doi") {
            retrieved = await this.lookupDoi(intent.doi);
        }
        if (retrieved.length === 0) {
            retrieved = await this.fanOut(
                intent,
                intent.kind === "doi" ? undefined : yearFrom,
                intent.kind === "doi" ? undefined : yearTo,
            );
        }

        const ranked = dedupeAndRank(retrieved, intent);
        if (ranked.length > 0) {
            await setSharedCached(key, ranked);
        }
        return ranked;
    }

    private static async lookupDoi(doi: string): Promise<RetrievedPaper[]> {
        const lookups = await Promise.allSettled([
            withTimeout(OpenAlexService.getWorkByDoi(doi), SOURCE_TIMEOUT_MS, "openalex-doi"),
            withTimeout(CrossRefService.getWorkByDOI(doi), SOURCE_TIMEOUT_MS, "crossref-doi"),
            withTimeout(
                SemanticScholarService.getPaperByDoi(doi).catch(() => null),
                SOURCE_TIMEOUT_MS,
                "semantic-scholar-doi",
            ),
        ]);

        const papers: RetrievedPaper[] = [];
        for (const result of lookups) {
            if (result.status !== "fulfilled" || !result.value?.title) continue;
            papers.push({
                ...result.value,
                doi: result.value.doi || normalizeDoi(doi) || doi,
                sourceRank: 0,
            });
        }
        return papers;
    }

    private static async fanOut(intent: QueryIntent, yearFrom?: number, yearTo?: number): Promise<RetrievedPaper[]> {
        const text = relevanceQuery(intent);
        const mode = intent.kind === "title"
            ? "title"
            : intent.kind === "author_year"
                ? "author"
                : intent.kind === "doi"
                    ? "doi"
                    : "keywords";
        const years = { yearFrom, yearTo };

        const providers: Array<{ name: string; run: () => Promise<AcademicPaper[]> }> = [
            { name: "semantic_scholar", run: () => SemanticScholarService.searchPapers(text, PER_SOURCE, years) },
            { name: "openalex", run: () => OpenAlexService.searchPapers(text, PER_SOURCE, years) },
            { name: "arxiv", run: () => ArxivService.searchPapers(arxivQuery(intent, yearFrom, yearTo), PER_SOURCE) },
            { name: "pubmed", run: () => PubmedService.searchPapers(pubmedTerm(intent, yearFrom, yearTo), PER_SOURCE) },
            { name: "ieee", run: () => IEEEService.searchPapers(text, PER_SOURCE, years) },
            { name: "doaj", run: () => DOAJService.searchPapers(text, PER_SOURCE) },
            {
                name: "crossref",
                run: () => CrossRefService.searchPapers(text, PER_SOURCE, { ...years, mode }),
            },
        ];

        const settled = await Promise.allSettled(
            providers.map((provider) => withTimeout(provider.run(), SOURCE_TIMEOUT_MS, provider.name)),
        );

        const papers: RetrievedPaper[] = [];
        settled.forEach((result, index) => {
            if (result.status === "fulfilled") {
                result.value.forEach((paper, rank) => {
                    if (!paper.title?.trim()) return;
                    papers.push({ ...paper, sourceRank: rank });
                });
                return;
            }
            logger.warn(`[AcademicSearchService] ${providers[index].name} failed`, {
                error: result.reason instanceof Error ? result.reason.message : String(result.reason),
            });
        });
        return papers;
    }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (error: unknown) => {
                clearTimeout(timer);
                reject(error);
            },
        );
    });
}

function clamp(value: number, min: number, max: number): number {
    if (!Number.isFinite(value)) return min;
    return Math.min(max, Math.max(min, Math.trunc(value)));
}
