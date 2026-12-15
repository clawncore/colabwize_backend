import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { Router, type Request, type Response, type NextFunction } from "express";
import type { Prisma } from "@prisma/client";
import multer from "multer";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { authenticateExpressRequest } from "../../middleware/auth";
import { isPlatformAdmin, type AdminRole, type AdminUser } from "../../admin/middleware/platformAdmin";

export const documentVerificationRouter = Router();
export const adminDocumentVerificationRouter = Router();

const receiveDocument = multer({
  storage: multer.memoryStorage(),
  limits: { files: 1, fields: 3, fieldSize: 512, fileSize: 5 * 1024 * 1024, parts: 4 },
}).single("document");

const claims = z.object({
  institution: z.string().trim().min(2).max(255),
  kind: z.enum(["STUDENT_ID", "ENROLLMENT_LETTER", "TUITION_RECEIPT"]),
});
const decision = z.object({ decision: z.enum(["APPROVE", "REJECT"]) });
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

adminDocumentVerificationRouter.get("/", async (_req, res, next) => {
  try {
    const data = await prisma.$queryRaw`
      SELECT r.id, r.claimed_name, r.institution_name, r.document_kind, r.created_at, r.review_deadline, e.mime_type
      FROM academic_document_reviews r JOIN academic_document_evidence e ON e.review_id = r.id WHERE r.status = 'PENDING_REVIEW' AND review_deadline > now()
      ORDER BY review_deadline LIMIT 50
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
  try {
    const [evidence] = await prisma.$queryRaw<{ mime_type: string; ciphertext: Uint8Array }[]>`
      SELECT e.mime_type, e.ciphertext FROM academic_document_evidence e
      JOIN academic_document_reviews r ON r.id = e.review_id
      WHERE r.id = ${id}::uuid AND r.status = 'PENDING_REVIEW' AND r.review_deadline > now()
    `;
    const format = documentSignatures.find(({ mime }) => mime === evidence?.mime_type);
    if (!format || !evidence) { res.sendStatus(404); return; }
    res.set("X-Content-Type-Options", "nosniff");
    res.type("application/octet-stream").attachment("enrollment-evidence." + format.extension);
    res.set("Content-Type", "application/octet-stream");
    res.send(decrypt(evidence.ciphertext, id, key));
  } catch (error) { next(error); }
});

adminDocumentVerificationRouter.post("/:id/decide", async (req: ReviewRequest, res, next) => {
  const id = identifier.safeParse(req.params.id);
  const input = decision.safeParse(req.body);
  if (!id.success || !input.success || !req.adminUser) { res.sendStatus(400); return; }
  const adminId = req.adminUser.userId;
  const status = input.data.decision === "APPROVE" ? "VERIFIED" : "REJECTED";
  try {
    const updated = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const [review] = await tx.$queryRaw<{ user_id: string }[]>`
        SELECT user_id FROM academic_document_reviews
        WHERE id = ${id.data}::uuid AND status = 'PENDING_REVIEW' AND review_deadline > now() FOR UPDATE
      `;
      if (!review) return false;
      const deleted = await tx.$executeRaw`DELETE FROM academic_document_evidence WHERE review_id = ${id.data}::uuid`;
      if (!deleted) return false;
      await tx.$executeRaw`
        UPDATE academic_document_reviews SET status = ${status}, decided_at = now(), decided_by = ${adminId},
          enrollment_expires_at = CASE WHEN ${status} = 'VERIFIED' THEN now() + interval '365 days' END
        WHERE id = ${id.data}::uuid
      `;
      await tx.$executeRaw`
        INSERT INTO academic_verification_audit (user_id, action)
        VALUES (${review.user_id}, ${status === "VERIFIED" ? "DOCUMENT_APPROVED_AND_PURGED" : "DOCUMENT_REJECTED_AND_PURGED"})
      `;
      return true;
    });
    if (!updated) { res.status(409).json({ message: "This document is no longer awaiting review." }); return; }
    res.json({ success: true, data: { status } });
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
