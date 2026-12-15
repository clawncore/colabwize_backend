import { prisma } from "../lib/prisma";
import logger from "../monitoring/logger";

export interface AnalyticsEvent {
  userId: string;
  projectId?: string;
  eventType: "feature_usage" | "user_journey" | "conversion" | "engagement";
  eventName: string;
  eventData?: Record<string, any>;
  sessionId?: string;
}

export class AnalyticsService {
  /**
   * Track an analytics event
   */
  static async trackEvent(event: AnalyticsEvent): Promise<void> {
    try {
      await prisma.$executeRaw`
        INSERT INTO analytics_events (user_id, project_id, event_type, event_name, event_data, session_id)
        VALUES (${event.userId}, ${event.projectId || null}, ${event.eventType}, ${event.eventName}, ${JSON.stringify(event.eventData || {})}, ${event.sessionId || null})
      `;

      // Update user metrics
      await this.updateUserMetrics(event);

      logger.info("Analytics event tracked", {
        userId: event.userId,
        eventName: event.eventName,
      });
    } catch (error: any) {
      logger.error("Error tracking analytics event", {
        error: error.message,
        event,
      });
      // Don't throw - analytics should never break the app
    }
  }

  /**
   * Update user metrics based on event
   */
  private static async updateUserMetrics(event: AnalyticsEvent): Promise<void> {
    try {
      const updates: Record<string, any> = {
        last_active_at: new Date(),
      };

      // Increment feature-specific counters
      switch (event.eventName) {
        case "originality_scan_completed":
          updates.originality_scans_count = { increment: 1 };
          break;
        case "citation_check_completed":
          updates.citation_checks_count = { increment: 1 };
          break;
        case "certificate_downloaded":
          updates.certificates_downloaded_count = { increment: 1 };
          break;
        case "document_uploaded":
          updates.total_documents_uploaded = { increment: 1 };
          break;
      }

      await prisma.$executeRaw`
        INSERT INTO user_metrics (user_id, ${Object.keys(updates).join(", ")})
        VALUES (${event.userId}, ${Object.values(updates).join(", ")})
        ON CONFLICT (user_id) DO UPDATE SET
          ${Object.keys(updates)
          .map((key) => `${key} = EXCLUDED.${key}`)
          .join(", ")}
      `;
    } catch (error: any) {
      logger.error("Error updating user metrics", { error: error.message });
    }
  }

  /**
   * Get user metrics
   */
  static async getUserMetrics(userId: string): Promise<any> {
    try {
      const metrics = await prisma.$queryRaw`
        SELECT * FROM user_metrics WHERE user_id = ${userId}
      `;
      return metrics;
    } catch (error: any) {
      logger.error("Error getting user metrics", { error: error.message });
      return null;
    }
  }

  /**
   * Track feature adoption
   */
  static async trackFeatureAdoption(
    userId: string,
    featureName: string
  ): Promise<void> {
    try {
      await this.trackEvent({
        userId,
        eventType: "feature_usage",
        eventName: `${featureName}_used`,
        eventData: { feature: featureName },
      });

      // Update features_used array
      /* 
      await prisma.$executeRaw`
        UPDATE user_metrics
        SET features_used = COALESCE(features_used, '[]'::jsonb) || ${JSON.stringify([featureName])}::jsonb
        WHERE user_id = ${userId}
      `;
      */
    } catch (error: any) {
      logger.error("Error tracking feature adoption", { error: error.message });
    }
  }

  /**
   * Get analytics summary for dashboard
   */
  static async getAnalyticsSummary(userId: string): Promise<any> {
    try {
      const summary = await prisma.$queryRaw`
        SELECT 
          originality_scans_count,
          citation_checks_count,
          certificates_downloaded_count,
          total_documents_uploaded,
          total_time_spent_minutes,
          is_paid_user
        FROM user_metrics
        WHERE user_id = ${userId}
      `;

      return summary;
    } catch (error: any) {
      logger.error("Error getting analytics summary", { error: error.message });
      return null;
    }
  }

  /**
   * Track user journey step
   */
  static async trackJourneyStep(
    userId: string,
    step: "upload" | "scan" | "review" | "defend",
    projectId?: string
  ): Promise<void> {
    await this.trackEvent({
      userId,
      projectId,
      eventType: "user_journey",
      eventName: `journey_${step}`,
      eventData: { step },
    });
  }

  /**
   * Track conversion event
   */
  static async trackConversion(
    userId: string,
    conversionType: "free_to_paid" | "trial_started" | "subscription_renewed"
  ): Promise<void> {
    await this.trackEvent({
      userId,
      eventType: "conversion",
      eventName: conversionType,
    });

    if (conversionType === "free_to_paid") {
      await prisma.$executeRaw`
        UPDATE user_metrics
        SET is_paid_user = TRUE, converted_at = NOW()
        WHERE user_id = ${userId}
      `;
    }
  }

  /**
   * Get feature adoption rate
   */
  static async getFeatureAdoptionRate(): Promise<any> {
    try {
      const stats = await prisma.$queryRaw`
        SELECT 
          COUNT(DISTINCT user_id) as total_users,
          COUNT(DISTINCT CASE WHEN originality_scans_count > 0 THEN user_id END) as originality_users,
          COUNT(DISTINCT CASE WHEN citation_checks_count > 0 THEN user_id END) as citation_users,
          COUNT(DISTINCT CASE WHEN certificates_downloaded_count > 0 THEN user_id END) as certificate_users
        FROM user_metrics
      `;

      return stats;
    } catch (error: any) {
      logger.error("Error getting feature adoption rate", {
        error: error.message,
      });
      return null;
    }
  }
  /**
   * Get usage trends (documents per week) for the last N weeks
   */
  static async getWeeklyUsageTrends(
    userId: string,
    weeks: number = 8
  ): Promise<any[]> {
    try {
      const now = new Date();
      now.setHours(23, 59, 59, 999); // End of today

      const startDate = new Date(now);
      startDate.setDate(now.getDate() - (weeks * 7) + 1);
      startDate.setHours(0, 0, 0, 0);

      const projects = await prisma.project.findMany({
        where: {
          user_id: userId,
          workspace_id: null,
          created_at: {
            gte: startDate,
            lte: now,
          },
        },
        select: {
          created_at: true,
        },
      });

      // Fill in all weeks using a sliding window
      const trends = [];
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      
      for (let i = 0; i < weeks; i++) {
        // Bin i is (weeks - 1 - i) weeks ago
        // Last bin (i = weeks - 1) is the current week ending today
        const binEnd = new Date(now);
        binEnd.setDate(now.getDate() - ((weeks - 1 - i) * 7));
        
        const binStart = new Date(binEnd);
        binStart.setDate(binEnd.getDate() - 6);
        binStart.setHours(0, 0, 0, 0);
        binEnd.setHours(23, 59, 59, 999);

        const count = projects.filter((p: any) => {
          const d = new Date(p.created_at);
          return d >= binStart && d <= binEnd;
        }).length;

        const day = binEnd.getDate();
        const month = months[binEnd.getMonth()];
        
        trends.push({
          date: binEnd.toISOString().split('T')[0],
          label: `${month} ${day}`,
          documents: count
        });
      }

      return trends;
    } catch (error: any) {
      logger.error("Error getting weekly usage trends", { error: error.message });
      return [];
    }
  }

  /**
   * Get usage trends (documents per month)
   */
  static async getUsageTrends(
    userId: string,
    months: number = 6
  ): Promise<any[]> {
    try {
      // Calculate start date
      const startDate = new Date();
      startDate.setMonth(startDate.getMonth() - months + 1);
      startDate.setDate(1); // First day of the month

      // Get count of projects created per month
      // Note: We're using raw query for date truncation which is database-specific (Postgres)
      // Fetch only the created_at dates for projects in the range
      const projects = await prisma.project.findMany({
        where: {
          user_id: userId,
          workspace_id: null,
          created_at: {
            gte: startDate,
          },
        },
        select: {
          created_at: true,
        },
      });

      // Group by month in memory
      const monthMap = new Map<string, number>();

      projects.forEach((p: any) => {
        const date = new Date(p.created_at);
        const monthKey = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
        // Also generate the formatted name here or let frontend do it
        // Let's store by YYYY-MM and map to format
        monthMap.set(monthKey, (monthMap.get(monthKey) || 0) + 1);
      });

      // Convert map to array
      const trends = Array.from(monthMap.entries()).map(([monthKey, count]) => {
        const [year, month] = monthKey.split("-").map(Number);
        const date = new Date(year, month - 1, 1);
        return {
          month_key: monthKey,
          month_name: date.toLocaleString("default", { month: "short" }),
          count: Number(count), // Ensure it's a number
        };
      });

      return trends.sort((a, b) => a.month_key.localeCompare(b.month_key));
    } catch (error: any) {
      logger.error("Error getting usage trends", { error: error.message });
      return [];
    }
  }

  /**
   * Get yearly overview trends
   */
  static async getYearlyTrends(userId: string): Promise<any[]> {
    try {
      const projects = await prisma.project.findMany({
        where: { 
          user_id: userId,
          workspace_id: null
        },
        select: { created_at: true },
      });

      const yearMap = new Map<number, number>();
      projects.forEach((p: any) => {
        const year = new Date(p.created_at).getFullYear();
        yearMap.set(year, (yearMap.get(year) || 0) + 1);
      });

      return Array.from(yearMap.entries())
        .map(([name, docs]) => ({ name: String(name), docs }))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch (error: any) {
      logger.error("Error getting yearly trends", { error: error.message });
      return [];
    }
  }

  /**
   * Get productivity insight (most productive day)
   */
  static async getProductivityInsight(userId: string): Promise<any> {
    try {
      const activities = await prisma.authorshipActivity.findMany({
        where: { 
          user_id: userId,
          project: {
            workspace_id: null
          }
        },
        select: { session_start: true, word_count: true },
      });

      if (activities.length === 0) return null;

      const dayMap = new Map<number, number>(); // 0-6 (Sun-Sat)
      activities.forEach((a: any) => {
        const day = new Date(a.session_start).getDay();
        dayMap.set(day, (dayMap.get(day) || 0) + (a.word_count || 0));
      });

      let topDay = 0;
      let maxWords = -1;
      const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

      dayMap.forEach((words, day) => {
        if (words > maxWords) {
          maxWords = words;
          topDay = day;
        }
      });

      const totalWords = Array.from(dayMap.values()).reduce((a, b) => a + b, 0);
      const percent = totalWords > 0 ? Math.round((maxWords / totalWords) * 100) : 0;

      return {
        most_productive_day: days[topDay],
        percentage_contribution: percent,
        total_words: totalWords
      };
    } catch (error: any) {
      logger.error("Error getting productivity insight", { error: error.message });
      return null;
    }
  }

  /**
   * Get citation audit statistics for the analytics dashboard
   */
  static async getAuditStats(userId: string): Promise<any> {
    try {
      const jobs = await (prisma as any).auditJob.findMany({
        where: {
          user_id: userId,
          status: "completed",
        },
        select: {
          id: true,
          report: true,
          started_at: true,
          completed_at: true,
        },
      });

      if (!jobs || jobs.length === 0) {
        return {
          totalAudits: 0,
          avgComplianceScore: null,
          avgIntegrityIndex: null,
          avgCitationsPerAudit: null,
          avgBrokenReferences: null,
          avgUncitedReferences: null,
          avgDuplicates: null,
          avgInvalidUrls: null,
          avgFormattingErrors: null,
          avgAuditDurationSeconds: null,
          avgVerifiedSources: null,
          avgUnverifiedSources: null,
          lastAuditDate: null,
        };
      }

      let totalCompliance = 0;
      let totalIntegrity = 0;
      let totalCitations = 0;
      let totalBroken = 0;
      let totalUncited = 0;
      let totalDuplicates = 0;
      let totalInvalidUrls = 0;
      let totalFormatting = 0;
      let totalDuration = 0;
      let totalVerified = 0;
      let totalUnverified = 0;
      let lastDate: Date | null = null;
      let complianceCount = 0;
      let integrityCount = 0;

      jobs.forEach((job: any) => {
        const report = job.report;
        const summary = report?.summary || {};
        const verResults = report?.verificationResults || [];

        const compliance = summary.complianceScore ?? report?.integrityIndex;
        if (typeof compliance === "number") {
          totalCompliance += compliance;
          complianceCount++;
        }
        if (typeof report?.integrityIndex === "number") {
          totalIntegrity += report.integrityIndex;
          integrityCount++;
        }

        totalCitations += summary.totalInTextCitations || 0;
        totalBroken += summary.brokenCitations || 0;
        totalUncited += summary.uncitedReferences || 0;
        totalDuplicates += summary.duplicatesDetected || 0;
        totalInvalidUrls += summary.invalidUrls || 0;
        totalFormatting += summary.formattingErrors || 0;

        if (job.started_at && job.completed_at) {
          totalDuration += (new Date(job.completed_at).getTime() - new Date(job.started_at).getTime()) / 1000;
        }

        verResults.forEach((v: any) => {
          if (v.status === "VERIFIED") totalVerified++;
          else totalUnverified++;
        });

        const jobDate = job.completed_at ? new Date(job.completed_at) : null;
        if (jobDate && (!lastDate || jobDate > lastDate)) {
          lastDate = jobDate;
        }
      });

      const count = jobs.length;

      return {
        totalAudits: count,
        avgComplianceScore: complianceCount > 0 ? Math.round((totalCompliance / complianceCount) * 10) / 10 : null,
        avgIntegrityIndex: integrityCount > 0 ? Math.round((totalIntegrity / integrityCount) * 10) / 10 : null,
        avgCitationsPerAudit: Math.round((totalCitations / count) * 10) / 10,
        avgBrokenReferences: Math.round((totalBroken / count) * 10) / 10,
        avgUncitedReferences: Math.round((totalUncited / count) * 10) / 10,
        avgDuplicates: Math.round((totalDuplicates / count) * 10) / 10,
        avgInvalidUrls: Math.round((totalInvalidUrls / count) * 10) / 10,
        avgFormattingErrors: Math.round((totalFormatting / count) * 10) / 10,
        avgAuditDurationSeconds: Math.round(totalDuration / count),
        avgVerifiedSources: Math.round((totalVerified / count) * 10) / 10,
        avgUnverifiedSources: Math.round((totalUnverified / count) * 10) / 10,
        lastAuditDate: lastDate ? (lastDate as Date).toISOString() : null,
      };
    } catch (error: any) {
      logger.error("Error getting audit stats", { error: error.message });
      return null;
    }
  }

  /**
   * Get billing trends (payments per month)
   */
  static async getBillingTrends(userId: string): Promise<any[]> {
    try {
      const payments = await prisma.paymentHistory.findMany({
        where: { user_id: userId, status: "paid" },
        select: { created_at: true, amount: true },
      });

      const monthMap = new Map<string, number>();
      payments.forEach((p: any) => {
        const date = new Date(p.created_at);
        const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
        monthMap.set(key, (monthMap.get(key) || 0) + (p.amount / 100)); // Convert cents to dollars if stored as cents
      });

      return Array.from(monthMap.entries())
        .map(([monthKey, total]) => {
          const [year, month] = monthKey.split("-").map(Number);
          const date = new Date(year, month - 1, 1);
          return {
            name: date.toLocaleString("default", { month: "short" }),
            total,
            monthKey
          };
        })
        .sort((a, b) => a.monthKey.localeCompare(b.monthKey));
    } catch (error: any) {
      logger.error("Error getting billing trends", { error: error.message });
      return [];
    }
  }

  /**
   * Recorded writing sessions and originality scores.
   * Days with no session are zero. Nothing is estimated.
   */
  static async getWritingActivity(userId: string, weeks = 16): Promise<{
    locked: boolean;
    rangeStart: string;
    sessionCount: number;
    days: Array<{ date: string; sessions: number; minutes: number; edits: number; aiEdits: number }>;
    weekday: Array<{ name: string; sessions: number; minutes: number }>;
    hours: Array<{ hour: number; sessions: number }>;
    scans: Array<{ score: number; classification: string; scannedAt: string; title: string }>;
  }> {
    const safeWeeks = Math.min(Math.max(weeks, 4), 26);
    const end = new Date();
    end.setHours(0, 0, 0, 0);
    const mondayOffset = (end.getDay() + 6) % 7;
    const start = new Date(end);
    start.setDate(end.getDate() - mondayOffset - (safeWeeks - 1) * 7);

    const dayKey = (date: Date) => {
      const year = date.getFullYear();
      const month = String(date.getMonth() + 1).padStart(2, "0");
      const day = String(date.getDate()).padStart(2, "0");
      return `${year}-${month}-${day}`;
    };

    const activities = await prisma.authorshipActivity.findMany({
      where: {
        user_id: userId,
        session_start: { gte: start },
        project: { workspace_id: null },
      },
      select: {
        session_start: true,
        time_spent: true,
        edit_count: true,
        ai_assisted_edits: true,
      },
    });

    const dayMap = new Map<string, { sessions: number; minutes: number; edits: number; aiEdits: number }>();
    const cursor = new Date(start);
    while (cursor <= end) {
      dayMap.set(dayKey(cursor), { sessions: 0, minutes: 0, edits: 0, aiEdits: 0 });
      cursor.setDate(cursor.getDate() + 1);
    }

    const weekday = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((name) => ({
      name,
      sessions: 0,
      minutes: 0,
    }));
    const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, sessions: 0 }));

    for (const activity of activities) {
      const when = new Date(activity.session_start);
      const bucket = dayMap.get(dayKey(when));
      const minutes = Math.round((activity.time_spent || 0) / 60);
      if (bucket) {
        bucket.sessions += 1;
        bucket.minutes += minutes;
        bucket.edits += activity.edit_count || 0;
        bucket.aiEdits += activity.ai_assisted_edits || 0;
      }
      const weekdayIndex = (when.getDay() + 6) % 7;
      weekday[weekdayIndex].sessions += 1;
      weekday[weekdayIndex].minutes += minutes;
      hours[when.getHours()].sessions += 1;
    }

    const scans = await prisma.originalityScan.findMany({
      where: {
        user_id: userId,
        scan_status: "completed",
        project: { workspace_id: null },
      },
      orderBy: { scanned_at: "asc" },
      take: 40,
      select: {
        overall_score: true,
        classification: true,
        scanned_at: true,
        project: { select: { title: true } },
      },
    });

    return {
      locked: false,
      rangeStart: start.toISOString(),
      sessionCount: activities.length,
      days: Array.from(dayMap.entries()).map(([date, value]) => ({ date, ...value })),
      weekday,
      hours,
      scans: scans.map((scan: {
        overall_score: number;
        classification: string | null;
        scanned_at: Date;
        project: { title: string } | null;
      }) => ({
        score: Math.round(scan.overall_score),
        classification: scan.classification,
        scannedAt: scan.scanned_at.toISOString(),
        title: scan.project?.title || "Document",
      })),
    };
  }
}
