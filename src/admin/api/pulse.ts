import { companionErrorsLastHour } from "../services/companionTelemetry";
import express, { Router } from "express";
import os from "os";
import { isPlatformAdmin } from "../middleware/platformAdmin";
import { requireCompanion } from "../middleware/companion";
import { prisma } from "../../lib/prisma";

const router: Router = express.Router();

router.use((req, res, next) => req.get("X-Admin-Signature") ? requireCompanion(req, res, next) : isPlatformAdmin(req, res, next));


router.get("/", async (_req, res) => {
  try {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const recentEvents = await prisma.adminEvent.findMany({
      orderBy: { createdAt: "desc" },
      take: 10,
    });
    const activeUsers5m = await prisma.user.count({
      where: { last_seen_at: { gte: new Date(Date.now() - 300000) } },
    });
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const [visitsToday, signupsToday, pendingVerifications, unreadEmails] = await Promise.all([
      prisma.userSession.count({ where: { started_at: { gte: today } } }),
      prisma.user.count({ where: { created_at: { gte: today } } }),
      prisma.academicDocumentReview.count({ where: { status: "PENDING_REVIEW" } }),
      prisma.supportMessage.count({ where: { is_read: false, status: "open" } }),
    ]);
    res.set("Cache-Control", "no-store");
    res.json({
      success: true,
      data: {
        status: "ONLINE",
        timestamp: new Date().toISOString(),
        system: {
          ram_used_mb: Math.round(usedMem / 1024 / 1024),
          ram_total_mb: Math.round(totalMem / 1024 / 1024),
          ram_percent: Number(((usedMem / totalMem) * 100).toFixed(1)),
          cpu_load_1m: Number(os.loadavg()[0].toFixed(2)),
          cpu_cores: Math.max(1, os.cpus().length),
          uptime_seconds: Math.floor(os.uptime()),
          errors_last_hour: companionErrorsLastHour(),
        },
        live_metrics: {
          active_users_5m: activeUsers5m,
          visits_today: visitsToday,
          signups_today: signupsToday,
          pending_verifications: pendingVerifications,
          unread_emails: unreadEmails,
        },
        recent_events: recentEvents.map((e: {
          id: string;
          eventType: string;
          severity: string;
          title: string;
          createdAt: Date;
        }) => ({
          id: e.id,
          type: e.eventType,
          severity: e.severity,
          title: e.title.slice(0, 120),
          created_at: e.createdAt.toISOString(),
        })),
      },
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: "Internal server error" });
  }
});

export default router;
