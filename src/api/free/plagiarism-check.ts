/**
 * Free plagiarism check endpoint.
 *
 * Public (no auth) but rate-limited. Powers the free Plagiarism Checker page.
 * Compares the submitted text against real open sources (Wikipedia and open
 * access research papers) and only reports wording a source confirmed.
 */
import express, { Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import logger from "../../monitoring/logger";
import { checkSimilarity } from "../../services/similarityCheck";

const router = express.Router();

export const MAX_WORDS = 5000;

const bodySchema = z
  .object({
    text: z.string().optional(),
    content: z.string().optional(),
  })
  .transform((b) => (b.text ?? b.content ?? "").trim())
  .pipe(
    z
      .string()
      .min(1, "Paste some text to check.")
      .refine((t) => t.split(/\s+/).length <= MAX_WORDS, {
        message: `The free checker takes up to ${MAX_WORDS} words at a time.`,
      })
  );

const plagiarismLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) =>
    res.status(429).json({
      success: false,
      error: "You have used the free checks for this hour. Please try again later.",
      code: "RATE_LIMITED",
    }),
});

router.post("/plagiarism-check", plagiarismLimiter, async (req: Request, res: Response) => {
  const startedAt = Date.now();
  const parsed = bodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? "Invalid request",
    });
  }

  try {
    const report = await checkSimilarity(parsed.data);
    return res.json({
      success: true,
      data: { ...report, processingTime: Date.now() - startedAt },
    });
  } catch (err) {
    logger.error("Free plagiarism check failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return res.status(500).json({
      success: false,
      error: "The check failed. Please try again.",
    });
  }
});

export default router;
