import axios from "axios";
import logger from "../monitoring/logger";
import { AcademicPaper } from "./semanticScholarService"; // Sharing interface
import { SecretsService } from "./secrets-service";
import { normalizeDoi } from "./paperSearch/doi";
import { peerReviewedFromOpenAlex } from "./paperSearch/reviewStatus";

export class OpenAlexService {
    private static readonly API_URL = "https://api.openalex.org/works";

    /**
     * Search for papers using OpenAlex
     */
    static async searchPapers(
        query: string,
        limit: number = 5,
        options?: { yearFrom?: number; yearTo?: number },
    ): Promise<AcademicPaper[]> {
        try {
            // OpenAlex requests "mailto" for polite pool
            const contactEmail = await SecretsService.getContactAdminEmail();
            const yearFilter = openAlexYearFilter(options?.yearFrom, options?.yearTo);

            const response = await axios.get(this.API_URL, {
                params: {
                    search: query,
                    per_page: limit,
                    mailto: contactEmail || "support@colabwize.com",
                    ...(yearFilter ? { filter: yearFilter } : {}),
                },
                timeout: 8000,
            });

            if (!response.data || !response.data.results) {
                return [];
            }

            return response.data.results.map((work: any) => this.mapToAcademicPaper(work));

        } catch (error: any) {
            logger.error("OpenAlex search failed", { error: error.message, query });
            throw error;
        }
    }

    /** Exact work lookup. OpenAlex accepts the DOI URL as the work id. */
    static async getWorkByDoi(doi: string): Promise<AcademicPaper | null> {
        const normalized = doi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "").trim();
        if (!normalized) return null;
        try {
            const contactEmail = await SecretsService.getContactAdminEmail();
            const response = await axios.get(`${this.API_URL}/https://doi.org/${normalized}`, {
                params: { mailto: contactEmail || "support@colabwize.com" },
                timeout: 8000,
            });
            if (!response.data?.id) return null;
            return this.mapToAcademicPaper(response.data);
        } catch (error: any) {
            if (error?.response?.status === 404) return null;
            logger.warn("OpenAlex DOI lookup failed", { error: error.message, doi: normalized });
            return null;
        }
    }

    /** Title search. Year is compared after the hit, so a wrong library year still returns the paper. */
    static async searchByTitle(title: string, limit: number = 5): Promise<AcademicPaper[]> {
        const contactEmail = await SecretsService.getContactAdminEmail();
        try {
            const response = await axios.get(this.API_URL, {
                params: {
                    search: title,
                    per_page: limit,
                    mailto: contactEmail || "support@colabwize.com",
                },
                timeout: 8000,
            });
            if (!response.data?.results) return [];
            return response.data.results.map((work: any) => this.mapToAcademicPaper(work));
        } catch (error: any) {
            logger.warn("OpenAlex title search failed", { error: error.message, title });
            return [];
        }
    }

    private static mapToAcademicPaper(work: any): AcademicPaper {
        const doi = normalizeDoi(work.doi) ?? undefined;
        const openAccessPdf = work.open_access?.is_oa ? work.open_access.oa_url : undefined;
        const venue = work.primary_location?.source?.display_name as string | undefined;
        return {
            id: String(work.id || "").replace("https://openalex.org/", ""),
            title: work.display_name || work.title || "Untitled",
            authors: (work.authorships || [])
                .map((entry: { author?: { display_name?: string } }) => entry.author?.display_name)
                .filter((name: string | undefined): name is string => Boolean(name))
                .slice(0, 25),
            year: work.publication_year || 0,
            abstract: this.reconstructAbstract(work.abstract_inverted_index),
            url: openAccessPdf || (doi ? `https://doi.org/${doi}` : work.id),
            citationCount: work.cited_by_count || 0,
            openAccessPdf,
            openAccess: Boolean(work.open_access?.is_oa),
            venue,
            doi,
            retracted: Boolean(work.is_retracted),
            publicationTypes: work.type ? [String(work.type)] : undefined,
            peerReviewed: peerReviewedFromOpenAlex(work.type),
            source: "openalex"
        };
    }

    /**
     * Reconstruct abstract from OpenAlex's inverted index
     */
    private static reconstructAbstract(invertedIndex: Record<string, number[]> | null | undefined): string | undefined {
        if (!invertedIndex) return undefined;

        try {
            // Create an array to hold words at their respective positions
            const wordMap: Record<number, string> = {};
            let maxIndex = 0;

            // Iterate over the inverted index
            Object.entries(invertedIndex).forEach(([word, positions]) => {
                positions.forEach((pos) => {
                    wordMap[pos] = word;
                    if (pos > maxIndex) maxIndex = pos;
                });
            });

            // Reconstruct the string
            const words: string[] = [];
            for (let i = 0; i <= maxIndex; i++) {
                if (wordMap[i]) {
                    words.push(wordMap[i]);
                }
            }

            return words.join(" ");
        } catch (error) {
            logger.warn("Failed to reconstruct abstract from inverted index", { error });
            return undefined;
        }
    }
}

function openAlexYearFilter(yearFrom?: number, yearTo?: number): string | undefined {
    if (yearFrom && yearTo) return `publication_year:${yearFrom}-${yearTo}`;
    if (yearFrom) return `publication_year:>${yearFrom - 1}`;
    if (yearTo) return `publication_year:<${yearTo + 1}`;
    return undefined;
}
