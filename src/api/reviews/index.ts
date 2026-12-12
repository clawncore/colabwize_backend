import { Router, Request, Response } from "express";
import { z } from "zod";
import { authenticateExpressRequest } from "../../middleware/auth";
import { validateRequest } from "../../middleware/zodValidation";
import { reviewAccessLimiter, reviewWriteLimiter, reviewSubmitLimiter } from "../../middleware/rateLimiter";
import logger from "../../monitoring/logger";
import { ReviewError, ReviewService, readReviewToken } from "../../services/review/reviewService";
import { ExportService } from "../../services/exportService";
import { PandocExportService } from "../../services/pandocExportService";
import { getSupabaseAdminClient } from "../../lib/supabase/client";
import { R2Storage } from "../../services/r2Storage";

const router = Router();

function userId(req: Request): string {
  const id = (req as Request & { user?: { id?: string } }).user?.id;
  if (!id) throw new ReviewError(401, "Sign in to manage this review.");
  return id;
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function sendError(res: Response, error: unknown) {
  if (error instanceof ReviewError) {
    res.status(error.status).json({ success: false, message: error.message });
    return;
  }
  logger.error("Review route failed", {
    error: error instanceof Error ? error.message : "unknown",
  });
  if (error && typeof error === "object" && "code" in error && error.code === "P2028") {
    res.status(503).json({ success: false, message: "The review could not be saved in time. Please try again." });
    return;
  }
  res.status(500).json({ success: false, message: "Could not complete that review action." });
}

// --- Zod schemas ---

const CreateRoundSchema = z.object({
  body: z.object({
    projectId: z.string().uuid("Choose a document first."),
    snapshot: z.object({ type: z.literal("doc") }).passthrough(),
    columns: z.union([z.literal(1), z.literal(2)]).optional(),
    title: z.string().max(500).optional(),
    draftDate: z.string().optional(),
    draftDay: z.string().optional(),
    reviewBy: z.string().optional(),
    writingReplay: z.any().optional(),
    recipients: z.array(z.string().max(80)).max(12).optional(),
    supervisorName: z.string().min(1).max(80),
    supervisorEmail: z.string().email("Enter the supervisor’s email.").max(254),
    note: z.string().max(2000).optional(),
    expiresInDays: z.number().int().min(1).max(90).nullish(),
  }),
});

const AddPassSchema = z.object({
  body: z.object({
    label: z.string().max(80).optional().nullable(),
    expiresInDays: z.number().int().min(1).max(90).nullish(),
  }),
});

const RevokeSchema = z.object({
  body: z.object({
    passId: z.string().uuid().optional(),
  }),
});

const ResolveSchema = z.object({
  body: z.object({
    action: z.enum(["accept", "reject"]),
  }),
});

const AccessSchema = z.object({
  body: z.object({
    passId: z.string().uuid("This review link is closed."),
    linkKey: z.string().optional(),
    reviewerName: z.string().max(80).optional(),
    email: z.string().email("Enter a valid email address."),
  }),
});

const VerifyAccessSchema = z.object({
  body: z.object({
    challengeId: z.string().uuid("Request a sign-in code first."),
    code: z.string().regex(/^\d{6}$/, "Enter a valid 6-digit code."),
  }),
});

const ResumeAccessSchema = z.object({
  body: z.object({
    passId: z.string().uuid("This review link is closed."),
    linkKey: z.string().optional(),
    refreshToken: z.string().min(20).max(2000),
  }),
});

const ShareSchema = z.object({
  body: z.object({}),
});

router.post("/rounds", authenticateExpressRequest, reviewWriteLimiter, validateRequest(CreateRoundSchema), async (req: Request, res: Response) => {
  try {
    const data = await ReviewService.createRound({
      userId: userId(req),
      projectId: req.body.projectId,
      snapshot: req.body.snapshot,
      columns: req.body.columns,
      title: req.body.title, draftDate: req.body.draftDate, draftDay: req.body.draftDay, reviewBy: req.body.reviewBy, writingReplay: req.body.writingReplay,
      recipients: req.body.recipients,
      supervisorName: req.body.supervisorName,
      supervisorEmail: req.body.supervisorEmail,
      note: req.body.note,
      expiresInDays: req.body.expiresInDays,
    });
    res.status(201).json({ success: true, data });
  } catch (error) {
    sendError(res, error);
  }
});

router.get("/submissions", authenticateExpressRequest, async (req: Request, res: Response) => {
  try {
    res.json({ success: true, data: await ReviewService.submissions(userId(req)) });
  } catch (error) {
    sendError(res, error);
  }
});

router.get("/projects/:projectId/readiness", authenticateExpressRequest, async (req: Request, res: Response) => {
  try {
    if (!isUuid(req.params.projectId)) throw new ReviewError(400, "Choose a document first.");
    const data = await ReviewService.readiness(userId(req), req.params.projectId);
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error);
  }
});

router.get("/rounds/:roundId/proof", authenticateExpressRequest, async (req: Request, res: Response) => {
  try {
    if (!isUuid(req.params.roundId)) throw new ReviewError(404, "Review round not found.");
    const data = await ReviewService.authorProof(userId(req), req.params.roundId);
    res.set("Cache-Control", "no-store").json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.get("/projects/:projectId", authenticateExpressRequest, async (req: Request, res: Response) => {
  try {
    if (!isUuid(req.params.projectId)) throw new ReviewError(400, "Choose a document first.");
    const data = await ReviewService.list(userId(req), req.params.projectId);
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/rounds/:roundId/passes", authenticateExpressRequest, reviewWriteLimiter, validateRequest(AddPassSchema), async (req: Request, res: Response) => {
  try {
    if (!isUuid(req.params.roundId)) throw new ReviewError(404, "Review round not found.");
    const data = await ReviewService.addPass(userId(req), req.params.roundId, req.body.label, req.body.expiresInDays);
    res.status(201).json({ success: true, data });
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/rounds/:roundId/revoke", authenticateExpressRequest, reviewWriteLimiter, validateRequest(RevokeSchema), async (req: Request, res: Response) => {
  try {
    if (!isUuid(req.params.roundId)) throw new ReviewError(404, "Review round not found.");
    const data = await ReviewService.revoke(userId(req), req.params.roundId, req.body.passId);
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/rounds/:roundId/ready", authenticateExpressRequest, reviewWriteLimiter, async (req: Request, res: Response) => {
  try {
    if (!isUuid(req.params.roundId)) throw new ReviewError(404, "Review round not found.");
    const data = await ReviewService.markReady(userId(req), req.params.roundId);
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/annotations/:annotationId/resolve", authenticateExpressRequest, reviewWriteLimiter, validateRequest(ResolveSchema), async (req: Request, res: Response) => {
  try {
    if (!isUuid(req.params.annotationId)) throw new ReviewError(404, "Markup not found.");
    const data = await ReviewService.resolve(userId(req), req.params.annotationId, req.body.action);
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error);
  }
});

function accountEmail(req: Request): string {
  const email = (req as Request & { user?: { email?: string } }).user?.email;
  if (!email) throw new ReviewError(401, "Sign in to open your supervisor workspace.");
  return email;
}

router.get("/desk", authenticateExpressRequest, async (req: Request, res: Response) => {
  try {
    const data = await ReviewService.deskForEmail(accountEmail(req));
    res.set("Cache-Control", "no-store").json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/desk/open", authenticateExpressRequest, async (req: Request, res: Response) => {
  try {
    if (!isUuid(req.body?.passId)) throw new ReviewError(404, "Review not found.");
    const data = await ReviewService.openDesk(accountEmail(req), req.body.passId, req.get("user-agent") || undefined);
    res.set("Cache-Control", "no-store").json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/desk/account/open", reviewAccessLimiter, async (req: Request, res: Response) => {
  try {
    if (!isUuid(req.body?.passId)) throw new ReviewError(404, "Review not found.");
    const data = await ReviewService.openDeskFromRefresh(String(req.body?.refreshToken || ""), req.body.passId, req.get("user-agent") || undefined);
    res.set("Cache-Control", "no-store").json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/desk/account", reviewAccessLimiter, async (req: Request, res: Response) => {
  try {
    const data = await ReviewService.deskForRefresh(String(req.body?.refreshToken || ""));
    res.set("Cache-Control", "no-store").json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/desk/profile", authenticateExpressRequest, reviewWriteLimiter, async (req, res) => {
  try {
    const data = await ReviewService.saveDeskProfile(accountEmail(req), req.body || {});
    res.json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/desk/account/profile", reviewAccessLimiter, async (req, res) => {
  try {
    const data = await ReviewService.saveDeskProfileFromRefresh(String(req.body?.refreshToken || ""), req.body || {});
    res.json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/desk/email", authenticateExpressRequest, reviewWriteLimiter, async (req, res) => {
  try {
    const data = await ReviewService.requestDeskEmailChange(accountEmail(req), req.body?.email);
    res.json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/desk/email/confirm", authenticateExpressRequest, reviewWriteLimiter, async (req, res) => {
  try {
    const data = await ReviewService.confirmDeskEmailChange(accountEmail(req), req.body?.challenge, req.body?.code);
    res.json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/desk/account/email", reviewAccessLimiter, async (req, res) => {
  try {
    const data = await ReviewService.requestDeskEmailChangeFromRefresh(String(req.body?.refreshToken || ""), req.body?.email);
    res.json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/desk/account/email/confirm", reviewAccessLimiter, async (req, res) => {
  try {
    const data = await ReviewService.confirmDeskEmailChangeFromRefresh(String(req.body?.refreshToken || ""), req.body?.challenge, req.body?.code);
    res.json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/desk/delete", authenticateExpressRequest, reviewWriteLimiter, async (req, res) => {
  try {
    const data = await ReviewService.deleteDeskAccount(accountEmail(req));
    res.json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/desk/account/delete", reviewAccessLimiter, async (req, res) => {
  try {
    const data = await ReviewService.deleteDeskAccountFromRefresh(String(req.body?.refreshToken || ""));
    res.json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/desk/revoke", authenticateExpressRequest, reviewWriteLimiter, async (req, res) => {
  try {
    if (!isUuid(req.body?.passId)) throw new ReviewError(404, "Review not found.");
    const data = await ReviewService.revokeDesk(accountEmail(req), req.body.passId);
    res.json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/desk/account/revoke", reviewAccessLimiter, async (req, res) => {
  try {
    if (!isUuid(req.body?.passId)) throw new ReviewError(404, "Review not found.");
    const data = await ReviewService.revokeDeskFromRefresh(String(req.body?.refreshToken || ""), req.body.passId);
    res.json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/access", reviewAccessLimiter, validateRequest(AccessSchema), async (req: Request, res: Response) => {
  try {
    const data = await ReviewService.openAccess({
      passId: req.body.passId,
      linkKey: req.body.linkKey,
      reviewerName: req.body.reviewerName || "",
      email: req.body.email,
      userAgent: req.get("user-agent") || undefined,
    });
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/access/verify", reviewAccessLimiter, validateRequest(VerifyAccessSchema), async (req, res) => {
  try {
    const data = await ReviewService.verifyAccess(req.body.challengeId, req.body.code, req.get("user-agent"));
    res.set("Cache-Control", "no-store").json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/access/resume", reviewAccessLimiter, validateRequest(ResumeAccessSchema), async (req, res) => {
  try {
    const data = await ReviewService.resumeAccess({
      passId: req.body.passId,
      linkKey: req.body.linkKey,
      refreshToken: req.body.refreshToken,
      userAgent: req.get("user-agent") || undefined,
    });
    res.set("Cache-Control", "no-store").json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.get("/session", async (req: Request, res: Response) => {
  try {
    const claims = readReviewToken(req.get("authorization"));
    const data = await ReviewService.sessionView(claims.sid);
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error);
  }
});

router.get("/session/writing-replay", async (req, res) => {
  try {
    const claims = readReviewToken(req.get("authorization"));
    res.set("Cache-Control", "private, no-store").json({ success: true, data: await ReviewService.writingReplay(claims) });
  } catch (error) { sendError(res, error); }
});

router.post("/session/supervisor", async (req: Request, res: Response) => {
  try {
    const claims = readReviewToken(req.get("authorization"));
    const data = await ReviewService.saveSupervisor(claims, req.body || {});
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/session/heartbeat", async (req: Request, res: Response) => {
  try {
    const claims = readReviewToken(req.get("authorization"));
    const data = await ReviewService.touch(claims);
    res.json({ success: true, data });
  } catch (error) {
    sendError(res, error);
  }
});

router.post("/session/annotations", reviewSubmitLimiter, async (req: Request, res: Response) => {
  try {
    const claims = readReviewToken(req.get("authorization"));
    const data = await ReviewService.submit(claims, req.body?.annotations, req.body?.version, req.body?.metrics, req.body?.closingNote);
    res.status(201).json({ success: true, data });
  } catch (error) {
    sendError(res, error);
  }
});

router.put("/session/draft", async (req, res) => {
  try {
    const claims = readReviewToken(req.get("authorization"));
    res.json({ success: true, data: await ReviewService.saveDraft(claims, req.body.annotations, req.body.version) });
  } catch (error) { sendError(res, error); }
});

router.post("/session/share", reviewAccessLimiter, validateRequest(ShareSchema), async (req, res) => {
  try {
    res.status(201).json({ success: true, data: await ReviewService.share(readReviewToken(req.get("authorization"))) });
  } catch (error) { sendError(res, error); }
});

router.post("/session/revoke", async (req: Request, res: Response) => {
  try {
    const claims = readReviewToken(req.get("authorization"));
    const data = await ReviewService.revokeOwn(claims, String(req.body?.passId || ""));
    res.json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/session/history", reviewAccessLimiter, async (req, res) => {
  try {
    const data = await ReviewService.studentHistory(readReviewToken(req.get("authorization")));
    res.set("Cache-Control", "no-store").json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/session/history/open", reviewAccessLimiter, async (req, res) => {
  try {
    if (!isUuid(req.body?.passId)) throw new ReviewError(404, "Review not found.");
    const data = await ReviewService.openStudentReview(readReviewToken(req.get("authorization")), req.body.passId, req.get("user-agent"));
    res.set("Cache-Control", "no-store").json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/session/messages", reviewAccessLimiter, async (req, res) => {
  try {
    const data = await ReviewService.getSupervisorMessages(readReviewToken(req.get("authorization")));
    res.set("Cache-Control", "no-store").json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.put("/session/messages", reviewWriteLimiter, async (req, res) => {
  try {
    const data = await ReviewService.sendSupervisorMessage(readReviewToken(req.get("authorization")), req.body?.body);
    res.status(201).json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.get("/rounds/:roundId/passes/:passId/messages", authenticateExpressRequest, async (req, res) => {
  try {
    const { roundId, passId } = req.params;
    if (!isUuid(roundId) || !isUuid(passId)) throw new ReviewError(404, "Review conversation not found.");
    const data = await ReviewService.getAuthorMessages(userId(req), roundId, passId);
    res.set("Cache-Control", "no-store").json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/rounds/:roundId/passes/:passId/messages", authenticateExpressRequest, reviewWriteLimiter, async (req, res) => {
  try {
    const { roundId, passId } = req.params;
    if (!isUuid(roundId) || !isUuid(passId)) throw new ReviewError(404, "Review conversation not found.");
    const data = await ReviewService.sendAuthorMessage(userId(req), roundId, passId, req.body?.body);
    res.status(201).json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.get("/session/dashboard", async (req: Request, res: Response) => {
  try {
    const claims = readReviewToken(req.get("authorization"));
    const data = await ReviewService.dashboard(claims);
    res.json({ success: true, data });
  } catch (error) { sendError(res, error); }
});

router.post("/session/replies", async (req, res) => {
  try {
    const claims = readReviewToken(req.get("authorization"));
    res.status(201).json({ success: true, data: await ReviewService.reply(claims, String(req.body.annotationId), req.body.body, req.body.draftId) });
  } catch (error) { sendError(res, error); }
});

// Export a project as PDF and return a signed URL for supervisor delivery.
router.post("/projects/:projectId/export", authenticateExpressRequest, reviewWriteLimiter, async (req: Request, res: Response) => {
  try {
    if (!isUuid(req.params.projectId)) throw new ReviewError(400, "Choose a document first.");
    const userId = userId(req);

    const project = await (await import("../../lib/prisma")).prisma.project.findFirst({
      where: { id: req.params.projectId, user_id: userId },
    });
    if (!project) throw new ReviewError(404, "Project not found.");

    const content = project.content as any;
    let htmlContent = "";
    if (content && content.type === "doc") {
      const { generateHTML } = await import("@tiptap/html");
      const { default: StarterKit } = await import("@tiptap/starter-kit");
      htmlContent = generateHTML(content, [StarterKit]);
    } else {
      htmlContent = String(content || "");
    }
    if (!htmlContent.trim()) throw new ReviewError(400, "Document is empty.");

    const result = await PandocExportService.exportProject({}, {
      format: "pdf",
      htmlContent,
      metadata: { title: project.title || "Untitled" },
    });

    const fileName = `reviews/${project.id}/${crypto.randomUUID()}.pdf`;
    let signedUrl: string;
    if (R2Storage.enabled()) {
      const key = `review-exports/${fileName}`;
      await R2Storage.put(key, result.buffer, "application/pdf");
      signedUrl = await R2Storage.presignGet(key, 60 * 60 * 24 * 7, `${project.title || "review"}.pdf`);
    } else {
      const supabase = await getSupabaseAdminClient();
      if (!supabase) throw new ReviewError(503, "Storage unavailable.");
      const { error: uploadError } = await supabase.storage.from("review-exports").upload(fileName, result.buffer, {
        contentType: "application/pdf",
        cacheControl: "3600",
      });
      if (uploadError) throw new ReviewError(503, "Failed to store exported PDF.");

      const { data: signed } = await supabase.storage.from("review-exports").createSignedUrl(fileName, 60 * 60 * 24 * 7);
      if (!signed?.signedUrl) throw new ReviewError(503, "Failed to create signed URL.");
      signedUrl = signed.signedUrl;
    }

    void auditLog(req.params.projectId, "export", userId, undefined, undefined, undefined, {
      projectId: req.params.projectId,
      fileSize: result.fileSize,
      format: "pdf",
    });

    res.json({ success: true, data: { signedUrl, fileName, fileSize: result.fileSize } });
  } catch (error) { sendError(res, error); }
});

export default router;
