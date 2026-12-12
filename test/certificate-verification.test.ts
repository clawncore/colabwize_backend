import { createAuthorshipReceipt, hashCertificateJson, hashCertificatePdf } from "../src/services/authorshipReceipt";
jest.mock("../src/lib/prisma", () => ({ prisma: {
  project: { findUnique: jest.fn() }, user: { findUnique: jest.fn() },
  certificate: { create: jest.fn(), findUnique: jest.fn() },
} }));
jest.mock("../src/lib/supabase/client", () => ({ getSupabaseClient: jest.fn() }));
jest.mock("../src/monitoring/logger", () => ({ __esModule: true, default: { info: jest.fn(), error: jest.fn() } }));
jest.mock("../src/services/authorshipCertificateGenerator", () => ({ AuthorshipCertificateGenerator: {
  generateCertificateHTML: jest.fn(), convertHTMLToPDF: jest.fn(), generatePreviewImage: jest.fn(),
} }));
jest.mock("../src/services/authorshipConfidenceService", () => ({ AuthorshipConfidenceService: { generateProjectReport: jest.fn(), getLatestReport: jest.fn() } }));
jest.mock("../src/services/subscriptionService", () => ({ SubscriptionService: { getActivePlan: jest.fn(), getPlanLimits: jest.fn() } }));
jest.mock("../src/services/secrets-service", () => ({ SecretsService: { getFrontendUrl: jest.fn() } }));
jest.mock("../src/services/EntitlementService", () => ({ EntitlementService: {} }));
jest.mock("../src/billing/BillingGateway", () => ({ BillingGateway: { withFeature: jest.fn((_u, _f, _m, work) => work()) }, BillingError: class extends Error {} }));
jest.mock("../src/services/authorshipReportService.js", () => ({ AuthorshipReportService: { generateAuthorshipReport: jest.fn().mockResolvedValue({}) } }), { virtual: true });
jest.mock("../src/services/supabaseStorageService.js", () => ({ SupabaseStorageService: { uploadFile: jest.fn().mockResolvedValue({ path: "cert.pdf", publicUrl: "preview.png" }) } }), { virtual: true });
jest.mock("qrcode", () => ({ __esModule: true, default: { toDataURL: jest.fn().mockResolvedValue("qr-data") } }));

import { generateCertificate } from "../src/api/authorship/generate";
import verificationRouter from "../src/api/certificates/verify";
import { prisma } from "../src/lib/prisma";
import { getSupabaseClient } from "../src/lib/supabase/client";
import { AuthorshipCertificateGenerator } from "../src/services/authorshipCertificateGenerator";
import { AuthorshipConfidenceService } from "../src/services/authorshipConfidenceService";
import { SubscriptionService } from "../src/services/subscriptionService";
import { SecretsService } from "../src/services/secrets-service";
import qr from "qrcode";

const response = () => {
  const res: any = {};
  for (const name of ["status", "json", "send", "setHeader"]) res[name] = jest.fn().mockReturnValue(res);
  return res;
};
const verify = verificationRouter.stack.find((layer: any) => layer.route?.path === "/verify/:certificateId")!.route.stack[0].handle;

const originalReceiptSecret = process.env.AUTHORSHIP_RECEIPT_SECRET;
beforeEach(() => {
  jest.clearAllMocks();
  process.env.AUTHORSHIP_RECEIPT_SECRET = "certificate-test-secret-longer-than-32-bytes";
});
afterEach(() => {
  if (originalReceiptSecret === undefined) delete process.env.AUTHORSHIP_RECEIPT_SECRET;
  else process.env.AUTHORSHIP_RECEIPT_SECRET = originalReceiptSecret;
});

it("embeds the persisted certificate ID in the PDF verification link and QR", async () => {
  (getSupabaseClient as jest.Mock).mockResolvedValue({ auth: { getUser: async () => ({ data: { user: { id: "user-1" } }, error: null }) } });
  (prisma.project.findUnique as jest.Mock).mockResolvedValue({ user_id: "user-1", title: "Paper", content: { type: "doc" }, word_count: 12, updated_at: new Date("2026-12-08T10:00:00Z") });
  (prisma.user.findUnique as jest.Mock).mockResolvedValue({ full_name: "Author" });
  (SubscriptionService.getActivePlan as jest.Mock).mockResolvedValue("plus");
  (SubscriptionService.getPlanLimits as jest.Mock).mockReturnValue({ watermark: false });
  (SecretsService.getFrontendUrl as jest.Mock).mockResolvedValue("https://example.test/");
  (AuthorshipConfidenceService.generateProjectReport as jest.Mock).mockResolvedValue({ overallReliability: { label: "Limited", score: 20 }, attributionConfidence: {}, contributionConfidence: {}, collaborationClarity: {}, evidenceCompleteness: {}, aiAssistanceTransparency: {}, anomalyRisk: {}, evidenceSummary: {} });
  (AuthorshipCertificateGenerator.generateCertificateHTML as jest.Mock).mockResolvedValue("<p>Certificate</p>");
  (AuthorshipCertificateGenerator.convertHTMLToPDF as jest.Mock).mockResolvedValue(Buffer.from("PDF"));
  (AuthorshipCertificateGenerator.generatePreviewImage as jest.Mock).mockResolvedValue(Buffer.from("PNG"));
  (prisma.certificate.create as jest.Mock).mockResolvedValue({});
  const res = response();
  await generateCertificate({ headers: { authorization: "Bearer test" }, body: { projectId: "project-1" } } as any, res);
  expect(prisma.certificate.create).toHaveBeenCalledTimes(1);
  const id = (prisma.certificate.create as jest.Mock).mock.calls[0][0].data.id;
  expect(id).toMatch(/^[a-f0-9-]{36}$/);
  expect(qr.toDataURL).toHaveBeenCalledWith(`https://example.test/verify/${id}`, expect.any(Object));
  expect(AuthorshipCertificateGenerator.generateCertificateHTML).toHaveBeenCalledWith(expect.objectContaining({ certificateId: id, verificationUrl: `https://example.test/verify/${id}` }), expect.anything(), "qr-data");
  expect(res.send).toHaveBeenCalledWith(Buffer.from("PDF"));
  const { metadata } = (prisma.certificate.create as jest.Mock).mock.calls[0][0].data;
  expect(metadata.issuedReceipt).toMatchObject({ certificateId: id, projectTitle: "Paper", wordCount: 12,
    revisionSha256: hashCertificateJson({ type: "doc" }), pdfSha256: hashCertificatePdf(Buffer.from("PDF")) });
});

it.each(["completed", "revoked", "pending"])("verifies %s status without a user session", async status => {
  (prisma.certificate.findUnique as jest.Mock).mockResolvedValue({ id: "cert-1", status, project_id: null, created_at: new Date(), user: { full_name: "Author" }, project: { title: "Paper", word_count: 12 } });
  const res = response();
  await verify({ params: { certificateId: "cert-1" } }, res, jest.fn());
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: expect.objectContaining({ isValid: false, id: "cert-1" }) }));
});

it("returns not found for an unknown certificate", async () => {
  (prisma.certificate.findUnique as jest.Mock).mockResolvedValue(null);
  const res = response();
  await verify({ params: { certificateId: "missing" } }, res, jest.fn());
  expect(res.status).toHaveBeenCalledWith(404);
});

it("shows the issued revision and rejects a modified sealed receipt", async () => {
  const previous = process.env.AUTHORSHIP_RECEIPT_SECRET;
  process.env.AUTHORSHIP_RECEIPT_SECRET = "certificate-test-secret-longer-than-32-bytes";
  try {
    const issuedReport = { attributionConfidence: {}, overallReliability: { score: 80 } };
    const receipt = createAuthorshipReceipt({
      version: 1, certificateId: "cert-1", issuedAt: "2026-12-08T12:00:00Z",
      recipient: "Issued Author", projectTitle: "Issued Paper", wordCount: 12,
      revisionSha256: hashCertificateJson({ type: "doc" }), revisionSavedAt: null,
      scoringVersion: "test-1", reportSha256: hashCertificateJson(issuedReport),
      pdfSha256: hashCertificatePdf(Buffer.from("PDF")),
    });
    const certificate = {
      id: "cert-1", status: "completed", project_id: "p", created_at: new Date(),
      user: { full_name: "Renamed Author" }, project: { title: "New Draft", word_count: 200 },
      metadata: { issuedReceipt: receipt, issuedReport },
    };
    (prisma.certificate.findUnique as jest.Mock).mockResolvedValue(certificate);
    const res = response();
    await verify({ params: { certificateId: "cert-1" } }, res);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: expect.objectContaining({
      recipient: "Issued Author", projectTitle: "Issued Paper", wordCount: 12,
      verification: expect.objectContaining({ status: "sealed", revisionSha256: receipt.revisionSha256 }),
    }) }));
    expect(AuthorshipConfidenceService.getLatestReport).not.toHaveBeenCalled();

    (prisma.certificate.findUnique as jest.Mock).mockResolvedValue({
      ...certificate, metadata: { ...certificate.metadata, issuedReceipt: { ...receipt, wordCount: 200 } },
    });
    const modified = response();
    await verify({ params: { certificateId: "cert-1" } }, modified);
    expect(modified.status).toHaveBeenCalledWith(409);
  } finally {
    if (previous === undefined) delete process.env.AUTHORSHIP_RECEIPT_SECRET;
    else process.env.AUTHORSHIP_RECEIPT_SECRET = previous;
  }
});
