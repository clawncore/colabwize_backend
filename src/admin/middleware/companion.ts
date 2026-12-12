import { createHmac, timingSafeEqual } from "crypto";
import type { RequestHandler } from "express";

export function companionRequired(email: string) {
  const configuredEmail = process.env.ADMIN_COMPANION_EMAIL?.trim().toLowerCase();
  return Boolean(configuredEmail && email.trim().toLowerCase() === configuredEmail);
}

export const requireCompanion: RequestHandler = (req, res, next) => {
  const key = process.env.ADMIN_COMPANION_SECRET || "";
  const timestamp = req.get("X-Admin-Timestamp") || "";
  const signature = req.get("X-Admin-Signature") || "";
  if (!/^[a-f0-9]{64}$/i.test(key) || !/^\d{13}$/.test(timestamp) ||
      Math.abs(Date.now() - Number(timestamp)) > 30_000 ||
      !/^[a-f0-9]{64}$/i.test(signature)) {
    res.status(401).json({ success: false, error: "Device authentication required" });
    return;
  }
  const rawBody = (req as typeof req & { rawBody?: Buffer }).rawBody;
  const body = req.method === "GET" ? "" : rawBody?.toString("utf8") ?? "";
  const message = [timestamp, req.method, req.originalUrl, body].join("\n");
  const expected = createHmac("sha256", Buffer.from(key, "hex")).update(message).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) {
    res.status(401).json({ success: false, error: "Invalid device signature" });
    return;
  }
  res.set("Cache-Control", "no-store");
  next();
};

