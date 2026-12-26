import crypto from "crypto";
import { sendEmail } from "../email/baseMailer";
import { buildEmailHtml } from "../email/emailLayout";
import jwt from "jsonwebtoken";
import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma as applicationPrisma } from "../../lib/prisma";
import logger from "../../monitoring/logger";
import { SecretsService } from "../secrets-service";
import { sendReviewCompletedEmail, type ReviewCompletedNote } from "../email/notificationEmails";
import { CommentService } from "../teamChatService";
import { createNotification } from "../notificationService";
import {
  extractStructure,
  findByReviewId,
  plainText,
  type JsonNode,
} from "./anchors";

/**
 * Review access
 * - The access code is 6 digits. Only a scrypt hash and salt are stored.
 *   The code is returned once, when the pass is created.
 * - Eight wrong codes lock that pass for 15 minutes. The route is also
 *   rate-limited per IP.
 * - A correct code issues a 4-hour JWT (issuer colabwize-review) scoped to
 *   that pass. Reviewers do not get a ColabWize account.
 * - Submissions keep an authenticated encrypted audit copy. The snapshot and
 *   resolution records remain readable by the application.
 *   Access is the author's login, or this short-lived review session.
 */

const prisma: PrismaClient = applicationPrisma;
const MAX_ATTEMPTS = 8;
const LOCK_MS = 15 * 60 * 1000;
const SESSION_TTL = "4h";
const REFRESH_TTL = "30d";
const MARKUP_TYPES = ["strikeout", "highlight", "replacement", "note", "stamp", "stylus", "circle", "question"] as const;
const STAMPS = ["Citation Needed", "Clarify Method", "Check Data / Numbers", "Strong Section", "Define Term", "Check Figure", "Explain Limitation"];
const TAGS = ["correction", "wording", "citation", "clarity"] as const;

type MarkupType = (typeof MARKUP_TYPES)[number];

export class ReviewError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Ink = { kind: "stroke" | "ellipse"; points: number[] };

type Anchor = {
  nodeId: string;
  start: number;
  end: number;
  quote: string;
  section: string | null;
  touchedAt?: string | null;
  ink?: Ink | null;
};

function parseInk(raw: unknown): Ink | null {
  if (!raw || typeof raw !== "object") return null;
  const ink = raw as { kind?: unknown; points?: unknown };
  if (ink.kind !== "stroke" && ink.kind !== "ellipse") return null;
  if (!Array.isArray(ink.points)) return null;
  const points = ink.points.filter((point): point is number => typeof point === "number" && Number.isFinite(point)).slice(0, 600);
  const clamp = (point: number) => Math.max(-1, Math.min(2, point));
  if (ink.kind === "ellipse") {
    if (points.length < 4) return null;
    return { kind: "ellipse", points: points.slice(0, 4).map(clamp) };
  }
  const even = points.slice(0, points.length - (points.length % 2)).map(clamp);
  return even.length >= 4 ? { kind: "stroke", points: even } : null;
}

type IncomingMarkup = {
  draftId: string | null;
  type: MarkupType;
  tag: string | null;
  anchor: Anchor;
  comment: string | null;
  replacementText: string | null;
};

function reviewSecret(): string {
  const secret = process.env.REVIEW_TOKEN_SECRET || process.env.JWT_SECRET;
  if (!secret) {
    throw new ReviewError(500, "Review links are not configured.");
  }
  return secret;
}

function loginDigest(id: string, code: string) {
  return crypto.createHmac("sha256", reviewSecret()).update("reviewer-login:" + id + ":" + code).digest("hex");
}

function emailAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function emailChangeDigest(profileId: string, next: string, code: string) {
  return crypto.createHmac("sha256", reviewSecret()).update(`review-email:${profileId}:${next}:${code}`).digest("hex");
}

function generateCode(): string {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
}

// Legacy passes store a hex PIN verifier. New passes store both verifiers, never the link key.
function issueCredentials() {
  const code = generateCode();
  const linkKey = crypto.randomBytes(32).toString("base64url");
  const keyDigest = crypto.createHash("sha256").update(linkKey).digest("hex");
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(code, salt, 32).toString("hex");
  return { code, linkKey, salt, hash: ["v2", keyDigest, hash].join("$") };
}

function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.replace(/[\u0000-\u001F]/g, "").trim();
  if (name.length < 1 || name.length > 80) return null;
  return name;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char] || char));
}

async function sendReviewInvitation(input: {
  to: string; supervisorName: string; senderName: string; title: string; note: string; code: string; url: string; expiresAt: Date | null;
}) {
  const expiry = input.expiresAt
    ? `<p style="margin:0 0 16px;">This link stays open until ${escapeHtml(input.expiresAt.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" }))}.</p>`
    : "";
  const note = input.note
    ? `<p style="margin:0 0 16px;padding:12px 14px;background:#f8fafc;border-left:3px solid #111827;"><strong>Note from ${escapeHtml(input.senderName)}</strong><br/>${escapeHtml(input.note)}</p>`
    : "";
  const html = buildEmailHtml({
    title: "A manuscript is ready for your review",
    recipientEmail: input.to,
    ctaUrl: input.url,
    ctaText: "Open the manuscript",
    content: `<p style="margin:0 0 16px;">Dear ${escapeHtml(input.supervisorName)},</p>
      <p style="margin:0 0 16px;"><strong>${escapeHtml(input.senderName)}</strong> has asked you to review “${escapeHtml(input.title)}”.</p>
      ${note}
      <p style="margin:0 0 16px;">Open the manuscript with the button below. ColabWize will then email a one-time sign-in code to this address.</p>
      ${expiry}`,
  });
  const expiresLine = input.expiresAt
    ? `This link stays open until ${input.expiresAt.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}.\n`
    : "";
  return sendEmail({
    from: "SUBMISSIONS",
    to: input.to,
    subject: `${input.senderName} sent “${input.title}” for review`,
    text: `Dear ${input.supervisorName},\n\n${input.senderName} has asked you to review “${input.title}”.\n${input.note ? `\nNote from ${input.senderName}:\n${input.note}\n` : ""}\nOpen the manuscript:\n${input.url}\n\nColabWize will then email a one-time sign-in code to this address.\n${expiresLine}`,
    html,
  });
}

function draftMarkCounts(draft: unknown): Record<string, number> {
  if (!Array.isArray(draft)) return {};
  const counts: Record<string, number> = {};
  for (const item of draft) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const type = (item as { type?: unknown }).type;
    if (typeof type === "string" && (MARKUP_TYPES as readonly string[]).includes(type)) {
      counts[type] = (counts[type] || 0) + 1;
    }
  }
  return counts;
}

function clip(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\u0000/g, "").trim();
  if (!text) return null;
  return text.slice(0, max);
}

function deviceLabel(ua: string | null | undefined): string {
  if (!ua) return "Unknown device";
  if (/iPad|Tablet/i.test(ua)) return "Tablet";
  if (/Mobile|iPhone|Android/i.test(ua)) return "Mobile";
  return "Desktop";
}

function defaultTag(type: MarkupType): string {
  if (type === "strikeout") return "correction";
  if (type === "replacement") return "wording";
  return "clarity";
}

async function assertCanWrite(userId: string, projectId: string) {
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, user_id: true, title: true },
  });
  if (!project) throw new ReviewError(404, "Document not found.");
  if (project.user_id === userId) return project;
  const collab = await prisma.collaboratorPresence.findUnique({
    where: { project_id_user_id: { project_id: projectId, user_id: userId } },
  });
  if (collab && collab.permission !== "view") return project;
  throw new ReviewError(404, "Document not found.");
}

async function assertCanRead(userId: string, projectId: string) {
  try {
    return await assertCanWrite(userId, projectId);
  } catch (error) {
    if (!(error instanceof ReviewError)) throw error;
  }
  const collab = await prisma.collaboratorPresence.findUnique({
    where: { project_id_user_id: { project_id: projectId, user_id: userId } },
  });
  if (!collab) throw new ReviewError(404, "Document not found.");
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { id: true, user_id: true, title: true },
  });
  if (!project) throw new ReviewError(404, "Document not found.");
  return project;
}

function serializeAnnotation(row: {
  id: string;
  type: string;
  tag: string | null;
  anchor: unknown;
  comment: string | null;
  replacement_text: string | null;
  status: string;
  created_at: Date;
  replies?: { id: string; author: string; body: string; created_at: Date }[];
  session?: {
    reviewer_name: string;
    started_at: Date;
    submitted_at: Date | null;
    user_agent: string | null;
  } | null;
}) {
  return {
    id: row.id,
    thread: row.replies || [],
    type: row.type,
    tag: row.tag,
    anchor: row.anchor,
    comment: row.comment,
    replacement_text: row.replacement_text,
    status: row.status,
    created_at: row.created_at,
    reviewer_name: row.session?.reviewer_name ?? "Reviewer",
    started_at: row.session?.started_at ?? null,
    submitted_at: row.session?.submitted_at ?? null,
    device: deviceLabel(row.session?.user_agent),
  };
}

const annotationInclude = {
  replies: { orderBy: { created_at: "asc" } },
  session: {
    select: {
      reviewer_name: true,
      started_at: true,
      submitted_at: true,
      user_agent: true,
    },
  },
} as const;

async function recompute(roundId: string, db: typeof prisma | any = prisma) {
  const [annotations, submissions, round] = await Promise.all([
    db.reviewAnnotation.findMany({
      where: { round_id: roundId },
      select: { type: true, status: true },
    }),
    db.reviewSession.count({
      where: { round_id: roundId, submitted_at: { not: null } },
    }),
    db.reviewRound.findUnique({ where: { id: roundId }, select: { status: true } }),
  ]);
  const counts = {
    stamps: 0,
    strikeouts: 0,
    highlights: 0,
    replacements: 0,
    notes: 0,
    pending: 0,
    accepted: 0,
    rejected: 0,
    submissions,
  };
  for (const row of annotations) {
    if (row.type === "stamp") counts.stamps += 1;
    else if (row.type === "strikeout") counts.strikeouts += 1;
    else if (row.type === "highlight") counts.highlights += 1;
    else if (row.type === "replacement") counts.replacements += 1;
    else if (row.type === "note") counts.notes += 1;
    if (row.status === "pending") counts.pending += 1;
    else if (row.status === "accepted") counts.accepted += 1;
    else if (row.status === "rejected") counts.rejected += 1;
  }
  await db.reviewAnalytics.upsert({
    where: { round_id: roundId },
    create: { round_id: roundId, ...counts },
    update: counts,
  });
  if (round && round.status !== "ready") {
    let status = round.status;
    if (counts.pending > 0) status = "in_review";
    else if (annotations.length > 0) status = "resolved";
    else if (status === "in_review") status = "open";
    if (status !== round.status) {
      await db.reviewRound.update({ where: { id: roundId }, data: { status } });
    }
  }
  return counts;
}

function signSession(sessionId: string, roundId: string, passId: string): string {
  return jwt.sign(
    { purpose: "review", sid: sessionId, rid: roundId, pid: passId },
    reviewSecret(),
    { expiresIn: SESSION_TTL, issuer: "colabwize-review" },
  );
}

function signRefresh(profileId: string, email: string): string {
  return jwt.sign(
    { purpose: "review-refresh", profileId, email },
    reviewSecret(),
    { expiresIn: REFRESH_TTL, issuer: "colabwize-review" },
  );
}

function readRefresh(token: string): { profileId: string; email: string } {
  try {
    const payload = jwt.verify(token, reviewSecret(), { issuer: "colabwize-review" }) as jwt.JwtPayload;
    if (payload.purpose !== "review-refresh" || !payload.profileId || !payload.email) throw new Error("wrong token");
    return { profileId: String(payload.profileId), email: String(payload.email) };
  } catch (error) {
    if (error instanceof ReviewError) throw error;
    throw new ReviewError(401, "Sign in again to open this manuscript.");
  }
}

function invitedEmail(structure: unknown): string | null {
  if (!structure || typeof structure !== "object" || Array.isArray(structure)) return null;
  const email = (structure as { supervisorEmail?: unknown }).supervisorEmail;
  return typeof email === "string" ? email.trim().toLowerCase() : null;
}

export type ReviewClaims = { sid: string; rid: string; pid: string };

export function readReviewToken(header: string | undefined): ReviewClaims {
  if (!header || !header.startsWith("Bearer ")) {
    throw new ReviewError(401, "Enter the access code to open this review.");
  }
  try {
    const payload = jwt.verify(header.slice(7), reviewSecret(), {
      issuer: "colabwize-review",
    }) as jwt.JwtPayload;
    if (payload.purpose !== "review" || !payload.sid || !payload.rid || !payload.pid) {
      throw new Error("wrong token");
    }
    return { sid: String(payload.sid), rid: String(payload.rid), pid: String(payload.pid) };
  } catch (error) {
    if (error instanceof ReviewError) throw error;
    throw new ReviewError(401, "This review session has expired. Enter the code again.");
  }
}

function parseMarkup(raw: unknown, snapshot: JsonNode): IncomingMarkup {
  if (!raw || typeof raw !== "object") {
    throw new ReviewError(400, "A markup is missing its details.");
  }
  const item = raw as Record<string, unknown>;
  if (!MARKUP_TYPES.includes(item.type as MarkupType)) {
    throw new ReviewError(400, "Unknown markup type.");
  }
  const type = item.type as MarkupType;
  const anchorRaw = item.anchor as Record<string, unknown> | undefined;
  const nodeId = typeof anchorRaw?.nodeId === "string" ? anchorRaw.nodeId : "";
  const start = anchorRaw?.start;
  const end = anchorRaw?.end;
  const quote = typeof anchorRaw?.quote === "string" ? anchorRaw.quote : "";
  const section = typeof anchorRaw?.section === "string" ? anchorRaw.section.slice(0, 200) : null;
  const touchedAt = typeof anchorRaw?.touchedAt === "string" && !Number.isNaN(Date.parse(anchorRaw.touchedAt))
    ? new Date(anchorRaw.touchedAt).toISOString()
    : null;
  if (!nodeId || !Number.isInteger(start) || !Number.isInteger(end) || quote.length < 1 || quote.length > 2000) {
    throw new ReviewError(400, "A markup is not anchored to the frozen text.");
  }
  const block = findByReviewId(snapshot, nodeId);
  const frozen = plainText(block || undefined);
  if (!block || Number(start) < 0 || Number(end) > frozen.length || frozen.slice(Number(start), Number(end)) !== quote) {
    throw new ReviewError(400, "A markup does not match the frozen manuscript.");
  }
  const tag = TAGS.includes(item.tag as (typeof TAGS)[number]) ? String(item.tag) : defaultTag(type);
  const comment = clip(item.comment, 2000);
  const replacement = typeof item.replacementText === "string" ? item.replacementText.replace(/\u0000/g, "") : "";
  const replacementText = replacement.trim() ? replacement.slice(0, 4000) : null;
  if (type === "replacement" && !replacementText) {
    throw new ReviewError(400, "A replacement needs the proposed text.");
  }
  if (type === "stamp" && !STAMPS.includes(comment || "")) throw new ReviewError(400, "Choose an academic stamp.");
  if (type === "note" && !comment) {
    throw new ReviewError(400, "A note needs a comment.");
  }
  return {
    type,
    tag,
    draftId: typeof item.draftId === "string" && /^[a-zA-Z0-9-]{1,64}$/.test(item.draftId) ? item.draftId : null,
    anchor: { nodeId, start: start as number, end: end as number, quote, section, touchedAt, ink: parseInk(anchorRaw?.ink) },
    comment,
    replacementText,
  };
}

function assertLive(pass: { revoked_at: Date | null; expires_at: Date | null }) {
  if (pass.revoked_at || (pass.expires_at && pass.expires_at.getTime() <= Date.now())) {
    throw new ReviewError(401, "This review link is closed or expired.");
  }
}

async function auditLog(
  roundId: string,
  action: string,
  actorId: string | null,
  actorIp: string | undefined,
  actorUa: string | undefined,
  passId: string | null = null,
  metadata: Record<string, unknown> | null = null,
) {
  try {
    await prisma.reviewAuditLog.create({
      data: {
        round_id: roundId,
        pass_id: passId,
        action,
        actor_id: actorId,
        actor_ip: actorIp,
        actor_ua: actorUa,
        metadata: (metadata || undefined) as Prisma.InputJsonValue | undefined,
      },
    });
  } catch (error) {
    logger.warn("Failed to write review audit log", { roundId, action, error: error instanceof Error ? error.message : "unknown" });
  }
}

async function context(sid: string) {
  const session = await prisma.reviewSession.findUnique({ where: { id: sid },
    include: { round: true, pass: { include: { source: true } } } });
  if (!session) throw new ReviewError(401, "Enter the access code again.");
  assertLive(session.pass);
  const proof = session.pass.source || session.pass;
  assertLive(proof);
  return { session, proof, shared: Boolean(session.pass.source_pass_id) };
}

async function supervisorDeskContext(claims: ReviewClaims) {
  const { session, proof, shared } = await context(claims.sid);
  if (shared || session.pass_id !== claims.pid || session.round_id !== claims.rid) {
    throw new ReviewError(403, "This review does not have supervisor desk access.");
  }
  const identity = await prisma.supervisorSession.findUnique({
    where: { session_id: session.id }, include: { profile: true },
  });
  if (!identity) throw new ReviewError(403, "Sign in with your supervisor account.");
  return { session, proof, profile: identity.profile };
}

function serializeDeskMessage(message: { id: string; author: string; author_name: string; body: string; created_at: Date }) {
  return { id: message.id, author: message.author, authorName: message.author_name, body: message.body, createdAt: message.created_at };
}

async function deskMessages(passId: string) {
  const messages = await prisma.reviewDeskMessage.findMany({
    where: { pass_id: passId }, orderBy: [{ created_at: "desc" }, { id: "desc" }], take: 100,
  });
  return { messages: messages.reverse().map(serializeDeskMessage) };
}

async function createDeskMessage(passId: string, author: "supervisor" | "student", name: string, value: unknown) {
  const body = typeof value === "string" ? value.replace(/\u0000/g, "").trim() : "";
  if (!body || body.length > 2000) throw new ReviewError(400, "Enter a message between 1 and 2,000 characters.");
  const message = await prisma.reviewDeskMessage.create({
    data: { pass_id: passId, author, author_name: name, body },
  });
  return { message: serializeDeskMessage(message) };
}

async function authorDeskPass(userId: string, roundId: string, passId: string) {
  const pass = await prisma.reviewPass.findFirst({
    where: { id: passId, round_id: roundId, source_pass_id: null, round: { created_by: userId } },
    select: { id: true, revoked_at: true, expires_at: true, round: { select: { creator: { select: { full_name: true } } } } },
  });
  if (!pass) throw new ReviewError(404, "Review conversation not found.");
  return pass;
}

function proofKey() {
  return crypto.hkdfSync("sha256", Buffer.from(reviewSecret()), Buffer.alloc(0), Buffer.from("colabwize/review-proof/v1"), 32);
}

function sealProof(value: unknown) {
  const key = proofKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(key), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(".");
}

function openSealedProof(sealed: string): unknown {
  const [version, iv, tag, ciphertext] = sealed.split(".");
  if (version !== "v1" || !iv || !tag || !ciphertext) throw new Error("Invalid sealed review");
  const decipher = crypto.createDecipheriv("aes-256-gcm", Buffer.from(proofKey()), Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]).toString("utf8"));
}

function submittedMetrics(sealed: string | null) {
  if (!sealed) return { markCount: null, activeSeconds: null, sectionSeconds: {}, marks: {} };
  try {
    const proof = openSealedProof(sealed) as {
      items?: unknown[];
      analytics?: { timingVersion?: number; sectionSeconds?: Record<string, unknown>; breakdown?: Record<string, unknown> };
    };
    const entries = Object.entries(proof.analytics?.sectionSeconds || {});
    // Older Desk submissions sent counts keyed by mark type instead of section durations.
    const legacyCounts = !proof.analytics?.timingVersion && entries.length > 0
      && entries.every(([key]) => MARKUP_TYPES.some((type) => type === key));
    const times = legacyCounts ? [] : entries.flatMap(([section, seconds]) =>
      typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0 ? [[section, seconds] as const] : []);
    const recorded = proof.analytics?.breakdown;
    const marks = Object.fromEntries(MARKUP_TYPES.flatMap((type) => {
      const recordedCount = recorded && typeof recorded === "object" ? recorded[type] : undefined;
      const fromItems = Array.isArray(proof.items)
        ? proof.items.filter((item) => item && typeof item === "object" && (item as { type?: unknown }).type === type).length
        : 0;
      const count = typeof recordedCount === "number" && Number.isSafeInteger(recordedCount) ? recordedCount : fromItems;
      return count > 0 ? [[type, count] as const] : [];
    }));
    return {
      markCount: Array.isArray(proof.items) ? proof.items.length : null,
      activeSeconds: times.length ? times.reduce((total, [, seconds]) => total + seconds, 0) : null,
      sectionSeconds: Object.fromEntries(times),
      marks,
    };
  } catch {
    return { markCount: null, activeSeconds: null, sectionSeconds: {}, marks: {} };
  }
}

function readItems(items: unknown, snapshot: unknown) {
  if (!Array.isArray(items) || items.length > 200) throw new ReviewError(400, "A pass supports up to 200 marks.");
  const parsed = items.map(item => parseMarkup(item, snapshot as JsonNode));
  const ids = parsed.map(item => item.draftId).filter(Boolean);
  if (new Set(ids).size !== ids.length) throw new ReviewError(400, "Draft mark IDs must be unique.");
  return parsed;
}

/**
 * Fire-and-forget notification to the document sender that a reviewer has
 * finished and submitted a review. Runs in the background; never blocks or
 * fails the submission, and never leaks review link keys or PINs.
 */
async function postReviewChat(
  round: { project_id: string; created_by: string; title: string | null },
  reviewerName: string,
  reviewerEmail: string | null,
  content: string,
  completedRoundId?: string,
  notify = true,
) {
  const text = content.trim().slice(0, 2000);
  if (!text) return;
  const visible = text.replace(/^\[\[review:[0-9a-f-]{36}:[a-z]+\]\]\s*/i, "");
  const speaker = reviewerEmail
    ? await prisma.user.findFirst({ where: { email: reviewerEmail }, select: { id: true } })
    : null;
  if (notify && (completedRoundId || !speaker || speaker.id !== round.created_by)) {
    await createNotification(
      round.created_by,
      completedRoundId ? "review_submitted" : "comment",
      completedRoundId ? `Review submitted: ${round.title || "your manuscript"}` : `${reviewerName} on ${round.title || "your manuscript"}`,
      visible.slice(0, 180),
      { projectId: round.project_id, ...(completedRoundId ? { reviewRoundId: completedRoundId } : {}) },
    );
  }
  if (speaker) {
    await CommentService.sendMessage(speaker.id, text, { projectId: round.project_id });
  }
}

async function reviewerEmailFor(sessionId: string): Promise<string | null> {
  const link = await prisma.supervisorSession.findUnique({
    where: { session_id: sessionId },
    select: { profile: { select: { email: true } } },
  });
  return link?.profile.email || null;
}

async function notifyReviewComplete(
  round: { id: string; project_id: string; created_by: string; title: string | null; round_number: number },
  reviewerName: string,
  submittedAt: Date,
  items: IncomingMarkup[],
  closingNote = "",
): Promise<boolean> {
  try {
    const creator = await prisma.user.findUnique({
      where: { id: round.created_by },
      select: { email: true, full_name: true },
    });
    if (!creator?.email) return false;

    const frontend = (await SecretsService.getFrontendUrl()).replace(/\/+$/, "");
    const editUrl = `${frontend}/dashboard/editor/${encodeURIComponent(round.project_id)}`;
    const reviewUrl = `${editUrl}?reviewRound=${encodeURIComponent(round.id)}`;
    const proofUrl = `${frontend}/dashboard/corrected/${encodeURIComponent(round.id)}`;

    const breakdown = Object.fromEntries(MARKUP_TYPES.map((type) => [type, items.filter((item) => item.type === type).length])) as Record<MarkupType, number>;

    const notes: ReviewCompletedNote[] = items.map((item) => ({
      type: item.type,
      tag: item.tag,
      quote: item.anchor?.quote || "",
      comment: item.comment,
      replacementText: item.replacementText,
    }));

    const delivered = await sendReviewCompletedEmail({
      to: creator.email,
      fullName: creator.full_name,
      reviewerName: reviewerName.trim() || "A reviewer",
      documentTitle: round.title?.trim() || "your document",
      roundNumber: round.round_number,
      submittedAt,
      summary: {
        total: items.length,
        notes: breakdown.note,
        strikeouts: breakdown.strikeout,
        replacements: breakdown.replacement,
        highlights: breakdown.highlight,
        stamps: breakdown.stamp,
      },
      notes,
      closingNote,
      reviewUrl,
      editUrl,
      proofUrl,
    });
    if (!delivered) logger.warn("Review completion email was not accepted by the email provider", { roundId: round.id });
    return delivered;
  } catch (error) {
    logger.error("Failed to send review-complete notification", {
      error: error instanceof Error ? error.message : "unknown",
      roundId: round.id,
    });
    return false;
  }
}

export const ReviewService = {
  async createRound(input: {
    userId: string;
    projectId: string;
    snapshot: JsonNode;
    title?: string;
    draftDate?: string;
    draftDay?: string;
    reviewBy?: string;
    writingReplay?: { initialContent: string; edits: { time: number; ty: string; stepJSON?: unknown[] }[] };
    columns?: number;
    recipients?: unknown;
    supervisorName?: unknown;
    supervisorEmail?: unknown;
    note?: unknown;
    expiresInDays?: unknown;
  }) {
    if (!input.snapshot || input.snapshot.type !== "doc") {
      throw new ReviewError(400, "The manuscript snapshot is empty.");
    }
    if (!plainText(input.snapshot).trim()) {
      throw new ReviewError(400, "Write the manuscript before sending it for review.");
    }
    const project = await assertCanWrite(input.userId, input.projectId);
    const existing = await prisma.reviewRound.count({ where: { project_id: input.projectId } });
    if (existing >= 50) {
      throw new ReviewError(409, "This document already has 50 review rounds.");
    }
    const supervisor = cleanName(input.supervisorName);
    if (!supervisor) throw new ReviewError(400, "Enter the supervisor’s name.");
    const supervisorEmail = typeof input.supervisorEmail === "string" ? input.supervisorEmail.trim().toLowerCase() : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(supervisorEmail) || supervisorEmail.length > 254) {
      throw new ReviewError(400, "Enter the supervisor’s email.");
    }
    const coverNote = clip(input.note, 2000);
    const names = Array.isArray(input.recipients)
      ? input.recipients.map(cleanName).filter((name): name is string => Boolean(name)).slice(0, 12)
      : [];
    const extras = supervisor ? names.filter((name) => name.toLowerCase() !== supervisor.toLowerCase()) : names;
    const labels = supervisor ? [supervisor, ...extras].slice(0, 12) : extras.length > 0 ? extras : [null];
    let expiresAt: Date | null = null;
    if (input.expiresInDays !== null && input.expiresInDays !== undefined) {
      const days = Number(input.expiresInDays);
      if (!Number.isInteger(days) || days < 1 || days > 90) {
        throw new ReviewError(400, "Expiration must be between 1 and 90 days.");
      }
      expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    }
    const replay = input.writingReplay;
    if (replay) {
      if (project.user_id !== input.userId) throw new ReviewError(403, "Only the document owner can attach writing evidence.");
      let baseline;
      try { baseline = JSON.parse(replay.initialContent); } catch { /* validated below */ }
      if (baseline?.type !== "doc" || !Array.isArray(replay.edits) || !replay.edits.length ||
          !replay.edits.some(edit => Array.isArray(edit?.stepJSON) && edit.stepJSON.length) ||
          !replay.edits.every(edit => edit && Number.isFinite(edit.time) && ["is", "ds"].includes(edit.ty) &&
            (!edit.stepJSON || Array.isArray(edit.stepJSON))) || Buffer.byteLength(JSON.stringify(replay)) > 8_000_000) {
        throw new ReviewError(400, "Choose a playable writing session under 8 MB.");
      }
    }
    const draftDate = input.draftDate ? new Date(input.draftDate) : new Date();
    if (!Number.isFinite(draftDate.getTime())) throw new ReviewError(400, "Choose a valid draft date.");
    for (const day of [input.draftDay, input.reviewBy]) {
      if (day && (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
          !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day)) {
        throw new ReviewError(400, "Choose a valid calendar date.");
      }
    }
    const structure = {
      draftDay: input.draftDay || null, draftDate: draftDate.toISOString(), reviewBy: input.reviewBy || null,
      writingReplay: replay ? { edits: replay.edits.length, startedAt: replay.edits[0].time, endedAt: replay.edits[replay.edits.length-1].time } : null,
      ...extractStructure(input.snapshot, input.columns),
      supervisorName: supervisor,
      supervisorEmail,
      coverNote,
    };
    const issued: { id: string; label: string | null; code: string; linkKey: string; expires_at: Date | null }[] = [];

    const round = await prisma.$transaction(async (tx) => {
      const created = await tx.reviewRound.create({
        data: {
          project_id: input.projectId,
          created_by: input.userId,
          round_number: existing + 1,
          status: "open",
          snapshot: input.snapshot as object,
          structure,
          title: clip(input.title, 500) || project.title,
          ...(replay ? { writing_replay: { create: { sealed: sealProof(replay) } } } : {}),
        },
      });
      for (const label of labels) {
        const { code, linkKey, hash, salt } = issueCredentials();
        const pass = await tx.reviewPass.create({
          data: {
            round_id: created.id,
            label,
            code_hash: hash,
            code_salt: salt,
            expires_at: expiresAt,
          },
        });
        issued.push({ id: pass.id, label, code, linkKey, expires_at: expiresAt });
      }
      await tx.reviewAnalytics.create({ data: { round_id: created.id } });
      return created;
    });

    logger.info("Review round opened", { roundId: round.id, projectId: input.projectId, passes: issued.length });

    // Audit log the send action (fire and forget)
    void auditLog(round.id, "send", input.userId, undefined, undefined, undefined, {
      projectId: input.projectId,
      supervisorName: supervisor,
      recipientCount: issued.length,
      expiresAt: expiresAt?.toISOString() || null,
    });

    const invite = issued[0];
    const creator = await prisma.user.findUnique({ where: { id: input.userId }, select: { full_name: true } });
    const delivery = await sendReviewInvitation({
      to: supervisorEmail,
      supervisorName: supervisor,
      senderName: creator?.full_name?.trim() || "A student",
      title: round.title || "Manuscript",
      note: typeof input.note === "string" ? input.note.trim() : "",
      code: invite.code,
      url: `${(await SecretsService.getFrontendUrl()).replace(/\/+$/, "")}/review/${invite.id}#key=${invite.linkKey}`,
      expiresAt,
    });
    if (!delivery.success) throw new ReviewError(503, "The review was saved, but the invitation email could not be sent. Check the supervisor’s address and try a new link.");

    return {
      round: {
        id: round.id,
        round_number: round.round_number,
        status: round.status,
        title: round.title,
        structure,
      },
      passes: issued.map(({ id, label, expires_at }) => ({ id, label, expires_at })),
    };
  },

  async submissions(userId: string) {
    const owned = await prisma.project.findMany({ where: { user_id: userId }, select: { id: true } });
    const shared = await prisma.collaboratorPresence.findMany({
      where: { user_id: userId, permission: { not: "view" } },
      select: { project_id: true },
    });
    const projectIds = [...new Set([...owned.map((project) => project.id), ...shared.map((row) => row.project_id)])];
    if (projectIds.length === 0) return [];
    const rounds = await prisma.reviewRound.findMany({
      where: { project_id: { in: projectIds } },
      orderBy: { created_at: "desc" },
      take: 40,
      select: {
        id: true,
        project_id: true,
        round_number: true,
        status: true,
        title: true,
        structure: true,
        project: { select: { title: true } },
        analytics: { select: { accepted: true, rejected: true, pending: true } },
        passes: {
          orderBy: { created_at: "desc" },
          select: {
            id: true, label: true, created_at: true, expires_at: true, revoked_at: true, submitted_at: true, sealed_proof: true,
            sessions: {
              where: { submitted_at: { not: null } },
              orderBy: { submitted_at: "desc" },
              take: 1,
              select: { reviewer_name: true, supervisor_identity: { select: { profile: { select: { institution: true, email: true } } } } },
            },
          },
        },
      },
    });
    return rounds.flatMap((round) => {
      const structure = round.structure && typeof round.structure === "object" && !Array.isArray(round.structure)
        ? round.structure as { supervisorName?: string | null; supervisorEmail?: string | null }
        : {};
      return round.passes.map((pass) => ({
        passId: pass.id,
        roundId: round.id,
        projectId: round.project_id,
        roundNumber: round.round_number,
        title: round.title || round.project.title || "Untitled manuscript",
        sentTo: structure.supervisorName || pass.label || null,
        sentToEmail: pass.sessions[0]?.supervisor_identity?.profile.email || structure.supervisorEmail || null,
        createdAt: pass.created_at,
        submittedAt: pass.submitted_at,
        reviewerName: pass.sessions[0]?.reviewer_name ?? null,
        institution: pass.sessions[0]?.supervisor_identity?.profile.institution ?? null,
        ...submittedMetrics(pass.sealed_proof),
        revoked: Boolean(pass.revoked_at),
        submitted: Boolean(pass.submitted_at),
        expired: Boolean(pass.expires_at && pass.expires_at.getTime() < Date.now()),
        roundStatus: round.status,
        accepted: round.analytics?.accepted ?? null,
        rejected: round.analytics?.rejected ?? null,
        pending: round.analytics?.pending ?? null,
      }));
    });
  },

  async list(userId: string, projectId: string) {
    await assertCanRead(userId, projectId);
    const rounds = await prisma.reviewRound.findMany({
      where: { project_id: projectId },
      orderBy: { round_number: "desc" },
      include: {
        analytics: true,
        passes: {
          select: { id: true, label: true, expires_at: true, revoked_at: true, created_at: true, source_pass_id: true },
          orderBy: { created_at: "asc" },
        },
        annotations: { include: annotationInclude, orderBy: { created_at: "asc" } },
      },
    });
    return rounds.map((round) => ({
      id: round.id,
      round_number: round.round_number,
      status: round.status,
      title: round.title,
      structure: round.structure,
      created_at: round.created_at,
      ready_at: round.ready_at,
      canMessage: round.created_by === userId,
      analytics: round.analytics,
      passes: round.passes,
      annotations: round.annotations.map(serializeAnnotation),
    }));
  },

  async authorProof(userId: string, roundId: string) {
    const round = await prisma.reviewRound.findUnique({
      where: { id: roundId },
      include: {
        passes: {
          where: { submitted_at: { not: null }, source_pass_id: null },
          orderBy: { submitted_at: "desc" },
          take: 1,
          select: {
            submitted_at: true,
            sessions: {
              where: { submitted_at: { not: null } },
              orderBy: { submitted_at: "desc" },
              take: 1,
              select: { reviewer_name: true },
            },
          },
        },
        annotations: { include: annotationInclude, orderBy: { created_at: "asc" } },
      },
    });
    if (!round) throw new ReviewError(404, "Review round not found.");
    await assertCanRead(userId, round.project_id);
    const submitted = round.passes[0];
    if (!submitted) throw new ReviewError(404, "This review has not been sent back yet.");
    const structure = round.structure && typeof round.structure === "object" && !Array.isArray(round.structure)
      ? round.structure as { columns?: number; layout?: string }
      : {};
    return {
      roundId: round.id,
      projectId: round.project_id,
      title: round.title,
      roundNumber: round.round_number,
      reviewerName: submitted.sessions[0]?.reviewer_name || "Supervisor",
      submittedAt: submitted.submitted_at,
      columns: structure.columns === 2 ? 2 : 1,
      layout: structure.layout || null,
      snapshot: round.snapshot,
      annotations: round.annotations.map(serializeAnnotation),
    };
  },

  async readiness(userId: string, projectId: string) {
    await assertCanRead(userId, projectId);
    const latest = await prisma.reviewRound.findFirst({
      where: { project_id: projectId },
      orderBy: { round_number: "desc" },
      include: { analytics: true },
    });
    if (!latest) {
      return { status: "none", ready: false, pending: 0, accepted: 0, rejected: 0, roundId: null, roundNumber: null };
    }
    return {
      status: latest.status,
      ready: latest.status === "ready",
      pending: latest.analytics?.pending ?? 0,
      accepted: latest.analytics?.accepted ?? 0,
      rejected: latest.analytics?.rejected ?? 0,
      roundId: latest.id,
      roundNumber: latest.round_number,
    };
  },

  async addPass(userId: string, roundId: string, label: unknown, expiresInDays: unknown) {
    const round = await prisma.reviewRound.findUnique({ where: { id: roundId } });
    if (!round) throw new ReviewError(404, "Review round not found.");
    await assertCanWrite(userId, round.project_id);
    if (round.status === "ready") throw new ReviewError(409, "This round is already marked ready.");
    const count = await prisma.reviewPass.count({ where: { round_id: roundId, revoked_at: null } });
    if (count >= 12) throw new ReviewError(409, "This round already has 12 open links.");
    let expiresAt: Date | null = null;
    if (expiresInDays !== null && expiresInDays !== undefined && expiresInDays !== "") {
      const days = Number(expiresInDays);
      if (!Number.isInteger(days) || days < 1 || days > 90) {
        throw new ReviewError(400, "Expiration must be between 1 and 90 days.");
      }
      expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    }
    const { code, linkKey, hash, salt } = issueCredentials();
    const pass = await prisma.reviewPass.create({
      data: {
        round_id: roundId,
        label: cleanName(label),
        code_hash: hash,
        code_salt: salt,
        expires_at: expiresAt,
      },
    });
    void auditLog(roundId, "send", userId, undefined, undefined, pass.id, { label: pass.label, expiresAt: expiresAt?.toISOString() || null });
    return { id: pass.id, label: pass.label, code, linkKey, expires_at: pass.expires_at };
  },

  async revokeOwn(claims: ReviewClaims, passId: string) {
    const link = await prisma.supervisorSession.findUnique({ where: { session_id: claims.sid } });
    if (!link) throw new ReviewError(403, "Sign in again to close this review.");
    const pass = await prisma.reviewPass.findFirst({
      where: { id: passId, sessions: { some: { supervisor_identity: { profile_id: link.profile_id } } } },
    });
    if (!pass || pass.revoked_at) throw new ReviewError(404, "This invitation is already closed.");
    await prisma.reviewPass.update({ where: { id: pass.id }, data: { revoked_at: new Date() } });
    void auditLog(pass.round_id, "revoke", link.profile_id, undefined, undefined, pass.id, { by: "supervisor" });
    return { ok: true };
  },

  async revokeDesk(email: string, passId: string, profileId?: string) {
    const profile = await prisma.supervisorProfile.findUnique({
      where: { email: email.trim().toLowerCase() }, select: { id: true, email: true },
    });
    if (!profile || (profileId && profile.id !== profileId)) throw new ReviewError(403, "Sign in again to close this review.");
    const pass = await prisma.reviewPass.findFirst({
      where: { id: passId, source_pass_id: null, OR: [
        { round: { structure: { path: ["supervisorEmail"], equals: profile.email } } },
        { sessions: { some: { supervisor_identity: { profile_id: profile.id } } } },
      ] },
      select: { id: true, round_id: true },
    });
    if (!pass) throw new ReviewError(404, "This invitation was not found.");
    const updated = await prisma.reviewPass.updateMany({
      where: { id: pass.id, revoked_at: null }, data: { revoked_at: new Date() },
    });
    if (updated.count) void auditLog(pass.round_id, "revoke", profile.id, undefined, undefined, pass.id, { by: "supervisor" });
    return { ok: true };
  },

  async revokeDeskFromRefresh(refreshToken: string, passId: string) {
    const account = readRefresh(refreshToken);
    return this.revokeDesk(account.email, passId, account.profileId);
  },

  async revoke(userId: string, roundId: string, passId?: string) {
    const round = await prisma.reviewRound.findUnique({ where: { id: roundId } });
    if (!round) throw new ReviewError(404, "Review round not found.");
    await assertCanWrite(userId, round.project_id);
    await prisma.reviewPass.updateMany({
      where: { round_id: roundId, ...(passId ? { id: passId } : {}), revoked_at: null },
      data: { revoked_at: new Date() },
    });
    void auditLog(roundId, "revoke", userId, undefined, undefined, passId || null, { revokedAll: !passId });
    return { ok: true };
  },

  async resolve(userId: string, annotationId: string, action: unknown) {
    if (action !== "accept" && action !== "reject") {
      throw new ReviewError(400, "Choose accept or reject.");
    }
    const annotation = await prisma.reviewAnnotation.findUnique({
      where: { id: annotationId },
      include: { round: true },
    });
    if (!annotation) throw new ReviewError(404, "Markup not found.");
    await assertCanWrite(userId, annotation.round.project_id);
    if (annotation.status !== "pending") {
      throw new ReviewError(409, "This markup is already resolved.");
    }
    return prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM review_rounds WHERE id = ${annotation.round_id} FOR UPDATE`;
      const changed = await tx.reviewAnnotation.updateMany({
        where: { id: annotationId, status: "pending" },
        data: { status: action === "accept" ? "accepted" : "rejected", resolved_at: new Date(), resolved_by: userId },
      });
      if (!changed.count) throw new ReviewError(409, "This markup is already resolved.");
      await recompute(annotation.round_id, tx);
      void auditLog(annotation.round_id, "resolve", userId, undefined, undefined, undefined, {
        annotationId,
        action,
      });
      return serializeAnnotation(await tx.reviewAnnotation.findUniqueOrThrow({
        where: { id: annotationId }, include: annotationInclude,
      }));
    });
  },

  async markReady(userId: string, roundId: string) {
    const round = await prisma.reviewRound.findUnique({
      where: { id: roundId },
      include: { analytics: true },
    });
    if (!round) throw new ReviewError(404, "Review round not found.");
    await assertCanWrite(userId, round.project_id);
    const result = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM review_rounds WHERE id = ${roundId} FOR UPDATE`;
      const current = await tx.reviewRound.findUniqueOrThrow({ where: { id: roundId } });
      if (current.status !== "ready") {
        const pending = await tx.reviewAnnotation.count({ where: { round_id: roundId, status: "pending" } });
        if (pending) throw new ReviewError(409, "Resolve every markup before marking this round ready.");
      }
      const ready = current.status === "ready" ? current : await tx.reviewRound.update({
        where: { id: roundId }, data: { status: "ready", ready_at: new Date() },
      });
      return { changed: current.status !== "ready", status: "ready", ready: true, ready_at: ready.ready_at, roundId, roundNumber: ready.round_number };
    });
    if (result.changed) {
      try {
        const recipients = await prisma.supervisorProfile.findMany({ where: { updates: true, sessions: { some: { session: { round_id: roundId, pass: { revoked_at: null } } } } }, select: { email: true } });
        await Promise.allSettled(recipients.map(({ email }) => sendEmail({ from: "NOTIFICATIONS", to: email,
          subject: "The author finished your comments",
          html: "<p>The author has gone through your comments on round " + result.roundNumber + ". The wording they accepted is in their draft. Sentences they kept were left as written.</p><p>You can change email preferences in the reviewer guide.</p>",
          text: "The author has gone through your comments. The wording they accepted is in their draft. Sentences they kept were left as written." })));
      } catch { logger.warn("Could not deliver review-ready notifications", { roundId }); }
    }
    void auditLog(roundId, "mark_ready", userId, undefined, undefined, undefined, { roundNumber: result.roundNumber });
    return result;
  },

  async openAccess(input: { passId: string; linkKey?: string; reviewerName: string; email: string; userAgent?: string }) {
    const pass = await prisma.reviewPass.findUnique({
      where: { id: input.passId },
      include: { round: true },
    });
    if (!pass || pass.revoked_at) {
      void auditLog(input.passId, "access", null, undefined, input.userAgent, input.passId, { result: "not_found" });
      throw new ReviewError(401, "This review link is closed.");
    }
    if (pass.expires_at && pass.expires_at.getTime() < Date.now()) {
      void auditLog(input.passId, "access", null, undefined, input.userAgent, input.passId, { result: "expired" });
      throw new ReviewError(401, "This review link has expired.");
    }
    if (pass.locked_until && pass.locked_until.getTime() > Date.now()) {
      void auditLog(input.passId, "access", null, undefined, input.userAgent, input.passId, { result: "locked" });
      throw new ReviewError(429, "Too many attempts. Try again in a few minutes.");
    }
    const email = input.email?.trim().toLowerCase();
    if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ReviewError(400, "Enter a valid email address.");
    if (pass.used_at && email !== invitedEmail(pass.round.structure)) {
      void auditLog(input.passId, "access", null, undefined, input.userAgent, input.passId, { result: "already_used" });
      throw new ReviewError(401, "This invitation has already been used. Request a new one.");
    }
    const verifier = /^v2\$([a-f0-9]{64})\$([a-f0-9]{64})$/.exec(pass.code_hash);
    const key = input.linkKey || "";
    if (!verifier || !/^[A-Za-z0-9_-]{43}$/.test(key) ||
        !crypto.timingSafeEqual(crypto.createHash("sha256").update(key).digest(), Buffer.from(verifier[1], "hex"))) {
      void auditLog(input.passId, "access", null, undefined, input.userAgent, input.passId, { result: "invalid_link" });
      throw new ReviewError(401, "Open the complete invitation link from the email.");
    }
    void auditLog(pass.round_id, "access", null, undefined, input.userAgent, pass.id, { result: "link_verified", email });
    const previous = await prisma.reviewerLogin.findUnique({ where: { pass_id_email: { pass_id: pass.id, email } } });
    if (previous && previous.expires_at.getTime() > Date.now() + 9 * 60_000) throw new ReviewError(429, "A code was sent recently. Try again in a minute.");
    const otp = generateCode();
    const id = crypto.randomUUID();
    const data = { id, name: cleanName(input.reviewerName), digest: loginDigest(id, otp),
      attempts: 0, expires_at: new Date(Date.now() + 600_000) };
    await prisma.reviewerLogin.deleteMany({ where: { expires_at: { lt: new Date() } } });
    await prisma.reviewerLogin.upsert({ where: { pass_id_email: { pass_id: pass.id, email } },
      create: { ...data, pass_id: pass.id, email }, update: data });
    const delivery = await sendEmail({ from: "VERIFY", to: email, subject: "Your ColabWize reviewer sign-in code",
      text: "Your reviewer sign-in code is " + otp + ". It expires in 10 minutes. Select the code to copy it.",
      html: `<p>Use this code to sign in. Select it to copy the six digits. It expires in 10 minutes.</p>
        <p style="font-family:Consolas,Menlo,'Courier New',monospace;font-size:28px;font-weight:700;letter-spacing:8px;color:#0f172a;-webkit-user-select:all;user-select:all;">${otp}</p>` });
    if (!delivery.success) {
      await prisma.reviewerLogin.deleteMany({ where: { id } });
      throw new ReviewError(503, "We could not deliver the sign-in code. Please try again.");
    }
    return { challengeId: id };
  },

  async verifyAccess(challengeId: string, code: string, userAgent?: string) {
    const valid = { id: challengeId, expires_at: { gt: new Date() }, attempts: { lt: 6 } };
    const attempted = await prisma.reviewerLogin.updateMany({ where: valid, data: { attempts: { increment: 1 } } });
    const invalid = () => new ReviewError(401, "Check the email code or request a new one.");
    if (!attempted.count) throw invalid();
    const login = await prisma.reviewerLogin.findUnique({ where: { id: challengeId }, include: { pass: { include: { source: true } } } });
    if (!login || !/^\d{6}$/.test(code) || !crypto.timingSafeEqual(Buffer.from(login.digest, "hex"), Buffer.from(loginDigest(login.id, code), "hex"))) throw invalid();
    assertLive(login.pass);
    if (login.pass.source) assertLive(login.pass.source);
    const session = await prisma.$transaction(async tx => {
      const used = await tx.reviewerLogin.deleteMany({ where: { id: login.id, expires_at: { gt: new Date() } } });
      if (!used.count) throw invalid();
      const profile = await tx.supervisorProfile.upsert({ where: { email: login.email },
        create: { email: login.email, name: login.name || login.pass.label || "Reviewer" },
        update: login.name ? { name: login.name } : {} });
      await tx.reviewPass.update({ where: { id: login.pass_id }, data: { failed_attempts: 0, locked_until: null, used_at: new Date(), used_by_user_agent: userAgent?.slice(0, 300) } });
      const created = await tx.reviewSession.create({ data: { pass_id: login.pass_id, round_id: login.pass.round_id,
        reviewer_name: profile.name, user_agent: userAgent?.slice(0,300),
        supervisor_identity: { create: { profile_id: profile.id } } } });
      return { created, profile };
    });
    void auditLog(session.created.round_id, "access", login.email, undefined, userAgent, login.pass_id, { result: "session_created" });
    return {
      token: signSession(session.created.id, session.created.round_id, session.created.pass_id),
      refreshToken: signRefresh(session.profile.id, session.profile.email),
      review: await this.sessionView(session.created.id),
    };
  },

  async resumeAccess(input: { passId: string; linkKey?: string; refreshToken: string; userAgent?: string }) {
    const account = readRefresh(input.refreshToken);
    const pass = await prisma.reviewPass.findUnique({
      where: { id: input.passId },
      include: { round: true, source: true },
    });
    if (!pass || pass.revoked_at) throw new ReviewError(401, "This review link is closed.");
    assertLive(pass);
    if (pass.source) assertLive(pass.source);
    const verifier = /^v2\$([a-f0-9]{64})\$([a-f0-9]{64})$/.exec(pass.code_hash);
    const key = input.linkKey || "";
    if (!verifier || !/^[A-Za-z0-9_-]{43}$/.test(key) ||
        !crypto.timingSafeEqual(crypto.createHash("sha256").update(key).digest(), Buffer.from(verifier[1], "hex"))) {
      throw new ReviewError(401, "Open the complete invitation link from the email.");
    }
    const profile = await prisma.supervisorProfile.findUnique({ where: { id: account.profileId } });
    if (!profile || profile.email !== account.email) throw new ReviewError(401, "Sign in again to open this manuscript.");
    const known = await prisma.supervisorSession.findFirst({
      where: { profile_id: profile.id, session: { pass_id: pass.id } },
      select: { session_id: true },
    });
    if (profile.email !== invitedEmail(pass.round.structure) && !known) {
      throw new ReviewError(401, "Sign in with the email this manuscript was sent to.");
    }
    const session = await prisma.$transaction(async tx => {
      await tx.reviewPass.update({ where: { id: pass.id }, data: { failed_attempts: 0, locked_until: null, used_at: pass.used_at || new Date(), used_by_user_agent: input.userAgent?.slice(0, 300) } });
      return tx.reviewSession.create({ data: { pass_id: pass.id, round_id: pass.round_id,
        reviewer_name: profile.name, user_agent: input.userAgent?.slice(0, 300),
        supervisor_identity: { create: { profile_id: profile.id } } } });
    });
    void auditLog(session.round_id, "access", profile.email, undefined, input.userAgent, pass.id, { result: "resumed" });
    return {
      token: signSession(session.id, session.round_id, session.pass_id),
      refreshToken: signRefresh(profile.id, profile.email),
      review: await this.sessionView(session.id),
    };
  },

  async sessionView(sessionId: string) {
    const { session, proof, shared } = await context(sessionId);
    const annotations = await prisma.reviewAnnotation.findMany({ where: { session: { pass_id: proof.id } },
      include: annotationInclude, orderBy: { created_at: "asc" } });
    const draftIds = Array.isArray(proof.draft) ? proof.draft.flatMap(item =>
      item && typeof item === "object" && !Array.isArray(item) && typeof item.draftId === "string" ? [item.draftId] : []) : [];
    const rounds = !shared && proof.label ? await prisma.reviewPass.findMany({
      where: { source_pass_id: null, label: proof.label, revoked_at: null,
        round: { project_id: session.round.project_id }, OR: [{ expires_at: null }, { expires_at: { gt: new Date() } }] },
      select: { id: true, round: { select: { round_number: true } } },
      orderBy: { round: { round_number: "desc" } },
    }) : [];
    return {
      rounds: rounds.filter(link => link.round.round_number !== session.round.round_number)
        .map(link => ({ passId: link.id, number: link.round.round_number })),
      reviewerName: session.reviewer_name,
      studentName: (await prisma.user.findUnique({
        where: { id: session.round.created_by },
        select: { full_name: true },
      }))?.full_name?.replace(/\s+/g, " ").trim() || null,
      supervisor: await (async () => {
        const link = await prisma.supervisorSession.findUnique({
          where: { session_id: sessionId },
          include: { profile: true },
        });
        if (!link) return null;
        return {
          name: link.profile.name,
          email: link.profile.email, institution: link.profile.institution, experience: link.profile.experience, updates: link.profile.updates,
          onboarded: Boolean(link.profile.onboarded_at),
        };
      })(),
      shared, submittedAt: proof.submitted_at,
      submittedBy: proof.submitted_at ? (await prisma.reviewSession.findFirst({
        where: { pass_id: proof.id, submitted_at: { not: null } },
        orderBy: { submitted_at: "desc" }, select: { reviewer_name: true },
      }))?.reviewer_name : null,
      passStatus: proof.submitted_at ? "submitted" : "in_progress",
      draftReplies: await prisma.reviewReply.findMany({ where: { pass_id: proof.id, draft_id: { in: draftIds }, annotation_id: null }, orderBy: { created_at: "asc" } }),
      draftVersion: proof.draft_version, draft: proof.draft || [],
      round: {
        id: session.round.id,
        round_number: session.round.round_number,
        title: session.round.title,
        status: session.round.status,
        structure: session.round.structure,
      },
      snapshot: session.round.snapshot,
      annotations: annotations.map(serializeAnnotation),
    };
  },

  async saveSupervisor(claims: ReviewClaims, input: {
    email?: unknown;
    name?: unknown;
    institution?: unknown;
    role?: unknown;
    experience?: unknown;
    updates?: unknown;
  }) {
    const { session } = await context(claims.sid);
    const identity = await prisma.supervisorSession.findUnique({ where: { session_id: session.id } });
    if (!identity) throw new ReviewError(403, "Sign in again to manage your reviewer profile.");
    const name = cleanName(input.name) || session.reviewer_name;
    await prisma.$transaction([
      prisma.supervisorProfile.update({ where: { id: identity.profile_id }, data: { name,
        institution: clip(input.institution, 160), experience: clip(input.experience, 500),
        updates: input.updates === true, onboarded_at: new Date() } }),
      prisma.reviewSession.update({ where: { id: session.id }, data: { reviewer_name: name } }),
    ]);
    return this.sessionView(session.id);
  },

  async writingReplay(claims: ReviewClaims) {
    const { session, shared } = await context(claims.sid);
    if (shared) throw new ReviewError(403, "Authorship proof is available to directly invited reviewers.");
    const row = await prisma.reviewWritingReplay.findUnique({ where: { round_id: session.round_id } });
    if (!row) throw new ReviewError(404, "This review has no attached authorship proof.");
    return openSealedProof(row.sealed);
  },

  async touch(claims: ReviewClaims) {
    await prisma.reviewSession.updateMany({
      where: { id: claims.sid, pass_id: claims.pid, round_id: claims.rid },
      data: { last_seen_at: new Date() },
    });
    return { ok: true };
  },

  async share(claims: ReviewClaims) {
    const { session, proof, shared } = await context(claims.sid);
    if (shared) throw new ReviewError(403, "Only the original reviewer can issue a share pass.");
    const { code, linkKey, hash, salt } = issueCredentials();
    const pass = await prisma.reviewPass.create({ data: { round_id: session.round_id, source_pass_id: proof.id,
      code_hash: hash, code_salt: salt, expires_at: proof.expires_at, label: "Shared proof" } });
    return { id: pass.id, code, linkKey };
  },

  async reply(claims: ReviewClaims, annotationId: string, rawBody: unknown, draftId?: string) {
    const { session, proof } = await context(claims.sid);
    const body = clip(rawBody, 2000);
    if (!body) throw new ReviewError(400, "Write a reply first.");
    if (draftId) {
      await prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM review_passes WHERE id = ${proof.id} FOR UPDATE`;
        const current = await tx.reviewPass.findUniqueOrThrow({ where: { id: proof.id } });
        if (current.submitted_at || !Array.isArray(current.draft) || !current.draft.some(item =>
          item && typeof item === "object" && !Array.isArray(item) && item.draftId === draftId)) {
          throw new ReviewError(409, "This draft has changed. Refresh the proof before replying.");
        }
        await tx.reviewReply.create({ data: { pass_id: proof.id, draft_id: draftId, author: session.reviewer_name, body } });
      });
      return this.sessionView(claims.sid);
    }
    const annotation = await prisma.reviewAnnotation.findFirst({ where: { id: annotationId, session: { pass_id: proof.id } } });
    if (!annotation) throw new ReviewError(404, "Markup not found.");
    await prisma.reviewReply.create({ data: { author: session.reviewer_name, annotation_id: annotationId, body } });
    return this.sessionView(claims.sid);
  },

  async saveDraft(claims: ReviewClaims, rawItems: unknown, version: number) {
    const { session, proof, shared } = await context(claims.sid);
    if (shared || !Number.isInteger(version)) throw new ReviewError(403, "This draft cannot be edited.");
    const items = readItems(rawItems, session.round.snapshot);
    const saved = await prisma.reviewPass.updateMany({ where: { id: proof.id, submitted_at: null, draft_version: version,
      round: { status: { not: "ready" } } }, data: { draft: items, draft_version: { increment: 1 } } });
    if (!saved.count) throw new ReviewError(409, "The proof changed. Reopen it to review the latest version.");
    return { version: version + 1 };
  },

  async submit(claims: ReviewClaims, rawItems: unknown, version?: number, metrics?: unknown, closingNote?: unknown) {
    const { session, proof, shared } = await context(claims.sid);
    if (shared) throw new ReviewError(403, "This is a shared proof.");
    if (proof.submitted_at) throw new ReviewError(409, "This review has already been submitted. Reopen the link to view the proof.");
    const items = readItems(rawItems, session.round.snapshot);
    const sectionSeconds = Object.fromEntries(Object.entries(metrics && typeof metrics === "object" ? metrics : {})
      .filter(([, seconds]) => Number.isSafeInteger(seconds) && seconds >= 0).slice(0, 500)) as Record<string, number>;
    const noteToAuthor = typeof closingNote === "string" ? closingNote.replace(/\u0000/g, "").trim().slice(0, 2000) : "";
    const analytics = { timingVersion: 1, sectionSeconds, activeSeconds: Object.values(sectionSeconds).reduce((sum, seconds) => sum + seconds, 0),
      breakdown: Object.fromEntries(MARKUP_TYPES.map(type => [type, items.filter(item => item.type === type).length])),
      ...(noteToAuthor ? { closingNote: noteToAuthor } : {}) };
    const now = new Date();
    const sealedProof = sealProof({ round: session.round_id, pass: proof.id,
      reviewer: session.reviewer_name, submittedAt: now, items, analytics });
    const annotations = items.map(item => ({
      id: crypto.randomUUID(),
      round_id: session.round_id,
      session_id: session.id,
      type: item.type,
      tag: item.tag,
      anchor: item.anchor,
      comment: item.comment,
      replacement_text: item.replacementText,
    }));
    const replyLinks = items.flatMap((item, index) =>
      item.draftId ? [{ draft_id: item.draftId, annotation_id: annotations[index].id }] : []
    );
    const posted = items.flatMap((item, index) => item.comment ? [{
      id: annotations[index].id,
      type: item.type,
      comment: item.comment,
      quote: item.anchor.quote.replace(/\s+/g, " ").trim().slice(0, 80),
    }] : []);

    await prisma.$transaction(async (tx) => {
      const open = await tx.reviewRound.updateMany({
        where: { id: session.round_id, status: { not: "ready" } },
        data: { status: "in_review" },
      });
      if (!open.count) throw new ReviewError(409, "The author has closed this review.");

      const saved = await tx.reviewPass.updateMany({
        where: { id: proof.id, submitted_at: null, revoked_at: null, draft_version: version ?? proof.draft_version },
        data: { submitted_at: now, draft: [], sealed_proof: sealedProof },
      });
      if (!saved.count) throw new ReviewError(409, "The proof changed. Reopen it before submitting.");

      if (annotations.length) await tx.reviewAnnotation.createMany({ data: annotations });
      if (replyLinks.length) {
        await tx.$executeRaw`
          UPDATE review_replies AS reply
          SET annotation_id = links.annotation_id
          FROM json_to_recordset(${JSON.stringify(replyLinks)}::json) AS links(draft_id text, annotation_id text)
          WHERE reply.pass_id = ${proof.id}
            AND reply.draft_id = links.draft_id
            AND reply.annotation_id IS NULL
        `;
      }
      await tx.reviewSession.update({
        where: { id: session.id },
        data: { submitted_at: now, last_seen_at: now },
      });
      await recompute(session.round_id, tx);
    }, { timeout: 15_000 });
    void auditLog(session.round_id, "submit", session.reviewer_name, undefined, undefined, proof.id, {
      markupCount: items.length,
      analytics,
    });
    // Attempt the email after commit. A mail failure cannot roll back the submitted review.
    const completionEmail = notifyReviewComplete(session.round, session.reviewer_name, now, items, noteToAuthor);
    void reviewerEmailFor(session.id).then(async (email) => {
      await postReviewChat(
        session.round,
        session.reviewer_name,
        email,
        `${session.reviewer_name} sent the review of “${session.round.title || "the manuscript"}” with ${items.length} ${items.length === 1 ? "mark" : "marks"}.${noteToAuthor ? ` Note: ${noteToAuthor}` : ""}`,
        session.round.id,
      );
      for (const item of posted) {
        await postReviewChat(
          session.round,
          session.reviewer_name,
          email,
          `[[review:${item.id}:${item.type}]] ${session.reviewer_name}: “${item.quote}” — ${item.comment}`,
          undefined,
          false,
        );
      }
    }).catch((error) => {
      logger.error("Failed to post sent review to chat", { error: error instanceof Error ? error.message : "unknown" });
    });
    const [view, authorEmailSent] = await Promise.all([this.sessionView(session.id), completionEmail]);
    return { ...view, authorEmailSent };
  },

  async deskForRefresh(refreshToken: string) {
    return this.deskForEmail(readRefresh(refreshToken).email);
  },

  async saveDeskProfile(email: string, input: { name?: unknown; institution?: unknown; experience?: unknown; updates?: unknown }) {
    const profile = await prisma.supervisorProfile.findUnique({ where: { email: email.trim().toLowerCase() } });
    if (!profile) throw new ReviewError(404, "No supervisor profile for this account.");
    const name = cleanName(input.name);
    if (!name) throw new ReviewError(400, "Enter your name.");
    const updated = await prisma.supervisorProfile.update({
      where: { id: profile.id },
      data: {
        name,
        institution: clip(input.institution, 160),
        experience: clip(input.experience, 500),
        updates: input.updates === true,
        onboarded_at: new Date(),
      },
    });
    return {
      email: updated.email,
      name: updated.name,
      institution: updated.institution,
      experience: updated.experience,
      updates: updated.updates,
    };
  },

  async saveDeskProfileFromRefresh(refreshToken: string, input: { name?: unknown; institution?: unknown; experience?: unknown; updates?: unknown }) {
    return this.saveDeskProfile(readRefresh(refreshToken).email, input);
  },

  async requestDeskEmailChange(currentEmail: string, nextRaw: unknown) {
    const profile = await prisma.supervisorProfile.findUnique({ where: { email: currentEmail.trim().toLowerCase() } });
    if (!profile) throw new ReviewError(404, "No supervisor profile for this account.");
    const next = emailAddress(nextRaw);
    if (!next) throw new ReviewError(400, "Enter a valid email address.");
    if (next === profile.email) throw new ReviewError(400, "That is already the email on this desk.");
    const taken = await prisma.supervisorProfile.findUnique({ where: { email: next }, select: { id: true } });
    if (taken) throw new ReviewError(409, "That email already has a supervisor desk.");
    const code = generateCode();
    const challenge = jwt.sign(
      { purpose: "review-email", profileId: profile.id, email: profile.email, next, digest: emailChangeDigest(profile.id, next, code) },
      reviewSecret(),
      { expiresIn: "10m", issuer: "colabwize-review" },
    );
    const delivery = await sendEmail({
      from: "VERIFY",
      to: next,
      subject: "Confirm your ColabWize supervisor email",
      text: `Your code to confirm this supervisor email is ${code}. It expires in 10 minutes.`,
      html: `<p>Use this code to confirm the email on your supervisor desk. It expires in 10 minutes.</p>
        <p style="font-family:Consolas,Menlo,'Courier New',monospace;font-size:28px;font-weight:700;letter-spacing:8px;color:#0f172a;">${code}</p>`,
    });
    if (!delivery.success) throw new ReviewError(503, "We could not deliver the confirmation code. Please try again.");
    return { challenge };
  },

  async confirmDeskEmailChange(currentEmail: string, challenge: unknown, code: unknown) {
    const profileEmail = currentEmail.trim().toLowerCase();
    let payload: jwt.JwtPayload;
    try {
      payload = jwt.verify(String(challenge || ""), reviewSecret(), { issuer: "colabwize-review" }) as jwt.JwtPayload;
    } catch {
      throw new ReviewError(401, "Request a new confirmation code.");
    }
    const next = typeof payload.next === "string" ? payload.next : "";
    const digest = typeof payload.digest === "string" ? payload.digest : "";
    const entered = typeof code === "string" ? code.trim() : "";
    if (payload.purpose !== "review-email" || payload.email !== profileEmail || !payload.profileId || !/^\d{6}$/.test(entered)) {
      throw new ReviewError(401, "Check the email code or request a new one.");
    }
    const expected = emailChangeDigest(String(payload.profileId), next, entered);
    const left = Buffer.from(digest);
    const right = Buffer.from(expected);
    if (left.length !== right.length || !crypto.timingSafeEqual(left, right)) {
      throw new ReviewError(401, "Check the email code or request a new one.");
    }
    const profile = await prisma.supervisorProfile.findUnique({ where: { id: String(payload.profileId) } });
    if (!profile || profile.email !== profileEmail) throw new ReviewError(404, "No supervisor profile for this account.");
    const rounds = await prisma.reviewRound.findMany({
      where: { structure: { path: ["supervisorEmail"], equals: profile.email } },
      select: { id: true, structure: true },
    });
    try {
      await prisma.$transaction([
        prisma.supervisorProfile.update({ where: { id: profile.id }, data: { email: next } }),
        ...rounds.map((round) => prisma.reviewRound.update({
          where: { id: round.id },
          data: {
            structure: {
              ...(round.structure && typeof round.structure === "object" && !Array.isArray(round.structure) ? round.structure : {}),
              supervisorEmail: next,
            },
          },
        })),
      ]);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
        throw new ReviewError(409, "That email already has a supervisor desk.");
      }
      throw error;
    }
    return { email: next, refreshToken: signRefresh(profile.id, next) };
  },

  async deleteDeskAccount(email: string, profileId?: string) {
    const profile = await prisma.supervisorProfile.findUnique({
      where: { email: email.trim().toLowerCase() },
      select: { id: true },
    });
    if (!profile || (profileId && profile.id !== profileId)) throw new ReviewError(404, "No supervisor profile for this account.");
    await prisma.supervisorProfile.delete({ where: { id: profile.id } });
    return { ok: true };
  },

  async requestDeskEmailChangeFromRefresh(refreshToken: string, nextRaw: unknown) {
    return this.requestDeskEmailChange(readRefresh(refreshToken).email, nextRaw);
  },

  async confirmDeskEmailChangeFromRefresh(refreshToken: string, challenge: unknown, code: unknown) {
    return this.confirmDeskEmailChange(readRefresh(refreshToken).email, challenge, code);
  },

  async deleteDeskAccountFromRefresh(refreshToken: string) {
    const account = readRefresh(refreshToken);
    return this.deleteDeskAccount(account.email, account.profileId);
  },

  async studentHistory(claims: ReviewClaims) {
    const { session, profile } = await supervisorDeskContext(claims);
    const passes = await prisma.reviewPass.findMany({
      where: {
        source_pass_id: null,
        round: { id: { not: session.round_id }, project_id: session.round.project_id, created_by: session.round.created_by },
        OR: [
          { round: { structure: { path: ["supervisorEmail"], equals: profile.email } } },
          { sessions: { some: { supervisor_identity: { profile_id: profile.id } } } },
        ],
      },
      select: {
        id: true, draft: true, submitted_at: true, expires_at: true, revoked_at: true,
        round: { select: { id: true, round_number: true } },
        sessions: { select: { _count: { select: { annotations: true } } } },
      },
      orderBy: [{ round: { round_number: "desc" } }, { created_at: "desc" }], take: 100,
    });
    const now = Date.now();
    return { rounds: passes.map((pass) => ({
      passId: pass.id,
      roundId: pass.round.id,
      roundNumber: pass.round.round_number,
      status: pass.revoked_at ? "revoked" : pass.expires_at && pass.expires_at.getTime() <= now ? "expired" :
        pass.submitted_at ? "submitted" : "in_progress",
      submittedAt: pass.submitted_at,
      markCount: pass.submitted_at ? pass.sessions.reduce((total, row) => total + row._count.annotations, 0) :
        Array.isArray(pass.draft) ? pass.draft.length : 0,
    })) };
  },

  async openStudentReview(claims: ReviewClaims, passId: string, userAgent?: string) {
    const { session, profile } = await supervisorDeskContext(claims);
    const target = await prisma.reviewPass.findFirst({
      where: { id: passId, source_pass_id: null, round: { project_id: session.round.project_id, created_by: session.round.created_by } },
      select: { id: true },
    });
    if (!target) throw new ReviewError(404, "This review is not in the manuscript history.");
    return this.openDesk(profile.email, target.id, userAgent);
  },

  async getSupervisorMessages(claims: ReviewClaims) {
    const { proof } = await supervisorDeskContext(claims);
    return deskMessages(proof.id);
  },

  async sendSupervisorMessage(claims: ReviewClaims, body: unknown) {
    const { session, proof, profile } = await supervisorDeskContext(claims);
    const result = await createDeskMessage(proof.id, "supervisor", profile.name, body);
    void createNotification(session.round.created_by, "comment", `Message from ${profile.name}`,
      result.message.body.slice(0, 180), { projectId: session.round.project_id, reviewRoundId: session.round_id, reviewPassId: proof.id })
      .catch((error) => logger.warn("Could not notify manuscript author of a desk message", { error }));
    return result;
  },

  async getAuthorMessages(userId: string, roundId: string, passId: string) {
    const pass = await authorDeskPass(userId, roundId, passId);
    return deskMessages(pass.id);
  },

  async sendAuthorMessage(userId: string, roundId: string, passId: string, body: unknown) {
    const pass = await authorDeskPass(userId, roundId, passId);
    assertLive(pass);
    return createDeskMessage(pass.id, "student", pass.round.creator.full_name?.trim() || "Author", body);
  },

  async deskForEmail(email: string) {
    const normalized = email.trim().toLowerCase();
    const profile = await prisma.supervisorProfile.findUnique({ where: { email: normalized } });
    if (!profile) return { supervisor: null, reviews: [], counts: { total: 0, pending: 0, submitted: 0, expired: 0, revoked: 0 } };
    const details = {
      round: { select: { id: true, round_number: true, status: true, title: true, created_by: true, structure: true, writing_replay: { select: { round_id: true } },
        analytics: { select: { strikeouts: true, highlights: true, replacements: true, notes: true, stamps: true } } } },
      sessions: { select: { _count: { select: { annotations: true } } } },
    } as const;
    const invited = await prisma.reviewPass.findMany({
      where: { source_pass_id: null, round: { structure: { path: ["supervisorEmail"], equals: normalized } } },
      include: details,
      orderBy: { created_at: "desc" },
      take: 100,
    });
    const opened = await prisma.supervisorSession.findMany({
      where: { profile_id: profile.id },
      select: { session: { select: { pass_id: true } } },
    });
    const extraIds = [...new Set(opened.map(row => row.session.pass_id))].filter(id => !invited.some(pass => pass.id === id));
    const extras = extraIds.length ? await prisma.reviewPass.findMany({
      where: { id: { in: extraIds }, source_pass_id: null },
      include: details,
    }) : [];
    const passes = [...invited, ...extras];
    const students = await prisma.user.findMany({
      where: { id: { in: [...new Set(passes.map(pass => pass.round.created_by))] } },
      select: { id: true, full_name: true },
    });
    const names = new Map(students.map(student => [student.id, student.full_name]));
    const now = new Date();
    const marked = passes.length ? await prisma.reviewAnnotation.groupBy({
      by: ["round_id", "type"],
      where: { round_id: { in: [...new Set(passes.map(pass => pass.round.id))] } },
      _count: { _all: true },
    }) : [];
    const marksFor = (roundId: string) => {
      const counts: Record<string, number> = {};
      for (const row of marked) {
        if (row.round_id === roundId) counts[row.type] = row._count._all;
      }
      return counts;
    };
    const reviews = passes.map(pass => {
      const round = pass.round;
      const structure = round.structure && typeof round.structure === "object" && !Array.isArray(round.structure)
        ? round.structure as { supervisorName?: string | null; supervisorEmail?: string | null; reviewBy?: string | null; writingReplay?: unknown }
        : {};
      return {
        passId: pass.id,
        roundId: round.id,
        roundNumber: round.round_number,
        title: round.title || "Untitled manuscript",
        status: round.status,
        label: pass.label || null,
        sentTo: structure.supervisorName || pass.label || null,
        sentToEmail: structure.supervisorEmail || null,
        submitted: Boolean(pass.submitted_at),
        submittedAt: pass.submitted_at,
        inProgress: !pass.submitted_at && (Boolean(pass.used_at) || pass.draft_version > 0),
        expired: Boolean(pass.expires_at && pass.expires_at.getTime() <= now.getTime()),
        revoked: Boolean(pass.revoked_at),
        createdAt: pass.created_at,
        openedAt: pass.used_at,
        expiresAt: pass.expires_at,
        revokedAt: pass.revoked_at,
        reviewBy: structure.reviewBy || null,
        markCount: pass.submitted_at
          ? pass.sessions.reduce((count, session) => count + session._count.annotations, 0)
          : Array.isArray(pass.draft) ? pass.draft.length : 0,
        studentName: names.get(round.created_by)?.replace(/\s+/g, " ").trim() || "Student",
        hasAuthorshipProof: Boolean(round.writing_replay || structure.writingReplay),
        marks: pass.submitted_at ? marksFor(round.id) : draftMarkCounts(pass.draft),
      };
    }).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    return {
      supervisor: {
        email: profile.email,
        name: profile.name,
        institution: profile.institution,
        experience: profile.experience,
        updates: profile.updates,
      },
      reviews,
      counts: {
        total: reviews.length,
        pending: reviews.filter(review => !review.submitted && !review.expired && !review.revoked && review.status !== "ready").length,
        submitted: reviews.filter(review => review.submitted).length,
        expired: reviews.filter(review => review.expired && !review.submitted).length,
        revoked: reviews.filter(review => review.revoked).length,
      },
    };
  },

  async openDeskFromRefresh(refreshToken: string, passId: string, userAgent?: string) {
    const account = readRefresh(refreshToken);
    const opened = await this.openDesk(account.email, passId, userAgent);
    return opened;
  },

  async openDesk(email: string, passId: string, userAgent?: string) {
    const normalized = email.trim().toLowerCase();
    const profile = await prisma.supervisorProfile.findUnique({ where: { email: normalized } });
    if (!profile) throw new ReviewError(403, "Sign in with the supervisor email for this manuscript.");
    const pass = await prisma.reviewPass.findUnique({ where: { id: passId }, include: { round: true, source: true } });
    if (!pass || pass.revoked_at) throw new ReviewError(401, "This review link is closed.");
    assertLive(pass);
    if (pass.source) assertLive(pass.source);
    const known = await prisma.supervisorSession.findFirst({ where: { profile_id: profile.id, session: { pass_id: pass.id } }, select: { session_id: true } });
    if (invitedEmail(pass.round.structure) !== normalized && !known) {
      throw new ReviewError(403, "This manuscript was sent to a different supervisor.");
    }
    const session = await prisma.reviewSession.create({ data: {
      pass_id: pass.id, round_id: pass.round_id, reviewer_name: profile.name, user_agent: userAgent?.slice(0, 300),
      supervisor_identity: { create: { profile_id: profile.id } },
    } });
    await prisma.reviewPass.update({ where: { id: pass.id }, data: { used_at: pass.used_at || new Date(), used_by_user_agent: userAgent?.slice(0, 300) } });
    return {
      token: signSession(session.id, session.round_id, session.pass_id),
      refreshToken: signRefresh(profile.id, profile.email),
    };
  },

  async dashboard(claims: ReviewClaims) {
    const { session } = await context(claims.sid);
    const profile = await prisma.supervisorProfile.findUnique({
      where: { email: session.reviewer_name },
      include: {
        sessions: {
          include: {
            session: {
              include: {
                pass: {
                  include: {
                    round: {
                      select: {
                        id: true,
                        round_number: true,
                        status: true,
                        title: true,
                        project_id: true,
                        created_at: true,
                        ready_at: true,
                        structure: true,
                        writing_replay: { select: { round_id: true } },
                        analytics: true,
                        _count: { select: { annotations: true } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
    if (!profile) throw new ReviewError(404, "No supervisor profile found for this session.");

    const now = new Date();
    const reviews = profile.sessions.map((s) => {
      const pass = s.session.pass;
      const round = pass.round;
      const expired = Boolean(pass.expires_at && pass.expires_at.getTime() < now.getTime()) && !pass.submitted_at;
      const revoked = Boolean(pass.revoked_at);
      const submitted = Boolean(pass.submitted_at);
      const structure = round.structure && typeof round.structure === "object" && !Array.isArray(round.structure)
        ? round.structure as {
            supervisorName?: string | null;
            supervisorEmail?: string | null;
            reviewBy?: string | null;
            writingReplay?: unknown;
          }
        : {};
      return {
        passId: pass.id,
        roundId: round.id,
        roundNumber: round.round_number,
        title: round.title || "Untitled manuscript",
        status: round.status,
        label: pass.label || null,
        sentTo: structure.supervisorName || pass.label || null,
        sentToEmail: structure.supervisorEmail || null,
        submitted: submitted,
        expired: expired,
        revoked: revoked,
        createdAt: round.created_at,
        reviewBy: structure.reviewBy || null,
        markCount: round._count?.annotations || 0,
        studentName: s.session.reviewer_name,
        hasAuthorshipProof: Boolean(round.writing_replay || structure.writingReplay),
      };
    });

    reviews.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    return {
      supervisor: {
        email: profile.email,
        name: profile.name,
        institution: profile.institution,
      },
      reviews,
      counts: {
        total: reviews.length,
        pending: reviews.filter(r => !r.submitted && !r.expired && !r.revoked).length,
        submitted: reviews.filter(r => r.submitted).length,
        expired: reviews.filter(r => r.expired).length,
        revoked: reviews.filter(r => r.revoked).length,
      },
    };
  },
};
