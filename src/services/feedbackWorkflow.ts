import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma as sharedPrisma } from "../lib/prisma";
import logger from "../monitoring/logger";
import { EmailService } from "./emailService";
import { createNotification } from "./notificationService";
import SecretsService from "./secrets-service";

// The shared client is typed `any`; the typed alias catches field-name mistakes at compile time.
const prisma = sharedPrisma as PrismaClient;

/**
 * The feedback loop in one place.
 *
 *   user submits  ->  team is alerted (Discord / email, with a deep link to the admin inbox)
 *   team replies  ->  user gets an in-app + email notification and an unread dot
 *   team changes status -> recorded as an event the user can see, user is notified
 *   user replies on a resolved item -> it re-opens and goes back to the top of the inbox
 *
 * Both the user-facing API and the admin API call these functions, so the rules live once.
 */

export const FEEDBACK_STATUSES = ["open", "in_progress", "resolved", "closed"] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

export const isFeedbackStatus = (value: unknown): value is FeedbackStatus =>
  typeof value === "string" && (FEEDBACK_STATUSES as readonly string[]).includes(value);

const isFinished = (status: string) => status === "resolved" || status === "closed";

export type FeedbackActor = "team" | "user" | "system";

const frontendUrl = () => (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/$/, "");
const adminLink = (feedbackId: string) => `${frontendUrl()}/admin/feedback?item=${feedbackId}`;
const USER_LINK = "/dashboard/settings/feedback";

const excerpt = (text: string, max = 220) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// ─── Team alerts ──────────────────────────────────────────────────────────────

/**
 * Alert the team. Discord is optional and configured on the server only
 * (DISCORD_FEEDBACK_WEBHOOK_URL); email is the fallback so nothing is silently lost.
 */
export async function notifyFeedbackTeam(
  subject: string,
  message: string,
  feedbackId?: string,
): Promise<void> {
  const link = feedbackId ? adminLink(feedbackId) : undefined;
  const webhookUrl = process.env.DISCORD_FEEDBACK_WEBHOOK_URL;

  if (webhookUrl) {
    try {
      const response = await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          embeds: [
            {
              title: subject.slice(0, 256),
              description: excerpt(message, 1800) + (link ? `\n\n[Open in admin inbox](${link})` : ""),
              color: 3447003,
              timestamp: new Date().toISOString(),
              footer: { text: "ColabWize Feedback" },
            },
          ],
        }),
      });
      if (response.ok) return;
      logger.warn("Feedback Discord webhook rejected the request", { status: response.status });
    } catch (error) {
      logger.warn("Feedback Discord webhook failed, falling back to email", { error });
    }
  }

  try {
    const to = await SecretsService.getFeedbackEmail();
    await EmailService.sendNotificationEmail(
      to,
      "Feedback Team",
      subject,
      link ? `${message}\n\nOpen in the admin inbox: ${link}` : message,
      "feedback",
    );
  } catch (error) {
    logger.error("Could not alert the feedback team", { error });
  }
}

// ─── User alerts ──────────────────────────────────────────────────────────────

async function notifyUser(
  userId: string | null,
  feedbackId: string,
  title: string,
  message: string,
): Promise<void> {
  if (!userId) return;
  try {
    await createNotification(userId, "feedback_update", title, message, {
      feedbackId,
      url: USER_LINK,
    });
  } catch (error) {
    // The change itself already succeeded. Never fail it because a notification failed.
    logger.error("Could not notify the feedback author", { error, feedbackId });
  }
}

const STATUS_COPY: Record<FeedbackStatus, (title: string) => { title: string; message: string }> = {
  open: (t) => ({ title: "Your feedback was re-opened", message: `"${t}" is back in our queue.` }),
  in_progress: (t) => ({
    title: "We're working on your feedback",
    message: `The team has started on "${t}". We'll tell you when it's done.`,
  }),
  resolved: (t) => ({
    title: "Your feedback was resolved",
    message: `Thanks for reporting "${t}". We've addressed it.`,
  }),
  closed: (t) => ({
    title: "Your feedback was closed",
    message: `We've closed "${t}". Reply to it any time if you'd like us to look again.`,
  }),
};

// ─── Status changes ───────────────────────────────────────────────────────────

type ChangeStatusInput = {
  feedbackId: string;
  status: FeedbackStatus;
  actor: FeedbackActor;
  actorEmail?: string | null;
  note?: string | null;
  /** Set false when the caller sends its own combined notification (e.g. reply + status). */
  notify?: boolean;
};

export async function changeFeedbackStatus(input: ChangeStatusInput) {
  const { feedbackId, status, actor, actorEmail, note } = input;
  const current = await prisma.userFeedback.findUnique({ where: { id: feedbackId } });
  if (!current) return null;
  if (current.status === status) return current;

  const now = new Date();
  const data: Prisma.UserFeedbackUpdateInput = {
    status,
    resolved_at: isFinished(status) ? now : null,
    // A finished item owes the user nothing; a re-opened one is waiting on the team again.
    awaiting_team: !isFinished(status) && (actor === "user" || current.awaiting_team),
  };
  if (actor === "team") data.last_team_activity_at = now;

  const updated = await prisma.$transaction(async (tx) => {
    const row = await tx.userFeedback.update({ where: { id: feedbackId }, data });
    await tx.feedbackEvent.create({
      data: {
        feedback_id: feedbackId,
        type: "status_change",
        from_status: current.status,
        to_status: status,
        actor,
        actor_email: actorEmail ?? null,
        note: note?.trim() || null,
      },
    });
    return row;
  });

  if (actor === "team" && input.notify !== false) {
    const copy = STATUS_COPY[status](current.title);
    await notifyUser(
      current.user_id,
      feedbackId,
      copy.title,
      note?.trim() ? `${copy.message}\n\n"${excerpt(note.trim())}"` : copy.message,
    );
  }
  return updated;
}

// ─── Replies ──────────────────────────────────────────────────────────────────

type TeamReplyInput = {
  feedbackId: string;
  content: string;
  adminEmail: string;
  status?: FeedbackStatus;
};

/** A reply the user will see. */
export async function addTeamReply(input: TeamReplyInput) {
  const { feedbackId, content, adminEmail, status } = input;
  const feedback = await prisma.userFeedback.findUnique({ where: { id: feedbackId } });
  if (!feedback) return null;

  const now = new Date();
  const comment = await prisma.$transaction(async (tx) => {
    const created = await tx.feedbackComment.create({
      data: {
        feedback_id: feedbackId,
        content,
        is_internal: false,
        author_role: "team",
      },
    });
    await tx.userFeedback.update({
      where: { id: feedbackId },
      data: {
        awaiting_team: false,
        last_team_activity_at: now,
        first_response_at: feedback.first_response_at ?? now,
        assigned_to: feedback.assigned_to ?? adminEmail,
      },
    });
    return created;
  });

  const statusChanged = status && status !== feedback.status;
  if (statusChanged) {
    await changeFeedbackStatus({
      feedbackId,
      status,
      actor: "team",
      actorEmail: adminEmail,
      notify: false,
    });
  }

  await notifyUser(
    feedback.user_id,
    feedbackId,
    "The ColabWize team replied to your feedback",
    `${excerpt(content)}${statusChanged ? `\n\nStatus: ${status.replace("_", " ")}` : ""}`,
  );
  return comment;
}

/** A note only the team can see. Never notifies the user. */
export async function addInternalNote(feedbackId: string, content: string, adminEmail: string) {
  const feedback = await prisma.userFeedback.findUnique({ where: { id: feedbackId } });
  if (!feedback) return null;
  return prisma.feedbackComment.create({
    data: {
      feedback_id: feedbackId,
      content: `${content}\n\n— ${adminEmail}`,
      is_internal: true,
      author_role: "team",
    },
  });
}

/** Called after the author adds a comment. Re-opens finished items and pings the team. */
export async function recordUserReply(feedbackId: string, content: string) {
  const feedback = await prisma.userFeedback.findUnique({ where: { id: feedbackId } });
  if (!feedback) return;

  await prisma.userFeedback.update({
    where: { id: feedbackId },
    data: { awaiting_team: true, last_user_reply_at: new Date() },
  });

  const reopened = isFinished(feedback.status);
  if (reopened) {
    await changeFeedbackStatus({
      feedbackId,
      status: "open",
      actor: "user",
      note: "Re-opened by the author's reply",
    });
  }

  await notifyFeedbackTeam(
    reopened ? "Feedback re-opened by the author" : "New reply on feedback",
    `"${feedback.title}"\n\n${excerpt(content, 600)}`,
    feedbackId,
  );
}

/** The author opened the thread: clears their unread dot. */
export async function markFeedbackSeen(userId: string, feedbackId: string): Promise<boolean> {
  const result = await prisma.userFeedback.updateMany({
    where: { id: feedbackId, user_id: userId },
    data: { user_seen_at: new Date() },
  });
  return result.count > 0;
}

// ─── Admin queries ────────────────────────────────────────────────────────────

export type AdminFeedbackFilters = {
  status?: string;
  type?: string;
  priority?: string;
  /** "awaiting" = the team owes a reply. "mine" = assigned to the requesting admin. */
  view?: "awaiting" | "mine" | "all";
  search?: string;
  page: number;
  pageSize: number;
  adminEmail: string;
};

export async function listFeedbackForAdmin(filters: AdminFeedbackFilters) {
  const where: Prisma.UserFeedbackWhereInput = {};
  if (filters.status) where.status = filters.status;
  if (filters.type) where.type = filters.type;
  if (filters.priority) where.priority = filters.priority;
  if (filters.view === "awaiting") {
    where.awaiting_team = true;
    where.status = { in: ["open", "in_progress"] };
  }
  if (filters.view === "mine") where.assigned_to = filters.adminEmail;
  if (filters.search) {
    where.OR = [
      { title: { contains: filters.search, mode: "insensitive" } },
      { description: { contains: filters.search, mode: "insensitive" } },
      { user: { email: { contains: filters.search, mode: "insensitive" } } },
    ];
  }

  const [items, total] = await Promise.all([
    prisma.userFeedback.findMany({
      where,
      orderBy:
        filters.view === "awaiting"
          ? [{ created_at: "asc" }] // oldest waiting first
          : [{ updated_at: "desc" }],
      skip: (filters.page - 1) * filters.pageSize,
      take: filters.pageSize,
      include: {
        user: { select: { id: true, email: true, full_name: true } },
        _count: { select: { comments: true } },
      },
    }),
    prisma.userFeedback.count({ where }),
  ]);
  return { items, total };
}

export async function getFeedbackSummary(adminEmail: string) {
  const open = { in: ["open", "in_progress"] };
  const [awaiting, mine, openTotal, resolved, responded] = await Promise.all([
    prisma.userFeedback.count({ where: { awaiting_team: true, status: open } }),
    prisma.userFeedback.count({ where: { assigned_to: adminEmail, status: open } }),
    prisma.userFeedback.count({ where: { status: open } }),
    prisma.userFeedback.count({ where: { status: { in: ["resolved", "closed"] } } }),
    prisma.userFeedback.findMany({
      where: { first_response_at: { not: null } },
      select: { created_at: true, first_response_at: true },
      orderBy: { created_at: "desc" },
      take: 200,
    }),
  ]);

  const hours = responded
    .map((r) => ((r.first_response_at as Date).getTime() - r.created_at.getTime()) / 3_600_000)
    .sort((a, b) => a - b);
  const medianFirstResponseHours = hours.length ? hours[Math.floor(hours.length / 2)] : null;

  return { awaiting, mine, open: openTotal, resolved, medianFirstResponseHours };
}

export async function getFeedbackForAdmin(feedbackId: string) {
  const feedback = await prisma.userFeedback.findUnique({
    where: { id: feedbackId },
    include: {
      user: { select: { id: true, email: true, full_name: true } },
      comments: { orderBy: { created_at: "asc" } },
      events: { orderBy: { created_at: "asc" } },
    },
  });
  return feedback;
}

export async function assignFeedback(feedbackId: string, assignee: string | null) {
  return prisma.userFeedback.update({ where: { id: feedbackId }, data: { assigned_to: assignee } });
}

export async function setFeedbackPriority(feedbackId: string, priority: string) {
  return prisma.userFeedback.update({ where: { id: feedbackId }, data: { priority } });
}

export async function getFeedbackEventsForOwner(userId: string, feedbackId: string) {
  const owned = await prisma.userFeedback.findFirst({
    where: { id: feedbackId, user_id: userId },
    select: { id: true },
  });
  if (!owned) return null;
  return prisma.feedbackEvent.findMany({
    where: { feedback_id: feedbackId },
    orderBy: { created_at: "asc" },
    // The actor's email is internal. The author only needs to know it was the team.
    select: { id: true, type: true, from_status: true, to_status: true, actor: true, note: true, created_at: true },
  });
}
