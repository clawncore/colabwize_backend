import { createHash, randomBytes } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma as sharedPrisma } from "../lib/prisma";
import logger from "../monitoring/logger";
import { sendEmail } from "./email/baseMailer";
import { buildEmailHtml } from "./email/emailLayout";
import { SecretsService } from "./secrets-service";
import { getSupabaseAdminClient } from "../lib/supabase/client";
import { findTombstone, recordDeletedEmail, releaseEmail } from "./deletedEmailRegistry";

// The shared client is typed `any`; the typed alias catches field-name mistakes at compile time.
const prisma = sharedPrisma as PrismaClient;

export type SharedWorkspace = {
  id: string;
  name: string;
  members: Array<{ user_id: string; name: string | null; email: string; role: string }>;
};

type OwnedWorkspace = {
  id: string;
  name: string;
  members: Array<{ user_id: string; role: string; user: { full_name: string | null; email: string } }>;
};

export type DeletionPreflight = {
  /** Workspaces you own that other people still use. They must be handed over before deletion. */
  sharedWorkspaces: SharedWorkspace[];
  /** Workspaces only you use. These are deleted together with the account. */
  soloWorkspaceCount: number;
  projectCount: number;
  /** A paid plan (Plus, Pro, ...) that has not run out yet. */
  paidSubscription: { plan: string; renews: boolean; endsAt: string | null } | null;
  blockers: string[];
};

type SubscriptionState = {
  status: string;
  plan: string;
  cancel_at_period_end: boolean;
  current_period_end: Date | null;
  renews_at: Date | null;
  ends_at: Date | null;
  entitlement_expires_at: Date | null;
};

/** Statuses where the provider will still bill the customer. */
const RENEWING = ["active", "on_trial", "past_due", "paused", "unpaid"];

const formatDate = (date: Date) => date.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

/** A paid plan blocks deletion until the time already paid for has run out. */
function paidPlan(subscription: SubscriptionState | null): DeletionPreflight["paidSubscription"] {
  if (!subscription || subscription.plan.toLowerCase() === "free") return null;
  const renews = RENEWING.includes(subscription.status) && !subscription.cancel_at_period_end;
  const candidates = [
    subscription.ends_at,
    subscription.current_period_end,
    subscription.renews_at,
    subscription.entitlement_expires_at,
  ].filter((date): date is Date => date instanceof Date);
  const endsAt = candidates.length ? new Date(Math.max(...candidates.map((date) => date.getTime()))) : null;
  const stillPaidFor = endsAt ? endsAt > new Date() : RENEWING.includes(subscription.status);
  if (!renews && !stillPaidFor) return null;
  return { plan: subscription.plan, renews, endsAt: endsAt ? endsAt.toISOString() : null };
}

export class DeletionBlockedError extends Error {
  constructor(public readonly blockers: string[]) {
    super(blockers[0] ?? "Account deletion is blocked.");
  }
}

export async function getDeletionPreflight(userId: string): Promise<DeletionPreflight> {
  const [owned, projectCount, subscription]: [OwnedWorkspace[], number, SubscriptionState | null] = await Promise.all([
    prisma.workspace.findMany({
      where: { owner_id: userId },
      select: {
        id: true,
        name: true,
        members: {
          where: { user_id: { not: userId } },
          select: { user_id: true, role: true, user: { select: { full_name: true, email: true } } },
        },
      },
    }),
    prisma.project.count({ where: { user_id: userId } }),
    prisma.subscription.findUnique({
      where: { user_id: userId },
      select: {
        status: true,
        plan: true,
        cancel_at_period_end: true,
        current_period_end: true,
        renews_at: true,
        ends_at: true,
        entitlement_expires_at: true,
      },
    }),
  ]);

  const sharedWorkspaces: SharedWorkspace[] = owned
    .filter((workspace) => workspace.members.length > 0)
    .map((workspace) => ({
      id: workspace.id,
      name: workspace.name,
      members: workspace.members.map((member) => ({
        user_id: member.user_id,
        name: member.user.full_name,
        email: member.user.email,
        role: member.role,
      })),
    }));

  const paidSubscription = paidPlan(subscription);

  const blockers: string[] = [];
  if (sharedWorkspaces.length > 0) {
    blockers.push("Transfer ownership of the workspaces other people still use.");
  }
  if (paidSubscription) {
    const until = paidSubscription.endsAt ? ` on ${formatDate(new Date(paidSubscription.endsAt))}` : "";
    blockers.push(
      paidSubscription.renews
        ? `Cancel your ${paidSubscription.plan} plan in Billing. You can delete your account once it ends${until}.`
        : `Your ${paidSubscription.plan} plan is paid up until${until || " the end of the period"}. You can delete your account after that date.`
    );
  }

  return {
    sharedWorkspaces,
    soloWorkspaceCount: owned.length - sharedWorkspaces.length,
    projectCount,
    paidSubscription,
    blockers,
  };
}

/** Hands a workspace to one of its existing members. The previous owner stays on as an admin. */
export async function transferWorkspace(ownerId: string, workspaceId: string, newOwnerId: string) {
  if (ownerId === newOwnerId) throw new Error("Choose someone other than yourself.");
  await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    const workspace = await tx.workspace.findFirst({ where: { id: workspaceId, owner_id: ownerId }, select: { id: true } });
    if (!workspace) throw new Error("You do not own this workspace.");
    const member = await tx.workspaceMember.findUnique({
      where: { workspace_id_user_id: { workspace_id: workspaceId, user_id: newOwnerId } },
      select: { id: true },
    });
    if (!member) throw new Error("The new owner must already be a member of the workspace.");

    await tx.workspaceMember.update({ where: { id: member.id }, data: { role: "admin" } });
    await tx.workspaceMember.upsert({
      where: { workspace_id_user_id: { workspace_id: workspaceId, user_id: ownerId } },
      update: { role: "admin" },
      create: { workspace_id: workspaceId, user_id: ownerId, role: "admin" },
    });
    await tx.workspace.update({ where: { id: workspaceId }, data: { owner_id: newOwnerId } });
  });
}

export const DELETION_GRACE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const SCHEDULED_LOCK_REASON = "SCHEDULED_DELETION";

/** Stands in for removed people on records other users still rely on (chat, versions, authorship). */
export const DELETED_USER_ID = "00000000-0000-0000-0000-00000000dead";

const digestToken = (token: string) => createHash("sha256").update(token).digest("hex");

async function ensureDeletedUser() {
  await prisma.user.upsert({
    where: { id: DELETED_USER_ID },
    update: {},
    create: {
      id: DELETED_USER_ID,
      email: "deleted-user@colabwize.invalid",
      full_name: "Deleted user",
      email_verified: true,
      survey_completed: true,
      onboarding_completed: true,
    },
  });
}

async function setAuthBan(userId: string, banned: boolean) {
  const admin = await getSupabaseAdminClient();
  if (!admin) return;
  const { error } = await admin.auth.admin.updateUserById(userId, { ban_duration: banned ? "876000h" : "none" });
  if (error) logger.error("Could not update auth ban", { userId, banned, error: error.message });
}

async function sendScheduledEmail(to: string, name: string, restoreUrl: string, purgeOn: Date) {
  const date = formatDate(purgeOn);
  const html = buildEmailHtml({
    title: "Your account is scheduled for deletion",
    content: `
      <p>Hello ${name || "there"},</p>
      <p>We have signed you out everywhere and will permanently delete your ColabWize account on <strong>${date}</strong>.</p>
      <p>Changed your mind? Restore the account with the button below before that date. After it, your papers and certificates cannot be recovered and this email address cannot be used on ColabWize again.</p>
      <p style="font-size: 14px;">If you did not ask for this, restore the account now and change your password.</p>
    `,
    ctaText: "Restore my account",
    ctaUrl: restoreUrl,
    recipientEmail: to,
  });
  await sendEmail({
    from: "SECURITY",
    to,
    subject: "Your ColabWize account will be deleted on " + date,
    html,
    text: `Hello ${name || "there"},\n\nYour ColabWize account will be permanently deleted on ${date}.\nTo keep it, restore it here: ${restoreUrl}\n\nColabWize Security`,
  });
}

async function issueRestoreLink(userId: string): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await prisma.user.update({ where: { id: userId }, data: { deletion_restore_digest: digestToken(token) } });
  const frontendUrl = await SecretsService.getFrontendUrl();
  return `${frontendUrl}/account/restore?token=${encodeURIComponent(token)}`;
}

/**
 * Step one of deletion: lock the account, sign it out everywhere and email a restore link.
 * The data is only removed by the purge job once the grace period ends.
 */
export async function scheduleAccountDeletion(
  userId: string,
  accessToken?: string,
  options: { force?: boolean; initiatedBy?: string } = {}
) {
  if (userId === DELETED_USER_ID) throw new Error("This account cannot be deleted.");
  if (!options.force) {
    const preflight = await getDeletionPreflight(userId);
    if (preflight.blockers.length > 0) throw new DeletionBlockedError(preflight.blockers);
  }

  const now = new Date();
  const purgeOn = new Date(now.getTime() + DELETION_GRACE_DAYS * DAY_MS);
  const user = await prisma.user.update({
    where: { id: userId },
    data: { deletion_requested_at: now, deletion_scheduled_for: purgeOn },
    select: { email: true, full_name: true },
  });
  // A stronger lock (e.g. an admin ban) is kept as it is; restoring must not lift it.
  const existing = await prisma.accountLock.findUnique({ where: { userId }, select: { reason: true, unlockedAt: true } });
  if (!existing || existing.unlockedAt || existing.reason === SCHEDULED_LOCK_REASON) {
    const lockedBy = options.initiatedBy ?? "self";
    await prisma.accountLock.upsert({
      where: { userId },
      update: { reason: SCHEDULED_LOCK_REASON, lockedAt: now, unlockedAt: null, lockedBy },
      create: { userId, reason: SCHEDULED_LOCK_REASON, lockedBy },
    });
  }
  forgetLock(userId);
  await signOutEverywhere(userId, accessToken);

  const restoreUrl = await issueRestoreLink(userId);
  await sendScheduledEmail(user.email, user.full_name || "", restoreUrl, purgeOn).catch((error: Error) =>
    logger.error("Could not send deletion email", { userId, error: error.message })
  );
  return { purgeOn };
}

/** Cancels a scheduled deletion using the emailed token. */
export async function restoreAccount(token: string): Promise<boolean> {
  const user = await prisma.user.findUnique({
    where: { deletion_restore_digest: digestToken(token) },
    select: { id: true, deletion_scheduled_for: true },
  });
  if (!user?.deletion_scheduled_for || user.deletion_scheduled_for <= new Date()) return false;
  await cancelScheduledDeletion(user.id);
  return true;
}

/** Clears a scheduled deletion and lifts the lock and sign-in ban it added. Also used by admins. */
export async function cancelScheduledDeletion(userId: string) {
  await prisma.user.update({
    where: { id: userId },
    data: { deletion_requested_at: null, deletion_scheduled_for: null, deletion_restore_digest: null },
  });
  await prisma.accountLock.updateMany({
    where: { userId, reason: SCHEDULED_LOCK_REASON, unlockedAt: null },
    data: { unlockedAt: new Date() },
  });
  forgetLock(userId);
  if (!(await isAccountLocked(userId))) await setAuthBan(userId, false);
}

async function signOutEverywhere(userId: string, accessToken?: string) {
  const admin = await getSupabaseAdminClient();
  if (admin && accessToken) {
    const { error } = await admin.auth.admin.signOut(accessToken, "global");
    if (error) logger.warn("Could not revoke sessions", { userId, error: error.message });
  }
  // Banning also invalidates refresh tokens, which ends sessions we hold no token for.
  await setAuthBan(userId, true);
}

export const BANNED_LOCK_REASON = "BANNED";

/** Suspends a person: locks the account, ends sessions and blocks the email from new sign-ups. */
export async function banAccount(userId: string, adminEmail: string, note?: string) {
  if (userId === DELETED_USER_ID) throw new Error("This account cannot be banned.");
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user) throw new Error("User not found");
  await recordDeletedEmail(prisma, user.email, { reason: "banned", note, blockedBy: adminEmail });
  await prisma.accountLock.upsert({
    where: { userId },
    update: { reason: BANNED_LOCK_REASON, lockedAt: new Date(), unlockedAt: null, lockedBy: adminEmail },
    create: { userId, reason: BANNED_LOCK_REASON, lockedBy: adminEmail },
  });
  forgetLock(userId);
  await signOutEverywhere(userId);
}

/** Lifts a ban. If a self-requested deletion is still pending, the account stays locked for it. */
export async function unbanAccount(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, deletion_scheduled_for: true },
  });
  if (!user) throw new Error("User not found");
  await releaseEmail(user.email);
  if (user.deletion_scheduled_for) {
    await prisma.accountLock.updateMany({
      where: { userId, reason: BANNED_LOCK_REASON },
      data: { reason: SCHEDULED_LOCK_REASON },
    });
  } else {
    await prisma.accountLock.updateMany({ where: { userId, unlockedAt: null }, data: { unlockedAt: new Date() } });
  }
  forgetLock(userId);
  if (!(await isAccountLocked(userId))) await setAuthBan(userId, false);
}

/** Sends a fresh restore link. Silent when the email is unknown, so it cannot be used to probe accounts. */
export async function resendRestoreLink(email: string) {
  const user = await prisma.user.findUnique({
    where: { email: email.trim().toLowerCase() },
    select: { id: true, email: true, full_name: true, deletion_scheduled_for: true },
  });
  if (!user?.deletion_scheduled_for || user.deletion_scheduled_for <= new Date()) return;
  const restoreUrl = await issueRestoreLink(user.id);
  await sendScheduledEmail(user.email, user.full_name || "", restoreUrl, user.deletion_scheduled_for);
}

/** Moves records other people depend on to the "Deleted user" placeholder instead of erasing them. */
async function handOverSharedRecords(userId: string) {
  const othersProject = { project: { user_id: { not: userId } } };
  const reassign = async (label: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      logger.warn("Could not keep shared records for deleted user", { userId, label, error: (error as Error).message });
    }
  };

  await reassign("authorship contributions", async () => {
    const mine = await prisma.authorshipContribution.findMany({
      where: { user_id: userId, ...othersProject },
      select: { id: true, project_id: true, block_id: true },
    });
    if (mine.length === 0) return;
    const taken = await prisma.authorshipContribution.findMany({
      where: { user_id: DELETED_USER_ID, project_id: { in: [...new Set(mine.map((row) => row.project_id))] } },
      select: { project_id: true, block_id: true },
    });
    const takenKeys = new Set(taken.map((row) => `${row.project_id}:${row.block_id}`));
    const clashes = mine.filter((row) => takenKeys.has(`${row.project_id}:${row.block_id}`)).map((row) => row.id);
    if (clashes.length) await prisma.authorshipContribution.deleteMany({ where: { id: { in: clashes } } });
    await prisma.authorshipContribution.updateMany({
      where: { user_id: userId, ...othersProject },
      data: { user_id: DELETED_USER_ID },
    });
  });
  await reassign("authorship activity", () =>
    prisma.authorshipActivity.updateMany({ where: { user_id: userId, ...othersProject }, data: { user_id: DELETED_USER_ID } })
  );
  await reassign("authorship evidence", () =>
    prisma.authorshipEvidence.updateMany({ where: { user_id: userId, ...othersProject }, data: { user_id: DELETED_USER_ID } })
  );
  await reassign("evidence batches", () =>
    prisma.authorshipEvidenceBatch.updateMany({ where: { user_id: userId, ...othersProject }, data: { user_id: DELETED_USER_ID } })
  );
  await reassign("collaboration sessions", () =>
    prisma.authorshipCollaborationSession.updateMany({ where: { user_id: userId, ...othersProject }, data: { user_id: DELETED_USER_ID } })
  );
}

/** Before purging, give each shared workspace to its longest-standing admin (or member). */
async function autoTransferSharedWorkspaces(userId: string) {
  const preflight = await getDeletionPreflight(userId);
  for (const workspace of preflight.sharedWorkspaces) {
    const members = await prisma.workspaceMember.findMany({
      where: { workspace_id: workspace.id, user_id: { notIn: [userId, DELETED_USER_ID] } },
      orderBy: { joined_at: "asc" },
      select: { user_id: true, role: true },
    });
    const heir = members.find((member) => member.role === "admin") ?? members[0];
    if (heir) await transferWorkspace(userId, workspace.id, heir.user_id);
  }
}

/** Permanently removes the account. Leaves a hashed-email tombstone with billing references for refunds. */
export async function purgeAccount(userId: string) {
  if (userId === DELETED_USER_ID) return;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { email: true, subscription: { select: { lemonsqueezy_customer_id: true } } },
  });
  if (!user) return;

  await ensureDeletedUser();
  await autoTransferSharedWorkspaces(userId);
  await handOverSharedRecords(userId);

  const payments = await prisma.paymentHistory.findMany({
    where: { user_id: userId },
    select: { lemonsqueezy_order_id: true, amount: true, currency: true, status: true, created_at: true },
    orderBy: { created_at: "asc" },
  });
  const ownProjects = { project: { user_id: userId } };

  await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
    await recordDeletedEmail(tx, user.email, {
      reason: (await findTombstone(user.email))?.reason === "banned" ? "banned" : "deleted",
      hadPaidPlan: payments.length > 0,
      billingCustomerId: user.subscription?.lemonsqueezy_customer_id ?? null,
      payments: payments.map((payment) => ({ ...payment, created_at: payment.created_at.toISOString() })),
    });

    // Records whose foreign keys would otherwise block the delete.
    await tx.workspaceInvitation.deleteMany({ where: { invited_by: userId } });
    await tx.pdfDocument.deleteMany({ where: { user_id: userId } });
    await tx.collaboratorPresence.deleteMany({ where: { OR: [{ user_id: userId }, ownProjects] } });
    await tx.documentShareSettings.deleteMany({ where: ownProjects });
    await tx.versionSchedule.deleteMany({ where: ownProjects });
    await tx.documentVersion.deleteMany({ where: ownProjects });

    // Shared history stays readable, credited to "Deleted user".
    const toPlaceholder = { data: { user_id: DELETED_USER_ID } };
    await tx.documentVersion.updateMany({ where: { user_id: userId }, ...toPlaceholder });
    await tx.teamChatMessage.updateMany({ where: { user_id: userId }, ...toPlaceholder });
    await tx.taskTimeEntry.updateMany({ where: { user_id: userId }, ...toPlaceholder });
    await tx.taskTracking.updateMany({ where: { user_id: userId }, ...toPlaceholder });
    await tx.workspaceTask.updateMany({ where: { creator_id: userId }, data: { creator_id: DELETED_USER_ID } });
    await tx.assignment.updateMany({ where: { instructorId: userId }, data: { instructorId: DELETED_USER_ID } });

    await tx.workspace.deleteMany({ where: { owner_id: userId } });
    await tx.accountLock.deleteMany({ where: { userId } });
    await tx.user.delete({ where: { id: userId } });
  });
  forgetLock(userId);

  const admin = await getSupabaseAdminClient();
  if (admin) {
    const { error } = await admin.auth.admin.deleteUser(userId);
    if (error && error.status !== 404) logger.error("Error deleting user from Supabase Auth", { userId, error: error.message });
  }
}

/** Purges every account whose grace period has ended. Returns how many were removed. */
export async function purgeDueAccounts(): Promise<number> {
  const due = await prisma.user.findMany({
    where: { deletion_scheduled_for: { lte: new Date() } },
    select: { id: true },
    take: 50,
  });
  let purged = 0;
  for (const { id } of due) {
    try {
      await purgeAccount(id);
      purged += 1;
    } catch (error) {
      logger.error("Account purge failed", { userId: id, error: (error as Error).message });
    }
  }
  return purged;
}

// Active locks (admin locks and scheduled deletions), cached briefly so auth stays fast.
const lockCache = new Map<string, { locked: boolean; expires: number }>();
const LOCK_TTL_MS = 60_000;

export function forgetLock(userId: string) {
  lockCache.delete(userId);
}

export async function isAccountLocked(userId: string): Promise<boolean> {
  const cached = lockCache.get(userId);
  if (cached && cached.expires > Date.now()) return cached.locked;
  const lock = await prisma.accountLock.findFirst({ where: { userId, unlockedAt: null }, select: { id: true } });
  lockCache.set(userId, { locked: Boolean(lock), expires: Date.now() + LOCK_TTL_MS });
  return Boolean(lock);
}