import { Router } from "express";
import { z } from "zod";
import { resendRestoreLink, restoreAccount } from "../../services/accountDeletion";

/** Public endpoints: a signed-out user restores a scheduled deletion from the emailed link. */
const router = Router();

const tokenInput = z.object({ token: z.string().min(20).max(200) });
const emailInput = z.object({ email: z.string().trim().toLowerCase().email().max(254) });

router.post("/", async (req, res, next) => {
  const input = tokenInput.safeParse(req.body);
  if (!input.success) { res.status(400).json({ success: false, error: "This restore link is not valid." }); return; }
  try {
    const restored = await restoreAccount(input.data.token);
    if (!restored) {
      res.status(410).json({ success: false, error: "This restore link has expired or was already used." });
      return;
    }
    res.json({ success: true });
  } catch (error) { next(error); }
});

router.post("/resend", async (req, res, next) => {
  const input = emailInput.safeParse(req.body);
  if (!input.success) { res.status(400).json({ success: false, error: "Enter a valid email address." }); return; }
  try {
    await resendRestoreLink(input.data.email);
    res.json({ success: true });
  } catch (error) { next(error); }
});

export default router;