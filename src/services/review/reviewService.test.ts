import crypto from "node:crypto";
import { prisma } from "../../lib/prisma";
import { ReviewService } from "./reviewService";
import { sendEmail } from "../email/baseMailer";
import { createNotification } from "../notificationService";
import { SecretsService } from "../secrets-service";

jest.mock("../../lib/prisma", () => ({ prisma: {
  $transaction: jest.fn(),
  reviewSession: { findUnique: jest.fn() }, reviewPass: { updateMany: jest.fn(), findMany: jest.fn(), findFirst: jest.fn() },
  reviewAnnotation: { findMany: jest.fn(), findFirst: jest.fn(), groupBy: jest.fn() }, reviewReply: { findMany: jest.fn(), create: jest.fn() },
  project: { findMany: jest.fn() }, collaboratorPresence: { findMany: jest.fn() }, reviewRound: { findMany: jest.fn() },
  supervisorSession: { findUnique: jest.fn(), findMany: jest.fn() },
  supervisorProfile: { findUnique: jest.fn() }, user: { findMany: jest.fn(), findUnique: jest.fn() },
  reviewDeskMessage: { findMany: jest.fn(), create: jest.fn() },
  reviewAuditLog: { create: jest.fn() },
} }));
jest.mock("../../monitoring/logger", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock("../notificationService", () => ({ createNotification: jest.fn() }));
jest.mock("../teamChatService", () => ({ CommentService: { sendMessage: jest.fn() } }));
jest.mock("../email/baseMailer", () => ({ sendEmail: jest.fn() }));

const claims = { sid: "session", rid: "round", pid: "pass" };
const pass = { id: "pass", submitted_at: null, revoked_at: null, expires_at: null, draft_version: 2 };
const session = { pass, round: { snapshot: { type: "doc", content: [
  { type: "paragraph", attrs: { reviewId: "p" }, content: [{ type: "text", text: "one two" }] },
] } } };
const mark = { type: "note", tag: "clarity", comment: "Explain", draftId: "saved-note",
  anchor: { nodeId: "p", start: 4, end: 7, quote: "two" } };
const db = jest.mocked(prisma);

beforeEach(() => {
  jest.clearAllMocks();
  (createNotification as jest.Mock).mockResolvedValue(null);
  (db.reviewSession.findUnique as jest.Mock).mockResolvedValue(session);
  (db.reviewPass.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
  (db.reviewDeskMessage.create as jest.Mock).mockImplementation(async ({ data }) => ({
    ...data, id: "message", created_at: new Date("2026-12-05T08:00:00Z"),
  }));
});

it("requires exact offsets even when a quote exists elsewhere in the snapshot", async () => {
  await expect(ReviewService.saveDraft(claims, [{ ...mark, anchor: { ...mark.anchor, start: 0, end: 3 } }], 2))
    .rejects.toMatchObject({ status: 400 });
  expect(db.reviewPass.updateMany).not.toHaveBeenCalled();
});

it("guards draft writes with the caller's version and submission state", async () => {
  await expect(ReviewService.saveDraft(claims, [mark], 2)).resolves.toEqual({ version: 3 });
  expect(db.reviewPass.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: "pass", draft_version: 2, submitted_at: null }),
  }));
  (db.reviewPass.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
  await expect(ReviewService.saveDraft(claims, [], 2)).rejects.toMatchObject({ status: 409 });
});

it("submits a full review in a batch and links draft replies in one write", async () => {
  const priorSecret = process.env.REVIEW_TOKEN_SECRET;
  process.env.REVIEW_TOKEN_SECRET = "review-submission-test";
  const view = jest.spyOn(ReviewService, "sessionView").mockResolvedValue({} as Awaited<ReturnType<typeof ReviewService.sessionView>>);
  try {
    db.reviewSession.findUnique.mockResolvedValue({
      ...session, id: claims.sid, round_id: claims.rid, reviewer_name: "Reviewer",
      round: { ...session.round, id: claims.rid, project_id: "project", created_by: "author" },
    } as never);
    const tx = {
      reviewRound: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn().mockResolvedValue({ status: "in_review" }) },
      reviewPass: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      reviewAnnotation: { createMany: jest.fn(), findMany: jest.fn().mockResolvedValue([{ type: "note", status: "pending" }]) },
      reviewSession: { update: jest.fn(), count: jest.fn().mockResolvedValue(1) },
      reviewAnalytics: { upsert: jest.fn() },
      $executeRaw: jest.fn(),
    };
    (db.$transaction as jest.Mock).mockImplementation(async run => run(tx));
    const items = Array.from({ length: 200 }, (_, index) => ({ ...mark, draftId: `draft-${index}` }));

    await expect(ReviewService.submit(claims, items, 2)).resolves.toMatchObject({ authorEmailSent: false });
    expect(tx.reviewAnnotation.createMany).toHaveBeenCalledTimes(1);
    const [{ data }] = tx.reviewAnnotation.createMany.mock.calls[0];
    expect(data).toHaveLength(200);
    expect(new Set(data.map((row: { id: string }) => row.id)).size).toBe(200);
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const [, links, passId] = tx.$executeRaw.mock.calls[0];
    expect(passId).toBe(claims.pid);
    expect(JSON.parse(links)[199]).toEqual({ draft_id: "draft-199", annotation_id: data[199].id });
  } finally {
    view.mockRestore();
    if (priorSecret === undefined) delete process.env.REVIEW_TOKEN_SECRET;
    else process.env.REVIEW_TOKEN_SECRET = priorSecret;
  }
});

it("preserves whitespace on a tracked Word replacement", async () => {
  await expect(ReviewService.saveDraft(claims, [{
    ...mark, type: "replacement", comment: null, replacementText: " revised ",
  }], 2)).resolves.toEqual({ version: 3 });

  expect(db.reviewPass.updateMany).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ draft: [expect.objectContaining({ replacementText: " revised " })] }),
  }));
});

it("restricts shared proof readers to their source and honors source revocation", async () => {
  (db.reviewSession.findUnique as jest.Mock).mockResolvedValue({ ...session, pass: { ...pass, source_pass_id: "source", source: { ...pass, id: "source" } } });
  await expect(ReviewService.submit(claims, [], 2)).rejects.toMatchObject({ status: 403 });
  (db.reviewAnnotation.findFirst as jest.Mock).mockResolvedValue(null);
  await expect(ReviewService.reply(claims, "foreign", "comment")).rejects.toMatchObject({ status: 404 });
  expect(db.reviewAnnotation.findFirst).toHaveBeenCalledWith({ where: { id: "foreign", session: { pass_id: "source" } } });
  (db.reviewSession.findUnique as jest.Mock).mockResolvedValue({ ...session, pass: { ...pass, source: { ...pass, revoked_at: new Date() } } });
  await expect(ReviewService.sessionView(claims.sid)).rejects.toMatchObject({ status: 401 });
});

it("returns submitted review timing and identity without exposing sealed proof contents", async () => {
  const secret = "review-analytics-test";
  const savedSecret = process.env.REVIEW_TOKEN_SECRET;
  process.env.REVIEW_TOKEN_SECRET = secret;
  try {
    const key = crypto.hkdfSync("sha256", Buffer.from(secret), Buffer.alloc(0), Buffer.from("colabwize/review-proof/v1"), 32);
    const makeProof = (analytics: object) => {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(key), iv);
      const encrypted = Buffer.concat([cipher.update(JSON.stringify({ items: [mark], analytics }), "utf8"), cipher.final()]);
      return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(".");
    };
    const submittedAt = new Date("2026-12-05T08:00:00Z");
    (db.project.findMany as jest.Mock).mockResolvedValue([{ id: "project" }]);
    (db.collaboratorPresence.findMany as jest.Mock).mockResolvedValue([]);
    (db.reviewRound.findMany as jest.Mock).mockResolvedValue([{
      id: "round", project_id: "project", round_number: 2, title: "Manuscript",
      passes: [
        { ...pass, submitted_at: submittedAt, sealed_proof: makeProof({ timingVersion: 1, sectionSeconds: { Methods: 90 } }),
          sessions: [{ reviewer_name: "Dr Lee", supervisor_identity: { profile: { institution: "Research Institute" } } }] },
        { ...pass, id: "legacy", submitted_at: submittedAt, sealed_proof: makeProof({ sectionSeconds: { note: 1 } }), sessions: [] },
      ],
    }]);

    const [current, legacy] = await ReviewService.submissions("author");
    expect(current).toMatchObject({
      projectId: "project", roundNumber: 2, submittedAt, reviewerName: "Dr Lee", institution: "Research Institute",
      activeSeconds: 90, sectionSeconds: { Methods: 90 }, markCount: 1,
    });
    expect(current).not.toHaveProperty("sealed_proof");
    expect(legacy).toMatchObject({ activeSeconds: null, sectionSeconds: {}, markCount: 1 });
  } finally {
    if (savedSecret === undefined) delete process.env.REVIEW_TOKEN_SECRET;
    else process.env.REVIEW_TOKEN_SECRET = savedSecret;
  }
});

it("counts saved drafts and submitted annotations for the dashboard pass only", async () => {
  const createdAt = new Date("2026-12-01T08:00:00Z");
  const submittedAt = new Date("2026-12-04T08:00:00Z");
  const round = { id: "round", round_number: 1, created_by: "author", structure: {}, status: "open", _count: { annotations: 9 } };
  const base = { ...pass, created_at: createdAt, round, sessions: [], draft_version: 0 };
  (db.supervisorProfile.findUnique as jest.Mock).mockResolvedValue({ id: "supervisor", email: "reviewer@example.com" });
  (db.supervisorSession.findMany as jest.Mock).mockResolvedValue([]);
  (db.user.findMany as jest.Mock).mockResolvedValue([{ id: "author", full_name: "Author" }]);
  (db.reviewAnnotation.groupBy as jest.Mock).mockResolvedValue([]);
  (db.reviewPass.findMany as jest.Mock).mockResolvedValue([
    { ...base, id: "untouched" },
    { ...base, id: "draft", draft_version: 1, draft: [mark] },
    { ...base, id: "submitted", submitted_at: submittedAt, sessions: [{ _count: { annotations: 2 } }, { _count: { annotations: 1 } }] },
  ]);

  const result = await ReviewService.deskForEmail("reviewer@example.com");
  expect(result.reviews).toEqual([
    expect.objectContaining({ passId: "untouched", markCount: 0, inProgress: false }),
    expect.objectContaining({ passId: "draft", markCount: 1, inProgress: true }),
    expect.objectContaining({ passId: "submitted", markCount: 3, inProgress: false, submittedAt }),
  ]);
});

it("allows account revocation of an unopened invitation and scopes the lookup by supervisor", async () => {
  (db.supervisorProfile.findUnique as jest.Mock).mockResolvedValue({ id: "profile", email: "reviewer@example.test" });
  (db.reviewPass.findFirst as jest.Mock).mockResolvedValue({ id: "unused", round_id: "round" });
  await expect(ReviewService.revokeDesk("reviewer@example.test", "unused")).resolves.toEqual({ ok: true });
  expect(db.reviewPass.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: {
    id: "unused", source_pass_id: null, OR: [
      { round: { structure: { path: ["supervisorEmail"], equals: "reviewer@example.test" } } },
      { sessions: { some: { supervisor_identity: { profile_id: "profile" } } } },
    ],
  } }));
  expect(db.reviewPass.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "unused", revoked_at: null } }));
});

it("limits history to this manuscript and opens the returned pass instead of its round ID", async () => {
  (db.reviewSession.findUnique as jest.Mock).mockResolvedValue({
    ...session, id: claims.sid, pass_id: claims.pid, round_id: claims.rid,
    round: { ...session.round, created_by: "author", project_id: "project" },
  });
  (db.supervisorSession.findUnique as jest.Mock).mockResolvedValue({ profile: { id: "profile", email: "reviewer@example.test" } });
  (db.reviewPass.findMany as jest.Mock).mockResolvedValue([{
    id: "previous-pass", round: { id: "previous-round", round_number: 1 },
    submitted_at: null, draft: [mark], sessions: [],
  }]);
  await expect(ReviewService.studentHistory(claims)).resolves.toMatchObject({
    rounds: [{ passId: "previous-pass", roundId: "previous-round", markCount: 1 }],
  });
  expect(db.reviewPass.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ round: { id: { not: "round" }, project_id: "project", created_by: "author" } }),
  }));
  (db.reviewPass.findFirst as jest.Mock).mockResolvedValue({ id: "previous-pass" });
  const open = jest.spyOn(ReviewService, "openDesk").mockResolvedValue({ token: "previous-token", refreshToken: "refresh" });
  try {
    await expect(ReviewService.openStudentReview(claims, "previous-pass")).resolves.toMatchObject({ token: "previous-token" });
    expect(open).toHaveBeenCalledWith("reviewer@example.test", "previous-pass", undefined);
  } finally { open.mockRestore(); }
});

it("keeps supervisor messages on the current pass and blocks shared viewers", async () => {
  const current = { ...session, id: "session", pass_id: "pass", round_id: "round",
    round: { ...session.round, created_by: "author", project_id: "project" } };
  (db.reviewSession.findUnique as jest.Mock).mockResolvedValue(current);
  (db.supervisorSession.findUnique as jest.Mock).mockResolvedValue({ profile: { name: "Dr Lee" } });
  await expect(ReviewService.sendSupervisorMessage(claims, " Clarify this passage ")).resolves.toMatchObject({
    message: { author: "supervisor", authorName: "Dr Lee", body: "Clarify this passage" },
  });
  expect(db.reviewDeskMessage.create).toHaveBeenCalledWith({
    data: { pass_id: "pass", author: "supervisor", author_name: "Dr Lee", body: "Clarify this passage" },
  });
  (db.reviewSession.findUnique as jest.Mock).mockResolvedValue({
    ...current, pass: { ...pass, source_pass_id: "original", source: { ...pass, id: "original" } },
  });
  await expect(ReviewService.getSupervisorMessages(claims)).rejects.toMatchObject({ status: 403 });
  expect(db.reviewDeskMessage.findMany).not.toHaveBeenCalled();
});

it("limits author replies to the creator and the requested round's invitation", async () => {
  (db.reviewPass.findFirst as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce({
    id: "pass", expires_at: null, revoked_at: null, round: { creator: { full_name: "Author" } },
  });
  await expect(ReviewService.sendAuthorMessage("unrelated", "round", "pass", "Reply")).rejects.toMatchObject({ status: 404 });
  expect(db.reviewDeskMessage.create).not.toHaveBeenCalled();
  await expect(ReviewService.sendAuthorMessage("author", "round", "pass", "Reply")).resolves.toMatchObject({
    message: { author: "student", body: "Reply" },
  });
  expect(db.reviewPass.findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: {
    id: "pass", round_id: "round", source_pass_id: null, round: { created_by: "author" },
  } }));
});

it("commits the resumed draft before notifying the author with the exact editor round", async () => {
  const secret = process.env.REVIEW_TOKEN_SECRET;
  process.env.REVIEW_TOKEN_SECRET = "review-handoff-test";
  const frontend = jest.spyOn(SecretsService, "getFrontendUrl").mockResolvedValue("https://app.example.test/");
  const view = jest.spyOn(ReviewService, "sessionView").mockResolvedValue({ submittedAt: "submitted" } as never);
  let committed = false;
  const tx = {
    reviewRound: { updateMany: jest.fn().mockResolvedValue({ count: 1 }), findUnique: jest.fn().mockResolvedValue({ status: "in_review" }) },
    reviewPass: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    reviewAnnotation: { create: jest.fn().mockResolvedValue({ id: "annotation" }), findMany: jest.fn().mockResolvedValue([{ type: "note", status: "pending" }]) },
    reviewReply: { updateMany: jest.fn() },
    reviewSession: { update: jest.fn(), count: jest.fn().mockResolvedValue(1) },
    reviewAnalytics: { upsert: jest.fn() },
  };
  const round = { ...session.round, id: "round", project_id: "project", created_by: "author", title: "Methods", round_number: 2 };
  const resumedPass = { ...pass, draft: [mark], draft_version: 3 };
  const resumedSession = { ...session, id: claims.sid, round_id: round.id, reviewer_name: "Dr Lee", round, pass: resumedPass };
  const register = db as unknown as Record<string, unknown>;
  register.$transaction = jest.fn(async (action) => { await action(tx); committed = true; });
  Object.assign(db.user, { findUnique: jest.fn().mockResolvedValue({ email: "author@example.test", full_name: "Author" }) });
  (db.reviewSession.findUnique as jest.Mock).mockResolvedValue(resumedSession);
  (sendEmail as jest.Mock).mockImplementation(async () => {
    expect(committed).toBe(true);
    return { success: true };
  });
  try {
    await expect(ReviewService.submit(claims, resumedPass.draft, resumedPass.draft_version, { Methods: 90 }))
      .resolves.toEqual({ submittedAt: "submitted", authorEmailSent: true });
    expect(tx.reviewAnnotation.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      round_id: "round", session_id: "session", comment: "Explain",
    }) });
    expect(tx.reviewReply.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { annotation_id: "annotation" },
    }));
    const [email] = (sendEmail as jest.Mock).mock.calls[0];
    expect(email).toMatchObject({ from: "NOTIFICATIONS", to: "author@example.test" });
    expect(email.html).toContain('href="https://app.example.test/dashboard/editor/project?reviewRound=round"');
    expect(email.html).toContain("Open review in ColabWize");
    expect(createNotification).toHaveBeenCalledWith("author", "review_submitted", "Review submitted: Methods",
      expect.any(String), { projectId: "project", reviewRoundId: "round" });
  } finally {
    frontend.mockRestore();
    view.mockRestore();
    if (secret === undefined) delete process.env.REVIEW_TOKEN_SECRET;
    else process.env.REVIEW_TOKEN_SECRET = secret;
  }
});
