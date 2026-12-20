import express, { Request, Response } from "express";
import { AnalyticsService } from "../../services/analyticsService";
import { SubscriptionService } from "../../services/subscriptionService";
import logger from "../../monitoring/logger";
import { prisma } from "../../lib/prisma";

const router = express.Router();

/**
 * POST /api/analytics/track
 * Track an analytics event
 */
router.post("/track", async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const { eventType, eventName, eventData, projectId, sessionId } = req.body;

    // Validation
    if (!eventType || !eventName) {
      return res.status(400).json({
        success: false,
        message: "eventType and eventName are required",
      });
    }

    await AnalyticsService.trackEvent({
      userId,
      projectId,
      eventType,
      eventName,
      eventData,
      sessionId,
    });

    return res.status(200).json({
      success: true,
      message: "Event tracked successfully",
    });
  } catch (error: any) {
    logger.error("Error tracking event", { error: error.message });

    return res.status(500).json({
      success: false,
      message: "Failed to track event",
    });
  }
});

/**
 * GET /api/analytics/summary
 * Get analytics summary for current user
 */
router.get("/summary", async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const summary = await AnalyticsService.getAnalyticsSummary(userId);

    return res.status(200).json({
      success: true,
      data: summary,
    });
  } catch (error: any) {
    logger.error("Error getting analytics summary", { error: error.message });

    return res.status(500).json({
      success: false,
      message: "Failed to get analytics summary",
    });
  }
});

/**
 * GET /api/analytics/metrics
 * Get user metrics
 */
router.get("/metrics", async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const metrics = await AnalyticsService.getUserMetrics(userId);

    return res.status(200).json({
      success: true,
      data: metrics,
    });
  } catch (error: any) {
    logger.error("Error getting user metrics", { error: error.message });

    return res.status(500).json({
      success: false,
      message: "Failed to get user metrics",
    });
  }
});

/**
 * GET /api/analytics/dashboard
 * Get dashboard-specific analytics for current user
 */
router.get("/dashboard", async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    // Get the most recent scan results from the specific services

    // Get the most recent originality scan (personal projects only)
    const latestOriginalityScan = await prisma.originalityScan.findFirst({
      where: { 
        user_id: userId,
        project: {
          workspace_id: null
        }
      },
      orderBy: { scanned_at: "desc" },
      select: { overall_score: true, classification: true },
    });

    // Get the most recent certificate (personal projects only)
    const latestCertificate = await prisma.certificate.findFirst({
      where: { 
        user_id: userId,
        project: {
          workspace_id: null
        }
      },
      orderBy: { created_at: "desc" },
      select: { status: true },
    });

    // Get citation statistics (personal projects only)
    const citationCount = await prisma.citation.count({
      where: { 
        user_id: userId,
        project: {
          workspace_id: null
        }
      },
    });

    // Get upcoming deadlines
    const upcomingDeadlines = await prisma.project.findMany({
      where: {
        user_id: userId,
        due_date: { not: null },
        workspace_id: null,
        status: {
          notIn: ["completed", "archived"]
        }
      },
      orderBy: { due_date: "asc" },
      take: 5,
      select: {
        id: true,
        title: true,
        due_date: true,
        word_count: true
      }
    });

    // Get range from query params (default to 8 weeks)
    const weeks = req.query.weeks ? parseInt(req.query.weeks as string) : 8;

    // Get document creation trends (last N weeks for bar chart)
    const trendData = await AnalyticsService.getWeeklyUsageTrends(userId, weeks);
    const formattedTrendData = trendData.map((t: any) => ({
      name: t.label, // Show the date label (e.g., "Oct 12")
      documents: t.documents
    }));

    // Extract the actual values from the database records
    const originalityScore = latestOriginalityScan?.overall_score || undefined;

    // Calculate citation status based on actual record count
    let citationStatus = "None";
    if (citationCount > 0) {
      if (citationCount > 15) citationStatus = "Strong";
      else if (citationCount > 8) citationStatus = "Good";
      else if (citationCount > 3) citationStatus = "Fair";
      else citationStatus = "Active";
    }

    const authorshipVerified = latestCertificate?.status === "completed";

    return res.status(200).json({
      success: true,
      data: {
        originality_score: originalityScore,
        citation_status: citationStatus,
        citation_count: citationCount,
        authorship_verified: authorshipVerified,
        trend_data: formattedTrendData,
        upcoming_deadlines: upcomingDeadlines
      },
    });
  } catch (error: any) {
    logger.error("Error getting dashboard analytics", { error: error.message });

    return res.status(500).json({
      success: false,
      message: "Failed to get dashboard analytics",
    });
  }
});

/**
 * GET /api/analytics/trends
 * Get usage trends (documents uploaded per month)
 */
router.get("/trends", async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const months = req.query.months ? parseInt(req.query.months as string) : 6;
    const trends = await AnalyticsService.getUsageTrends(userId, months);

    return res.status(200).json({
      success: true,
      data: trends,
    });
  } catch (error: any) {
    logger.error("Error getting usage trends", { error: error.message });

    return res.status(500).json({
      success: false,
      message: "Failed to get usage trends",
    });
  }
});

/**
 * GET /api/analytics/detailed
 * Get comprehensive analytics for the Trends tab
 */
router.get("/detailed", async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const [monthlyGrowth, yearlyOverview, productivityInsight, billingTrends] = await Promise.all([
      AnalyticsService.getUsageTrends(userId, 12),
      AnalyticsService.getYearlyTrends(userId),
      AnalyticsService.getProductivityInsight(userId),
      AnalyticsService.getBillingTrends(userId)
    ]);

    return res.status(200).json({
      success: true,
      data: {
        monthlyGrowth,
        yearlyOverview,
        productivityInsight,
        billingTrends
      },
    });
  } catch (error: any) {
    logger.error("Error getting detailed analytics", { error: error.message });

    return res.status(500).json({
      success: false,
      message: "Failed to get detailed analytics",
    });
  }
});

/**
 * GET /api/analytics/writing-activity
 * Session heatmap, weekday rhythm, and originality score series.
 * The series is a Premium analytics feature. Free plans receive a lock flag only.
 */
router.get("/writing-activity", async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const allowed = await SubscriptionService.checkFeatureAccess(
      userId,
      "advanced_analytics",
    );

    if (!allowed) {
      return res.status(200).json({
        success: true,
        data: { locked: true },
      });
    }

    const requestedWeeks = Number.parseInt(String(req.query.weeks ?? ""), 10);
    const activity = await AnalyticsService.getWritingActivity(
      userId,
      Number.isFinite(requestedWeeks) ? requestedWeeks : undefined,
    );

    return res.status(200).json({
      success: true,
      data: activity,
    });
  } catch (error: any) {
    logger.error("Error getting writing activity", { error: error.message });

    return res.status(500).json({
      success: false,
      message: "Failed to get writing activity",
    });
  }
});

/**
 * GET /api/audit-stats
 * Get citation audit statistics for the analytics dashboard
 */
router.get("/audit-stats", async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Authentication required",
      });
    }

    const stats = await AnalyticsService.getAuditStats(userId);

    return res.status(200).json({
      success: true,
      data: stats,
    });
  } catch (error: any) {
    logger.error("Error getting audit stats", { error: error.message });

    return res.status(500).json({
      success: false,
      message: "Failed to get audit stats",
    });
  }
});

export default router;
