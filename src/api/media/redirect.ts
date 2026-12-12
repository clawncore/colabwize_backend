import { Router, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { isSafeObjectKey, R2Storage } from "../../services/r2Storage";
import logger from "../../monitoring/logger";

const router = Router();

const mediaLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 600,
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * GET /api/media/*
 * Redirects to a short-lived R2 URL. The object key is the capability.
 * Manuscripts store this stable address; the bucket stays private.
 */
router.get("/*", mediaLimiter, async (req: Request, res: Response) => {
  const raw = req.params[0] || "";
  let key = raw;
  try {
    key = raw
      .split("/")
      .map((part) => decodeURIComponent(part))
      .join("/");
  } catch {
    return res.status(400).json({ success: false, message: "Invalid media path" });
  }

  if (!isSafeObjectKey(key) || !R2Storage.enabled()) {
    return res.status(404).json({ success: false, message: "File not found" });
  }

  try {
    const signedUrl = await R2Storage.presignGet(key, 120);
    res.setHeader("Cache-Control", "private, max-age=60");
    return res.redirect(302, signedUrl);
  } catch (error) {
    logger.error("Media redirect failed", {
      error: error instanceof Error ? error.message : "unknown",
    });
    return res.status(404).json({ success: false, message: "File not found" });
  }
});

export default router;
