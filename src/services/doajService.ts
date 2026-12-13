import axios from "axios";
import logger from "../monitoring/logger";
import { AcademicPaper } from "./semanticScholarService";
import { normalizeDoi } from "./paperSearch/doi";

export class DOAJService {
    /**
     * Search for papers using DOAJ
     */
    static async searchPapers(query: string, limit: number = 5): Promise<AcademicPaper[]> {
        try {
            const response = await axios.get(`https://doaj.org/api/v2/search/articles/${encodeURIComponent(query)}`, {
                params: {
                    pageSize: limit,
                },
                timeout: 8000,
            });

            if (!response.data || !response.data.results) {
                return [];
            }

            return response.data.results.map((item: any) => this.mapToAcademicPaper(item));

        } catch (error: any) {
            logger.error("DOAJ search failed", { error: error.message, query });
            return [];
        }
    }

    private static mapToAcademicPaper(item: any): AcademicPaper {
        const bibjson = item.bibjson || {};
        const authors = (bibjson.author || []).map((author: { name?: string }) => author.name).filter(Boolean);
        const identifiers = Array.isArray(bibjson.identifier) ? bibjson.identifier : [];
        const doi = normalizeDoi(
            identifiers.find((identifier: { type?: string; id?: string }) => identifier.type?.toLowerCase() === "doi")?.id,
        ) ?? undefined;

        return {
            id: item.id,
            title: bibjson.title || "Untitled",
            authors: authors.slice(0, 25),
            year: parseInt(bibjson.year, 10) || 0,
            abstract: bibjson.abstract,
            url: bibjson.link?.[0]?.content || (doi ? `https://doi.org/${doi}` : `https://doaj.org/article/${item.id}`),
            citationCount: 0,
            venue: bibjson.journal?.title,
            doi,
            openAccess: true,
            peerReviewed: true,
            source: "doaj"
        };
    }
}
