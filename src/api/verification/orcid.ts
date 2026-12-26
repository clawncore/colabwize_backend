import { createHash, randomBytes } from "node:crypto";
import { Router, type Request } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { authenticateExpressRequest } from "../../middleware/auth";

const router = Router();
const cookieName = "__Host-cw-orcid";
const returnCookie = "__Host-cw-orcid-return";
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

function cookieValue(header: string | undefined, name: string) {
  return header?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(name + "="))?.slice(name.length + 1);
}

function safeReturn(value: unknown, origin: string) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
  if (value !== "/onboarding" && !value.startsWith("/dashboard/settings")) return null;
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin) return null;
    return url;
  } catch {
    return null;
  }
}

router.use((_req, res, next) => {
  res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  next();
});

router.get("/callback", async (req, res, next) => {
  const provider = config();
  if (!provider) { res.sendStatus(503); return; }
  const preferred = safeReturn(
    decodeURIComponent(cookieValue(req.headers.cookie, returnCookie) || ""),
    new URL(provider.returnUri).origin,
  );
  const result = preferred ?? new URL(provider.returnUri);
  res.clearCookie(returnCookie, cookieOptions);
  result.searchParams.set("orcid", "failed");
  const state = req.query.state;
  const browser = cookieValue(req.headers.cookie, cookieName);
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

/** ISO 7064 11,2 check digit used by ORCID iDs. */
function orcidChecksumOk(id: string) {
  const digits = id.replace(/-/g, "");
  let total = 0;
  for (const char of digits.slice(0, 15)) total = (total + Number(char)) * 2;
  const remainder = total % 11;
  const result = (12 - remainder) % 11;
  return digits[15] === (result === 10 ? "X" : String(result));
}

function normalizeOrcid(value: unknown) {
  if (typeof value !== "string") return null;
  const bare = value.trim().replace(/^https?:\/\/(www\.)?orcid\.org\//i, "").replace(/\/$/, "");
  const compact = bare.replace(/[-\s]/g, "").toUpperCase();
  if (!/^\d{15}[\dX]$/.test(compact)) return null;
  const id = compact.replace(/(.{4})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4");
  return idSchema.safeParse(id).success && orcidChecksumOk(id) ? id : null;
}

// The user types their own iD. This is a claim, not proof of ownership; admins open the public profile to check it.
router.put("/id", async (req, res, next) => {
  const id = userId(req);
  if (!id) { res.sendStatus(401); return; }
  const orcid = normalizeOrcid(req.body?.orcid_id);
  if (!orcid) { res.status(422).json({ message: "Enter a valid ORCID iD, like 0000-0002-1825-0097." }); return; }
  try {
    // Once a researcher's paper has been approved, their ORCID iD is part of
    // what was verified, so it can no longer be changed here.
    const [locked] = await prisma.$queryRaw<{ orcid_id: string }[]>`
      SELECT us.orcid_id FROM user_surveys us
      WHERE us.user_id = ${id} AND us.orcid_id IS NOT NULL AND us.orcid_id <> ${orcid}
        AND EXISTS (
          SELECT 1 FROM academic_document_reviews r
          WHERE r.user_id = us.user_id AND r.document_kind = 'RESEARCHER_PAPER'
            AND r.status = 'VERIFIED' AND r.enrollment_expires_at > now())
    `;
    if (locked) {
      res.status(409).json({ message: "Your ORCID iD is verified and cannot be changed. Contact support if it is wrong." });
      return;
    }
    await prisma.$executeRaw`
      INSERT INTO user_surveys (id, user_id, orcid_id)
      VALUES (gen_random_uuid()::text, ${id}, ${orcid})
      ON CONFLICT (user_id) DO UPDATE SET orcid_id = EXCLUDED.orcid_id
    `;
    res.json({ success: true, data: { orcid_id: orcid } });
  } catch (error) { next(error); }
});

router.get("/id", async (req, res, next) => {
  const id = userId(req);
  if (!id) { res.sendStatus(401); return; }
  try {
    const [row] = await prisma.$queryRaw<{ orcid_id: string | null }[]>`
      SELECT orcid_id FROM user_surveys WHERE user_id = ${id}
    `;
    res.json({ success: true, data: { orcid_id: row?.orcid_id ?? null } });
  } catch (error) { next(error); }
});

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
    const returnTo = safeReturn(req.body?.return_to, new URL(provider.returnUri).origin);
    if (returnTo) {
      res.cookie(returnCookie, encodeURIComponent(returnTo.pathname + returnTo.search), {
        ...cookieOptions,
        maxAge: 10 * 60 * 1000,
      });
    }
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
