import { createHash, createHmac, timingSafeEqual } from "crypto";

export const AUTHORSHIP_SCORING_VERSION = "observed-connections-v2";

export type AuthorshipReceipt = {
  version: 1;
  certificateId: string;
  issuedAt: string;
  recipient: string;
  projectTitle: string;
  wordCount: number;
  revisionSha256: string;
  revisionSavedAt: string | null;
  scoringVersion: string;
  reportSha256: string;
  pdfSha256: string;
  seal?: string;
};

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map(key =>
      `${JSON.stringify(key)}:${canonicalJson(record[key])}`
    ).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function hashCertificateJson(value: unknown): string {
  const json = JSON.parse(JSON.stringify(value ?? null));
  return createHash("sha256").update(canonicalJson(json)).digest("hex");
}

export function hashCertificatePdf(pdf: Buffer): string {
  return createHash("sha256").update(pdf).digest("hex");
}

export function hasAuthorshipReceiptKey() {
  return Boolean(receiptKey());
}

function receiptKey() {
  const key = process.env.AUTHORSHIP_RECEIPT_SECRET;
  return key && Buffer.byteLength(key) >= 32 ? key : undefined;
}

function sealReceipt(receipt: Omit<AuthorshipReceipt, "seal">, key: string): string {
  return createHmac("sha256", key)
    .update("colabwize:authorship-receipt:v1\n")
    .update(canonicalJson(receipt)).digest("hex");
}

export function createAuthorshipReceipt(receipt: Omit<AuthorshipReceipt, "seal">): AuthorshipReceipt {
  const key = receiptKey();
  return key ? { ...receipt, seal: sealReceipt(receipt, key) } : receipt;
}

const sha256 = /^[0-9a-f]{64}$/;

export function checkAuthorshipReceipt(value: unknown, certificateId: string, storedReport: unknown) {
  if (!value || typeof value !== "object") return { status: "invalid" as const };
  const receipt = value as AuthorshipReceipt;
  if (receipt.version !== 1 || receipt.certificateId !== certificateId ||
      typeof receipt.recipient !== "string" || typeof receipt.projectTitle !== "string" ||
      typeof receipt.issuedAt !== "string" || !Number.isFinite(Date.parse(receipt.issuedAt)) ||
      !Number.isSafeInteger(receipt.wordCount) || receipt.wordCount < 0 ||
      typeof receipt.scoringVersion !== "string" ||
      (receipt.revisionSavedAt !== null && (typeof receipt.revisionSavedAt !== "string" || !Number.isFinite(Date.parse(receipt.revisionSavedAt)))) ||
      ![receipt.revisionSha256, receipt.pdfSha256, receipt.reportSha256].every(digest => typeof digest === "string" && sha256.test(digest)) ||
      hashCertificateJson(storedReport) !== receipt.reportSha256) return { status: "invalid" as const };

  const { seal, ...payload } = receipt;
  if (seal === undefined) return { status: "revision-bound" as const, receipt };
  if (typeof seal !== "string" || !sha256.test(seal)) return { status: "invalid" as const };
  const key = receiptKey();
  if (!key) return { status: "unavailable" as const };
  const expected = sealReceipt(payload, key);
  if (!timingSafeEqual(Buffer.from(seal, "hex"), Buffer.from(expected, "hex"))) {
    return { status: "invalid" as const };
  }
  return { status: "sealed" as const, receipt };
}
