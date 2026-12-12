import express, { Request, Response } from "express";
import { z } from "zod";
import { authenticateExpressRequest } from "../../middleware/auth";
import logger from "../../monitoring/logger";
import { PlaybackTrailService } from "../../services/playbackTrailService";
import { findAccessibleAuthorshipProject } from "./projectAccess";

const router = express.Router();

type AuthReq = Request & { user?: { id?: string } };

const flushSchema = z.object({
  projectId: z.string().uuid(),
  edits: z.array(z.any()).default([]),
  contentJson: z.string().optional(),
  checkpoint: z.boolean().optional(),
  retentionDays: z.number().int().min(7).max(90).optional(),
});

/**
 * GET /api/authorship/playback/capacity
 * Planning numbers for 10h+ documents and storage backend.
 */
router.get("/playback/capacity", authenticateExpressRequest, (_req, res) => {
  res.json({ success: true, data: PlaybackTrailService.capacityEstimate() });
});

/**
 * GET /api/authorship/playback/:projectId/meta
 */
router.get(
  "/playback/:projectId/meta",
  authenticateExpressRequest,
  async (req: Request, res: Response) => {
    try {
      const userId = (req as AuthReq).user?.id;
      if (!userId) return res.status(401).json({ success: false, error: "Authentication required" });
      const projectId = String(req.params.projectId);
      const project = await findAccessibleAuthorshipProject(projectId, userId);
      if (!project) return res.status(404).json({ success: false, error: "Project not found" });
      const meta = await PlaybackTrailService.getMeta(projectId);
      res.json({
        success: true,
        data: {
          meta,
          lifecycle: PlaybackTrailService.describeLifecycle(meta),
          backend: PlaybackTrailService.backendLabel(),
        },
      });
    } catch (err: any) {
      logger.error("playback meta get failed", { error: err?.message });
      res.status(500).json({ success: false, error: "Could not load playback meta" });
    }
  },
);

/**
 * POST /api/authorship/playback/flush
 * Client hot buffer → day segments (+ optional checkpoint). Stops browser→Supabase dual write.
 */
router.post(
  "/playback/flush",
  authenticateExpressRequest,
  async (req: Request, res: Response) => {
    try {
      const userId = (req as AuthReq).user?.id;
      if (!userId) return res.status(401).json({ success: false, error: "Authentication required" });

      const parsed = flushSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ success: false, error: "Invalid flush payload" });
      }
      const { projectId, edits, contentJson, checkpoint, retentionDays } = parsed.data;
      const project = await findAccessibleAuthorshipProject(projectId, userId);
      if (!project) return res.status(404).json({ success: false, error: "Project not found" });

      if (PlaybackTrailService.backendLabel() === "none") {
        return res.status(503).json({
          success: false,
          error: "Playback storage not configured (set R2_* or Supabase service role)",
        });
      }

      let meta = await PlaybackTrailService.getMeta(projectId);
      if (retentionDays) meta.retentionDays = retentionDays;

      if (edits.length > 0) {
        const byDay = new Map<string, any[]>();
        for (const edit of edits) {
          const time = typeof edit.time === "number" ? edit.time : Date.now();
          const day = new Date(time).toISOString().slice(0, 10);
          if (!byDay.has(day)) byDay.set(day, []);
          byDay.get(day)!.push(edit);
        }

        for (const [day, dayEdits] of byDay) {
          const seg = await PlaybackTrailService.putSegment({
            projectId,
            userId,
            day,
            edits: dayEdits as any,
          });
          const idx = meta.segments.findIndex((s) => s.day === day);
          if (idx >= 0) meta.segments[idx] = seg;
          else meta.segments.push(seg);
        }
        meta.segments.sort((a, b) => a.day.localeCompare(b.day));
        meta.firstTime = meta.segments[0]?.firstTime ?? meta.firstTime;
        meta.lastTime = meta.segments[meta.segments.length - 1]?.lastTime ?? meta.lastTime;
      }

      if (checkpoint && contentJson && edits.length) {
        const last = edits[edits.length - 1] as { time?: number; seq?: number };
        const time = typeof last.time === "number" ? last.time : Date.now();
        const cp = await PlaybackTrailService.putCheckpoint({
          projectId,
          userId,
          time,
          editSeq: typeof last.seq === "number" ? last.seq : edits.length,
          contentJson,
        });
        meta.checkpoints.push(cp);
        meta.checkpoints = meta.checkpoints.sort((a, b) => a.time - b.time).slice(-40);
      }

      meta = await PlaybackTrailService.applyRetention(meta);
      meta = await PlaybackTrailService.putMeta(projectId, meta, userId);

      res.json({
        success: true,
        data: {
          meta,
          lifecycle: PlaybackTrailService.describeLifecycle(meta),
          backend: PlaybackTrailService.backendLabel(),
        },
      });
    } catch (err: any) {
      logger.error("playback flush failed", { error: err?.message });
      res.status(500).json({ success: false, error: "Playback flush failed" });
    }
  },
);

/**
 * GET /api/authorship/playback/:projectId/trail?from=&to=
 */
router.get(
  "/playback/:projectId/trail",
  authenticateExpressRequest,
  async (req: Request, res: Response) => {
    try {
      const userId = (req as AuthReq).user?.id;
      if (!userId) return res.status(401).json({ success: false, error: "Authentication required" });
      const projectId = String(req.params.projectId);
      const project = await findAccessibleAuthorshipProject(projectId, userId);
      if (!project) return res.status(404).json({ success: false, error: "Project not found" });

      const meta = await PlaybackTrailService.getMeta(projectId);
      const from = req.query.from ? Number(req.query.from) : meta.firstTime ?? 0;
      const to = req.query.to ? Number(req.query.to) : Date.now();

      const needed = meta.segments.filter((s) => s.lastTime >= from && s.firstTime <= to);
      const edits: any[] = [];
      for (const seg of needed) {
        const loaded = await PlaybackTrailService.getSegment(projectId, seg.day);
        if (loaded?.edits?.length) edits.push(...loaded.edits);
      }
      edits.sort((a, b) => a.time - b.time || (a.seq ?? 0) - (b.seq ?? 0));
      const filtered = edits.filter((e) => e.time >= from && e.time <= to);

      let initialContent = "";
      const cp = [...meta.checkpoints]
        .filter((c) => c.time <= from)
        .sort((a, b) => b.time - a.time)[0];
      if (cp) {
        const loaded = await PlaybackTrailService.getCheckpoint(cp.path);
        if (loaded?.contentJson) initialContent = loaded.contentJson;
      }

      res.json({
        success: true,
        data: {
          meta,
          lifecycle: PlaybackTrailService.describeLifecycle(meta),
          edits: filtered,
          initialContent,
          backend: PlaybackTrailService.backendLabel(),
        },
      });
    } catch (err: any) {
      logger.error("playback trail get failed", { error: err?.message });
      res.status(500).json({ success: false, error: "Could not load playback trail" });
    }
  },
);

/**
 * POST /api/authorship/playback/:projectId/compact — run compaction now (also done by worker)
 */
router.post(
  "/playback/:projectId/compact",
  authenticateExpressRequest,
  async (req: Request, res: Response) => {
    try {
      const userId = (req as AuthReq).user?.id;
      if (!userId) return res.status(401).json({ success: false, error: "Authentication required" });
      const projectId = String(req.params.projectId);
      const project = await findAccessibleAuthorshipProject(projectId, userId);
      if (!project) return res.status(404).json({ success: false, error: "Project not found" });
      const result = await PlaybackTrailService.compactProject(projectId, userId);
      res.json({
        success: true,
        data: {
          ...result,
          lifecycle: PlaybackTrailService.describeLifecycle(result.meta),
        },
      });
    } catch (err: any) {
      logger.error("playback compact failed", { error: err?.message });
      res.status(500).json({ success: false, error: "Compaction failed" });
    }
  },
);

/**
 * POST /api/authorship/playback/clip — share filtered clip
 */
router.post(
  "/playback/clip",
  authenticateExpressRequest,
  async (req: Request, res: Response) => {
    try {
      const userId = (req as AuthReq).user?.id;
      if (!userId) return res.status(401).json({ success: false, error: "Authentication required" });
      const projectId = String(req.body?.projectId || "");
      const project = await findAccessibleAuthorshipProject(projectId, userId);
      if (!project) return res.status(404).json({ success: false, error: "Project not found" });
      const shareId =
        typeof crypto.randomUUID === "function"
          ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
          : `clip-${Date.now()}`;
      await PlaybackTrailService.putClip({
        shareId,
        projectId,
        userId,
        payload: {
          projectId,
          title: req.body?.title || project.title,
          initialContent: req.body?.initialContent || "",
          edits: req.body?.edits || [],
          fromTime: req.body?.fromTime,
          toTime: req.body?.toTime,
          savedAt: new Date().toISOString(),
        },
      });
      const front = (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/$/, "");
      const url = `${front}/dashboard/authorship-report/${encodeURIComponent(projectId)}?clip=${encodeURIComponent(shareId)}`;
      res.json({ success: true, data: { shareId, url } });
    } catch (err: any) {
      logger.error("playback clip failed", { error: err?.message });
      res.status(500).json({ success: false, error: "Could not create clip" });
    }
  },
);

router.get(
  "/playback/clip/:shareId",
  authenticateExpressRequest,
  async (req: Request, res: Response) => {
    try {
      const clip = await PlaybackTrailService.getClip(String(req.params.shareId));
      if (!clip) return res.status(404).json({ success: false, error: "Clip not found" });
      res.json({ success: true, data: clip });
    } catch (err: any) {
      res.status(500).json({ success: false, error: "Could not load clip" });
    }
  },
);

export default router;
