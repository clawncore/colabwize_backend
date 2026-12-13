import axios from "axios";
import logger from "../monitoring/logger";
import { AcademicPaper } from "./semanticScholarService";
import { normalizeDoi } from "./paperSearch/doi";

export class ArxivService {
  /**
   * Search for papers using arXiv
   */
  static async searchPapers(
    query: string,
    limit: number = 5,
  ): Promise<AcademicPaper[]> {
    try {
      const response = await axios.get(`https://export.arxiv.org/api/query`, {
        params: {
          search_query: query,
          max_results: limit,
        },
        timeout: 8000,
      });

      const xmlText = response.data;
      const entries = xmlText.match(/<entry>[\s\S]*?<\/entry>/g) || [];

      return entries.map((entry: string) => this.mapToAcademicPaper(entry));
    } catch (error: any) {
      logger.error("ArXiv search failed", { error: error.message, query });
      return [];
    }
  }

  private static mapToAcademicPaper(entry: string): AcademicPaper {
    const title = entry.match(/<title>([\s\S]*?)<\/title>/)?.[1]?.trim() || "";
    const abstract =
      entry.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.trim() || "";
    const id = entry.match(/<id>([\s\S]*?)<\/id>/)?.[1]?.trim() || "";
    const doi = entry.match(/<arxiv:doi>([\s\S]*?)<\/arxiv:doi>/)?.[1]?.trim();

    // Extract authors
    const authorMatches = entry.matchAll(/<name>(.*?)<\/name>/g);
    const authors = Array.from(authorMatches, (match) => match[1]);

    // ArXiv ID contains year info (e.g., 2107.12345 -> 2021)
    let year = 0;
    const published = entry.match(/<published>(\d{4})/)?.[1];
    if (published) {
      year = parseInt(published, 10);
    } else {
      const arxivIdMatch = id.match(/\/(\d{2})(\d{2})\./);
      if (arxivIdMatch) {
        const yearPrefix = parseInt(arxivIdMatch[1], 10);
        year = yearPrefix >= 90 ? 1900 + yearPrefix : 2000 + yearPrefix;
      }
    }

    const arxivId = id.split("/").pop() || id;
    return {
      id: arxivId,
      externalId: arxivId,
      title: title.replace(/\s+/g, " "),
      authors: authors.slice(0, 25),
      year,
      abstract: abstract.replace(/\s+/g, " "),
      url: id,
      citationCount: 0,
      doi: normalizeDoi(doi) ?? undefined,
      openAccess: true,
      peerReviewed: false,
      publicationTypes: ["preprint"],
      source: "arxiv",
    };
  }
}
