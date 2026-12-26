import { randomInt, randomUUID, createHmac, timingSafeEqual } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { Router, type Request } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { authenticateExpressRequest } from "../../middleware/auth";
import { sendAcademicEmailOTP } from "../../services/email/authEmails";
import { getAccountVerification } from "../../services/accountVerification";

const router = Router();
const resolver = new Resolver({ timeout: 2000, tries: 2 });
const emailSchema = z.string().trim().toLowerCase().max(254).email();
const emailInput = z.object({ academic_email: emailSchema });
const confirmInput = emailInput.extend({ otp_code: z.string().regex(/^\d{6}$/) });

type Institution = { institution_name: string; country_code: string };
type Challenge = { id: string; otp_digest: string };
type Verification = Institution & { verified_at: Date; expires_at: Date };

function userId(req: Request) {
  return (req as Request & { user?: { id?: string } }).user?.id;
}

function digest(secret: string, ...values: string[]) {
  return createHmac("sha256", secret).update(JSON.stringify(values)).digest("hex");
}

const devMode =
  process.env.NODE_ENV !== "production" &&
  process.env.ACADEMIC_VERIFICATION_DEV_MODE === "1";

async function institutionFor(email: string) {
  const domain = email.slice(email.lastIndexOf("@") + 1);
  const labels = domain.split(".");
  const candidates = labels.slice(0, -1).map((_, index) => labels.slice(index).join("."));
  const [institution] = await prisma.$queryRaw<Institution[]>`
    SELECT institution_name, country_code FROM academic_domains
    WHERE domain = ANY(${candidates}::text[]) ORDER BY length(domain) DESC LIMIT 1
  `;
  if (institution) return institution;
  // Local testing: accept any mailbox when DEV_MODE is on
  if (devMode) {
    return { institution_name: "Development University", country_code: "IN" };
  }
  return institution;
}

router.use(authenticateExpressRequest, (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

router.get("/status", async (req, res, next) => {
  const id = userId(req);
  if (!id) { res.sendStatus(401); return; }
  try {
    const [verification] = await prisma.$queryRaw<Verification[]>`
      SELECT institution_name, country_code, verified_at, expires_at
      FROM academic_email_verifications WHERE user_id = ${id}
    `;
    res.json({ success: true, data: verification
      ? { ...verification, status: verification.expires_at > new Date() ? "VERIFIED" : "EXPIRED", method: "ACADEMIC_EMAIL" }
      : { status: "UNVERIFIED" } });
  } catch (error) { next(error); }
});

router.get("/account-status", async (req, res, next) => {
  const id = userId(req);
  if (!id) { res.sendStatus(401); return; }
  try {
    const data = await getAccountVerification(id);
    res.json({ success: true, data });
  } catch (error) { next(error); }
});

router.post("/email/initiate", async (req, res, next) => {
  const id = userId(req);
  const input = emailInput.safeParse(req.body);
  const secret = process.env.ACADEMIC_VERIFICATION_SECRET;
  if (!id) { res.sendStatus(401); return; }
  if (!input.success) { res.status(400).json({ message: "Enter a valid institutional email." }); return; }
  if (!secret || secret.length < 32) { res.status(503).json({ message: "Institutional email verification is unavailable." }); return; }

  const email = input.data.academic_email;
  const emailKey = digest(secret, "email", email);
  const challengeId = randomUUID();
  const code = String(randomInt(1_000_000)).padStart(6, "0");
  const otpDigest = digest(secret, "otp", challengeId, id, email, code);

  try {
    const institution = await institutionFor(email);
    if (!institution) { res.status(422).json({ message: "This email domain is outside the academic registry." }); return; }
    const domain = email.slice(email.lastIndexOf("@") + 1);
    if (!devMode) {
      const mx = await resolver.resolveMx(domain).catch(() => []);
      if (!mx.some(({ exchange }) => exchange && exchange !== ".")) {
        res.status(422).json({ message: "Could not verify mail service for this domain." }); return;
      }
    }

    const issued = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"academic:user:" + id}, 0))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"academic:email:" + emailKey}, 0))`;
      const [quota] = await tx.$queryRaw<{ user_count: bigint; email_count: bigint }[]>`
        SELECT count(*) FILTER (WHERE user_id = ${id}) AS user_count,
          count(*) FILTER (WHERE email_key = ${emailKey}) AS email_count
        FROM academic_email_challenges
        WHERE created_at > now() - interval '1 hour' AND (user_id = ${id} OR email_key = ${emailKey})
      `;
      // Prod: 3/hour. Local DEV_MODE: higher so student-verify testing isn't blocked.
      const maxPerHour = BigInt(devMode ? 30 : 3);
      if (quota.user_count >= maxPerHour || quota.email_count >= maxPerHour) return false;
      await tx.$executeRaw`UPDATE academic_email_challenges SET consumed_at = now() WHERE user_id = ${id} AND consumed_at IS NULL`;
      await tx.$executeRaw`
        INSERT INTO academic_email_challenges (id, user_id, email_key, otp_digest, expires_at)
        VALUES (${challengeId}::uuid, ${id}, ${emailKey}, ${otpDigest}, now() + interval '10 minutes')
      `;
      return true;
    });
    if (!issued) { res.status(429).json({ message: "Too many codes requested. Try again later." }); return; }

    if (devMode) {
      console.log(`[academic-verify DEV] OTP for ${email}: ${code}`);
    }
    const mailed = await sendAcademicEmailOTP(
      email,
      code,
      institution.institution_name,
    );
    if (!mailed) {
      if (devMode) {
        // Still allow testing when mailer isn't configured — code is in server logs + response
        res.json({
          success: true,
          data: {
            ...institution,
            otp_sent: false,
            dev_otp_logged: true,
            dev_otp: code,
          },
        });
        return;
      }
      await prisma.$executeRaw`UPDATE academic_email_challenges SET consumed_at = now() WHERE id = ${challengeId}::uuid`;
      res.status(503).json({ message: "Could not send the verification code." });
      return;
    }
    res.json({
      success: true,
      data: {
        ...institution,
        otp_sent: true,
        // Local testing only — school inboxes often delay/block transactional mail
        ...(devMode ? { dev_otp: code } : {}),
      },
    });
  } catch (error) { next(error); }
});

router.post("/email/confirm", async (req, res, next) => {
  const id = userId(req);
  const input = confirmInput.safeParse(req.body);
  const secret = process.env.ACADEMIC_VERIFICATION_SECRET;
  if (!id) { res.sendStatus(401); return; }
  if (!input.success) { res.status(400).json({ message: "Enter your institutional email and six-digit code." }); return; }
  if (!secret || secret.length < 32) { res.status(503).json({ message: "Institutional email verification is unavailable." }); return; }
  const { academic_email: email, otp_code: code } = input.data;
  const emailKey = digest(secret, "email", email);

  try {
    const institution = await institutionFor(email);
    if (!institution) { res.status(422).json({ message: "This email domain is outside the academic registry." }); return; }
    const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"academic:user:" + id}, 0))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"academic:email:" + emailKey}, 0))`;
      const [challenge] = await tx.$queryRaw<Challenge[]>`
        SELECT id, otp_digest FROM academic_email_challenges
        WHERE user_id = ${id} AND email_key = ${emailKey} AND consumed_at IS NULL
          AND attempts < 5 AND expires_at > now() ORDER BY created_at DESC LIMIT 1 FOR UPDATE
      `;
      if (!challenge) return null;
      const expected = digest(secret, "otp", challenge.id, id, email, code);
      if (!timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(challenge.otp_digest, "hex"))) {
        await tx.$executeRaw`UPDATE academic_email_challenges SET attempts = attempts + 1 WHERE id = ${challenge.id}::uuid`;
        return null;
      }

      const [owner] = await tx.$queryRaw<{ user_id: string }[]>`
        SELECT user_id FROM academic_email_verifications WHERE academic_email = ${email}
      `;
      await tx.$executeRaw`UPDATE academic_email_challenges SET consumed_at = now() WHERE id = ${challenge.id}::uuid`;
      if (owner && owner.user_id !== id) return "duplicate";
      const [verification] = await tx.$queryRaw<Verification[]>`
        INSERT INTO academic_email_verifications (user_id, academic_email, institution_name, country_code, expires_at)
        VALUES (${id}, ${email}, ${institution.institution_name}, ${institution.country_code}, now() + interval '365 days')
        ON CONFLICT (user_id) DO UPDATE SET
          academic_email = EXCLUDED.academic_email, institution_name = EXCLUDED.institution_name,
          country_code = EXCLUDED.country_code, verified_at = now(), expires_at = EXCLUDED.expires_at
        RETURNING institution_name, country_code, verified_at, expires_at
      `;
      await tx.$executeRaw`INSERT INTO academic_verification_audit (user_id, action) VALUES (${id}, 'ACADEMIC_EMAIL_VERIFIED')`;
      return verification;
    });
    if (result === "duplicate") { res.status(409).json({ message: "This institutional email is already linked to an account." }); return; }
    if (!result) { res.status(400).json({ message: "Invalid or expired verification code." }); return; }
    res.json({ success: true, data: { ...result, status: "VERIFIED", method: "ACADEMIC_EMAIL" } });
  } catch (error) { next(error); }
});

export default router;
