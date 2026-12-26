/**
 * Free citation lookup endpoint.
 *
 * Public (no auth) but rate-limited. Resolves DOI / ISBN / URL / patent number /
 * title text to real CSL-JSON metadata for the free Citation Generator.
 */
import express, { Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import logger from "../../monitoring/logger";
import { LookupError, lookupCitation } from "../../services/citationLookup";

const router = express.Router();

const bodySchema = z.object({
  query: z.string().trim().min(1, "Enter something to look up").max(500, "That input is too long"),
  type: z.enum(["auto", "journal", "book", "web", "patent", "report"]).default("auto"),
});

const citeLookupLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) =>
    res.status(429).json({
      success: false,
      error: "You've looked up a lot of sources. Please wait a few minutes, or add the source manually.",
      code: "RATE_LIMITED",
    }),
});

router.post("/cite-lookup", citeLookupLimiter, async (req: Request, res: Response) => {
  const parsed = bodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? "Invalid request",
    });
  }

  try {
    const result = await lookupCitation(parsed.data.query, parsed.data.type);
    return res.json({ success: true, data: result });
  } catch (err) {
    if (err instanceof LookupError) {
      return res.status(err.status).json({ success: false, error: err.message });
    }
    logger.error("cite-lookup failed", { error: err instanceof Error ? err.message : String(err) });
    return res.status(500).json({
      success: false,
      error: "Something went wrong looking that up. Please try again or add the source manually.",
    });
  }
});

export default router;
