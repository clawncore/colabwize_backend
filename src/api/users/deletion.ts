import { Router, type Request } from "express";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { OTPService } from "../../services/otpService";
import {
  DeletionBlockedError,
  DELETION_GRACE_DAYS,
  getDeletionPreflight,
  scheduleAccountDeletion,
  transferWorkspace,
} from "../../services/accountDeletion";

const router = Router();

const userIdOf = (req: Request) => (req as Request & { user?: { id?: string } }).user?.id;

const transferInput = z.object({ workspace_id: z.string().uuid(), new_owner_id: z.string().uuid() });
const confirmInput = z.object({ otp: z.string().regex(/^\d{6}$/), confirm: z.literal("DELETE") });

router.use((_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

router.get("/preflight", async (req, res, next) => {
  const id = userIdOf(req);
  if (!id) { res.status(401).json({ success: false, error: "Authentication required" }); return; }
  try {
    res.json({ success: true, data: await getDeletionPreflight(id) });
  } catch (error) { next(error); }
});

router.post("/transfer-workspace", async (req, res, next) => {
  const id = userIdOf(req);
  if (!id) { res.status(401).json({ success: false, error: "Authentication required" }); return; }
  const input = transferInput.safeParse(req.body);
  if (!input.success) { res.status(400).json({ success: false, error: "Choose a workspace and a new owner." }); return; }
  try {
    await transferWorkspace(id, input.data.workspace_id, input.data.new_owner_id);
    res.json({ success: true, data: await getDeletionPreflight(id) });
  } catch (error) {
    if (error instanceof Error && /own|member|yourself/i.test(error.message)) {
      res.status(400).json({ success: false, error: error.message });
      return;
    }
    next(error);
  }
});

router.post("/request-code", async (req, res, next) => {
  const id = userIdOf(req);
  if (!id) { res.status(401).json({ success: false, error: "Authentication required" }); return; }
  try {
    const user = await prisma.user.findUnique({ where: { id }, select: { email: true, full_name: true } });
    if (!user) { res.status(404).json({ success: false, error: "User not found" }); return; }
    const sent = await OTPService.sendOTP(id, user.email, "", "email", user.full_name || "", true);
    if (!sent) { res.status(500).json({ success: false, error: "Could not send the code. Please try again." }); return; }
    res.json({ success: true });
  } catch (error) { next(error); }
});

router.post("/confirm", async (req, res, next) => {
  const id = userIdOf(req);
  if (!id) { res.status(401).json({ success: false, error: "Authentication required" }); return; }
  const input = confirmInput.safeParse(req.body);
  if (!input.success) { res.status(400).json({ success: false, error: "Enter the 6-digit code and type DELETE to confirm." }); return; }
  try {
    const verified = await OTPService.verifyOTP(id, input.data.otp);
    if (!verified) { res.status(400).json({ success: false, error: "That code is invalid or has expired." }); return; }
    const header = req.headers.authorization;
    const accessToken = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    const { purgeOn } = await scheduleAccountDeletion(id, accessToken);
    res.json({ success: true, data: { purge_on: purgeOn, grace_days: DELETION_GRACE_DAYS } });
  } catch (error) {
    if (error instanceof DeletionBlockedError) {
      res.status(409).json({ success: false, error: error.message, blockers: error.blockers });
      return;
    }
    next(error);
  }
});

export default router;