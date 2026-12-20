import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { Router, type Request, type Response, type NextFunction } from "express";
import type { Prisma } from "@prisma/client";
import multer from "multer";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { authenticateExpressRequest } from "../../middleware/auth";
import { isPlatformAdmin, type AdminRole, type AdminUser } from "../../admin/middleware/platformAdmin";
import {
  sendResearcherVerificationApprovedEmail,
  sendResearcherVerificationRejectedEmail,
  sendStudentVerificationApprovedEmail,
  sendStudentVerificationRejectedEmail,
} from "../../services/email/authEmails";

export const documentVerificationRouter = Router();
export const adminDocumentVerificationRouter = Router();

const receiveDocument = multer({
  storage: multer.memoryStorage(),
  limits: { files: 1, fields: 3, fieldSize: 512, fileSize: 5 * 1024 * 1024, parts: 4 },
}).single("document");

const receiveResearcherPaper = multer({
  storage: multer.memoryStorage(),
  limits: { files: 1, fields: 4, fieldSize: 1024, fileSize: 5 * 1024 * 1024, parts: 6 },
}).single("document");

const doiPattern = /^10\.\d{4,9}\/[-._;()/:A-Z0-9]+$/i;

const claims = z.object({
  institution: z.string().trim().min(2).max(255),
  kind: z.enum(["STUDENT_ID", "ENROLLMENT_LETTER", "TUITION_RECEIPT"]),
});
const REJECT_REASON_IDS = [
  "BLURRY_IMAGE",
  "NAME_MISMATCH",
  "SCHOOL_MISMATCH",
  "DATE_MISSING",
  "DOCUMENT_EXPIRED",
  "WRONG_DOCUMENT",
  "CROPPED_CUTOFF",
  "SUSPECTED_ALTERED",
] as const;

const REJECT_REASON_LABELS: Record<(typeof REJECT_REASON_IDS)[number], string> = {
  BLURRY_IMAGE: "Photo is blurry or hard to read",
  NAME_MISMATCH: "Name on the document doesn’t match the account",
  SCHOOL_MISMATCH: "School on the document doesn’t match the claim",
  DATE_MISSING: "No current enrollment date is visible",
  DOCUMENT_EXPIRED: "Document looks expired or out of date",
  WRONG_DOCUMENT: "Not a valid student ID or enrollment document",
  CROPPED_CUTOFF: "Important details are cut off",
  SUSPECTED_ALTERED: "Document looks edited or not authentic",
};

const decision = z
  .object({
    decision: z.enum(["APPROVE", "REJECT"]),
    reasons: z.array(z.enum(REJECT_REASON_IDS)).max(8).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.decision === "REJECT" && (!value.reasons || value.reasons.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Pick at least one rejection reason.",
        path: ["reasons"],
      });
    }
  });
const identifier = z.string().uuid();
const documentSignatures = [
  { mime: "image/png", signature: Buffer.from("89504e470d0a1a0a", "hex"), extension: "png" },
  { mime: "image/jpeg", signature: Buffer.from("ffd8ff", "hex"), extension: "jpg" },
  { mime: "application/pdf", signature: Buffer.from("%PDF-"), extension: "pdf" },
];

type ReviewRequest = Request & { user?: { id?: string }; adminRole?: AdminRole; adminUser?: AdminUser };

function evidenceKey() {
  const encoded = process.env.ACADEMIC_DOCUMENT_KEY;
  return encoded && /^[0-9a-f]{64}$/i.test(encoded) ? Buffer.from(encoded, "hex") : null;
}

function encrypt(document: Buffer, reviewId: string, key: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(reviewId));
  const encrypted = Buffer.concat([cipher.update(document), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
}

function decrypt(value: Uint8Array, reviewId: string, key: Buffer) {
  const data = Buffer.from(value);
  const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
  decipher.setAAD(Buffer.from(reviewId));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
}

function noStore(_req: Request, res: Response, next: NextFunction) {
  res.set("Cache-Control", "private, no-store");
  next();
}

documentVerificationRouter.use(authenticateExpressRequest, noStore);
adminDocumentVerificationRouter.use(isPlatformAdmin, noStore, (req: ReviewRequest, res, next) => {
  if (!req.adminUser || !["admin", "super_admin"].includes(req.adminRole ?? "")) {
    res.status(403).json({ message: "Academic document review requires administrator access." });
    return;
  }
  next();
});

documentVerificationRouter.get("/", async (req: ReviewRequest, res, next) => {
  if (!req.user?.id) { res.sendStatus(401); return; }
  try {
    const values = await prisma.$queryRaw`
      SELECT id, institution_name, document_kind, created_at, enrollment_expires_at,
        CASE WHEN (status = 'PENDING_REVIEW' AND review_deadline <= now())
          OR (status = 'VERIFIED' AND enrollment_expires_at <= now()) THEN 'EXPIRED' ELSE status END AS status
      FROM academic_document_reviews WHERE user_id = ${req.user.id}
      ORDER BY created_at DESC LIMIT 3
    `;
    res.json({ success: true, data: values });
  } catch (error) { next(error); }
});

documentVerificationRouter.post("/", (req, res, next) => {
  if (!evidenceKey()) { res.status(503).json({ message: "Academic document uploads are unavailable." }); return; }
  receiveDocument(req, res, (error) => {
    if (error) { res.status(400).json({ message: "Upload one JPEG, PNG, or PDF up to 5 MB." }); return; }
    next();
  });
}, async (req: ReviewRequest, res, next) => {
  const userId = req.user?.id;
  const key = evidenceKey();
  const input = claims.safeParse(req.body);
  if (!userId) { res.sendStatus(401); return; }
  if (!key) { res.sendStatus(503); return; }

  const document = req.file;
  const format = document && documentSignatures.find(({ mime, signature }) =>
    mime === document.mimetype && document.buffer.subarray(0, signature.length).equals(signature)
  );
  if (!input.success || !document || !format) {
    res.status(400).json({ message: "Choose a document type, enter your university, and upload a valid JPEG, PNG, or PDF." });
    return;
  }

  try {
    const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"academic:document:" + userId}, 0))`;
      const [quota] = await tx.$queryRaw<{ count: bigint; pending: boolean }[]>`
        SELECT count(*) AS count,
          coalesce(bool_or(status = 'PENDING_REVIEW' AND review_deadline > now()), false) AS pending
        FROM academic_document_reviews WHERE user_id = ${userId} AND created_at > now() - interval '30 days'
      `;
      if (quota.pending) return "PENDING";
      if (quota.count >= 3n) return "LIMIT";
      const [user] = await tx.$queryRaw<{ full_name: string | null }[]>`SELECT full_name FROM users WHERE id = ${userId}`;
      if (!user?.full_name?.trim()) return "NAME";
      const id = randomUUID();
      const ciphertext = encrypt(document.buffer, id, key);
      await tx.$executeRaw`
        INSERT INTO academic_document_reviews (id, user_id, claimed_name, institution_name, document_kind)
        VALUES (${id}::uuid, ${userId}, ${user.full_name.trim()}, ${input.data.institution}, ${input.data.kind})
      `;
      await tx.$executeRaw`
        INSERT INTO academic_document_evidence (review_id, mime_type, ciphertext)
        VALUES (${id}::uuid, ${format.mime}, ${ciphertext})
      `;
      return { id, institution_name: input.data.institution, document_kind: input.data.kind, status: "PENDING_REVIEW" };
    });
    if (result === "PENDING") { res.status(409).json({ message: "You already have a document awaiting review." }); return; }
    if (result === "LIMIT") { res.status(429).json({ message: "You can submit up to three documents in 30 days." }); return; }
    if (result === "NAME") { res.status(422).json({ message: "Add your full name to your profile before submitting a document." }); return; }
    res.status(201).json({ success: true, data: result });
  } catch (error) { next(error); }
});

documentVerificationRouter.post("/researcher", (req, res, next) => {
  receiveResearcherPaper(req, res, (error) => {
    if (error) { res.status(400).json({ message: "Upload one JPEG, PNG, or PDF up to 5 MB, or send a DOI." }); return; }
    next();
  });
}, async (req: ReviewRequest, res, next) => {
  const userId = req.user?.id;
  if (!userId) { res.sendStatus(401); return; }
  const rawDoi = typeof req.body?.doi === "string" ? req.body.doi.trim() : "";
  const doi = rawDoi.replace(/^https?:\/\/(dx\.)?doi\.org\//i, "");
  const institution = typeof req.body?.institution === "string" ? req.body.institution.trim().slice(0, 255) : "";
  const document = req.file;
  const format = document && documentSignatures.find(({ mime, signature }) =>
    mime === document.mimetype && document.buffer.subarray(0, signature.length).equals(signature)
  );
  if (document && !format) {
    res.status(400).json({ message: "The paper must be a JPEG, PNG, or PDF." });
    return;
  }
  if (!doi && !format) {
    res.status(400).json({ message: "Enter the DOI of your latest paper, or upload the paper." });
    return;
  }
  if (doi && !doiPattern.test(doi)) {
    res.status(400).json({ message: "Enter a DOI like 10.1000/example." });
    return;
  }
  const key = evidenceKey();
  if (format && !key) { res.status(503).json({ message: "Paper uploads are unavailable. Send the DOI instead." }); return; }

  try {
    const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"academic:document:" + userId}, 0))`;
      const [orcid] = await tx.$queryRaw<{ orcid_id: string }[]>`
        SELECT orcid_id FROM user_surveys WHERE user_id = ${userId} AND orcid_id IS NOT NULL
      `;
      if (!orcid?.orcid_id) return "ORCID";
      const [quota] = await tx.$queryRaw<{ pending: boolean }[]>`
        SELECT coalesce(bool_or(status = 'PENDING_REVIEW' AND review_deadline > now()), false) AS pending
        FROM academic_document_reviews WHERE user_id = ${userId}
      `;
      if (quota.pending) return "PENDING";
      const [user] = await tx.$queryRaw<{ full_name: string | null }[]>`SELECT full_name FROM users WHERE id = ${userId}`;
      if (!user?.full_name?.trim()) return "NAME";
      const id = randomUUID();
      const reference = [institution, doi ? `DOI ${doi}` : ""].filter(Boolean).join(" · ") || "Paper upload";
      await tx.$executeRaw`
        INSERT INTO academic_document_reviews (id, user_id, claimed_name, institution_name, document_kind)
        VALUES (${id}::uuid, ${userId}, ${user.full_name.trim()}, ${reference}, ${"RESEARCHER_PAPER"})
      `;
      if (format && key && document) {
        const ciphertext = encrypt(document.buffer, id, key);
        await tx.$executeRaw`
          INSERT INTO academic_document_evidence (review_id, mime_type, ciphertext)
          VALUES (${id}::uuid, ${format.mime}, ${ciphertext})
        `;
      }
      return { id, document_kind: "RESEARCHER_PAPER", status: "PENDING_REVIEW", orcid_id: orcid.orcid_id };
    });
    if (result === "ORCID") { res.status(422).json({ message: "Add your ORCID iD before sending your paper." }); return; }
    if (result === "PENDING") { res.status(409).json({ message: "You already have a submission awaiting review." }); return; }
    if (result === "NAME") { res.status(422).json({ message: "Add your full name to your profile before submitting." }); return; }
    res.status(201).json({ success: true, data: result });
  } catch (error) { next(error); }
});

adminDocumentVerificationRouter.get("/", async (_req, res, next) => {
  try {
    const data = await prisma.$queryRaw`
      SELECT
        r.id,
        r.user_id,
        r.claimed_name,
        r.institution_name,
        r.document_kind,
        r.created_at,
        r.review_deadline,
        e.mime_type,
        COALESCE(us.orcid_id, oc.orcid_id) AS orcid_id,
        u.email AS account_email,
        aev.academic_email,
        aev.institution_name AS email_institution_name,
        CASE
          WHEN aev.user_id IS NOT NULL AND aev.expires_at > now() THEN true
          ELSE false
        END AS school_email_verified
      FROM academic_document_reviews r
      LEFT JOIN academic_document_evidence e ON e.review_id = r.id
      LEFT JOIN orcid_connections oc ON oc.user_id = r.user_id
      LEFT JOIN user_surveys us ON us.user_id = r.user_id
      JOIN users u ON u.id = r.user_id
      LEFT JOIN academic_email_verifications aev ON aev.user_id = r.user_id
      WHERE r.status = 'PENDING_REVIEW' AND r.review_deadline > now()
      ORDER BY r.created_at ASC
      LIMIT 50
    `;
    res.json({ success: true, data });
  } catch (error) { next(error); }
});

adminDocumentVerificationRouter.get("/:id/evidence", async (req, res, next) => {
  const parsed = identifier.safeParse(req.params.id);
  if (!parsed.success) { res.sendStatus(404); return; }
  const id = parsed.data;
  const key = evidenceKey();
  if (!key) { res.sendStatus(503); return; }
  const inline = req.query.inline === "1" || req.query.inline === "true";
  try {
    const [evidence] = await prisma.$queryRaw<{ mime_type: string; ciphertext: Uint8Array }[]>`
      SELECT e.mime_type, e.ciphertext FROM academic_document_evidence e
      JOIN academic_document_reviews r ON r.id = e.review_id
      WHERE r.id = ${id}::uuid AND r.status = 'PENDING_REVIEW' AND r.review_deadline > now()
    `;
    const format = documentSignatures.find(({ mime }) => mime === evidence?.mime_type);
    if (!format || !evidence) { res.sendStatus(404); return; }
    const bytes = decrypt(evidence.ciphertext, id, key);
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Cache-Control", "private, no-store");
    if (inline) {
      res.type(format.mime);
      res.set("Content-Disposition", `inline; filename="enrollment-evidence.${format.extension}"`);
      res.send(bytes);
      return;
    }
    res.type("application/octet-stream");
    res.attachment("enrollment-evidence." + format.extension);
    res.send(bytes);
  } catch (error) { next(error); }
});

adminDocumentVerificationRouter.post("/:id/decide", async (req: ReviewRequest, res, next) => {
  const id = identifier.safeParse(req.params.id);
  const input = decision.safeParse(req.body);
  if (!id.success || !input.success || !req.adminUser) { res.sendStatus(400); return; }
  const adminId = req.adminUser.userId;
  const status = input.data.decision === "APPROVE" ? "VERIFIED" : "REJECTED";
  const reasonIds = input.data.reasons ?? [];
  const reasonLabels = reasonIds.map((id) => REJECT_REASON_LABELS[id]);
  const auditAction =
    status === "VERIFIED"
      ? "DOCUMENT_APPROVED_AND_PURGED"
      : `DOCUMENT_REJECTED_AND_PURGED:${reasonIds.join(",")}`;
  try {
    const updated = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const [review] = await tx.$queryRaw<{
        user_id: string;
        claimed_name: string;
        institution_name: string;
        document_kind: string;
      }[]>`
        SELECT user_id, claimed_name, institution_name, document_kind FROM academic_document_reviews
        WHERE id = ${id.data}::uuid AND status = 'PENDING_REVIEW' AND review_deadline > now() FOR UPDATE
      `;
      if (!review) return null;
      await tx.$executeRaw`DELETE FROM academic_document_evidence WHERE review_id = ${id.data}::uuid`;
      await tx.$executeRaw`
        UPDATE academic_document_reviews SET status = ${status}, decided_at = now(), decided_by = ${adminId},
          enrollment_expires_at = CASE WHEN ${status} = 'VERIFIED' THEN now() + interval '365 days' END
        WHERE id = ${id.data}::uuid
      `;
      await tx.$executeRaw`
        INSERT INTO academic_verification_audit (user_id, action)
        VALUES (${review.user_id}, ${auditAction})
      `;
      return review;
    });
    if (!updated) { res.status(409).json({ message: "This document is no longer awaiting review." }); return; }

    const [user] = await prisma.$queryRaw<{ email: string; full_name: string | null }[]>`
      SELECT email, full_name FROM users WHERE id = ${updated.user_id}
    `;
    const [academic] = await prisma.$queryRaw<{ academic_email: string }[]>`
      SELECT academic_email FROM academic_email_verifications
      WHERE user_id = ${updated.user_id} AND expires_at > now()
    `;

    let emailSent = false;
    if (user?.email) {
      const name = updated.claimed_name || user.full_name || "";
      const school = updated.institution_name;
      const researcher = updated.document_kind === "RESEARCHER_PAPER";
      if (status === "VERIFIED") {
        emailSent = researcher
          ? await sendResearcherVerificationApprovedEmail(user.email, name)
          : await sendStudentVerificationApprovedEmail(user.email, name, school);
        if (
          !researcher &&
          academic?.academic_email &&
          academic.academic_email.toLowerCase() !== user.email.toLowerCase()
        ) {
          await sendStudentVerificationApprovedEmail(
            academic.academic_email,
            name,
            school,
          );
        }
      } else {
        emailSent = researcher
          ? await sendResearcherVerificationRejectedEmail(user.email, name, reasonLabels)
          : await sendStudentVerificationRejectedEmail(
              user.email,
              name,
              school,
              reasonLabels,
            );
      }
    }

    res.json({
      success: true,
      data: { status, email_sent: emailSent, reasons: reasonIds },
    });
  } catch (error) { next(error); }
});

export async function purgeExpiredAcademicDocuments() {
  await prisma.$executeRaw`
    WITH expired AS (
      UPDATE academic_document_reviews SET status = 'EXPIRED'
      WHERE status = 'PENDING_REVIEW' AND review_deadline <= now() RETURNING id
    )
    DELETE FROM academic_document_evidence WHERE review_id IN (SELECT id FROM expired)
  `;
}
