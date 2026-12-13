import { prisma } from "../lib/prisma";
import logger from "../monitoring/logger";
import { AcademicSearchService } from "./academicSearchService";
import type { AcademicPaper } from "./semanticScholarService";
// Node.js 20+ has native fetch globally available — no import needed

// Interfaces for internal use
export interface PaperSearchResult {
  title: string;
  paperId: string;
  abstract: string | null;
  authors: { name: string; authorId?: string }[];
  year: number | null;
  venue: string | null;
  citationCount: number | null;
  externalId: string; // OpenAlex Paper ID
  doi?: string;
  url: string | null;
  openAccessPdf: string | null;
  publicationTypes?: string[];
  tldr?: { text: string } | null;
  fieldsOfStudy?: string[];
  source?: string;
  confidenceScore?: {
    score: number;
    status: "strong" | "good" | "weak" | "poor";
    recencyScore: number;
    qualityScore: number;
    warnings: string[];
  };
}

export interface GraphNode {
  id: string;
  label: string;
  type: "paper" | "citation" | "reference";
  data: PaperSearchResult;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
}

export interface ResearchGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export class PaperDiscoveryService {
  private static BASE_URL = "https://api.openalex.org/works";

  /**
   * Search through the shared academic ranking pipeline.
   */
  static async searchPapers(
    query: string,
    offset: number = 0,
    limit: number = 10,
  ): Promise<PaperSearchResult[]> {
    const papers = await AcademicSearchService.searchPapers(query, limit, { offset });
    return papers.map((paper) => this.toSearchResult(paper));
  }

  private static toSearchResult(paper: AcademicPaper): PaperSearchResult {
    const relevance = paper.relevanceScore ?? 0;
    const status = relevance >= 80 ? "strong" : relevance >= 60 ? "good" : relevance >= 40 ? "weak" : "poor";
    return {
      title: paper.title,
      paperId: paper.id,
      abstract: paper.abstract ?? null,
      authors: (paper.authors || []).map((name) => ({ name })),
      year: paper.year || null,
      venue: paper.venue || paper.journal || null,
      citationCount: paper.citationCount ?? null,
      externalId: paper.externalId || paper.id,
      doi: paper.doi,
      url: paper.url || null,
      openAccessPdf: paper.openAccessPdf ?? null,
      publicationTypes: paper.publicationTypes,
      source: paper.source,
      confidenceScore: {
        score: Math.min(100, relevance),
        status,
        recencyScore: 0,
        qualityScore: Math.min(100, relevance),
        warnings: paper.retracted ? ["Retracted"] : [],
      },
    };
  }

  /**
   * Get details for a specific paper
   */
  static async getPaperDetails(
    paperId: string,
  ): Promise<PaperSearchResult | null> {
    try {
      const apiKey = process.env.OPENALEX_API_KEY || "";
      const headers: any = {};
      if (apiKey) {
        headers["x-api-key"] = apiKey;
      }

      // Normalize Paper ID for Semantic Scholar
      // If it looks like an arXiv ID (e.g. arxiv-1704.00563v1), convert to format S2 expects (ARXIV:1704.00563)
      // S2 supports: DOI, ARXIV, ACL, PMCID, PMID, etc.
      let apiPaperId = paperId;

      // Handle known prefixes from frontend/url slugs
      if (paperId.toLowerCase().startsWith("arxiv-")) {
        // Extract the ID part, remove 'arxiv-' prefix
        // Also remove version number 'v1' if present, S2 often indexes without version or expects standard format
        const cleanId = paperId.substring(6).replace(/v\d+$/, "");
        apiPaperId = `ARXIV:${cleanId}`;
      } else if (paperId.match(/^\d+\.\d+(v\d+)?$/)) {
        // It's a raw arXiv ID like 1704.00563
        const cleanId = paperId.replace(/v\d+$/, "");
        apiPaperId = `ARXIV:${cleanId}`;
      }

      const fields =
        "paperId,title,abstract,authors,year,venue,citationCount,referenceCount,url,isOpenAccess,openAccessPdf,publicationTypes,tldr";
      const url = `${this.BASE_URL}/${apiPaperId}?fields=${fields}`;

      let response = await fetch(url, { headers });

      // If 403 Forbidden and we used an API key, retry without the key
      if (response.status === 403 && headers["x-api-key"]) {
        logger.warn(
          "Semantic Scholar API Key rejected (403), retrying without key...",
        );
        response = await fetch(url);
      }

      if (response.status === 404) return null;

      // If API fails (e.g. rate limit), throw to catch block for fallback
      if (!response.ok) {
        throw new Error(`Semantic Scholar API Error: ${response.status}`);
      }

      const item: any = await response.json();

      const paper: PaperSearchResult = {
        externalId: item.paperId,
        paperId: item.paperId,
        title: item.title,
        abstract: item.abstract,
        authors:
          item.authors?.map((a: any) => ({
            name: a.name,
            authorId: a.authorId,
          })) || [],
        year: item.year,
        venue: item.venue,
        citationCount: item.citationCount,
        url: item.url,
        openAccessPdf: item.openAccessPdf?.url || null,
        publicationTypes: item.publicationTypes || [],
        tldr: item.tldr || null,
        fieldsOfStudy: item.fieldsOfStudy || [],
      };

      paper.confidenceScore = this.calculateConfidenceScore(paper);

      return paper;
    } catch (error: any) {
      logger.error(`Error getting paper details for ${paperId}:`, error);
      throw error;
    }
  }

  private static calculateConfidenceScore(paper: Partial<PaperSearchResult>): {
    score: number;
    status: "strong" | "good" | "weak" | "poor";
    recencyScore: number;
    qualityScore: number;
    warnings: string[];
  } {
    const currentYear = new Date().getFullYear();
    const age = Math.max(0, currentYear - (paper.year || currentYear));

    // 1. Recency Score (Decay)
    // 0 years = 100, 10 years ~ 20 (0.85^10 = 0.19)
    let recencyScore = Math.max(
      0,
      Math.min(100, Math.round(100 * Math.pow(0.85, age))),
    );
    if (!paper.year) recencyScore = 0;

    // 2. Quality/Impact Score (Citations & Type)
    // Log scale for citations: 0->0, 10->33, 100->66, 1000->100
    let qualityScore = 0;
    if (paper.citationCount) {
      // limit log10(cit+1) * 33 to 100
      qualityScore = Math.min(
        100,
        Math.round(Math.log10(paper.citationCount + 1) * 33),
      );
    }

    // Bonus for methodology
    const types = paper.publicationTypes || [];
    if (types.includes("MetaAnalysis") || types.includes("SystematicReview")) {
      qualityScore = Math.min(100, qualityScore + 20);
    } else if (types.includes("RandomizedControlledTrial")) {
      qualityScore = Math.min(100, qualityScore + 15);
    }

    // 3. Total Score (Weighted)
    // 40% Recency, 60% Quality
    const totalScore = Math.round(recencyScore * 0.4 + qualityScore * 0.6);

    // 4. Status
    let status: "strong" | "good" | "weak" | "poor";
    if (totalScore >= 80) status = "strong";
    else if (totalScore >= 60) status = "good";
    else if (totalScore >= 40) status = "weak";
    else status = "poor";

    // 5. Warnings
    const warnings: string[] = [];
    if (age > 10) warnings.push("Paper is over 10 years old");
    if ((paper.citationCount || 0) < 5 && age > 2)
      warnings.push("Low citation count for age");
    if (!paper.venue) warnings.push("No venue/journal verification");

    return {
      score: totalScore,
      status,
      recencyScore,
      qualityScore,
      warnings,
    };
  }

  /**
   * Save a paper to the global ResearchPaper table (idempotent)
   */
  static async savePaperToDatabase(paper: PaperSearchResult) {
    try {
      // Check if already exists by externalId
      const existing = await prisma.researchPaper.findUnique({
        where: { externalId: paper.externalId },
      });

      if (existing) return existing;

      return await prisma.researchPaper.create({
        data: {
          externalId: paper.externalId,
          title: paper.title,
          abstract: paper.abstract,
          authors: paper.authors, // Json type
          year: paper.year,
          venue: paper.venue,
          citationCount: paper.citationCount,
          url: paper.url,
          openAccessPdf: paper.openAccessPdf,
        },
      });
    } catch (error) {
      logger.error("Error saving paper to DB:", error);
      throw error;
    }
  }

  /**
   * Get Research Graph (Citations + References) for a paper
   * This bridges the gap between a single paper and its ecosystem
   */
  static async getPaperGraph(paperId: string): Promise<ResearchGraph> {
    try {
      const apiKey = process.env.OPENALEX_API_KEY || "";
      const headers: any = {};
      if (apiKey) headers["x-api-key"] = apiKey;

      // 1. Get the central paper details
      const centerPaper = await this.getPaperDetails(paperId);
      if (!centerPaper) throw new Error("Paper not found");

      // 2. Fetch References (Who this paper cites) AND Citations (Who cites this paper)
      // Semantic Scholar Graph API allows fetching these fields
      const fields = "paperId,title,year,authors,venue,citationCount";
      const url = `${this.BASE_URL}/${paperId}?fields=${fields},references.paperId,references.title,references.year,citations.paperId,citations.title,citations.year`;

      let response = await fetch(url, { headers });

      // If 403 Forbidden and we used an API key, retry without the key
      if (response.status === 403 && headers["x-api-key"]) {
        logger.warn(
          "Semantic Scholar API Key rejected (403), retrying graph fetch without key...",
        );
        response = await fetch(url);
      }

      if (!response.ok) throw new Error("Failed to fetch graph data");

      const data: any = await response.json();

      const nodes: GraphNode[] = [];
      const edges: GraphEdge[] = [];

      // Add Central Node
      nodes.push({
        id: centerPaper.externalId,
        label: centerPaper.title,
        type: "paper",
        data: centerPaper,
      });

      // Process References (Outgoing Edges: Center -> Ref)
      if (data.references) {
        data.references.slice(0, 10).forEach((ref: any) => {
          if (!ref.paperId) return;
          // Add Node
          if (!nodes.find((n) => n.id === ref.paperId)) {
            nodes.push({
              id: ref.paperId,
              label: ref.title || "Unknown Paper",
              type: "reference",
              data: {
                externalId: ref.paperId,
                paperId: ref.paperId,
                title: ref.title || "Unknown",
                year: ref.year,
                authors: [], // Simplified for graph
                abstract: null,
                venue: null,
                citationCount: 0,
                url: null,
                openAccessPdf: null,
                fieldsOfStudy: [],
              },
            });
          }
          // Add Edge
          edges.push({
            id: `${centerPaper.externalId}->${ref.paperId}`,
            source: centerPaper.externalId,
            target: ref.paperId,
            label: "cites",
          });
        });
      }

      // Process Citations (Incoming Edges: Cit -> Center)
      if (data.citations) {
        data.citations.slice(0, 10).forEach((cit: any) => {
          if (!cit.paperId) return;
          // Add Node
          if (!nodes.find((n) => n.id === cit.paperId)) {
            nodes.push({
              id: cit.paperId,
              label: cit.title || "Unknown Paper",
              type: "citation",
              data: {
                paperId: cit.paperId,
                externalId: cit.paperId,
                title: cit.title || "Unknown",
                year: cit.year,
                authors: [],
                abstract: null,
                venue: null,
                citationCount: 0,
                url: null,
                openAccessPdf: null,
                fieldsOfStudy: [],
              },
            });
          }
          // Add Edge
          edges.push({
            id: `${cit.paperId}->${centerPaper.externalId}`,
            source: cit.paperId,
            target: centerPaper.externalId,
            label: "cited by",
          });
        });
      }

      return { nodes, edges };
    } catch (error) {
      logger.error("Error generating research graph:", error);
      return {
        nodes: [],
        edges: [],
      };
    }
  }
  // Save a paper to the user's library
  static async savePaperToLibrary(userId: string, paper: any, notes?: string) {
    try {
      // 1. Ensure ResearchPaper exists
      let researchPaper = await prisma.researchPaper.findUnique({
        where: { externalId: paper.externalId },
      });

      if (!researchPaper) {
        researchPaper = await prisma.researchPaper.create({
          data: {
            externalId: paper.externalId,
            title: paper.title,
            abstract: paper.abstract,
            authors: paper.authors, // Assuming internal JSON format matches
            year: paper.year,
            venue: paper.venue,
            citationCount: paper.citationCount,
            url: paper.url,
            fieldsOfStudy: paper.fieldsOfStudy || [],
            openAccessPdf: paper.openAccessPdf,
          },
        });
      }

      // 2. Create SavedPaper entry
      // Use upsert to avoid unique constraint errors if double-clicked
      const savedPaper = await prisma.savedPaper.upsert({
        where: {
          user_id_paper_id: {
            user_id: userId,
            paper_id: researchPaper.id,
          },
        },
        update: {
          notes: notes, // Update notes if provided
          updated_at: new Date(),
        },
        create: {
          user_id: userId,
          paper_id: researchPaper.id,
          notes: notes,
        },
        include: {
          paper: true,
        },
      });

      return savedPaper;
    } catch (error) {
      logger.error("Error saving paper to library:", error);
      throw error;
    }
  }

  // Get user's library
  static async getUserLibrary(userId: string) {
    try {
      const savedPapers = await prisma.savedPaper.findMany({
        where: {
          user_id: userId,
        },
        include: {
          paper: true,
        },
        orderBy: {
          created_at: "desc",
        },
      });

      // Map to ResearchSource format
      // Map to ResearchSource format
      return savedPapers.map((saved: any) => {
        const paperData = {
          year: saved.paper.year,
          citationCount: saved.paper.citationCount,
          publicationTypes: saved.paper.publicationTypes || [],
          venue: saved.paper.venue,
        };

        const confidenceScore = this.calculateConfidenceScore(paperData as any);

        return {
          id: saved.paper.externalId, // Use externalId as FE id for consistency
          title: saved.paper.title,
          // Provide both string format (for cards) and array format (for details)
          author: Array.isArray(saved.paper.authors)
            ? (saved.paper.authors as any[]).map((a: any) => a.name).join(", ")
            : "Unknown",
          authors: Array.isArray(saved.paper.authors)
            ? saved.paper.authors
            : [],
          year: saved.paper.year,
          journal: saved.paper.venue,
          abstract: saved.paper.abstract,
          url: saved.paper.url,
          // Use real calculated score
          confidenceScore: confidenceScore,
          savedAt: saved.created_at,
          notes: saved.notes,
          fieldsOfStudy: saved.paper.fieldsOfStudy || [],
        };
      });
    } catch (error) {
      logger.error("Error fetching user library:", error);
      throw error;
    }
  }
  // Remove a paper from the user's library
  static async removePaperFromLibrary(userId: string, paperId: string) {
    try {
      // Logic to remove the saved paper entry
      // We look up by externalId first to find the internal ID if needed,
      // but the UI typically uses the externalId as the primary key for display.
      // However, the SavedPaper table links via internal ID.
      // Let's assume paperId passed here is the externalId (e.g. Semantic Scholar ID).

      const researchPaper = await prisma.researchPaper.findUnique({
        where: { externalId: paperId },
      });

      if (!researchPaper) {
        throw new Error("Paper not found");
      }

      const deleted = await prisma.savedPaper.delete({
        where: {
          user_id_paper_id: {
            user_id: userId,
            paper_id: researchPaper.id,
          },
        },
      });

      return deleted;
    } catch (error) {
      logger.error("Error removing paper from library:", error);
      throw error;
    }
  }
}
