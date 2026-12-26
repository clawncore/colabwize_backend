import { prisma } from "../lib/prisma";
import { SubscriptionService } from "./subscriptionService";

export type PdfChatPlan = "free" | "plus" | "premium";

export interface PdfChatLimits {
  plan: PdfChatPlan;
  /** Papers an account can keep in total. */
  maxDocuments: number;
  /** Papers that can be added to one project. */
  maxPerProject: number;
  maxFileMB: number;
}

/**
 * The one place that decides how many papers each plan can keep.
 * Plus and Premium totals (10 / 30) match the pricing page.
 */
const LIMITS: Record<PdfChatPlan, Omit<PdfChatLimits, "plan">> = {
  free: { maxDocuments: 5, maxPerProject: 3, maxFileMB: 25 },
  plus: { maxDocuments: 10, maxPerProject: 5, maxFileMB: 50 },
  premium: { maxDocuments: 30, maxPerProject: 10, maxFileMB: 100 },
};

/**
 * PDF Chat is Premium-only for now (every answer costs model tokens). Set PDF_CHAT_OPEN_TO_FREE=true
 * to open it to every plan again. The chat and upload endpoints enforce this, not just the UI.
 */
export function pdfChatOpenToFree(): boolean {
  return process.env.PDF_CHAT_OPEN_TO_FREE === "true";
}

export function limitsForPlan(rawPlan: string | null | undefined): PdfChatLimits {
  const normalized = SubscriptionService.normalizePlanId(rawPlan ?? "free");
  const plan: PdfChatPlan =
    normalized === "plus" || normalized === "premium" ? normalized : "free";
  return { plan, ...LIMITS[plan] };
}

export async function pdfChatLimitsForUser(userId: string): Promise<PdfChatLimits> {
  const subscription = await prisma.subscription.findUnique({
    where: { user_id: userId },
    select: { plan: true },
  });
  return limitsForPlan(subscription?.plan);
}

export type PdfChatFeature = "pdf" | "project";

export const PDF_CHAT_LOCKED_MESSAGE: Record<PdfChatFeature, string> = {
  pdf: "Chatting with PDFs is available on the Premium plan. Upgrade to unlock it.",
  project: "Chatting across a whole project is available on the Premium plan. Upgrade to unlock it.",
};

/** Server-side gate for the paid chat endpoints; the UI lock alone can be bypassed. */
export async function canUsePdfChat(userId: string, feature: PdfChatFeature): Promise<boolean> {
  if (pdfChatOpenToFree()) return true;
  const { plan } = await pdfChatLimitsForUser(userId);
  void feature; // Both features are Premium-only for now.
  return plan === "premium";
}
