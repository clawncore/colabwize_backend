import express, { Request, Response } from "express";
import { prisma } from "../../lib/prisma";
import { sendJsonResponse, sendErrorResponse } from "../../lib/api-response";
import logger from "../../monitoring/logger";
import { AUTHORSHIP_SCORING_VERSION, checkAuthorshipReceipt } from "../../services/authorshipReceipt";

const router = express.Router();

/**
 * GET /api/authorship/verify/:certificateId
 * Public verification endpoint
 */
router.get("/verify/:certificateId", async (req: Request, res: Response) => {
  try {
    const { certificateId } = req.params;

    if (!certificateId) {
      return sendErrorResponse(res, 400, "Certificate ID is required");
    }

    // Find certificate
    const certificate = await prisma.certificate.findUnique({
      where: { id: certificateId },
      include: {
        user: {
          select: {
            full_name: true,
          },
        },
      },
    });

    if (!certificate) {
      return sendErrorResponse(res, 404, "Certificate not found");
    }

    const metadata = certificate.metadata && typeof certificate.metadata === "object" && !Array.isArray(certificate.metadata)
      ? certificate.metadata as { issuedReceipt?: unknown; issuedReport?: unknown; previewUrl?: unknown }
      : undefined;
    const confidenceReport = isFullConfidenceReport(metadata?.issuedReport) ? metadata.issuedReport : null;
    const checked = metadata && "issuedReceipt" in metadata
      ? checkAuthorshipReceipt(metadata.issuedReceipt, certificate.id, metadata.issuedReport)
      : null;
    if (checked?.status === "unavailable") {
      return sendErrorResponse(res, 503, "Certificate verification is temporarily unavailable");
    }
    if (checked?.status === "invalid") {
      return sendErrorResponse(res, 409, "The issued certificate receipt could not be verified");
    }
    const receipt = checked?.receipt;

    const publicData = {
      id: certificate.id,
      isValid: certificate.status === "completed" && checked?.status === "sealed",
      issuedAt: receipt?.issuedAt ?? certificate.created_at,
      recipient: receipt?.recipient ?? certificate.user?.full_name ?? "ColabWize User",
      projectTitle: receipt?.projectTitle ?? "Unverified manuscript",
      wordCount: receipt?.wordCount ?? 0,
      metadata: typeof metadata?.previewUrl === "string" ? { previewUrl: metadata.previewUrl } : null,
      verification: receipt ? {
        status: checked?.status,
        revisionSha256: receipt.revisionSha256,
        revisionSavedAt: receipt.revisionSavedAt,
        scoringVersion: receipt.scoringVersion,
        pdfSha256: receipt.pdfSha256,
      } : { status: "legacy" },
      confidenceReport: checked?.status === "sealed" && certificate.status === "completed" &&
        receipt?.scoringVersion === AUTHORSHIP_SCORING_VERSION && confidenceReport ? {
        overallReliability: confidenceReport.overallReliability,
        attributionConfidence: confidenceReport.attributionConfidence,
        contributionConfidence: confidenceReport.contributionConfidence,
        collaborationClarity: confidenceReport.collaborationClarity,
        evidenceCompleteness: confidenceReport.evidenceCompleteness,
        aiAssistanceTransparency: confidenceReport.aiAssistanceTransparency,
        anomalyRisk: confidenceReport.anomalyRisk,
        evidenceSummary: confidenceReport.evidenceSummary,
        limitations: confidenceReport.limitations,
      } : null,
      status: certificate.status,
    };

    return sendJsonResponse(res, 200, publicData);
  } catch (error: any) {
    logger.error("Error verifying certificate", { error: error.message });
    return sendErrorResponse(res, 500, "Failed to verify certificate");
  }
});

export default router;

function isFullConfidenceReport(value: unknown): value is {
  overallReliability: { label: string; score: number; confidenceInterval: [number, number]; rationale: string[] };
  attributionConfidence: { label: string; score: number };
  contributionConfidence: { label: string; score: number };
  collaborationClarity: { label: string; score: number };
  evidenceCompleteness: { label: string; score: number };
  aiAssistanceTransparency: { label: string; score: number };
  anomalyRisk: { label: string; score: number; flags: Array<{ type: string; severity: string; message: string }> };
  evidenceSummary: Record<string, number>;
  limitations: string[];
} {
  if (!value || typeof value !== "object") return false;
  const report = value as { attributionConfidence?: unknown };
  return Boolean(report.attributionConfidence && typeof report.attributionConfidence === "object");
}
