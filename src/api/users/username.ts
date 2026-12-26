import { Router, type Request } from "express";
import { z } from "zod";
import { prisma } from "../../lib/prisma";

export const USERNAME_COOLDOWN_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const RESERVED = new Set(["admin", "administrator", "support", "colabwize", "root", "system", "help", "staff", "moderator"]);

const usernameInput = z.object({
  username: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9._-]{2,29}$/, "Use 3-30 letters, numbers, dots, dashes or underscores, starting with a letter or number."),
});

/** Earliest date the username may change again, or null when a change is allowed now. */
export function nextUsernameChange(changedAt: Date | null): Date | null {
  if (!changedAt) return null;
  const next = new Date(changedAt.getTime() + USERNAME_COOLDOWN_DAYS * DAY_MS);
  return next > new Date() ? next : null;
}

const router = Router();

router.put("/", async (req: Request, res, next) => {
  const id = (req as Request & { user?: { id?: string } }).user?.id;
  if (!id) { res.status(401).json({ success: false, error: "Authentication required" }); return; }
  const input = usernameInput.safeParse(req.body);
  if (!input.success) {
    res.status(400).json({ success: false, error: input.error.issues[0]?.message ?? "Invalid username." });
    return;
  }
  const { username } = input.data;
  if (RESERVED.has(username)) { res.status(400).json({ success: false, error: "That username is not available." }); return; }

  try {
    const current = await prisma.user.findUnique({
      where: { id },
      select: { username: true, username_changed_at: true },
    });
    if (!current) { res.status(404).json({ success: false, error: "User not found" }); return; }
    if (current.username === username) { res.json({ success: true, data: { username, username_next_change_at: nextUsernameChange(current.username_changed_at) } }); return; }

    const wait = nextUsernameChange(current.username_changed_at);
    if (wait) {
      res.status(429).json({
        success: false,
        error: `You can change your username again on ${wait.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}.`,
        data: { username_next_change_at: wait },
      });
      return;
    }

    const taken = await prisma.user.findFirst({ where: { username, NOT: { id } }, select: { id: true } });
    if (taken) { res.status(409).json({ success: false, error: "That username is already taken." }); return; }

    const changedAt = new Date();
    try {
      await prisma.user.update({ where: { id }, data: { username, username_changed_at: changedAt } });
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") {
        res.status(409).json({ success: false, error: "That username is already taken." });
        return;
      }
      throw error;
    }
    res.json({ success: true, data: { username, username_next_change_at: nextUsernameChange(changedAt) } });
  } catch (error) { next(error); }
});

export default router;