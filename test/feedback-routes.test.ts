/**
 * Tests for the feedback API routes and FeedbackService.
 *
 * Tests cover:
 * - POST /api/feedback/public (create feedback without auth)
 * - POST /api/feedback (create feedback with auth)
 * - GET /api/feedback (get all feedback, admin sees all, user sees own)
 * - GET /api/feedback/my (get user's own feedback)
 * - GET /api/feedback/:id (get feedback by ID, authz checks)
 * - PATCH /api/feedback/:id/status (update status, admin only)
 * - POST /api/feedback/:id/comments (add comment)
 * - GET /api/feedback/:id/comments (get comments, internal filter)
 * - GET /api/feedback/stats/summary (admin-only stats)
 *
 * Mocks: prisma.UserFeedback, prisma.FeedbackComment, prisma.User, AuditLog, EmailService
 */

// ── Mock helpers ──────────────────────────────────────────────────────────────
const mockFn = () => jest.fn().mockResolvedValue(undefined);

// ── Mock prisma ───────────────────────────────────────────────────────────────
jest.mock("../src/lib/prisma", () => ({
  __esModule: true,
  prisma: {
    userFeedback: {
      create: mockFn(),
      findMany: mockFn(),
      findUnique: mockFn(),
      update: mockFn(),
      count: mockFn(),
      groupBy: mockFn(),
    },
    feedbackComment: {
      create: mockFn(),
      findMany: mockFn(),
    },
    user: {
      findUnique: mockFn(),
    },
    auditLog: {
      create: mockFn(),
    },
  },
}));

// ── Mock SecretsService ───────────────────────────────────────────────────────
const mockAdminUserIds: string[] = [];
const mockFeedbackEmail = "feedback@colabwize.com";

jest.mock("../src/services/secrets-service", () => ({
  __esModule: true,
  default: {
    getAdminUserIds: jest.fn().mockImplementation(async () => mockAdminUserIds),
    getFeedbackEmail: jest.fn().mockResolvedValue(mockFeedbackEmail),
  },
}));

// ── Mock EmailService ─────────────────────────────────────────────────────────
jest.mock("../src/services/emailService", () => ({
  EmailService: {
    sendNotificationEmail: jest.fn().mockResolvedValue(true),
  },
}));

// ── Mock logger ───────────────────────────────────────────────────────────────
jest.mock("../src/monitoring/logger", () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

// ── Mock recaptcha ────────────────────────────────────────────────────────────
jest.mock("../src/utils/recaptcha", () => ({
  verifyRecaptcha: jest.fn().mockResolvedValue({ success: true }),
}));

// ── Mock auth middleware ──────────────────────────────────────────────────────
jest.mock("../src/middleware/auth", () => ({
  authenticateExpressRequest: (req: any, _res: any, next: any) => {
    // Attach mock user from request header
    req.user = req.headers["x-test-user"]
      ? { id: req.headers["x-test-user"] as string, email: "user@example.com", user_role: req.headers["x-test-role"] as string || "user" }
      : null;
    if (!req.user) return _res.status(401).json({ success: false, message: "User not authenticated" });
    next();
  },
}));

// ── Imports after mocks ───────────────────────────────────────────────────────
import { prisma } from "../src/lib/prisma";
import { FeedbackService } from "../src/services/feedbackService";
import SecretsService from "../src/services/secrets-service";
import { EmailService } from "../src/services/emailService";

// ── Test fixtures ─────────────────────────────────────────────────────────────

const USER_ID = "user-123";
const ADMIN_ID = "admin-456";
const FEEDBACK_ID = "feedback-abc-123";
const FEEDBACK_ID_2 = "feedback-def-456";

// Must not reference module-level `const`s: `jest.mock` factories are hoisted
// above them, so anything captured here threw "Cannot access '<name>' before
// initialization" when the factory ran at import time. Keep the literals inline.
function mockFeedback(overrides: Partial<any> = {}): any {
  return {
    id: "feedback-abc-123", // FEEDBACK_ID
    user_id: "user-123", // USER_ID
    type: "feedback",
    category: "general",
    priority: "medium",
    title: "Test Feedback Title",
    description: "This is a test feedback description",
    status: "open",
    attachment_urls: [],
    browser_info: "Mozilla/5.0",
    os_info: "MacOS",
    screen_size: "1920x1080",
    user_plan: "free",
    admin_notes: null,
    created_at: new Date("2025-01-15T10:00:00Z"),
    updated_at: new Date("2025-01-15T10:00:00Z"),
    resolved_at: null,
    ...overrides,
  };
}

// Function declaration + inline literals for the same hoisting reason as
// `mockFeedback` above.
function mockComment(overrides: Partial<any> = {}): any {
  return {
    id: "comment-123",
    feedback_id: "feedback-abc-123", // FEEDBACK_ID
    user_id: "user-123", // USER_ID
    content: "This is a test comment",
    is_internal: false,
    created_at: new Date("2025-01-16T10:00:00Z"),
    updated_at: new Date("2025-01-16T10:00:00Z"),
    user: {
      full_name: "Test User",
      email: "user@example.com",
    },
    ...overrides,
  };
}

// ── Helper: reset all mocks ──────────────────────────────────────────────────
function resetMocks() {
  jest.clearAllMocks();
  mockAdminUserIds.length = 0; // clear admin user IDs
  // Re-mock default resolved values
  (prisma.userFeedback.create as jest.Mock).mockResolvedValue(mockFeedback());
  (prisma.userFeedback.findMany as jest.Mock).mockResolvedValue([]);
  (prisma.userFeedback.findUnique as jest.Mock).mockResolvedValue(null);
  (prisma.userFeedback.update as jest.Mock).mockResolvedValue(mockFeedback());
  (prisma.userFeedback.count as jest.Mock).mockResolvedValue(0);
  (prisma.userFeedback.groupBy as jest.Mock).mockResolvedValue([]);
  (prisma.feedbackComment.create as jest.Mock).mockResolvedValue(mockComment());
  (prisma.feedbackComment.findMany as jest.Mock).mockResolvedValue([]);
  (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);
  (prisma.auditLog.create as jest.Mock).mockResolvedValue({});
  (SecretsService.getAdminUserIds as jest.Mock).mockResolvedValue(mockAdminUserIds);
  (SecretsService.getFeedbackEmail as jest.Mock).mockResolvedValue(mockFeedbackEmail);
  (EmailService.sendNotificationEmail as jest.Mock).mockResolvedValue(true);
}

// ── API Route Integration Tests ────────────────────────────────────────────────

/**
 * The route tests use an in-memory HTTP harness to validate the Express router behavior.
 * We mock the FeedbackService to focus on route-level validation, auth,
 * and response formatting.
 */
jest.mock("../src/services/feedbackService", () => ({
  FeedbackService: {
    isUserAdmin: jest.fn().mockResolvedValue(false),
    createFeedback: jest.fn().mockResolvedValue(mockFeedback()),
    getFeedbackItems: jest.fn().mockResolvedValue([mockFeedback()]),
    getUserFeedback: jest.fn().mockResolvedValue([mockFeedback()]),
    getFeedbackById: jest.fn().mockResolvedValue(mockFeedback()),
    updateFeedbackStatus: jest.fn().mockResolvedValue(mockFeedback()),
    addFeedbackComment: jest.fn().mockResolvedValue(mockComment()),
    getFeedbackComments: jest.fn().mockResolvedValue([mockComment()]),
    getFeedbackStats: jest.fn().mockResolvedValue({
      total: 1,
      open: 1,
      inProgress: 0,
      resolved: 0,
      byType: [],
      byCategory: [],
    }),
  },
}));

import request from "./helpers/requestApp";
import express from "express";
import feedbackRouter from "../src/api/feedback/route";

// Apply the auth mock to our test app
function createTestApp(testUserId: string | null = USER_ID) {
  const app = express();
  app.use(express.json());
  // Inline auth middleware that mimics authenticateExpressRequest
  app.use((req: any, _res, next) => {
    if (testUserId) {
      req.headers["x-test-user"] = testUserId;
      req.user = { id: testUserId, email: "user@example.com", user_role: "user" };
    }
    next();
  });
  app.use("/api/feedback", feedbackRouter);
  return app;
}

describe("Feedback API routes", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    (FeedbackService.isUserAdmin as jest.Mock).mockResolvedValue(false);
    (FeedbackService.createFeedback as jest.Mock).mockResolvedValue(mockFeedback());
    (FeedbackService.getFeedbackItems as jest.Mock).mockResolvedValue([mockFeedback()]);
    (FeedbackService.getUserFeedback as jest.Mock).mockResolvedValue([mockFeedback()]);
    (FeedbackService.getFeedbackById as jest.Mock).mockResolvedValue(mockFeedback());
    (FeedbackService.updateFeedbackStatus as jest.Mock).mockResolvedValue(mockFeedback());
    (FeedbackService.addFeedbackComment as jest.Mock).mockResolvedValue(mockComment());
    (FeedbackService.getFeedbackComments as jest.Mock).mockResolvedValue([mockComment()]);
    (FeedbackService.getFeedbackStats as jest.Mock).mockResolvedValue({total:1,open:1,inProgress:0,resolved:0,byType:[],byCategory:[]});
  });

  describe("POST /api/feedback/public", () => {
    it("creates public feedback with feature_request type", async () => {
      const app = createTestApp(null); // no auth needed for public endpoint
      const response = await request(app)
        .post("/api/feedback/public")
        .send({
          type: "feature_request",
          title: "Add dark mode",
          description: "Would love a dark theme option",
          priority: "medium",
        });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.feedback).toBeDefined();
    });

    it("rejects non-feature_request types on public endpoint", async () => {
      const app = createTestApp(null);
      const response = await request(app)
        .post("/api/feedback/public")
        .send({
          type: "bug_report",
          title: "Something is broken",
          description: "Test",
        });

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
      expect(response.body.message).toContain("Public endpoint only accepts");
    });

    it("validates required fields", async () => {
      const app = createTestApp(null);
      const response = await request(app)
        .post("/api/feedback/public")
        .send({
          type: "feature_request",
          title: "",
          description: "",
        });

      expect(response.status).toBe(400);
      expect(response.body.message).toContain("required");
    });

    it("validates feedback type", async () => {
      const app = createTestApp(null);
      const response = await request(app)
        .post("/api/feedback/public")
        .send({
          type: "invalid_type",
          title: "Test",
          description: "Test",
        });

      expect(response.status).toBe(400);
      expect(response.body.message).toBe("Invalid feedback type");
    });

    it("validates priority", async () => {
      const app = createTestApp(null);
      const response = await request(app)
        .post("/api/feedback/public")
        .send({
          type: "feature_request",
          title: "Test",
          description: "Test",
          priority: "invalid_priority",
        });

      expect(response.status).toBe(400);
      expect(response.body.message).toBe("Invalid priority level");
    });
  });

  describe("POST /api/feedback", () => {
    it("creates feedback with user_id", async () => {
      const app = createTestApp(USER_ID);
      const response = await request(app)
        .post("/api/feedback")
        .send({
          type: "bug_report",
          title: "Bug found",
          description: "Something is not working",
          priority: "high",
        });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(
        FeedbackService.createFeedback
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "bug_report",
          title: "Bug found",
          user_id: USER_ID,
        })
      );
    });

    it("validates required fields", async () => {
      const app = createTestApp(USER_ID);
      const response = await request(app)
        .post("/api/feedback")
        .send({
          type: "feedback",
          title: "Missing description",
          description: "",
        });

      expect(response.status).toBe(400);
      expect(response.body.success).toBe(false);
    });

    it("returns 401 when not authenticated", async () => {
      const app = createTestApp(null);
      const response = await request(app)
        .post("/api/feedback")
        .send({
          type: "feedback",
          title: "Test",
          description: "Test",
        });

      expect(response.status).toBe(401);
      expect(response.body.success).toBe(false);
      expect(response.body.message).toContain("not authenticated");
    });
  });

  describe("GET /api/feedback", () => {
    it("returns feedback items for authenticated user", async () => {
      (FeedbackService.getFeedbackItems as jest.Mock).mockResolvedValue([
        mockFeedback(),
        mockFeedback({ id: FEEDBACK_ID_2 }),
      ]);

      const app = createTestApp(USER_ID);
      const response = await request(app).get("/api/feedback");

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.feedback).toHaveLength(2);
    });

    it("passes filters as query parameters", async () => {
      const app = createTestApp(USER_ID);
      await request(app)
        .get("/api/feedback?type=bug_report&category=ui&status=open&limit=10")
        .expect(200);

      expect(FeedbackService.getFeedbackItems).toHaveBeenCalledWith(
        USER_ID,
        expect.objectContaining({
          type: "bug_report",
          category: "ui",
          status: "open",
        }),
        10
      );
    });

    it("returns 401 when not authenticated", async () => {
      const app = createTestApp(null);
      const response = await request(app).get("/api/feedback");

      expect(response.status).toBe(401);
      expect(response.body.success).toBe(false);
    });
  });

  describe("GET /api/feedback/my", () => {
    it("returns user's own feedback", async () => {
      (FeedbackService.getUserFeedback as jest.Mock).mockResolvedValue([
        mockFeedback(),
      ]);

      const app = createTestApp(USER_ID);
      const response = await request(app).get("/api/feedback/my");

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.feedback).toHaveLength(1);
      expect(FeedbackService.getUserFeedback).toHaveBeenCalledWith(USER_ID);
    });
  });

  describe("GET /api/feedback/:id", () => {
    it("returns a specific feedback item", async () => {
      (FeedbackService.getFeedbackById as jest.Mock).mockResolvedValue(
        mockFeedback()
      );

      const app = createTestApp(USER_ID);
      const response = await request(app).get(`/api/feedback/${FEEDBACK_ID}`);

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.feedback).toBeDefined();
      expect(FeedbackService.getFeedbackById).toHaveBeenCalledWith(
        USER_ID,
        FEEDBACK_ID
      );
    });

    it("returns 404 when feedback not found", async () => {
      (FeedbackService.getFeedbackById as jest.Mock).mockResolvedValue(null);

      const app = createTestApp(USER_ID);
      const response = await request(app).get("/api/feedback/nonexistent");

      expect(response.status).toBe(404);
      expect(response.body.success).toBe(false);
      expect(response.body.message).toContain("not found");
    });

    it("returns 403 when unauthorized", async () => {
      (FeedbackService.getFeedbackById as jest.Mock).mockRejectedValue(
        new Error("Unauthorized access to feedback")
      );

      const app = createTestApp(USER_ID);
      const response = await request(app).get(`/api/feedback/${FEEDBACK_ID}`);

      expect(response.status).toBe(403);
      expect(response.body.message).toBe("Access denied");
    });
  });

  describe("PATCH /api/feedback/:id/status", () => {
    it("updates status as admin", async () => {
      (FeedbackService.isUserAdmin as jest.Mock).mockResolvedValue(true);
      (FeedbackService.updateFeedbackStatus as jest.Mock).mockResolvedValue(
        mockFeedback({ status: "resolved" })
      );

      const app = createTestApp(ADMIN_ID);
      const response = await request(app)
        .patch(`/api/feedback/${FEEDBACK_ID}/status`)
        .send({ status: "resolved", adminNotes: "Fixed in v2.0" });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(FeedbackService.updateFeedbackStatus).toHaveBeenCalledWith(
        ADMIN_ID,
        FEEDBACK_ID,
        "resolved",
        "Fixed in v2.0"
      );
    });

    it("returns 400 when status is missing", async () => {
      const app = createTestApp(ADMIN_ID);
      const response = await request(app)
        .patch(`/api/feedback/${FEEDBACK_ID}/status`)
        .send({});

      expect(response.status).toBe(400);
      expect(response.body.message).toContain("Status is required");
    });

    it("returns 400 for invalid status", async () => {
      const app = createTestApp(ADMIN_ID);
      const response = await request(app)
        .patch(`/api/feedback/${FEEDBACK_ID}/status`)
        .send({ status: "invalid_status" });

      expect(response.status).toBe(400);
      expect(response.body.message).toBe("Invalid status");
    });
  });

  describe("POST /api/feedback/:id/comments", () => {
    it("adds a comment to feedback", async () => {
      (FeedbackService.addFeedbackComment as jest.Mock).mockResolvedValue(
        mockComment()
      );

      const app = createTestApp(USER_ID);
      const response = await request(app)
        .post(`/api/feedback/${FEEDBACK_ID}/comments`)
        .send({ content: "Great feedback!" });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(FeedbackService.addFeedbackComment).toHaveBeenCalledWith(
        USER_ID,
        FEEDBACK_ID,
        expect.objectContaining({ content: "Great feedback!" })
      );
    });

    it("returns 400 when comment content is missing", async () => {
      const app = createTestApp(USER_ID);
      const response = await request(app)
        .post(`/api/feedback/${FEEDBACK_ID}/comments`)
        .send({});

      expect(response.status).toBe(400);
      expect(response.body.message).toContain("Comment content is required");
    });
  });

  describe("GET /api/feedback/:id/comments", () => {
    it("returns comments for a feedback item", async () => {
      (FeedbackService.getFeedbackComments as jest.Mock).mockResolvedValue([
        mockComment(),
      ]);

      const app = createTestApp(USER_ID);
      const response = await request(app).get(
        `/api/feedback/${FEEDBACK_ID}/comments`
      );

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.comments).toHaveLength(1);
    });

    it("checks admin status for internal comments", async () => {
      (FeedbackService.isUserAdmin as jest.Mock).mockResolvedValue(true);
      (FeedbackService.getFeedbackComments as jest.Mock).mockResolvedValue([]);

      const app = createTestApp(ADMIN_ID);
      await request(app).get(
        `/api/feedback/${FEEDBACK_ID}/comments?include_internal=true`
      );

      expect(FeedbackService.isUserAdmin).toHaveBeenCalledWith(ADMIN_ID);
    });
  });

  describe("GET /api/feedback/stats/summary", () => {
    it("returns stats for admin user", async () => {
      (FeedbackService.isUserAdmin as jest.Mock).mockResolvedValue(true);
      (FeedbackService.getFeedbackStats as jest.Mock).mockResolvedValue({
        total: 10,
        open: 5,
        inProgress: 3,
        resolved: 2,
        byType: [],
        byCategory: [],
      });

      const app = createTestApp(ADMIN_ID);
      const response = await request(app).get("/api/feedback/stats/summary");

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.stats).toMatchObject({
        total: 10,
        open: 5,
        inProgress: 3,
        resolved: 2,
      });
    });

    it("returns 403 for non-admin users", async () => {
      (FeedbackService.isUserAdmin as jest.Mock).mockResolvedValue(false);
      (FeedbackService.getFeedbackStats as jest.Mock).mockRejectedValue(
        new Error("Only administrators can view feedback statistics")
      );

      const app = createTestApp(USER_ID);
      const response = await request(app).get("/api/feedback/stats/summary");

      expect(response.status).toBe(403);
      expect(response.body.message).toBe(
        "Access denied. Admin privileges required."
      );
    });
  });
});
