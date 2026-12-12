import cron from "node-cron";
import { prisma } from "../lib/prisma";
import { sendEmail } from "../services/email/baseMailer";
import { SecretsService } from "../services/secrets-service";
import logger from "../monitoring/logger";

/**
 * Daily cron job that sends reminder emails to supervisors whose review
 * invitations are expiring soon or have recently expired without being opened.
 *
 * Runs daily at 09:00 UTC via node-cron.
 */
async function sendReviewReminders() {
  logger.info("Starting review reminder check");

  try {
    const now = new Date();
    // Reminder window: invitations expiring within the next 48 hours
    const windowEnd = new Date(now.getTime() + 48 * 60 * 60 * 1000);
    // Already expired within the last 7 days (escalation)
    const escalationStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    const frontend = (await SecretsService.getFrontendUrl()).replace(/\/+$/, "");

    // ── Phase 1: Upcoming expiry reminders ──────────────────────────────
    const expiringPasses = await prisma.reviewPass.findMany({
      where: {
        revoked_at: null,
        used_at: null,
        expires_at: { gte: now, lt: windowEnd },
        reminder_sent: { not: true },
      },
      include: {
        round: {
          select: {
            id: true,
            title: true,
            round_number: true,
            created_by: true,
          },
        },
      },
    });

    logger.info(`Found ${expiringPasses.length} expiring review passes to remind`);

    for (const pass of expiringPasses) {
      try {
        const creator = await prisma.user.findUnique({
          where: { id: pass.round.created_by },
          select: { email: true, full_name: true },
        });
        if (!creator?.email) continue;

        const reviewUrl = `${frontend}/review/${pass.id}`;
        await sendEmail({
          from: "REVIEW_REMINDER",
          to: creator.email,
          subject: `Reminder: Review round ${pass.round.round_number} for "${pass.round.title}" expires soon`,
          text: `Hi ${creator.full_name || "there"},\n\nYour review invitation for "${pass.round.title}" (round ${pass.round.round_number}) is expiring soon.\n\nReview link: ${reviewUrl}\n\nPlease remind your reviewer to open the document before it expires on ${pass.expires_at?.toDateString() || "unknown date"}.`,
          html: `
            <p>Hi <strong>${creator.full_name || "there"}</strong>,</p>
            <p>Your review invitation for "<strong>${pass.round.title}</strong>" (round ${pass.round.round_number}) is expiring soon.</p>
            <p><strong>Review link:</strong> <a href="${reviewUrl}">${reviewUrl}</a></p>
            <p>Please remind your reviewer to open the document before it expires on <strong>${pass.expires_at?.toDateString() || "unknown date"}</strong>.</p>
          `,
        });

        await prisma.reviewPass.update({
          where: { id: pass.id },
          data: { reminder_sent: true },
        });
      } catch (err) {
        logger.warn("Failed to send review reminder", {
          passId: pass.id,
          roundId: pass.round_id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // ── Phase 2: Recently expired escalation ────────────────────────────
    const expiredPasses = await prisma.reviewPass.findMany({
      where: {
        revoked_at: null,
        used_at: null,
        expires_at: { lt: now, gte: escalationStart },
        reminder_sent: { not: true },
      },
      include: {
        round: {
          select: {
            id: true,
            title: true,
            round_number: true,
            created_by: true,
          },
        },
      },
    });

    logger.info(`Found ${expiredPasses.length} expired review passes to escalate`);

    for (const pass of expiredPasses) {
      try {
        const creator = await prisma.user.findUnique({
          where: { id: pass.round.created_by },
          select: { email: true, full_name: true },
        });
        if (!creator?.email) continue;

        const editUrl = `${frontend}/dashboard/editor/${encodeURIComponent(pass.round.project_id ?? "")}`;
        await sendEmail({
          from: "REVIEW_ESCALATION",
          to: creator.email,
          subject: `Escalation: Review round ${pass.round.round_number} for "${pass.round.title}" has expired`,
          text: `Hi ${creator.full_name || "there"},\n\nYour review invitation for "${pass.round.title}" (round ${pass.round.round_number}) has expired without being opened.\n\nYou can create a new review invitation from the editor at: ${editUrl}`,
          html: `
            <p>Hi <strong>${creator.full_name || "there"}</strong>,</p>
            <p>Your review invitation for "<strong>${pass.round.title}</strong>" (round ${pass.round.round_number}) has expired without being opened.</p>
            <p>Please create a new review invitation from the editor to resume the review process:</p>
            <p><strong>Editor:</strong> <a href="${editUrl}">${editUrl}</a></p>
          `,
        });

        await prisma.reviewPass.update({
          where: { id: pass.id },
          data: { reminder_sent: true },
        });
      } catch (err) {
        logger.warn("Failed to send review escalation", {
          passId: pass.id,
          roundId: pass.round_id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    logger.info("Completed review reminder check");
  } catch (error) {
    logger.error("Error in review reminder task", { error: error instanceof Error ? error.message : String(error) });
  }
}

export function scheduleReviewReminderTask() {
  // Run daily at 09:00 UTC
  cron.schedule("0 9 * * *", async () => {
    await sendReviewReminders();
  });

  logger.info("Scheduled review reminder task: daily at 09:00 UTC");
}
