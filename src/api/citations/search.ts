import express, { Request, Response } from "express";
import logger from "../../monitoring/logger";
import { AcademicSearchService, type PaperSearchOptions } from "../../services/academicSearchService";
import { BillingGateway, BillingError } from "../../billing/BillingGateway";
import type { PaperSort } from "../../services/paperSearch/rankPapers";

const router = express.Router();

interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email: string;
  };
}

/**
 * GET /api/citations/search
 * Ranked search across Semantic Scholar, OpenAlex, Crossref, PubMed, arXiv, DOAJ, and IEEE.
 * Query params: q, enrich, yearFrom, yearTo, openAccess, sort, offset, limit, refine
 */
router.get("/search", async (req: Request, res: Response) => {
  await handleSearch(req, res);
});

/**
 * GET /api/citations/search-external
 * Alias for /search used by some frontend components
 */
router.get("/search-external", async (req: Request, res: Response) => {
  await handleSearch(req, res);
});

async function handleSearch(req: Request, res: Response) {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const query = req.query.q as string;
    // `enrich=1` marks an auto-enrichment call (background metadata fetch
    // when citations are detected on editor load). These are FREE — only
    // intentional user searches (the Search button) count against quota.
    const isEnrichment = req.query.enrich === "1";
    // Paging and filter changes of a search the user already paid for.
    const isRefine = req.query.refine === "1" || positiveInt(req.query.offset) > 0;

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "Search query is required",
      });
    }

    const options = searchOptionsFromQuery(req, isEnrichment);
    logger.info(`Searching academic papers for: ${query}`, { enrich: isEnrichment, refine: isRefine });

    // Auto-enrichment and later pages skip the billing gate. A new query
    // still runs through hold → execute → confirm/release.
    if (isEnrichment || isRefine) {
      try {
        const page = await AcademicSearchService.searchPage(query, options);
        return res.status(200).json({ success: true, ...page, data: page.papers });
      } catch (error: any) {
        logger.error("Error searching papers", { error: error.message });
        return res.status(500).json({ success: false, message: "Failed to search papers" });
      }
    }

    try {
      const page = await BillingGateway.withFeature(
        userId,
        "paper_search",
        undefined,
        () => AcademicSearchService.searchPage(query, options),
      );

      return res.status(200).json({
        success: true,
        ...page,
        data: page.papers,
      });
    } catch (e: any) {
      if (e instanceof BillingError) {
        const status = e.code === "INSUFFICIENT_CREDITS" ? 402 : 403;
        return res.status(status).json({
          success: false,
          message: "Monthly search limit reached",
          code: e.code,
          requiresUpgrade: true,
          ...e.data,
        });
      }
      throw e;
    }
  } catch (error: any) {
    logger.error("Error searching academic papers", { error: error.message });
    return res.status(500).json({
      success: false,
      message: "Failed to search for papers",
    });
  }
}

/**
 * POST /api/citations/legitimize
 * Find evidence for a specific factual claim
 */
router.post("/legitimize", async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const { claim, context } = req.body;
    void context;

    if (!claim) {
      return res.status(400).json({
        success: false,
        message: "Claim text is required",
      });
    }

    // Run through the single billing pipeline (hold → execute →
    // confirm/release), consuming paper_search quota.
    // Use the claim directly as the evidence search query.
    const papers = await BillingGateway.withFeature(
      userId,
      "paper_search",
      undefined,
      () => AcademicSearchService.findEvidenceForClaim(claim),
    );

    return res.status(200).json({
      success: true,
      data: papers,
      message:
        papers.length > 0 ? "Evidence found" : "No direct evidence found",
    });
  } catch (e: any) {
    if (e instanceof BillingError) {
      const status = e.code === "INSUFFICIENT_CREDITS" ? 402 : 403;
      return res.status(status).json({
        success: false,
        message: "Monthly search limit reached",
        code: e.code,
        requiresUpgrade: true,
        ...e.data,
      });
    }
    logger.error("Error legitimizing claim", { error: e.message });
    return res.status(500).json({
      success: false,
      message: "Failed to find evidence",
    });
  }
});

function positiveInt(value: unknown): number {
  const parsed = typeof value === "string" ? Number(value) : NaN;
  if (!Number.isInteger(parsed) || parsed < 0) return 0;
  return parsed;
}

function authorParam(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const author = value.replace(/\s+/g, " ").trim().slice(0, 80);
  return author || undefined;
}

function yearParam(value: unknown): number | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1800 || parsed > 2100) return undefined;
  return parsed;
}

function searchOptionsFromQuery(req: Request, isEnrichment: boolean): PaperSearchOptions {
  const sortValue = typeof req.query.sort === "string" ? req.query.sort : "";
  const sort: PaperSort | undefined = sortValue === "relevance" || sortValue === "citations" || sortValue === "year"
    ? sortValue
    : undefined;
  let yearFrom = yearParam(req.query.yearFrom);
  let yearTo = yearParam(req.query.yearTo);
  if (yearFrom && yearTo && yearFrom > yearTo) {
    const swap = yearFrom;
    yearFrom = yearTo;
    yearTo = swap;
  }
  const requestedLimit = positiveInt(req.query.limit);
  return {
    limit: requestedLimit > 0 ? Math.min(requestedLimit, 50) : (isEnrichment ? 8 : 20),
    offset: positiveInt(req.query.offset),
    yearFrom,
    yearTo,
    openAccess: req.query.openAccess === "1" || req.query.openAccess === "true",
    author: authorParam(req.query.author),
    sort,
    sourcePreference: sourcePreferenceParam(req.query.prefer),
  };
}

const SOURCE_IDS = new Set([
  "semantic_scholar",
  "openalex",
  "crossref",
  "pubmed",
  "arxiv",
  "doaj",
  "ieee",
]);

function sourcePreferenceParam(value: unknown): string[] | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const ids = value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => SOURCE_IDS.has(part));
  return ids.length ? ids : undefined;
}

export default router;
