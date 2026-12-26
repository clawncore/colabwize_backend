import { findAccessibleAuthorshipProject } from "./projectAccess";
import express, { Request, Response } from "express";
import { ActivityTrackingService } from "../../services/activityTrackingService";
import { AuthorshipConfidenceService } from "../../services/authorshipConfidenceService";
import { prisma } from "../../lib/prisma";
import { authenticateExpressRequest } from "../../middleware/auth";
import logger from "../../monitoring/logger";
import { getSafeString } from "../../utils/requestHelpers";

const router = express.Router();

/**
 * POST /api/authorship/record-activity
 * Record authorship activity (time spent, edits, keystrokes)
 */
router.post(
  "/record-activity",
  authenticateExpressRequest,
  async (req: Request, res: Response) => {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        return res.status(401).json({
          success: false,
          error: "Authentication required",
        });
      }

      const {
        projectId,
        timeSpent,
        editCount,
        keystrokes,
        wordCount,
        manualEdits,
        aiAssistedEdits,
      } = req.body;

      if (!projectId || timeSpent === undefined || editCount === undefined) {
        return res.status(400).json({
          success: false,
          error: "projectId, timeSpent, and editCount are required",
        });
      }

      await ActivityTrackingService.recordActivity({
        projectId,
        userId,
        timeSpent,
        editCount,
        keystrokes,
        wordCount,
        manualEdits: manualEdits ?? editCount, // Default to editCount if manualEdits missing (assume manual)
        aiAssistedEdits: aiAssistedEdits ?? 0,
        sessionStart: new Date(Date.now() - timeSpent * 1000),
        sessionEnd: new Date(),
      });

      logger.info("Activity recorded successfully", {
        userId,
        projectId,
        timeSpent,
        editCount,
      });

      return res.status(200).json({
        success: true,
        message: "Activity recorded successfully",
      });
    } catch (error: any) {
      logger.error("Error recording activity", {
        error: error.message,
        stack: error.stack,
      });

      return res.status(500).json({
        success: false,
        error: "Failed to record activity",
      });
    }
  }
);

/**
 * GET /api/authorship/stats/:projectId
 * Get authorship statistics for a project
 */
router.get(
  "/stats/:projectId",
  authenticateExpressRequest,
  async (req: Request, res: Response) => {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        return res.status(401).json({
          success: false,
          error: "Authentication required",
        });
      }

      const { projectId } = req.params;

      if (!projectId) {
        return res.status(400).json({
          success: false,
          error: "Project ID is required",
        });
      }

      const project = await findAccessibleAuthorshipProject(projectId as string, userId);
      if (!project) {
        return res.status(403).json({ success: false, error: "You do not have access to this project" });
      }

      const report = await AuthorshipConfidenceService.evaluate(projectId as string, userId);
      const observed = report.observed;
      const stats = {
        projectId,
        userId,
        projectTitle: project?.title || "Untitled Project",
        wordCount: project?.word_count || 0,
        totalTimeInvestedMinutes: observed?.writingMinutes ?? 0,
        firstEditDate: observed?.firstEditAt,
        lastEditDate: observed?.lastEditAt,
        activeDays: observed?.activeDays ?? 0,
        totalSessions: observed?.sessionCount ?? 0,
        manualEditsCount: observed?.serverEditCount ?? 0,
        totalCharacterChanges: observed?.characterChanges ?? 0,
        averageEditSize:
          observed && observed.serverEditCount > 0
            ? Math.round(observed.characterChanges / observed.serverEditCount)
            : 0,
        aiAssistedPercentage: observed?.aiSharePercent ?? 0,
        aiRequestCount: report.evidenceSummary.aiAssistedEvidence,
        sessionFrequency: observed && observed.sessionCount > 1 ? "Multiple sessions" : observed?.sessionCount === 1 ? "Single session" : "No activity",
        peakEditingHours: observed?.peakEditingHours ?? [],
      };

      return res.status(200).json({
        success: true,
        data: stats,
        ...(req.query.includeConfidence === "true" ? { confidenceReport: report } : {}),
      });
    } catch (error: any) {
      logger.error("Error getting authorship stats", {
        error: error.message,
        stack: error.stack,
      });

      return res.status(500).json({
        success: false,
        error: "Failed to get authorship statistics",
      });
    }
  }
);

/**
 * GET /api/authorship/quick-stats/:projectId
 * Get quick authorship stats for dashboard display
 */
router.get(
  "/quick-stats/:projectId",
  authenticateExpressRequest,
  async (req: Request, res: Response) => {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        return res.status(401).json({
          success: false,
          error: "Authentication required",
        });
      }

      const { projectId } = req.params;

      if (!projectId) {
        return res.status(400).json({
          success: false,
          error: "Project ID is required",
        });
      }

      const summary = await ActivityTrackingService.getActivitySummary(
        projectId as string,
        userId
      );

      // Extract quick stats
      const quickStats = {
        totalTimeSpent: ActivityTrackingService.formatTimeForCertificate(
          summary.totalTimeSpent
        ),
        totalEdits: summary.totalEdits,
        totalSessions: summary.totalSessions,
        lastActivity: summary.lastActivity,
      };

      return res.status(200).json({
        success: true,
        data: quickStats,
      });
    } catch (error: any) {
      logger.error("Error getting quick stats", {
        error: error.message,
        stack: error.stack,
      });

      return res.status(500).json({
        success: false,
        error: "Failed to get quick statistics",
      });
    }
  }
);

/**
 * POST /api/authorship/generate-certificate
 * Generate authorship certificate for a project
 */
router.post(
  "/generate-certificate",
  authenticateExpressRequest,
  async (req: Request, res: Response) => {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        return res.status(401).json({
          success: false,
          error: "Authentication required",
        });
      }

      const { projectId } = req.body;

      if (!projectId) {
        return res.status(400).json({
          success: false,
          error: "Project ID is required",
        });
      }

      const certificateStats =
        await ActivityTrackingService.getCertificateStats(projectId, userId);

      logger.info("Certificate generated", {
        userId,
        projectId,
      });

      return res.status(200).json({
        success: true,
        data: certificateStats,
      });
    } catch (error: any) {
      logger.error("Error generating certificate", {
        error: error.message,
        stack: error.stack,
      });

      return res.status(500).json({
        success: false,
        error: "Failed to generate certificate",
      });
    }
  }
);

/**
 * GET /api/authorship/detailed-tracking/:projectId
 * Get detailed granular activity tracking for a project
 */
router.get(
  "/detailed-tracking/:projectId",
  authenticateExpressRequest,
  async (req: Request, res: Response) => {
    try {
      const userId = (req as any).user?.id;
      if (!userId) {
        return res.status(401).json({
          success: false,
          error: "Authentication required",
        });
      }

      const { projectId } = req.params;
      if (!projectId) {
        return res.status(400).json({
          success: false,
          error: "Project ID is required",
        });
      }

      const { timeFrameDays = "30" } = req.query;
      const days = parseInt(getSafeString(timeFrameDays) || "30") || 30;

      const detailedTracking =
        await ActivityTrackingService.getDetailedActivityTracking(
          projectId as string,
          userId,
          days
        );

      return res.status(200).json({
        success: true,
        data: detailedTracking,
      });
    } catch (error: any) {
      logger.error("Error getting detailed activity tracking", {
        error: error.message,
        stack: error.stack,
      });

      return res.status(500).json({
        success: false,
        error: "Failed to get detailed activity tracking",
      });
    }
  }
);

export default router;
