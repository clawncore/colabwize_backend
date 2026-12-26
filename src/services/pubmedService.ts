import axios from "axios";
import logger from "../monitoring/logger";
import { AcademicPaper } from "./semanticScholarService";
import { normalizeDoi } from "./paperSearch/doi";
import { peerReviewedFromPubMed } from "./paperSearch/reviewStatus";

export class PubmedService {
    /**
     * Search for papers using PubMed
     */
    static async searchPapers(query: string, limit: number = 5): Promise<AcademicPaper[]> {
        try {
            // 1. Search for IDs
            const searchResponse = await axios.get("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi", {
                params: {
                    db: "pubmed",
                    term: query,
                    retmax: limit,
                    retmode: "json",
                },
                timeout: 8000,
            });

            const ids = searchResponse.data?.esearchresult?.idlist || [];
            if (ids.length === 0) return [];

            // 2. Fetch details
            const fetchResponse = await axios.get("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi", {
                params: {
                    db: "pubmed",
                    id: ids.join(","),
                    retmode: "xml",
                },
                timeout: 8000,
            });

            const xmlText = fetchResponse.data;
            const entries = xmlText.match(/<PubmedArticle>[\s\S]*?<\/PubmedArticle>/g) || [];

            return entries.map((entry: string) => this.mapToAcademicPaper(entry));

        } catch (error: any) {
            logger.error("PubMed search failed", { error: error.message, query });
            return [];
        }
    }

    private static mapToAcademicPaper(entry: string): AcademicPaper {
        const title = entry.match(/<ArticleTitle>([\s\S]*?)<\/ArticleTitle>/)?.[1]?.trim() || "";
        const abstract = entry.match(/<AbstractText>([\s\S]*?)<\/AbstractText>/)?.[1]?.trim() || "";
        const pmid = entry.match(/<PMID[^>]*>([\s\S]*?)<\/PMID>/)?.[1]?.trim() || "";

        const yearMatch = entry.match(/<PubDate>[\s\S]*?<Year>(\d{4})<\/Year>/) || entry.match(/<Year>(\d{4})<\/Year>/);
        const year = yearMatch ? parseInt(yearMatch[1], 10) : 0;

        const journalMatch = entry.match(/<Journal>[\s\S]*?<Title>([\s\S]*?)<\/Title>/);
        const venue = journalMatch ? journalMatch[1].trim() : undefined;
        const doi = normalizeDoi(entry.match(/<ArticleId IdType="doi">([\s\S]*?)<\/ArticleId>/i)?.[1]) ?? undefined;
        const publicationTypes = [...entry.matchAll(/<PublicationType[^>]*>([\s\S]*?)<\/PublicationType>/g)].map((match) =>
            match[1].replace(/<[^>]+>/g, "").trim(),
        );

        // Extract authors
        const authorMatches = entry.matchAll(/<LastName>([\s\S]*?)<\/LastName>[\s\S]*?<ForeName>([\s\S]*?)<\/ForeName>/g);
        const authors = Array.from(authorMatches, (match) => `${match[2]} ${match[1]}`);

        return {
            id: pmid,
            title: title.replace(/<[^>]*>?/gm, ""),
            authors: authors.slice(0, 25),
            year: year,
            abstract: abstract.replace(/<[^>]*>?/gm, ""),
            url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`,
            citationCount: 0,
            venue: venue,
            doi,
            publicationTypes,
            peerReviewed: peerReviewedFromPubMed(publicationTypes),
            source: "pubmed"
        };
    }
}
