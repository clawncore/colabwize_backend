import cron from "node-cron";
import { SearchAlertService } from "../services/searchAlertService";
import logger from "../monitoring/logger";

let job: ReturnType<typeof cron.schedule> | undefined;
let running = false;

/**
 * Initialize all search alert related cron jobs
 */
export function initializeSearchAlertJobs() {
    if (job) return job;
    // Search alert check job - runs every hour
    job = cron.schedule("0 * * * *", async () => {
        if (running) return;
        running = true;
        try {
            logger.info("Starting hourly search alert check job");
            await SearchAlertService.runAutomatedChecks();
            logger.info("Search alert check job completed successfully");
        } catch (error: any) {
            logger.error("Error in search alert check job", {
                error: error.message,
            });
        } finally {
            running = false;
        }
    });

    logger.info("Search alert cron jobs initialized", {
        alertCheck: "Hourly (0 * * * *)",
    });
    return job;
}
