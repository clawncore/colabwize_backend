import { createHash, randomBytes } from "node:crypto";
import { Router, type Request } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { authenticateExpressRequest } from "../../middleware/auth";

const router = Router();
const cookieName = "__Host-cw-orcid";
const cookieOptions = { httpOnly: true, secure: true, sameSite: "lax", path: "/" } as const;
const tokenPattern = /^[a-f0-9]{64}$/;
const idSchema = z.string().regex(/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/);
const tokenResponse = z.object({ orcid: idSchema });

function config() {
  const mode = process.env.ORCID_MODE;
  const clientId = process.env.ORCID_CLIENT_ID;
  const clientSecret = process.env.ORCID_CLIENT_SECRET;
  const redirectUri = process.env.ORCID_REDIRECT_URI;
  const returnUri = process.env.ORCID_SETTINGS_URL;
  if ((mode !== "sandbox" && mode !== "member") || !clientId || !clientSecret || !redirectUri || !returnUri) return null;
  try {
    if ([redirectUri, returnUri].some((value) => new URL(value).protocol !== "https:")) return null;
  } catch { return null; }
  const host = mode === "sandbox" ? "https://sandbox.orcid.org" : "https://orcid.org";
  return { mode, clientId, clientSecret, redirectUri, returnUri, host };
}

function userId(req: Request) {
  return (req as Request & { user?: { id?: string } }).user?.id;
}

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

router.use((_req, res, next) => {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  next();
});

router.get("/callback", async (req, res, next) => {
  const provider = config();
  if (!provider) { res.sendStatus(503); return; }
  const result = new URL(provider.returnUri);
  result.searchParams.set("orcid", "failed");
  const state = req.query.state;
  const browser = req.headers.cookie?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  const code = req.query.code;
  if (typeof state !== "string" || !tokenPattern.test(state) || !browser || !tokenPattern.test(browser)) {
    res.redirect(303, result.toString()); return;
  }
  try {
    const [session] = await prisma.$queryRaw<{ user_id: string }[]>`
      SELECT user_id FROM orcid_connection_states WHERE state_hash = ${hash(state)} AND browser_hash = ${hash(browser)}
        AND expires_at > now()
    `;
    if (!session) { res.redirect(303, result.toString()); return; }
    res.clearCookie(cookieName, cookieOptions);
    if (typeof code !== "string" || !code || code.length > 512) { res.redirect(303, result.toString()); return; }

    const response = await fetch(provider.host + "/oauth/token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: provider.clientId, client_secret: provider.clientSecret, redirect_uri: provider.redirectUri,
        grant_type: "authorization_code", code,
      }),
      signal: AbortSignal.timeout(8000),
      redirect: "error",
    }).catch(() => null);
    const linked = response?.ok ? tokenResponse.safeParse(await response.json().catch(() => null)) : null;
    if (!linked?.success) { res.redirect(303, result.toString()); return; }

    const inserted = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"orcid:" + session.user_id}, 0))`;
      const consumed = await tx.$executeRaw`
        DELETE FROM orcid_connection_states WHERE state_hash = ${hash(state)} AND browser_hash = ${hash(browser)}
          AND user_id = ${session.user_id} AND expires_at > now()
      `;
      if (!consumed) return 0;
      return tx.$executeRaw`
        INSERT INTO orcid_connections (user_id, orcid_id, environment)
        VALUES (${session.user_id}, ${linked.data.orcid}, ${provider.mode}) ON CONFLICT DO NOTHING
      `;
    });
    if (inserted) result.searchParams.set("orcid", "connected");
    res.redirect(303, result.toString());
  } catch (error) { next(error); }
});

router.use(authenticateExpressRequest);

router.get("/", async (req, res, next) => {
  const id = userId(req);
  if (!id) { res.sendStatus(401); return; }
  const provider = config();
  try {
    const [connection] = await prisma.$queryRaw`
      SELECT orcid_id, environment, connected_at FROM orcid_connections WHERE user_id = ${id}
    `;
    res.json({ success: true, data: { available: Boolean(provider), connection: connection ?? null } });
  } catch (error) { next(error); }
});

router.post("/authorize", async (req, res, next) => {
  const id = userId(req);
  const provider = config();
  if (!id) { res.sendStatus(401); return; }
  if (!provider) { res.status(503).json({ message: "ORCID connection is unavailable." }); return; }

  const state = randomBytes(32).toString("hex");
  const browser = randomBytes(32).toString("hex");
  try {
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"orcid:" + id}, 0))`;
      await tx.$executeRaw`DELETE FROM orcid_connection_states WHERE user_id = ${id} OR expires_at <= now()`;
      await tx.$executeRaw`
        INSERT INTO orcid_connection_states (state_hash, browser_hash, user_id, expires_at)
        VALUES (${hash(state)}, ${hash(browser)}, ${id}, now() + interval '10 minutes')
      `;
    });
    res.cookie(cookieName, browser, { ...cookieOptions, maxAge: 10 * 60 * 1000 });
    const authorize = new URL(provider.host + "/oauth/authorize");
    authorize.search = new URLSearchParams({
      client_id: provider.clientId, redirect_uri: provider.redirectUri, response_type: "code", scope: "/authenticate", state,
    }).toString();
    res.json({ success: true, data: { authorize_url: authorize.toString() } });
  } catch (error) { next(error); }
});

router.delete("/", async (req, res, next) => {
  const id = userId(req);
  if (!id) { res.sendStatus(401); return; }
  try {
    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"orcid:" + id}, 0))`;
      await tx.$executeRaw`DELETE FROM orcid_connection_states WHERE user_id = ${id}`;
      await tx.$executeRaw`DELETE FROM orcid_connections WHERE user_id = ${id}`;
    });
    res.json({ success: true });
  } catch (error) { next(error); }
});

export default router;
