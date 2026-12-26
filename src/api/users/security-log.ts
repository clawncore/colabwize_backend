import { Router } from "express";
import { SecurityLogService, SecurityLogFilters } from "../../services/securityLogService";
import { SubscriptionService } from "../../services/subscriptionService";

/** How far back the event log reaches. Older records are available from support. */
const FREE_RETENTION_DAYS = 7;
const PREMIUM_RETENTION_DAYS = 30;

async function retentionFor(userId: string) {
  const premium = await SubscriptionService.checkFeatureAccess(userId, "advanced_analytics");
  const days = premium ? PREMIUM_RETENTION_DAYS : FREE_RETENTION_DAYS;
  return { premium, days, since: new Date(Date.now() - days * 24 * 60 * 60 * 1000) };
}

const router: Router = Router();

router.get("/logs", async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const filters: SecurityLogFilters = {
      event_type: req.query.event_type as string | undefined,
      status: req.query.status as string | undefined,
      from_date: req.query.from_date ? new Date(req.query.from_date as string) : undefined,
      to_date: req.query.to_date ? new Date(req.query.to_date as string) : undefined,
      limit: parseInt(req.query.limit as string) || 50,
      offset: parseInt(req.query.offset as string) || 0,
    };

    const retention = await retentionFor(userId);
    filters.since = retention.since;

    const result = await SecurityLogService.getSecurityLogs(userId, filters);

    return res.json({
      success: true,
      logs: result.logs,
      total: result.total,
      retention_days: retention.days,
      premium: retention.premium,
    });
  } catch (error: any) {
    console.error("Error fetching security logs:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/stats", async (req, res) => {
  try {
    const userId = (req as any).user?.id;
    if (!userId) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const retention = await retentionFor(userId);
    const stats = await SecurityLogService.getSecurityLogStats(userId, retention.since);

    return res.json({
      success: true,
      stats,
      retention_days: retention.days,
      premium: retention.premium,
    });
  } catch (error: any) {
    console.error("Error fetching security log stats:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});

export default router;