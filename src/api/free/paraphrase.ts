/**
 * Free paraphrase endpoint.
 *
 * Public (no auth) but rate-limited. Powers the free Paraphrasing Tool page.
 * The rewrite is checked against the original (numbers, citations and locked
 * words) and anything that was lost is returned as a warning.
 */
import express, { Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import logger from "../../monitoring/logger";
import {
  LANGUAGE_INSTRUCTIONS,
  PARAPHRASE_MODES,
  ParaphraseUnavailableError,
  cleanLockedWords,
  paraphrase,
} from "../../services/paraphrase";

const router = express.Router();

export const MAX_WORDS = 1000;
const MAX_CHARS = 9000;

const bodySchema = z.object({
  text: z
    .string()
    .trim()
    .min(1, "Paste some text to paraphrase.")
    .max(MAX_CHARS, "That text is too long for the free tool.")
    .refine((t) => t.split(/\s+/).length <= MAX_WORDS, {
      message: `The free paraphraser takes up to ${MAX_WORDS} words at a time.`,
    }),
  mode: z.enum(PARAPHRASE_MODES).default("standard"),
  language: z
    .string()
    .default("English (US)")
    .refine((l) => l in LANGUAGE_INSTRUCTIONS, { message: "That language is not supported." }),
  freezeWords: z.array(z.string().max(80)).max(20).default([]),
});

const paraphraseLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) =>
    res.status(429).json({
      success: false,
      error: "You have used the free rewrites for this hour. Please try again later.",
      code: "RATE_LIMITED",
    }),
});

router.post("/paraphrase", paraphraseLimiter, async (req: Request, res: Response) => {
  const parsed = bodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return res.status(400).json({
      success: false,
      error: parsed.error.issues[0]?.message ?? "Invalid request",
    });
  }

  const { text, mode, language, freezeWords } = parsed.data;

  try {
    const result = await paraphrase({ text, mode, language, lockedWords: cleanLockedWords(freezeWords) });
    return res.json({
      success: true,
      data: { original: text, rewritten: result.rewritten, mode, warnings: result.warnings, checked: result.checked },
    });
  } catch (err) {
    if (err instanceof ParaphraseUnavailableError) {
      return res.status(503).json({
        success: false,
        error: "The paraphraser is busy or unavailable. Please try again in a few minutes.",
      });
    }
    logger.error("Free paraphrase failed", { error: err instanceof Error ? err.message : String(err) });
    return res.status(500).json({ success: false, error: "The rewrite failed. Please try again." });
  }
});

export default router;
