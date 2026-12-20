import express, { Router } from "express";
import { z } from "zod";
import { isPlatformAdmin } from "../middleware/platformAdmin";
import { adminOperationRateLimiter } from "../../middleware/rateLimiter";
import logger from "../../monitoring/logger";
import { signAttachmentUrls } from "../../services/feedbackAttachments";
import { createAuditLog, extractAuditContext, getAdminEmail } from "../services/auditLogService";
import {
  FEEDBACK_STATUSES,
  addInternalNote,
  addTeamReply,
  assignFeedback,
  changeFeedbackStatus,
  getFeedbackForAdmin,
  getFeedbackSummary,
  listFeedbackForAdmin,
  setFeedbackPriority,
} from "../../services/feedbackWorkflow";

/**
 * Admin side of the feedback loop. Everything the team does here is visible to the author:
 * replies and status changes notify them and appear in their timeline. Internal notes never do.
 */
const router: Router = express.Router();

router.use(isPlatformAdmin);
router.use(adminOperationRateLimiter);

const statusSchema = z.enum(FEEDBACK_STATUSES);
const prioritySchema = z.enum(["low", "medium", "high", "critical"]);
const idSchema = z.string().uuid();

const listQuery = z.object({
  view: z.enum(["awaiting", "mine", "all"]).default("awaiting"),
  status: statusSchema.optional(),
  type: z.enum(["feedback", "bug_report", "feature_request"]).optional(),
  priority: prioritySchema.optional(),
  search: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

const replyBody = z.object({
  content: z.string().trim().min(1).max(5000),
  status: statusSchema.optional(),
});
const noteBody = z.object({ content: z.string().trim().min(1).max(5000) });
const statusBody = z.object({ status: statusSchema, note: z.string().trim().max(1000).optional() });
// "me" claims the item for the requesting admin; null releases it.
const assignBody = z.object({ assignee: z.literal("me").nullable() });
const priorityBody = z.object({ priority: prioritySchema });

const badRequest = (res: express.Response, error: z.ZodError) =>
  res.status(400).json({ success: false, error: error.issues[0]?.message ?? "Invalid request" });
const notFound = (res: express.Response) =>
  res.status(404).json({ success: false, error: "Feedback not found" });
const serverError = (res: express.Response, label: string, error: unknown) => {
  logger.error(`Admin feedback: ${label}`, { error });
  return res.status(500).json({ success: false, error: "Something went wrong" });
};

router.get("/summary", async (req, res) => {
  try {
    res.json({ success: true, data: await getFeedbackSummary(getAdminEmail(req)) });
  } catch (error) {
    serverError(res, "summary", error);
  }
});

router.get("/", async (req, res) => {
  const query = listQuery.safeParse(req.query);
  if (!query.success) return badRequest(res, query.error);
  try {
    const { items, total } = await listFeedbackForAdmin({ ...query.data, adminEmail: getAdminEmail(req) });
    res.json({
      success: true,
      data: { items, total, page: query.data.page, pageSize: query.data.pageSize },
    });
  } catch (error) {
    serverError(res, "list", error);
  }
});

router.get("/:id", async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  if (!id.success) return notFound(res);
  try {
    const feedback = await getFeedbackForAdmin(id.data);
    if (!feedback) return notFound(res);
    res.json({
      success: true,
      data: { ...feedback, attachment_urls: await signAttachmentUrls(feedback.attachment_urls) },
    });
  } catch (error) {
    serverError(res, "detail", error);
  }
});

router.post("/:id/reply", async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  const body = replyBody.safeParse(req.body);
  if (!id.success) return notFound(res);
  if (!body.success) return badRequest(res, body.error);
  try {
    const adminEmail = getAdminEmail(req);
    const comment = await addTeamReply({ feedbackId: id.data, adminEmail, ...body.data });
    if (!comment) return notFound(res);
    await createAuditLog({
      action: "FEEDBACK_REPLIED",
      adminEmail,
      entityType: "UserFeedback",
      entityId: id.data,
      metadata: { status: body.data.status ?? null },
      ...extractAuditContext(req),
    });
    res.json({ success: true, data: comment });
  } catch (error) {
    serverError(res, "reply", error);
  }
});

router.post("/:id/note", async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  const body = noteBody.safeParse(req.body);
  if (!id.success) return notFound(res);
  if (!body.success) return badRequest(res, body.error);
  try {
    const comment = await addInternalNote(id.data, body.data.content, getAdminEmail(req));
    if (!comment) return notFound(res);
    res.json({ success: true, data: comment });
  } catch (error) {
    serverError(res, "note", error);
  }
});

router.patch("/:id/status", async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  const body = statusBody.safeParse(req.body);
  if (!id.success) return notFound(res);
  if (!body.success) return badRequest(res, body.error);
  try {
    const adminEmail = getAdminEmail(req);
    const updated = await changeFeedbackStatus({
      feedbackId: id.data,
      status: body.data.status,
      actor: "team",
      actorEmail: adminEmail,
      note: body.data.note,
    });
    if (!updated) return notFound(res);
    await createAuditLog({
      action: "FEEDBACK_STATUS_CHANGED",
      adminEmail,
      entityType: "UserFeedback",
      entityId: id.data,
      metadata: { status: body.data.status },
      ...extractAuditContext(req),
    });
    res.json({ success: true, data: updated });
  } catch (error) {
    serverError(res, "status", error);
  }
});

router.patch("/:id/assign", async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  const body = assignBody.safeParse(req.body);
  if (!id.success) return notFound(res);
  if (!body.success) return badRequest(res, body.error);
  try {
    res.json({ success: true, data: await assignFeedback(id.data, body.data.assignee ? getAdminEmail(req) : null) });
  } catch (error) {
    serverError(res, "assign", error);
  }
});

router.patch("/:id/priority", async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  const body = priorityBody.safeParse(req.body);
  if (!id.success) return notFound(res);
  if (!body.success) return badRequest(res, body.error);
  try {
    res.json({ success: true, data: await setFeedbackPriority(id.data, body.data.priority) });
  } catch (error) {
    serverError(res, "priority", error);
  }
});

export default router;
