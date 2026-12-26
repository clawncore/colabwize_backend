import express, { Router } from "express";
import { requireCompanion } from "../middleware/companion";
import { prisma } from "../../lib/prisma";

const router: Router = express.Router();

router.post("/", requireCompanion, async (req, res, next) => {
  const { deviceName, fcmToken } = req.body ?? {};
  if (typeof deviceName !== "string" || !/^[a-zA-Z0-9 -]{1,100}$/.test(deviceName) ||
      typeof fcmToken !== "string" || !/^[a-zA-Z0-9:_-]{1,4096}$/.test(fcmToken)) {
    return res.status(400).json({ success: false, error: "Invalid device name or FCM token" });
  }
  try {
    const id = "00000000-0000-4000-8000-000000000001";
    await prisma.adminDevice.upsert({
      where: { id },
      update: { fcmToken, deviceName, lastActive: new Date() },
      create: { id, deviceName, fcmToken },
    });
    res.json({ success: true, data: { id } });
  } catch (error) {
    next(error);
  }
});

export default router;

