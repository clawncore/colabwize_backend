/**
 * Deletes raw real-time activity older than 7 days.
 * Authorship evidence and authorship activity rows stay. Certificates read
 * the evidence ledger, and deleting it would erase issued claims.
 */
import { prisma } from "../lib/prisma";
import logger from "../monitoring/logger";

export function scheduleActivityCleanupTask(): void {
  const RUN_INTERVAL_MS = 24 * 60 * 60 * 1000; // Every 24 hours

  const runCleanup = async () => {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 7);

    try {
      // Delete old real-time activity records (keystroke-level, large volume)
      const deletedRealTime = await prisma.realTimeActivity.deleteMany({
        where: {
          timestamp: { lt: cutoff },
        },
      });

      logger.info("Activity cleanup completed", {
        deletedRealTimeActivities: deletedRealTime.count,
        cutoffDate: cutoff.toISOString(),
      });
    } catch (error: any) {
      logger.error("Activity cleanup failed", { error: error.message });
    }
  };

  // Run immediately on startup (catches anything old from downtime)
  runCleanup();

  // Then every 24 hours
  setInterval(runCleanup, RUN_INTERVAL_MS);

  logger.info("Activity cleanup task scheduled (runs every 24h, raw events only, 7-day retention)");
}
