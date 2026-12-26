import axios from "axios";
import logger from "../monitoring/logger";
import { AcademicPaper } from "./semanticScholarService";
import { SecretsService } from "./secrets-service";
import { normalizeDoi } from "./paperSearch/doi";

export class IEEEService {
    /**
     * Search for papers using IEEE Xplore
     */
    static async searchPapers(
        query: string,
        limit: number = 5,
        options?: { yearFrom?: number; yearTo?: number },
    ): Promise<AcademicPaper[]> {
        try {
            const apiKey = await SecretsService.getSecret("IEEE_API_KEY");
            if (!apiKey) return [];

            const response = await axios.get("https://ieeexploreapi.ieee.org/api/v1/search/articles", {
                params: {
                    querytext: query,
                    max_records: limit,
                    apikey: apiKey,
                    format: "json",
                    ...(options?.yearFrom ? { start_year: options.yearFrom } : {}),
                    ...(options?.yearTo ? { end_year: options.yearTo } : {}),
                },
                timeout: 8000,
            });

            if (!response.data || !response.data.articles) {
                return [];
            }

            return response.data.articles.map((article: any) => this.mapToAcademicPaper(article));

        } catch (error: any) {
            logger.error("IEEE search failed", { error: error.message, query });
            return [];
        }
    }

    private static mapToAcademicPaper(article: any): AcademicPaper {
        const authors = article.authors?.authors?.map((author: { full_name?: string }) => author.full_name).filter(Boolean) || [];
        const doi = normalizeDoi(article.doi) ?? undefined;
        const access = String(article.access_type || "");

        return {
            id: article.article_number || doi || article.title,
            title: article.title || "Untitled",
            authors: authors.slice(0, 25),
            year: parseInt(article.publication_year, 10) || 0,
            abstract: article.abstract,
            url: article.html_url || article.pdf_url || (doi ? `https://doi.org/${doi}` : ""),
            citationCount: article.citing_paper_count || 0,
            venue: article.publication_title,
            doi,
            openAccess: access.toUpperCase().includes("OPEN"),
            peerReviewed: true,
            source: "ieee"
        };
    }
}
