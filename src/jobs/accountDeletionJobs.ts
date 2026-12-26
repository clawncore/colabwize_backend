import cron from "node-cron";
import logger from "../monitoring/logger";
import { purgeDueAccounts } from "../services/accountDeletion";

let job: ReturnType<typeof cron.schedule> | undefined;
let running = false;

/** Hourly: permanently delete accounts whose 30-day grace period has ended. */
export function initializeAccountDeletionJobs() {
  if (job) return job;
  job = cron.schedule("15 * * * *", async () => {
    if (running) return;
    running = true;
    try {
      const purged = await purgeDueAccounts();
      if (purged > 0) logger.info("Purged accounts after grace period", { purged });
    } catch (error) {
      logger.error("Account purge job failed", { error: (error as Error).message });
    } finally {
      running = false;
    }
  });
  return job;
}