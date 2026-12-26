import express, { Router } from "express";
import { requireCompanion } from "../middleware/companion";
import { prisma } from "../../lib/prisma";

const router: Router = express.Router();
router.use(requireCompanion);

router.get("/", async (_req, res, next) => {
  try {
    const data = await prisma.adminLoginChallenge.findMany({
      where: { status: "PENDING", expiresAt: { gt: new Date() } },
      select: { id: true, createdAt: true, expiresAt: true, ipAddress: true, userAgent: true, locationHint: true },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
    res.json({ success: true, data });
  } catch (error) {
    next(error);
  }
});

router.post("/:id/respond", async (req, res, next) => {
  const { approved } = req.body ?? {};
  if (typeof approved !== "boolean" || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(req.params.id)) {
    return res.status(400).json({ success: false, error: "Invalid challenge response" });
  }
  try {
    const { count } = await prisma.adminLoginChallenge.updateMany({
      where: { id: req.params.id, status: "PENDING", expiresAt: { gt: new Date() } },
      data: { status: approved ? "APPROVED" : "DENIED" },
    });
    if (!count) return res.status(409).json({ success: false, error: "Challenge closed or expired" });
    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

export default router;

