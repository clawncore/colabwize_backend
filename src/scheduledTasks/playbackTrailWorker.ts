/**
 * Playback trail worker — retention + cold compaction (strip stepJSON).
 * Runs on an interval when the API process is ready. Safe no-op if storage unset.
 */
import logger from "../monitoring/logger";
import { PlaybackTrailService } from "../services/playbackTrailService";

const RUN_INTERVAL_MS = 60 * 60 * 1000; // hourly

export function schedulePlaybackTrailWorker(): void {
  const tick = async () => {
    if (PlaybackTrailService.backendLabel() === "none") {
      logger.info("Playback trail worker idle — configure R2_* (preferred) or Supabase service role");
      return;
    }
    try {
      const result = await PlaybackTrailService.runWorkerPass();
      logger.info("Playback trail worker pass complete", {
        backend: PlaybackTrailService.backendLabel(),
        projects: result.projects,
        compactedDays: result.compactedDays,
        capacity: PlaybackTrailService.capacityEstimate().planning,
      });
    } catch (err: any) {
      logger.error("Playback trail worker failed", { error: err?.message });
    }
  };

  // Delay first run so boot stays light
  setTimeout(() => {
    void tick();
    setInterval(() => void tick(), RUN_INTERVAL_MS);
  }, 45_000);

  logger.info(
    `Playback trail worker scheduled (hourly, backend=${PlaybackTrailService.backendLabel()})`,
  );
}
