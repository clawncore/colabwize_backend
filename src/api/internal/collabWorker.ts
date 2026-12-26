import { timingSafeEqual } from "crypto";
import { Router, Request, Response } from "express";
import express from "express";
import { AuthService } from "../../hybrid/supabase/auth-service";
import { checkProjectAccess } from "../../lib/auth-helpers";
import {
  manuscriptToYUpdate,
  saveYUpdate,
} from "../../hybrid/websockets/collabSnapshot";
import logger from "../../monitoring/logger";

const router = Router();

function authorized(req: Request): boolean {
  const expected = process.env.COLLAB_WORKER_SECRET || "";
  const provided = req.get("x-collab-worker-secret") || "";
  if (!expected || !provided) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function projectId(value: string | string[] | undefined): string {
  const id = Array.isArray(value) ? value[0] : value;
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return "";
  return id;
}

router.post("/:projectId/authorize", async (req: Request, res: Response) => {
    if (!authorized(req)) {
      return res.status(401).json({ success: false });
    }
    const id = projectId(req.params.projectId);
    const token = typeof req.body?.token === "string" ? req.body.token : "";
    if (!id || !token) return res.status(401).json({ success: false });

    try {
      const supabase = await AuthService.supabase;
      const { data, error } = await supabase.auth.getUser(token);
      if (error || !data.user) return res.status(401).json({ success: false });
      const allowed = await checkProjectAccess(id, data.user.id);
      if (!allowed) return res.status(403).json({ success: false });
      return res.json({ success: true });
    } catch (error) {
      logger.error("Collab worker authorize failed", {
        error: error instanceof Error ? error.message : "unknown",
      });
      return res.status(401).json({ success: false });
    }
  },
);

router.get("/:projectId/state", async (req: Request, res: Response) => {
  if (!authorized(req)) return res.status(401).end();
  const id = projectId(req.params.projectId);
  if (!id) return res.status(400).end();
  const update = await manuscriptToYUpdate(id);
  if (!update) return res.status(404).end();
  res.setHeader("Content-Type", "application/octet-stream");
  return res.send(Buffer.from(update));
});

router.post(
  "/:projectId/state",
  express.raw({ type: "application/octet-stream", limit: "20mb" }),
  async (req: Request, res: Response) => {
    if (!authorized(req)) return res.status(401).end();
    const id = projectId(req.params.projectId);
    const body = req.body as Buffer;
    if (!id || !Buffer.isBuffer(body) || body.length === 0) {
      return res.status(400).end();
    }
    const result = await saveYUpdate(id, new Uint8Array(body));
    if (result === "missing") return res.status(404).end();
    return res.json({ success: true, result });
  },
);

export default router;
