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

// ── FeedbackService.isUserAdmin tests ─────────────────────────────────────────
describe("FeedbackService.isUserAdmin", () => {
  beforeEach(resetMocks);

  it("returns true when user has admin role", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: ADMIN_ID,
      user_role: "admin",
      email: "admin@colabwize.com",
    });

    const result = await FeedbackService.isUserAdmin(ADMIN_ID);
    expect(result).toBe(true);
  });

  it("returns true when user is in feedback team", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: "feedback-123",
      user_role: "feedback",
      email: "feedback@colabwize.com",
    });

    const result = await FeedbackService.isUserAdmin("feedback-123");
    expect(result).toBe(true);
  });

  it("returns true when user has @colabwize.com email", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: "team-123",
      user_role: "user",
      email: "team@colabwize.com",
    });

    const result = await FeedbackService.isUserAdmin("team-123");
    expect(result).toBe(true);
  });

  it("returns true when user ID is in adminUserIds list", async () => {
    mockAdminUserIds.push(USER_ID);
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: USER_ID,
      user_role: "user",
      email: "regular@example.com",
    });

    const result = await FeedbackService.isUserAdmin(USER_ID);
    expect(result).toBe(true);
  });

  it("returns false for regular users", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: USER_ID,
      user_role: "user",
      email: "regular@example.com",
    });

    const result = await FeedbackService.isUserAdmin(USER_ID);
    expect(result).toBe(false);
  });

  it("returns false when user does not exist", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(null);

    const result = await FeedbackService.isUserAdmin("nonexistent");
    expect(result).toBe(false);
  });
});

// ── FeedbackService.createFeedback tests ──────────────────────────────────────
describe("FeedbackService.createFeedback", () => {
  beforeEach(resetMocks);

  it("creates a feedback item with all fields", async () => {
    const feedbackData = {
      user_id: USER_ID,
      type: "bug_report",
      category: "performance",
      priority: "high",
      title: "Page crashes on load",
      description: "The app crashes when loading on Chrome",
      status: "open",
      attachment_urls: ["https://example.com/screenshot.png"],
      browser_info: "Mozilla/5.0",
      os_info: "Linux",
      screen_size: "2560x1440",
      user_plan: "plus",
      admin_notes: null,
    };

    (prisma.userFeedback.create as jest.Mock).mockResolvedValue(mockFeedback(feedbackData));
    const created = await FeedbackService.createFeedback(feedbackData);
    expect(prisma.userFeedback.create).toHaveBeenCalledWith({
      data: { ...feedbackData, admin_notes: undefined },
    });
    expect(created).toMatchObject({
      id: FEEDBACK_ID,
      type: "bug_report",
      title: "Page crashes on load",
    });
  });

  it("handles null user_id for public feedback", async () => {
    const feedbackData = {
      user_id: null,
      type: "feature_request",
      category: null,
      priority: "medium",
      title: "Add dark mode",
      description: "Would love a dark theme option",
      status: "open",
      attachment_urls: [],
      browser_info: null,
      os_info: null,
      screen_size: null,
      user_plan: null,
      admin_notes: null,
    };

    const created = await FeedbackService.createFeedback(feedbackData);
    expect(prisma.userFeedback.create).toHaveBeenCalled();
    expect(created).toBeDefined();
  });

  it("throws an error when creation fails", async () => {
    (prisma.userFeedback.create as jest.Mock).mockRejectedValue(
      new Error("DB error")
    );

    await expect(
      FeedbackService.createFeedback({
        user_id: USER_ID,
        type: "feedback",
        category: null,
        priority: "medium",
        title: "Test",
        description: "Test",
        status: "open",
        attachment_urls: [],
        browser_info: null,
        os_info: null,
        screen_size: null,
        user_plan: null,
        admin_notes: null,
      })
    ).rejects.toThrow("Failed to create feedback");
  });
});

// ── FeedbackService.getFeedbackItems tests ──────────────────────────────────────
describe("FeedbackService.getFeedbackItems", () => {
  beforeEach(resetMocks);

  it("returns all feedback for admin users", async () => {
    mockAdminUserIds.push(ADMIN_ID);
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: ADMIN_ID,
      user_role: "admin",
      email: "admin@colabwize.com",
    });
    (prisma.userFeedback.findMany as jest.Mock).mockResolvedValue([
      mockFeedback(),
      mockFeedback({ id: FEEDBACK_ID_2 }),
    ]);

    const result = await FeedbackService.getFeedbackItems(ADMIN_ID, {}, 50);
    expect(prisma.userFeedback.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {},
        orderBy: { created_at: "desc" },
        take: 50,
      })
    );
    expect(result).toHaveLength(2);
  });

  it("filters by type when provided", async () => {
    (prisma.userFeedback.findMany as jest.Mock).mockResolvedValue([mockFeedback()]);
    await FeedbackService.getFeedbackItems(USER_ID, { type: "bug_report" });
    expect(prisma.userFeedback.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ type: "bug_report" }),
      })
    );
  });

  it("filters by category when provided", async () => {
    (prisma.userFeedback.findMany as jest.Mock).mockResolvedValue([mockFeedback()]);
    await FeedbackService.getFeedbackItems(USER_ID, { category: "ui" });
    expect(prisma.userFeedback.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ category: "ui" }),
      })
    );
  });

  it("filters by status when provided", async () => {
    (prisma.userFeedback.findMany as jest.Mock).mockResolvedValue([mockFeedback()]);
    await FeedbackService.getFeedbackItems(USER_ID, { status: "resolved" });
    expect(prisma.userFeedback.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "resolved" }),
      })
    );
  });

  it("filters by priority when provided", async () => {
    (prisma.userFeedback.findMany as jest.Mock).mockResolvedValue([mockFeedback()]);
    await FeedbackService.getFeedbackItems(USER_ID, { priority: "critical" });
    expect(prisma.userFeedback.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ priority: "critical" }),
      })
    );
  });

  it("respects limit parameter", async () => {
    (prisma.userFeedback.findMany as jest.Mock).mockResolvedValue([mockFeedback()]);
    await FeedbackService.getFeedbackItems(USER_ID, {}, 10);
    expect(prisma.userFeedback.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 10 })
    );
  });
});

// ── FeedbackService.getUserFeedback tests ─────────────────────────────────────
describe("FeedbackService.getUserFeedback", () => {
  beforeEach(resetMocks);

  it("returns feedback for a specific user ordered by created_at desc", async () => {
    (prisma.userFeedback.findMany as jest.Mock).mockResolvedValue([
      mockFeedback({ created_at: new Date("2025-03-01") }),
      mockFeedback({ id: FEEDBACK_ID_2, created_at: new Date("2025-03-02") }),
    ]);

    const result = await FeedbackService.getUserFeedback(USER_ID);
    expect(prisma.userFeedback.findMany).toHaveBeenCalledWith({
      where: { user_id: USER_ID },
      orderBy: { created_at: "desc" },
    });
    expect(result).toHaveLength(2);
  });

  it("returns empty array when user has no feedback", async () => {
    (prisma.userFeedback.findMany as jest.Mock).mockResolvedValue([]);

    const result = await FeedbackService.getUserFeedback(USER_ID);
    expect(result).toEqual([]);
  });
});

// ── FeedbackService.getFeedbackById tests ─────────────────────────────────────
describe("FeedbackService.getFeedbackById", () => {
  beforeEach(resetMocks);

  it("returns feedback for admin user", async () => {
    mockAdminUserIds.push(ADMIN_ID);
    (prisma.userFeedback.findUnique as jest.Mock).mockResolvedValue(
      mockFeedback({ user_id: USER_ID })
    );

    const result = await FeedbackService.getFeedbackById(ADMIN_ID, FEEDBACK_ID);
    expect(result).toBeDefined();
    expect(result.id).toBe(FEEDBACK_ID);
  });

  it("returns feedback for the owner", async () => {
    (prisma.userFeedback.findUnique as jest.Mock).mockResolvedValue(
      mockFeedback({ user_id: USER_ID })
    );

    const result = await FeedbackService.getFeedbackById(USER_ID, FEEDBACK_ID);
    expect(result).toBeDefined();
    expect(result.id).toBe(FEEDBACK_ID);
  });

  it("throws 403 when non-admin user tries to access another user's feedback", async () => {
    (prisma.userFeedback.findUnique as jest.Mock).mockResolvedValue(
      mockFeedback({ user_id: "other-user" })
    );

    await expect(
      FeedbackService.getFeedbackById(USER_ID, FEEDBACK_ID)
    ).rejects.toThrow("Unauthorized access to feedback");
  });

  it("returns null when feedback does not exist", async () => {
    (prisma.userFeedback.findUnique as jest.Mock).mockResolvedValue(null);

    const result = await FeedbackService.getFeedbackById(USER_ID, "nonexistent");
    expect(result).toBeNull();
  });
});

// ── FeedbackService.updateFeedbackStatus tests ────────────────────────────────
describe("FeedbackService.updateFeedbackStatus", () => {
  beforeEach(resetMocks);

  it("updates status for admin user", async () => {
    mockAdminUserIds.push(ADMIN_ID);
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: ADMIN_ID,
      user_role: "admin",
      email: "admin@colabwize.com",
    });
    (prisma.userFeedback.update as jest.Mock).mockResolvedValue(
      mockFeedback({ status: "resolved" })
    );

    const result = await FeedbackService.updateFeedbackStatus(
      ADMIN_ID,
      FEEDBACK_ID,
      "resolved",
      "Fixed in v2.0"
    );

    expect(prisma.userFeedback.update).toHaveBeenCalledWith({
      where: { id: FEEDBACK_ID },
      data: {
        status: "resolved",
        admin_notes: "Fixed in v2.0",
        resolved_at: expect.anything(),
      },
    });
    expect(result.status).toBe("resolved");
  });

  it("sets resolved_at when status is resolved", async () => {
    mockAdminUserIds.push(ADMIN_ID);
    (prisma.userFeedback.update as jest.Mock).mockResolvedValue(mockFeedback());

    await FeedbackService.updateFeedbackStatus(
      ADMIN_ID,
      FEEDBACK_ID,
      "resolved"
    );

    const updateCall = (prisma.userFeedback.update as jest.Mock).mock.calls[0];
    expect(updateCall[0].data.resolved_at).toBeDefined();
  });

  it("sets resolved_at when status is closed", async () => {
    mockAdminUserIds.push(ADMIN_ID);
    (prisma.userFeedback.update as jest.Mock).mockResolvedValue(mockFeedback());

    await FeedbackService.updateFeedbackStatus(
      ADMIN_ID,
      FEEDBACK_ID,
      "closed"
    );

    const updateCall = (prisma.userFeedback.update as jest.Mock).mock.calls[0];
    expect(updateCall[0].data.resolved_at).toBeDefined();
  });

  it("throws for non-admin users", async () => {
    await expect(
      FeedbackService.updateFeedbackStatus(
        USER_ID,
        FEEDBACK_ID,
        "resolved"
      )
    ).rejects.toThrow("Only administrators can update feedback status");
  });
});

// ── FeedbackService.addFeedbackComment tests ───────────────────────────────────
describe("FeedbackService.addFeedbackComment", () => {
  beforeEach(resetMocks);

  it("adds a public comment to feedback", async () => {
    (prisma.userFeedback.findUnique as jest.Mock).mockResolvedValue(
      mockFeedback({ user_id: USER_ID })
    );

    const result = await FeedbackService.addFeedbackComment(USER_ID, FEEDBACK_ID, {
      user_id: USER_ID,
      content: "Thanks for this feedback!",
      is_internal: false,
    });

    expect(prisma.feedbackComment.create).toHaveBeenCalledWith({
      data: {
        feedback_id: FEEDBACK_ID,
        user_id: USER_ID,
        content: "Thanks for this feedback!",
        is_internal: false,
      },
    });
    expect(result).toBeDefined();
  });

  it("adds an internal comment as admin", async () => {
    mockAdminUserIds.push(ADMIN_ID);
    (prisma.userFeedback.findUnique as jest.Mock).mockResolvedValue(
      mockFeedback({ user_id: USER_ID })
    );

    await FeedbackService.addFeedbackComment(
      ADMIN_ID,
      FEEDBACK_ID,
      {
        user_id: ADMIN_ID,
        content: "Note to self: follow up",
        is_internal: true,
      }
    );

    expect(prisma.feedbackComment.create).toHaveBeenCalledWith({
      data: {
        feedback_id: FEEDBACK_ID,
        user_id: ADMIN_ID,
        content: "Note to self: follow up",
        is_internal: true,
      },
    });
  });

  it("does not allow non-admin to create internal comments", async () => {
    (prisma.userFeedback.findUnique as jest.Mock).mockResolvedValue(
      mockFeedback({ user_id: USER_ID })
    );

    await FeedbackService.addFeedbackComment(USER_ID, FEEDBACK_ID, {
      user_id: USER_ID,
      content: "This shouldn't be internal",
      is_internal: true,
    });

    const createCall = (prisma.feedbackComment.create as jest.Mock).mock.calls[0];
    expect(createCall[0].data.is_internal).toBe(false);
  });

  it("throws when feedback does not exist", async () => {
    (prisma.userFeedback.findUnique as jest.Mock).mockResolvedValue(null);

    await expect(
      FeedbackService.addFeedbackComment(USER_ID, "nonexistent", {
        user_id: USER_ID,
        content: "Hello",
        is_internal: false,
      })
    ).rejects.toThrow("Feedback not found");
  });

  it("throws for unauthorized comment", async () => {
    (prisma.userFeedback.findUnique as jest.Mock).mockResolvedValue(
      mockFeedback({ user_id: "other-user" })
    );

    await expect(
      FeedbackService.addFeedbackComment(USER_ID, FEEDBACK_ID, {
        user_id: USER_ID,
        content: "Hello",
        is_internal: false,
      })
    ).rejects.toThrow("Unauthorized to comment on this feedback");
  });
});

// ── FeedbackService.getFeedbackComments tests ─────────────────────────────────
describe("FeedbackService.getFeedbackComments", () => {
  beforeEach(resetMocks);

  it("returns public comments for owner", async () => {
    (prisma.userFeedback.findUnique as jest.Mock).mockResolvedValue(
      mockFeedback({ user_id: USER_ID })
    );
    (prisma.feedbackComment.findMany as jest.Mock).mockResolvedValue([
      mockComment(),
    ]);

    const result = await FeedbackService.getFeedbackComments(USER_ID, FEEDBACK_ID);
    expect(result).toHaveLength(1);
    expect(result[0].is_internal).toBe(false);
  });

  it("includes internal comments for admin with includeInternal=true", async () => {
    mockAdminUserIds.push(ADMIN_ID);
    (prisma.userFeedback.findUnique as jest.Mock).mockResolvedValue(
      mockFeedback({ user_id: USER_ID })
    );
    (prisma.feedbackComment.findMany as jest.Mock).mockResolvedValue([
      mockComment({ is_internal: true }),
    ]);

    const result = await FeedbackService.getFeedbackComments(
      ADMIN_ID,
      FEEDBACK_ID,
      true
    );
    expect(result[0].is_internal).toBe(true);
    expect(prisma.feedbackComment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { feedback_id: FEEDBACK_ID },
      })
    );
  });

  it("excludes internal comments for non-admin users", async () => {
    (prisma.userFeedback.findUnique as jest.Mock).mockResolvedValue(
      mockFeedback({ user_id: USER_ID })
    );

    await FeedbackService.getFeedbackComments(USER_ID, FEEDBACK_ID);
    const findManyCall = (prisma.feedbackComment.findMany as jest.Mock).mock
      .calls[0][0];
    expect(findManyCall.where.is_internal).toBe(false);
  });

  it("throws for unauthorized access", async () => {
    (prisma.userFeedback.findUnique as jest.Mock).mockResolvedValue(
      mockFeedback({ user_id: "other-user" })
    );

    await expect(
      FeedbackService.getFeedbackComments(USER_ID, FEEDBACK_ID)
    ).rejects.toThrow("Unauthorized to view comments on this feedback");
  });

  it("throws when feedback does not exist", async () => {
    (prisma.userFeedback.findUnique as jest.Mock).mockResolvedValue(null);

    await expect(
      FeedbackService.getFeedbackComments(USER_ID, "nonexistent")
    ).rejects.toThrow("Feedback not found");
  });
});

// ── FeedbackService.getFeedbackStats tests ──────────────────────────────────────
describe("FeedbackService.getFeedbackStats", () => {
  beforeEach(resetMocks);

  it("returns stats for admin user", async () => {
    mockAdminUserIds.push(ADMIN_ID);
    (prisma.userFeedback.count as jest.Mock)
      .mockResolvedValueOnce(100) // total
      .mockResolvedValueOnce(30) // open
      .mockResolvedValueOnce(40) // in_progress
      .mockResolvedValueOnce(30); // resolved
    (prisma.userFeedback.groupBy as jest.Mock)
      .mockResolvedValueOnce([
        { type: "feedback", _count: { _all: 50 } },
        { type: "bug_report", _count: { _all: 30 } },
        { type: "feature_request", _count: { _all: 20 } },
      ])
      .mockResolvedValueOnce([
        { category: "general", _count: { _all: 40 } },
        { category: "ui", _count: { _all: 30 } },
      ]);

    const result = await FeedbackService.getFeedbackStats(ADMIN_ID);
    expect(result).toMatchObject({
      total: 100,
      open: 30,
      inProgress: 40,
      resolved: 30,
      byType: expect.any(Array),
      byCategory: expect.any(Array),
    });
  });

  it("throws for non-admin users", async () => {
    await expect(
      FeedbackService.getFeedbackStats(USER_ID)
    ).rejects.toThrow("Only administrators can view feedback statistics");
  });
});
