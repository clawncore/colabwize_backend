const mockCreateNotification = jest.fn();
jest.mock("../notificationService", () => ({
  createNotification: (...args: unknown[]) => mockCreateNotification(...args),
}));
jest.mock("../emailService", () => ({ EmailService: { sendNotificationEmail: jest.fn() } }));
jest.mock("../secrets-service", () => ({
  __esModule: true,
  default: { getFeedbackEmail: jest.fn().mockResolvedValue("team@example.com") },
}));
jest.mock("../../monitoring/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const feedbackRow = {
  id: "fb-1",
  user_id: "user-1",
  title: "Export fails",
  status: "open",
  awaiting_team: true,
  first_response_at: null,
  assigned_to: null,
};

const tx = {
  userFeedback: { update: jest.fn() },
  feedbackEvent: { create: jest.fn() },
  feedbackComment: { create: jest.fn() },
};
const db = {
  userFeedback: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  feedbackEvent: { create: jest.fn() },
  feedbackComment: { create: jest.fn() },
  $transaction: jest.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
};
jest.mock("../../lib/prisma", () => ({ prisma: db }));

import {
  addTeamReply,
  changeFeedbackStatus,
  isFeedbackStatus,
  markFeedbackSeen,
  recordUserReply,
} from "../feedbackWorkflow";

beforeEach(() => {
  jest.clearAllMocks();
  db.userFeedback.findUnique.mockResolvedValue({ ...feedbackRow });
  tx.userFeedback.update.mockImplementation(async ({ data }: { data: object }) => ({ ...feedbackRow, ...data }));
  tx.feedbackComment.create.mockResolvedValue({ id: "c1" });
  delete process.env.DISCORD_FEEDBACK_WEBHOOK_URL;
});

describe("isFeedbackStatus", () => {
  it("accepts only the four known statuses", () => {
    expect(isFeedbackStatus("in_progress")).toBe(true);
    expect(isFeedbackStatus("done")).toBe(false);
    expect(isFeedbackStatus(undefined)).toBe(false);
  });
});

describe("changeFeedbackStatus", () => {
  it("records an event and tells the author when the team changes the status", async () => {
    await changeFeedbackStatus({ feedbackId: "fb-1", status: "resolved", actor: "team", actorEmail: "a@x.com", note: "Fixed" });

    expect(tx.feedbackEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ from_status: "open", to_status: "resolved", actor: "team", note: "Fixed" }),
    });
    expect(tx.userFeedback.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "resolved", awaiting_team: false }) }),
    );
    expect(mockCreateNotification).toHaveBeenCalledWith(
      "user-1",
      "feedback_update",
      "Your feedback was resolved",
      expect.stringContaining("Fixed"),
      expect.objectContaining({ feedbackId: "fb-1" }),
    );
  });

  it("does nothing when the status is unchanged", async () => {
    await changeFeedbackStatus({ feedbackId: "fb-1", status: "open", actor: "team" });
    expect(tx.feedbackEvent.create).not.toHaveBeenCalled();
    expect(mockCreateNotification).not.toHaveBeenCalled();
  });

  it("still succeeds when the notification fails", async () => {
    mockCreateNotification.mockRejectedValueOnce(new Error("smtp down"));
    await expect(changeFeedbackStatus({ feedbackId: "fb-1", status: "in_progress", actor: "team" })).resolves.toBeTruthy();
  });
});

describe("addTeamReply", () => {
  it("stores a public team comment, stamps the first response and notifies the author once", async () => {
    await addTeamReply({ feedbackId: "fb-1", content: "Looking into it", adminEmail: "a@x.com", status: "in_progress" });

    expect(tx.feedbackComment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ is_internal: false, author_role: "team" }),
    });
    expect(tx.userFeedback.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ awaiting_team: false, assigned_to: "a@x.com", first_response_at: expect.any(Date) }),
      }),
    );
    expect(mockCreateNotification).toHaveBeenCalledTimes(1);
    expect(mockCreateNotification.mock.calls[0][3]).toContain("Status: in progress");
  });
});

describe("recordUserReply", () => {
  it("re-opens a resolved item and puts it back in the team queue", async () => {
    db.userFeedback.findUnique.mockResolvedValue({ ...feedbackRow, status: "resolved", awaiting_team: false });
    await recordUserReply("fb-1", "Still broken");

    expect(db.userFeedback.update).toHaveBeenCalledWith({
      where: { id: "fb-1" },
      data: expect.objectContaining({ awaiting_team: true, last_user_reply_at: expect.any(Date) }),
    });
    expect(tx.feedbackEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ from_status: "resolved", to_status: "open", actor: "user" }),
    });
    // A user re-opening must not notify themselves.
    expect(mockCreateNotification).not.toHaveBeenCalled();
  });
});

describe("markFeedbackSeen", () => {
  it("only touches the author's own item", async () => {
    db.userFeedback.updateMany.mockResolvedValue({ count: 0 });
    await expect(markFeedbackSeen("someone-else", "fb-1")).resolves.toBe(false);
    expect(db.userFeedback.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "fb-1", user_id: "someone-else" } }),
    );
  });
});
