import axios from "axios";
import logger from "../monitoring/logger";
import { SecretsService } from "./secrets-service";
import { normalizeDoi } from "./paperSearch/doi";
import { peerReviewedFromSemanticScholar } from "./paperSearch/reviewStatus";

const SEARCH_FIELDS =
  "paperId,title,authors,year,abstract,url,citationCount,isOpenAccess,openAccessPdf,venue,externalIds,publicationTypes";

export interface AcademicPaper {
  id: string;
  externalId?: string; // Alias used by the federated aggregator in paperDiscoveryService
  title: string;
  authors: string[];
  year: number;
  abstract?: string;
  url: string;
  citationCount: number;
  openAccessPdf?: string;
  venue?: string; // Journal or Conference
  journal?: string;
  doi?: string;
  openAccess?: boolean;
  retracted?: boolean;
  /** true, false, or null when the source does not say. */
  peerReviewed?: boolean | null;
  publicationTypes?: string[];
  /** 0–100 match quality. Values above 100 only exist so close matches still sort. */
  relevanceScore?: number;
  similarity?: number;
  source:
    | "semantic_scholar"
    | "openalex"
    | "arxiv"
    | "pubmed"
    | "ieee"
    | "doaj"
    | "crossref";
}

export class SemanticScholarService {
  private static readonly API_URL = "https://api.semanticscholar.org/graph/v1";

  // Rate Limiting: 1 request per second
  private static lastRequestTime = 0;
  private static readonly RATE_LIMIT_MS = 1000;
  private static requestQueue: Promise<void> = Promise.resolve();

  /**
   * Enforce rate limit sequentially using a promise queue.
   */
  private static async waitForRateLimit(): Promise<void> {
    this.requestQueue = this.requestQueue.then(async () => {
      const now = Date.now();
      const timeSinceLast = now - this.lastRequestTime;
      if (timeSinceLast < this.RATE_LIMIT_MS) {
        await new Promise((resolve) =>
          setTimeout(resolve, this.RATE_LIMIT_MS - timeSinceLast)
        );
      }
      this.lastRequestTime = Date.now();
    });
    return this.requestQueue;
  }

  /**
   * Search for papers by query (e.g., specific claim or topic)
   */
  static async searchPapers(
    query: string,
    limit: number = 5,
    options?: { yearFrom?: number; yearTo?: number },
  ): Promise<AcademicPaper[]> {
    try {
      const apiKey = await SecretsService.getSemanticScholarApiKey();
      const headers: Record<string, string> = {};
      if (apiKey) {
        headers["x-api-key"] = apiKey;
      }

      await this.waitForRateLimit();

      const year = semanticScholarYear(options?.yearFrom, options?.yearTo);
      const response = await axios.get(`${this.API_URL}/paper/search`, {
        params: {
          query,
          limit,
          fields: SEARCH_FIELDS,
          ...(year ? { year } : {}),
        },
        headers,
        timeout: 8000,
      });

      if (!response.data || !response.data.data) {
        return [];
      }

      return response.data.data.map((paper: any) =>
        this.mapToAcademicPaper(paper),
      );
    } catch (error: any) {
      logger.error("Semantic Scholar search failed", {
        error: error.message,
        query,
      });
      throw error;
    }
  }

  /**
   * Get paper details by DOI
   */
  static async getPaperByDoi(doi: string): Promise<AcademicPaper | null> {
    try {
      const apiKey = await SecretsService.getSemanticScholarApiKey();
      const headers: any = {};
      if (apiKey) {
        headers["x-api-key"] = apiKey;
      }

      await this.waitForRateLimit();

      const response = await axios.get(`${this.API_URL}/paper/DOI:${doi}`, {
        params: { fields: SEARCH_FIELDS },
        headers,
        timeout: 8000,
      });

      if (!response.data) return null;

      const paper = this.mapToAcademicPaper(response.data);
      if (!paper.doi) paper.doi = normalizeDoi(doi) ?? undefined;
      return paper;
    } catch (error: any) {
      if (error.response?.status === 404) return null;
      logger.error("Semantic Scholar DOI lookup failed", {
        error: error.message,
        doi,
      });
      throw error;
    }
  }

  private static mapToAcademicPaper(raw: {
    paperId: string;
    title?: string;
    authors?: { name?: string }[];
    year?: number;
    abstract?: string;
    url?: string;
    citationCount?: number;
    isOpenAccess?: boolean;
    openAccessPdf?: { url?: string };
    venue?: string;
    externalIds?: { DOI?: string };
    publicationTypes?: string[];
  }): AcademicPaper {
    const publicationTypes = Array.isArray(raw.publicationTypes) ? raw.publicationTypes : undefined;
    const openAccessPdf = raw.openAccessPdf?.url;
    return {
      id: raw.paperId,
      title: raw.title || "Untitled",
      authors: (raw.authors || []).map((author) => author.name).filter((name): name is string => Boolean(name)).slice(0, 25),
      year: raw.year || 0,
      abstract: raw.abstract,
      url: raw.url || `https://www.semanticscholar.org/paper/${raw.paperId}`,
      citationCount: raw.citationCount || 0,
      openAccessPdf,
      openAccess: Boolean(raw.isOpenAccess || openAccessPdf),
      venue: raw.venue || undefined,
      doi: normalizeDoi(raw.externalIds?.DOI) ?? undefined,
      publicationTypes,
      peerReviewed: peerReviewedFromSemanticScholar(publicationTypes),
      source: "semantic_scholar",
    };
  }
}

function semanticScholarYear(yearFrom?: number, yearTo?: number): string | undefined {
  if (!yearFrom && !yearTo) return undefined;
  if (yearFrom && yearTo) return `${yearFrom}-${yearTo}`;
  if (yearFrom) return `${yearFrom}-`;
  return `-${yearTo}`;
}
