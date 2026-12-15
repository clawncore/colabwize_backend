import { randomInt, randomUUID, createHmac, timingSafeEqual } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { Router, type Request } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { authenticateExpressRequest } from "../../middleware/auth";
import { sendEmail } from "../../services/email/baseMailer";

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

async function institutionFor(email: string) {
  const domain = email.slice(email.lastIndexOf("@") + 1);
  const labels = domain.split(".");
  const candidates = labels.slice(0, -1).map((_, index) => labels.slice(index).join("."));
  const [institution] = await prisma.$queryRaw<Institution[]>`
    SELECT institution_name, country_code FROM academic_domains
    WHERE domain = ANY(${candidates}::text[]) ORDER BY length(domain) DESC LIMIT 1
  `;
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
    const [data] = await prisma.$queryRaw<{
      status: "VERIFIED" | "PENDING" | "EXPIRED" | "UNVERIFIED";
      method: "ENROLLMENT" | "ACADEMIC_EMAIL" | "ORCID" | null;
    }[]>`
      WITH evidence AS (
        SELECT
          EXISTS (SELECT 1 FROM academic_document_reviews WHERE user_id = ${id}
            AND status = 'VERIFIED' AND enrollment_expires_at > now()) AS enrollment,
          EXISTS (SELECT 1 FROM academic_email_verifications WHERE user_id = ${id} AND expires_at > now()) AS academic_email,
          EXISTS (SELECT 1 FROM orcid_connections c JOIN user_surveys survey ON survey.user_id = c.user_id
            WHERE c.user_id = ${id} AND c.environment = 'member'
              AND survey.role IN ('Supervisor', 'Professor/Faculty')) AS orcid,
          EXISTS (SELECT 1 FROM academic_document_reviews WHERE user_id = ${id}
            AND status = 'PENDING_REVIEW' AND review_deadline > now()) AS pending,
          (EXISTS (SELECT 1 FROM academic_email_verifications WHERE user_id = ${id} AND expires_at <= now())
            OR EXISTS (SELECT 1 FROM academic_document_reviews WHERE user_id = ${id} AND
              ((status = 'VERIFIED' AND enrollment_expires_at <= now())
                OR (status = 'PENDING_REVIEW' AND review_deadline <= now()) OR status = 'EXPIRED'))) AS expired
      )
      SELECT CASE WHEN enrollment OR academic_email OR orcid THEN 'VERIFIED'
        WHEN pending THEN 'PENDING' WHEN expired THEN 'EXPIRED' ELSE 'UNVERIFIED' END AS status,
        CASE WHEN enrollment THEN 'ENROLLMENT' WHEN academic_email THEN 'ACADEMIC_EMAIL' WHEN orcid THEN 'ORCID' END AS method
      FROM evidence
    `;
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
    const mx = await resolver.resolveMx(domain).catch(() => []);
    if (!mx.some(({ exchange }) => exchange && exchange !== ".")) {
      res.status(422).json({ message: "Could not verify mail service for this domain." }); return;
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
      if (quota.user_count >= 3n || quota.email_count >= 3n) return false;
      await tx.$executeRaw`UPDATE academic_email_challenges SET consumed_at = now() WHERE user_id = ${id} AND consumed_at IS NULL`;
      await tx.$executeRaw`
        INSERT INTO academic_email_challenges (id, user_id, email_key, otp_digest, expires_at)
        VALUES (${challengeId}::uuid, ${id}, ${emailKey}, ${otpDigest}, now() + interval '10 minutes')
      `;
      return true;
    });
    if (!issued) { res.status(429).json({ message: "Too many codes requested. Try again later." }); return; }

    const sent = await sendEmail({
      from: "NOTIFICATIONS", to: email, subject: "Verify your ColabWize institutional email",
      html: `<p>Your ColabWize verification code: ${code}</p><p>This code expires in 10 minutes.</p>`,
      text: `Your ColabWize verification code: ${code}. This code expires in 10 minutes.`,
    });
    if (!sent.success) {
      await prisma.$executeRaw`UPDATE academic_email_challenges SET consumed_at = now() WHERE id = ${challengeId}::uuid`;
      res.status(503).json({ message: "Could not send the verification code." }); return;
    }
    res.json({ success: true, data: { ...institution, otp_sent: true } });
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
