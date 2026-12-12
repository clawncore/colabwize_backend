import os from "os";
import { GoogleAuth } from "google-auth-library";
import { prisma } from "../../lib/prisma";
import logger from "../../monitoring/logger";

const google = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/firebase.messaging"] });
const deviceId = "00000000-0000-4000-8000-000000000001";

export async function sendCompanionPush(
  channel: "cw_critical" | "cw_activity" | "cw_silent",
  title: string,
  details: Record<string, string> = {},
) {
  const project = process.env.ADMIN_FCM_PROJECT_ID;
  if (!project) return;
  const device = await prisma.adminDevice.findUnique({ where: { id: deviceId } });
  if (!device) return;
  const client = await google.getClient();
  await client.request({
    method: "POST",
    url: `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(project)}/messages:send`,
    timeout: 5000,
    data: { message: {
      token: device.fcmToken,
      data: { ...details, channel, title },
      android: { priority: channel === "cw_critical" ? "HIGH" : "NORMAL", ttl: "120s" },
    } },
  });
}

export function startCompanionMonitor() {
  if (!process.env.ADMIN_FCM_PROJECT_ID || !process.env.ADMIN_COMPANION_SECRET) return;
  let busy = false;
  let highMemory = false;
  let pendingMemoryAlert: string | undefined;
  let lastScan = new Date();
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const total = os.totalmem();
      const percent = (total - os.freemem()) / total * 100;
      if (percent > 88 && !highMemory) {
        const title = `Server RAM at ${Math.round(percent)}%`;
        await prisma.adminEvent.create({ data: { title, eventType: "SYSTEM_WARN", severity: "CRITICAL" } });
        highMemory = true;
        pendingMemoryAlert = title;
      }
      if (percent < 85) {
        highMemory = false;
        pendingMemoryAlert = undefined;
      }
      if (pendingMemoryAlert) {
        await sendCompanionPush("cw_critical", pendingMemoryAlert);
        pendingMemoryAlert = undefined;
      }
      const through = new Date();
      const events = await prisma.adminEvent.findMany({
        where: { severity: "INFO", createdAt: { gt: lastScan, lte: through } },
        orderBy: { createdAt: "desc" },
        take: 10,
        select: { title: true },
      });
      if (events.length) {
        const title = events.length === 1 ? events[0].title : "New activity in ColabWize";
        await sendCompanionPush("cw_activity", title);
      }
      lastScan = through;
    } catch {
      logger.warn("Companion telemetry or push delivery failed");
    } finally {
      busy = false;
    }
  }, 60_000).unref();
}

