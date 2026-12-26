import { Router, type Router as ExpressRouter } from "express";
import multer from "multer";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { FeedbackService } from "../../services/feedbackService";
import { authenticateExpressRequest } from "../../middleware/auth";
import { verifyRecaptcha } from "../../utils/recaptcha";
import logger from "../../monitoring/logger";
import { uploadLimiter } from "../../middleware/rateLimiter";
import { SupabaseStorageService } from "../../services/supabaseStorageService";
import {
  FEEDBACK_ATTACHMENT_PREFIX,
  FEEDBACK_IMAGE_TYPES,
  MAX_FEEDBACK_IMAGE_BYTES,
  signAttachmentUrls,
  validateAttachmentRefs,
} from "../../services/feedbackAttachments";
import {
  getFeedbackEventsForOwner,
  markFeedbackSeen,
} from "../../services/feedbackWorkflow";

const MAX_COMMENT_LENGTH = 5000;

type FeedbackRow = {
  attachment_urls?: string[];
  assigned_to?: string | null;
  awaiting_team?: boolean;
  first_response_at?: Date | null;
  last_user_reply_at?: Date | null;
  last_team_activity_at?: Date | null;
  user_seen_at?: Date | null;
};

/**
 * What the author gets to see. Internal triage fields (who it is assigned to, whether the team
 * owes a reply) stay on the server; the author only needs to know if something is new.
 */
function toAuthorView<T extends FeedbackRow>(row: T) {
  const {
    assigned_to: _assignedTo,
    awaiting_team: _awaitingTeam,
    first_response_at: _firstResponseAt,
    last_user_reply_at: _lastUserReplyAt,
    ...rest
  } = row;
  const activity = row.last_team_activity_at;
  const hasUnreadReply = Boolean(
    activity && (!row.user_seen_at || activity.getTime() > row.user_seen_at.getTime()),
  );
  return { ...rest, has_unread_reply: hasUnreadReply };
}

/** Same as toAuthorView, with stored screenshot references swapped for short-lived links. */
async function toSignedAuthorView<T extends FeedbackRow>(row: T) {
  const attachment_urls = await signAttachmentUrls(row.attachment_urls);
  return toAuthorView({ ...row, attachment_urls });
}

const screenshotUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FEEDBACK_IMAGE_BYTES, files: 1 },
  fileFilter: (_req, file, callback) => callback(null, FEEDBACK_IMAGE_TYPES.has(file.mimetype)),
}).single("file");

const router: ExpressRouter = Router();

// Create a new feedback item (public endpoint for feature requests)
router.post("/public", async (req, res) => {
  try {
    const { token, ...feedbackData } = req.body;

    // reCAPTCHA verification
    if (token) {
      const recaptchaResult = await verifyRecaptcha(token);
      if (!recaptchaResult.success) {
        return res.status(403).json({
          success: false,
          message:
            recaptchaResult.message ||
            "Automated activity detected. Please try again.",
        });
      }
    }

    // Validate required fields
    if (
      !feedbackData.type ||
      !feedbackData.title ||
      !feedbackData.description
    ) {
      return res.status(400).json({
        success: false,
        message: "Type, title, and description are required",
      });
    }

    const validTypes = ["feedback", "bug_report", "feature_request"];
    if (!validTypes.includes(feedbackData.type)) {
      return res.status(400).json({
        success: false,
        message: "Invalid feedback type",
      });
    }

    // For public endpoint, only allow feature requests
    if (feedbackData.type !== "feature_request") {
      return res.status(400).json({
        success: false,
        message: "Public endpoint only accepts feature requests",
      });
    }

    const validPriorities = ["low", "medium", "high", "critical"];
    if (
      feedbackData.priority &&
      !validPriorities.includes(feedbackData.priority)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid priority level",
      });
    }

    const feedback = await FeedbackService.createFeedback({
      user_id: null, // Public submission has no user ID
      type: feedbackData.type,
      category: feedbackData.category || null,
      priority: feedbackData.priority || "medium",
      title: feedbackData.title,
      description: feedbackData.description,
      status: "open",
      attachment_urls: [], // Uploads need a signed-in author
      browser_info: feedbackData.browser_info || null,
      os_info: feedbackData.os_info || null,
      screen_size: feedbackData.screen_size || null,
      user_plan: feedbackData.user_plan || null,
      admin_notes: null, // Only the team writes this
    });

    return res.json({ success: true, feedback: toAuthorView(feedback) });
  } catch (error) {
    logger.error("Error creating public feedback:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to create feedback",
    });
  }
});

// Apply authentication middleware to all subsequent routes
router.use(authenticateExpressRequest);

// Upload one screenshot. The returned reference goes into `attachment_urls` when sending.
router.post("/upload", uploadLimiter, (req, res) => {
  screenshotUpload(req, res, async (error) => {
    if (error) {
      return res.status(400).json({
        success: false,
        message:
          error.code === "LIMIT_FILE_SIZE" ? "Screenshots must be 5 MB or smaller" : "Invalid screenshot upload",
      });
    }
    const userId = (req as any).user?.id;
    if (!userId) return res.status(401).json({ success: false, message: "User not authenticated" });
    if (!req.file) {
      return res.status(400).json({ success: false, message: "Choose a PNG, JPG, GIF or WebP image" });
    }
    try {
      const filename = path.basename(req.file.originalname).replace(/[^a-zA-Z0-9._-]/g, "_");
      const result = await SupabaseStorageService.uploadFile(
        req.file.buffer,
        `feedback-${randomUUID()}-${filename}`,
        req.file.mimetype,
        userId,
      );
      return res.json({
        success: true,
        fileUrl: `${FEEDBACK_ATTACHMENT_PREFIX}${result.path}`,
        fileName: filename,
      });
    } catch (uploadError) {
      logger.error("Feedback screenshot upload failed", { error: uploadError });
      return res.status(500).json({ success: false, message: "Failed to upload the screenshot. Please try again." });
    }
  });
});

// Create a new feedback item
router.post("/", async (req, res) => {
  try {
    // User ID will be attached by the authentication middleware in main-server.ts
    const userId = (req as any).user?.id;
    const feedbackData = req.body;

    // Validate required fields
    if (
      !feedbackData.type ||
      !feedbackData.title ||
      !feedbackData.description
    ) {
      return res.status(400).json({
        success: false,
        message: "Type, title, and description are required",
      });
    }

    const validTypes = ["feedback", "bug_report", "feature_request"];
    if (!validTypes.includes(feedbackData.type)) {
      return res.status(400).json({
        success: false,
        message: "Invalid feedback type",
      });
    }

    const validPriorities = ["low", "medium", "high", "critical"];
    if (
      feedbackData.priority &&
      !validPriorities.includes(feedbackData.priority)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid priority level",
      });
    }

    const attachments = validateAttachmentRefs(feedbackData.attachment_urls, userId || null);
    if (!attachments) {
      return res.status(400).json({
        success: false,
        message: "Invalid screenshots. Attach up to 4 images you uploaded yourself.",
      });
    }

    const feedback = await FeedbackService.createFeedback({
      user_id: userId || null,
      type: feedbackData.type,
      category: feedbackData.category || null,
      priority: feedbackData.priority || "medium",
      title: feedbackData.title,
      description: feedbackData.description,
      status: "open",
      attachment_urls: attachments,
      browser_info: feedbackData.browser_info || null,
      os_info: feedbackData.os_info || null,
      screen_size: feedbackData.screen_size || null,
      user_plan: feedbackData.user_plan || null,
      admin_notes: null, // Only the team writes this
    });

    return res.json({ success: true, feedback: await toSignedAuthorView(feedback) });
  } catch (error) {
    logger.error("Error creating feedback:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to create feedback",
    });
  }
});

// Get feedback items (admin only for all feedback, users see their own)
router.get("/", async (req, res) => {
  try {
    // User ID will be attached by the authentication middleware in main-server.ts
    const userId = (req as any).user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    const { type, category, status, priority, limit } = req.query;

    const filters: any = {};
    if (type) filters.type = type as string;
    if (category) filters.category = category as string;
    if (status) filters.status = status as string;
    if (priority) filters.priority = priority as string;

    const feedbackItems = await FeedbackService.getFeedbackItems(
      userId,
      filters,
      limit ? parseInt(limit as string) : 50
    );

    return res.json({ success: true, feedback: await Promise.all(feedbackItems.map(toSignedAuthorView)) });
  } catch (error) {
    logger.error("Error fetching feedback items:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch feedback items",
    });
  }
});

// Get feedback items for the authenticated user
router.get("/my", async (req, res) => {
  try {
    // User ID will be attached by the authentication middleware in main-server.ts
    const userId = (req as any).user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    const feedbackItems = await FeedbackService.getUserFeedback(userId);

    return res.json({ success: true, feedback: await Promise.all(feedbackItems.map(toSignedAuthorView)) });
  } catch (error) {
    logger.error("Error fetching user feedback:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch user feedback",
    });
  }
});

// Get a specific feedback item by ID
router.get("/:id", async (req, res) => {
  try {
    const { id } = req.params;

    // User ID will be attached by the authentication middleware in main-server.ts
    const userId = (req as any).user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    const feedback = await FeedbackService.getFeedbackById(userId, id);

    if (!feedback) {
      return res.status(404).json({
        success: false,
        message: "Feedback not found",
      });
    }

    return res.json({ success: true, feedback: await toSignedAuthorView(feedback) });
  } catch (error: any) {
    if (error.message === "Unauthorized access to feedback") {
      return res.status(403).json({
        success: false,
        message: "Access denied",
      });
    }

    logger.error("Error fetching feedback by ID:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch feedback",
    });
  }
});

// Update feedback status (admin only)
router.patch("/:id/status", async (req, res) => {
  try {
    const { id } = req.params;
    const { status, adminNotes } = req.body;

    if (!status) {
      return res.status(400).json({
        success: false,
        message: "Status is required",
      });
    }

    const validStatuses = ["open", "in_progress", "resolved", "closed"];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid status",
      });
    }

    // User ID will be attached by the authentication middleware in main-server.ts
    const userId = (req as any).user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    const feedback = await FeedbackService.updateFeedbackStatus(
      userId,
      id,
      status,
      adminNotes
    );

    return res.json({ success: true, feedback: toAuthorView(feedback) });
  } catch (error: any) {
    if (error.message === "Only administrators can update feedback status") {
      return res.status(403).json({
        success: false,
        message: "Access denied. Admin privileges required.",
      });
    }

    logger.error("Error updating feedback status:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update feedback status",
    });
  }
});

// Add a comment to feedback
router.post("/:id/comments", async (req, res) => {
  try {
    const { id } = req.params;
    const commentData = req.body;

    // User ID will be attached by the authentication middleware in main-server.ts
    const userId = (req as any).user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    const content = typeof commentData.content === "string" ? commentData.content.trim() : "";
    if (!content) {
      return res.status(400).json({
        success: false,
        message: "Comment content is required",
      });
    }
    if (content.length > MAX_COMMENT_LENGTH) {
      return res.status(400).json({
        success: false,
        message: `Comments are limited to ${MAX_COMMENT_LENGTH} characters`,
      });
    }

    const comment = await FeedbackService.addFeedbackComment(userId, id, {
      user_id: userId || null,
      content,
      is_internal: commentData.is_internal === true,
    });

    return res.json({ success: true, comment });
  } catch (error: any) {
    if (error.message === "Unauthorized to comment on this feedback") {
      return res.status(403).json({
        success: false,
        message: "Access denied",
      });
    }
    if (error.message === "Feedback not found") return res.status(404).json({ success: false, message: "Feedback not found" });

    logger.error("Error adding feedback comment:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to add feedback comment",
    });
  }
});

// Get comments for a feedback item
router.get("/:id/comments", async (req, res) => {
  try {
    const { id } = req.params;
    // User ID will be attached by the authentication middleware in main-server.ts
    const userId = (req as any).user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    // Check if user should see internal comments (admins only)
    const isAdmin = await FeedbackService.isUserAdmin(userId);
    const includeInternal = isAdmin && req.query.include_internal === "true";

    const comments = await FeedbackService.getFeedbackComments(
      userId,
      id,
      includeInternal
    );

    return res.json({ success: true, comments });
  } catch (error: any) {
    if (error.message === "Unauthorized to view comments on this feedback") {
      return res.status(403).json({
        success: false,
        message: "Access denied",
      });
    }
    if (error.message === "Feedback not found") return res.status(404).json({ success: false, message: "Feedback not found" });

    logger.error("Error fetching feedback comments:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch feedback comments",
    });
  }
});

// Status history for one of your own items
router.get("/:id/events", async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "User not authenticated" });
    }
    const events = await getFeedbackEventsForOwner(userId, req.params.id);
    if (!events) {
      return res.status(404).json({ success: false, message: "Feedback not found" });
    }
    return res.json({ success: true, events });
  } catch (error) {
    logger.error("Error fetching feedback events:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch feedback history" });
  }
});

// The author opened the thread: clear the unread dot
router.post("/:id/seen", async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "User not authenticated" });
    }
    const updated = await markFeedbackSeen(userId, req.params.id);
    if (!updated) {
      return res.status(404).json({ success: false, message: "Feedback not found" });
    }
    return res.json({ success: true });
  } catch (error) {
    logger.error("Error marking feedback as seen:", error);
    return res.status(500).json({ success: false, message: "Failed to update feedback" });
  }
});

// Get feedback statistics (admin only)
router.get("/stats/summary", async (req, res) => {
  try {
    // User ID will be attached by the authentication middleware in main-server.ts
    const userId = (req as any).user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated",
      });
    }

    const stats = await FeedbackService.getFeedbackStats(userId);

    return res.json({ success: true, stats });
  } catch (error: any) {
    if (error.message === "Only administrators can view feedback statistics") {
      return res.status(403).json({
        success: false,
        message: "Access denied. Admin privileges required.",
      });
    }

    logger.error("Error fetching feedback stats:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch feedback statistics",
    });
  }
});

export default router;
