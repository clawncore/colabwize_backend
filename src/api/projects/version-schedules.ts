import { Router } from "express";
import { z } from "zod";
import { prisma } from "../../lib/prisma";
import { authenticateExpressRequest } from "../../middleware/auth";
import logger from "../../monitoring/logger";

const router = Router();
const frequency = z.enum(["30min", "hourly", "daily", "weekly", "monthly"]);
const createSchema = z.object({ frequency });
const updateSchema = z.object({ frequency: frequency.optional(), enabled: z.boolean().optional() })
  .refine((value) => Object.keys(value).length > 0);

function nextRun(value: string): Date {
  const next = new Date();
  if (value === "monthly") next.setMonth(next.getMonth() + 1);
  else {
    const minutes: Record<string, number> = { "30min": 30, hourly: 60, daily: 1440, weekly: 10080 };
    next.setTime(next.getTime() + (minutes[value] ?? 1440) * 60000);
  }
  return next;
}

// Scheduling controls belong to the project owner, who owns the stored versions.
router.use("/:projectId/version-schedules", authenticateExpressRequest, async (req, res, next) => {
  try {
    const project = await prisma.project.findFirst({ where: { id: String(req.params.projectId), user_id: (req as any).user?.id }, select: { id: true } });
    if (!project) return res.status(404).json({ success: false, message: "Project not found" });
    return next();
  } catch (error) {
    logger.error("Version schedule access check failed", { error });
    return res.status(500).json({ success: false, message: "Could not load project" });
  }
});

router.get("/:projectId/version-schedules", async (req, res) => {
  try {
    const schedules = await prisma.versionSchedule.findMany({ where: { project_id: String(req.params.projectId) }, orderBy: { created_at: "asc" } });
    return res.json({ success: true, schedules });
  } catch (error) {
    logger.error("Failed to list version schedules", { error });
    return res.status(500).json({ success: false, message: "Could not load version schedules" });
  }
});
router.post("/:projectId/version-schedules", async (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Choose a supported schedule frequency" });
  try {
    const schedule = await prisma.versionSchedule.create({ data: { project_id: String(req.params.projectId), frequency: parsed.data.frequency, next_run: nextRun(parsed.data.frequency) } });
    return res.status(201).json({ success: true, schedule });
  } catch (error) {
    logger.error("Failed to create version schedule", { error });
    return res.status(500).json({ success: false, message: "Could not create version schedule" });
  }
});
router.put("/:projectId/version-schedules/:scheduleId", async (req, res) => {
  const parsed = updateSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ success: false, message: "Provide a valid frequency or enabled setting" });
  try {
    const where = { id: String(req.params.scheduleId), project_id: String(req.params.projectId) };
    let timing: { next_run?: Date } = {};
    if (parsed.data.frequency) {
      timing = { next_run: nextRun(parsed.data.frequency) };
    } else if (parsed.data.enabled === true) {
      const existing = await prisma.versionSchedule.findFirst({ where });
      if (!existing) return res.status(404).json({ success: false, message: "Schedule not found" });
      timing = { next_run: nextRun(existing.frequency) };
    }
    const data = { ...parsed.data, ...timing };
    const result = await prisma.versionSchedule.updateMany({ where, data });
    if (!result.count) return res.status(404).json({ success: false, message: "Schedule not found" });
    return res.json({ success: true, schedule: await prisma.versionSchedule.findFirst({ where }) });
  } catch (error) {
    logger.error("Failed to update version schedule", { error });
    return res.status(500).json({ success: false, message: "Could not update version schedule" });
  }
});
router.delete("/:projectId/version-schedules/:scheduleId", async (req, res) => {
  try {
    const result = await prisma.versionSchedule.deleteMany({ where: { id: String(req.params.scheduleId), project_id: String(req.params.projectId) } });
    if (!result.count) return res.status(404).json({ success: false, message: "Schedule not found" });
    return res.json({ success: true });
  } catch (error) {
    logger.error("Failed to delete version schedule", { error });
    return res.status(500).json({ success: false, message: "Could not delete version schedule" });
  }
});

export default router;
