import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";

export const DELETED_EMAIL_MESSAGE =
  "This email belonged to a ColabWize account that was deleted and cannot be used again. Contact support if you think this is a mistake.";

export type TombstoneReason = "deleted" | "banned";

const DOT_INSENSITIVE = new Set(["gmail.com", "googlemail.com"]);

/** Collapses aliases of the same mailbox: case, "+tags", and Gmail dots. */
export function normalizeEmail(email: string): string {
  const [rawLocal = "", rawDomain = ""] = email.trim().toLowerCase().split("@");
  const domain = rawDomain === "googlemail.com" ? "gmail.com" : rawDomain;
  let local = rawLocal.split("+")[0];
  if (DOT_INSENSITIVE.has(domain)) local = local.replace(/\./g, "");
  return `${local}@${domain}`;
}

/** Only a one-way hash is kept, never the address itself. */
export function deletedEmailHash(email: string): string {
  return createHash("sha256").update(`colabwize:deleted-email:${normalizeEmail(email)}`).digest("hex");
}

export async function isEmailDeleted(email: string | null | undefined): Promise<boolean> {
  if (!email) return false;
  const hit = await prisma.deletedAccount.findUnique({
    where: { email_hash: deletedEmailHash(email) },
    select: { id: true },
  });
  return Boolean(hit);
}

export function findTombstone(email: string) {
  return prisma.deletedAccount.findUnique({
    where: { email_hash: deletedEmailHash(email) },
    select: {
      reason: true,
      had_paid_plan: true,
      billing_customer_id: true,
      payments: true,
      note: true,
      blocked_by: true,
      deleted_at: true,
    },
  });
}

export function recordDeletedEmail(
  client: Prisma.TransactionClient | typeof prisma,
  email: string,
  details: {
    reason?: TombstoneReason;
    hadPaidPlan?: boolean;
    billingCustomerId?: string | null;
    payments?: Prisma.InputJsonValue;
    note?: string;
    blockedBy?: string;
  } = {}
) {
  const email_hash = deletedEmailHash(email);
  const data = {
    reason: details.reason ?? "deleted",
    had_paid_plan: details.hadPaidPlan ?? false,
    billing_customer_id: details.billingCustomerId ?? null,
    payments: details.payments,
    note: details.note ?? null,
    blocked_by: details.blockedBy ?? null,
  };
  return client.deletedAccount.upsert({
    where: { email_hash },
    update: { ...data, deleted_at: new Date() },
    create: { email_hash, ...data },
  });
}

/** Lets an email sign up again, e.g. after support has confirmed the person's identity. */
export async function releaseEmail(email: string): Promise<boolean> {
  const { count } = await prisma.deletedAccount.deleteMany({ where: { email_hash: deletedEmailHash(email) } });
  return count > 0;
}