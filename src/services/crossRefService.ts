import axios from "axios";
import logger from "../monitoring/logger";
import { AcademicPaper } from "./semanticScholarService";
import { normalizeDoi } from "./paperSearch/doi";
import { crossrefIsRetracted, peerReviewedFromCrossref } from "./paperSearch/reviewStatus";

export class CrossRefService {
    /**
     * Search for papers using CrossRef
     */
    static async searchPapers(
        query: string,
        limit: number = 5,
        options?: { yearFrom?: number; yearTo?: number; mode?: "keywords" | "title" | "author" | "doi" },
    ): Promise<AcademicPaper[]> {
        try {
            const mode = options?.mode ?? "keywords";
            const response = await axios.get("https://api.crossref.org/works", {
                params: {
                    ...(mode === "title" || mode === "doi" ? { "query.bibliographic": query } : {}),
                    ...(mode === "author" ? { "query.author": query } : {}),
                    ...(mode === "keywords" ? { query } : {}),
                    rows: limit,
                    select: "title,author,abstract,DOI,published,created,container-title,is-referenced-by-count,type,update-to",
                    ...(crossrefDateFilter(options?.yearFrom, options?.yearTo)
                        ? { filter: crossrefDateFilter(options?.yearFrom, options?.yearTo) }
                        : {}),
                },
                headers: { "User-Agent": "ColabWize/1.0 (mailto:support@colabwize.com)" },
                timeout: 8000,
            });

            if (!response.data || !response.data.message || !response.data.message.items) {
                return [];
            }

            return response.data.message.items.map((item: any) => this.mapToAcademicPaper(item));

        } catch (error: any) {
            logger.error("CrossRef search failed", { error: error.message, query });
            return [];
        }
    }

    private static mapToAcademicPaper(item: any): AcademicPaper {
        const title = Array.isArray(item.title) ? item.title[0] || "" : item.title || "";
        const authors = Array.isArray(item.author)
            ? item.author
                .map((auth: { given?: string; family?: string; name?: string }) =>
                    auth.name || `${auth.given || ""} ${auth.family || ""}`.trim(),
                )
                .filter(Boolean)
            : [];

        const year = item.published?.["date-parts"]?.[0]?.[0]
            || item.created?.["date-parts"]?.[0]?.[0]
            || 0;
        const doi = normalizeDoi(item.DOI) ?? undefined;
        const venue = Array.isArray(item["container-title"]) ? item["container-title"][0] : item["container-title"];

        return {
            id: doi || item.DOI || title,
            title: title || "Untitled",
            authors: authors.slice(0, 25),
            year: typeof year === "number" ? year : 0,
            abstract: typeof item.abstract === "string" ? item.abstract.replace(/<[^>]*>?/gm, "") : undefined,
            url: doi ? `https://doi.org/${doi}` : "",
            citationCount: item["is-referenced-by-count"] || 0,
            venue,
            doi,
            retracted: crossrefIsRetracted(item["update-to"]),
            publicationTypes: item.type ? [String(item.type)] : undefined,
            peerReviewed: peerReviewedFromCrossref(item.type),
            source: "crossref"
        };
    }
    /**
     * Fetch a single work by DOI
     */
    static async getWorkByDOI(doi: string): Promise<AcademicPaper | null> {
        try {
            const response = await axios.get(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, {
                headers: { "User-Agent": "ColabWize/1.0 (mailto:support@colabwize.com)" },
                timeout: 10000,
            });

            if (response.data && response.data.message) {
                return this.mapToAcademicPaper(response.data.message);
            }
            return null;
        } catch (error: any) {
            logger.error("CrossRef DOI lookup failed", { error: error.message, doi });
            return null;
        }
    }
}

function crossrefDateFilter(yearFrom?: number, yearTo?: number): string | undefined {
    if (!yearFrom && !yearTo) return undefined;
    const parts: string[] = [];
    if (yearFrom) parts.push(`from-pub-date:${yearFrom}-01-01`);
    if (yearTo) parts.push(`until-pub-date:${yearTo}-12-31`);
    return parts.join(",");
}
