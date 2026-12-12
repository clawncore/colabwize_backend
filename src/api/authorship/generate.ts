import { AUTHORSHIP_SCORING_VERSION, createAuthorshipReceipt, hashCertificateJson, hashCertificatePdf, hasAuthorshipReceiptKey } from "../../services/authorshipReceipt";
import { Request, Response } from "express";
import { prisma } from "../../lib/prisma";
import { getSupabaseClient } from "../../lib/supabase/client";
import { AuthorshipCertificateGenerator } from "../../services/authorshipCertificateGenerator";
import { AuthorshipConfidenceService } from "../../services/authorshipConfidenceService";
import { AuthorshipEvidenceService } from "../../services/authorshipEvidenceService";
import { SubscriptionService } from "../../services/subscriptionService";
import { randomUUID } from "crypto";
import { SecretsService } from "../../services/secrets-service";
import { EntitlementService } from "../../services/EntitlementService";
import { BillingGateway, BillingError } from "../../billing/BillingGateway";

export const generateCertificate = async (req: Request, res: Response) => {
  try {
    // Get user from authorization header
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res
        .status(401)
        .json({ error: "Missing or invalid authorization header" });
    }

    const token = authHeader.substring(7);

    // Verify token
    let user;
    try {
      const client = await getSupabaseClient();
      if (!client) {
        return res
          .status(500)
          .json({ error: "Supabase client not initialized" });
      }
      const {
        data: { user: userData },
        error,
      } = await client.auth.getUser(token);
      if (error || !userData) {
        return res.status(401).json({ error: "Invalid or expired token" });
      }
      user = userData;
    } catch (error) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    const {
      projectId,
      certificateType = "authorship",
      includeQRCode = true,
    } = req.body;

    if (!projectId) {
      return res.status(400).json({ error: "Project ID is required" });
    }

    // Get Project and User details
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { user_id: true, title: true, content: true, word_count: true, updated_at: true },
    });

    // Check if project exists and belongs to user (or user is collaborator)
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (project.user_id !== user.id) {
      const allowed = await AuthorshipEvidenceService.userCanAccessProject(projectId, user.id);
      if (!allowed) {
        return res.status(403).json({ error: "Unauthorized access to project" });
      }
    }

    const prismaUser = await prisma.user.findUnique({ where: { id: user.id } });
    if (!prismaUser) {
      return res.status(404).json({ error: "User profile not found" });
    }

    if (!hasAuthorshipReceiptKey()) {
      return res.status(503).json({
        error: "Certificate issuance is unavailable until the issuer seal is configured.",
        code: "CERTIFICATE_SEAL_UNAVAILABLE",
      });
    }

    // Fetch plan details for metadata and watermark logic
    const plan = await SubscriptionService.getActivePlan(user.id);
    const limits = SubscriptionService.getPlanLimits(plan);

    // Run the entire generation through the single billing pipeline. The
    // gateway holds certificate quota, runs generation, then confirms on
    // success or releases the hold on failure (including timeouts). This is
    // the correct lifecycle: the user is only charged for a certificate that
    // actually completed.
    try {
      await BillingGateway.withFeature(
        user.id,
        "certificate",
        undefined,
        async () => {
          // Generate Certificate HTML (reuse for both PDF and preview)
          const confidenceReport = await AuthorshipConfidenceService.generateProjectReport(
            projectId,
            user.id
          );
          const observed = confidenceReport.observed;
          const stats = {
            totalTimeInvestedMinutes: observed?.writingMinutes ?? 0,
            manualEditsCount: observed?.serverEditCount ?? 0,
            aiAssistedPercentage: observed?.aiSharePercent ?? 0,
            totalCharacterChanges: observed?.characterChanges ?? 0,
            wordCount: project.word_count,
          };
          const certificateId = randomUUID();
          const issuedAt = new Date().toISOString();
          const recipient = prismaUser.full_name || "ColabWize User";
          const projectTitle = project.title || "Untitled Project";
          const revisionSha256 = hashCertificateJson(project.content);
          const frontendUrl = await SecretsService.getFrontendUrl();
          const verificationUrl = `${frontendUrl.replace(/\/$/, "")}/verify/${certificateId}`;
          const qrCodeDataUrl = includeQRCode
            ? await import("qrcode").then((qr) =>
              qr.default.toDataURL(verificationUrl, {
                errorCorrectionLevel: "H",
                margin: 1,
                width: 200,
                color: { dark: "#000000", light: "#FFFFFF" },
              })
            )
            : null;

          // Generate HTML first
          const html = await AuthorshipCertificateGenerator.generateCertificateHTML(
            {
              projectId,
              certificateId,
              userId: user.id,
              userName: recipient,
              projectTitle,
              revisionSha256,
              certificateType,
              includeQRCode,
              verificationUrl: verificationUrl,
              watermark: limits.watermark,
              confidenceReport,
            },
            stats,
            qrCodeDataUrl
          );

          // Generate PDF from HTML
          const buffer = await AuthorshipCertificateGenerator.convertHTMLToPDF(html);

          const issuedReceipt = createAuthorshipReceipt({
            version: 1,
            certificateId,
            issuedAt,
            recipient,
            projectTitle,
            wordCount: project.word_count ?? 0,
            revisionSha256,
            revisionSavedAt: project.updated_at?.toISOString() ?? null,
            scoringVersion: AUTHORSHIP_SCORING_VERSION,
            reportSha256: hashCertificateJson(confidenceReport),
            pdfSha256: hashCertificatePdf(buffer),
          });

          // Generate preview image from same HTML
          const previewBuffer =
            await AuthorshipCertificateGenerator.generatePreviewImage(html);

          // Upload PDF to Supabase
          const fileName = `certificate-${projectId}-${randomUUID()}.pdf`;
          const { path: pdfPath } =
            await import("../../services/supabaseStorageService.js").then((m) =>
              m.SupabaseStorageService.uploadFile(
                buffer,
                fileName,
                "application/pdf",
                user.id,
                {
                  userId: user.id,
                  fileName: fileName,
                  fileType: "application/pdf",
                  fileSize: buffer.length,
                  projectId: projectId,
                  createdAt: new Date(),
                }
              )
            );

          // Upload Preview Image to Supabase
          const previewFileName = `preview-${projectId}-${randomUUID()}.png`;
          const { publicUrl: previewPublicUrl } =
            await import("../../services/supabaseStorageService.js").then((m) =>
              m.SupabaseStorageService.uploadFile(
                previewBuffer,
                previewFileName,
                "image/png",
                user.id,
                {
                  userId: user.id,
                  fileName: previewFileName,
                  fileType: "image/png",
                  fileSize: previewBuffer.length,
                  projectId: projectId,
                  createdAt: new Date(),
                }
              )
            );

          // Create Certificate Record with preview URL
          await prisma.certificate.create({
            select: { id: true },
            data: {
              id: certificateId,
              user_id: user.id,
              project_id: projectId,
              title: `${certificateType} Certificate - ${project.title}`,
              file_name: fileName,
              file_path: pdfPath, // Path in Supabase bucket
              file_size: buffer.length,
              status: "completed",
              certificate_type: certificateType,
              metadata: {
                generated_at: issuedAt,
                issuedReceipt,
                plan_at_generation: plan,
                previewUrl: previewPublicUrl, // Public URL for frontend display
                issuedReport: confidenceReport,
              },
            },
          });

          // Send PDF buffer directly
          res.setHeader("Content-Type", "application/pdf");
          res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`);
          res.setHeader("Content-Length", buffer.length);
          return res.send(buffer);
        },
      );
      return;
    } catch (innerError: any) {
      if (innerError instanceof BillingError) {
        const status = innerError.code === "INSUFFICIENT_CREDITS" ? 402 : 403;
        return res.status(status).json({
          success: false,
          message: innerError.message || "Monthly limit reached",
          code: innerError.code,
          ...innerError.data,
        });
      }

      console.error("Generation internal error:", innerError);

      // TIMEOUT MAPPING RULE
      const isTimeout = innerError.message?.includes("timeout") || innerError.name === "TimeoutError";

      if (isTimeout) {
        // Master Prompt Rule 4: If timeout occurs, assuming limits might be tight or system stressed,
        // check limits one last time or default to limit error rather than "Technical Timeout".
        // Actually, if it's a timeout, it likely means the heavier operations failed.
        // We map this to PLAN_LIMIT_REACHED to prompt upgrade/support rather than showing "Navigation Timeout".
        return res.status(403).json({
          error: "Generation timed out. This may be due to high demand.",
          code: "PLAN_LIMIT_REACHED", // Treating as resource exhaustion
          data: { upgrade_url: "/pricing" }
        });
      }

      const isMissingBrowser = innerError.message?.includes("Could not find Chrome") ||
        innerError.message?.includes("Failed to launch the browser process");

      // Genuine System Failure
      return res.status(500).json({
        error: isMissingBrowser
          ? "Certificate generation requires a local Chrome/Chromium browser for PDF rendering. Re-run backend postinstall or install Chrome."
          : "We couldn't complete this request due to a system issue.",
        code: isMissingBrowser ? "PUPPETEER_BROWSER_MISSING" : "GENERATION_FAILED"
      });
    }

  } catch (error: any) {
    console.error("Error generating certificate [Top Level]:", error);
    // Safety net
    return res.status(500).json({ error: "Internal System Error", code: "GENERATION_FAILED" });
  }
};
