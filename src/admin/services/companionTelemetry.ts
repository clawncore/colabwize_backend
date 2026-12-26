import type { RequestHandler } from "express";
import { prisma } from "../../lib/prisma";

const errors = Array.from({ length: 61 }, () => ({ minute: -1, count: 0 }));

export const trackCompanionErrors: RequestHandler = (_req, res, next) => {
  res.once("finish", () => {
    if (res.statusCode < 500 || res.statusCode > 599) return;
    const minute = Math.floor(Date.now() / 60_000);
    const slot = errors[minute % errors.length];
    if (slot.minute !== minute) {
      slot.minute = minute;
      slot.count = 0;
    }
    slot.count++;
  });
  next();
};

export function companionErrorsLastHour() {
  const now = Math.floor(Date.now() / 60_000);
  return errors.reduce((count, slot) => slot.minute > now - 60 ? count + slot.count : count, 0);
}

export const registerHeartbeat: RequestHandler = async (req, res, next) => {
  const user = (req as typeof req & { user?: { id?: string } }).user;
  if (!user?.id) {
    res.sendStatus(401);
    return;
  }
  try {
    const now = new Date();
    await prisma.user.updateMany({
      where: {
        id: user.id,
        OR: [{ last_seen_at: null }, { last_seen_at: { lt: new Date(now.getTime() - 60_000) } }],
      },
      data: { last_seen_at: now },
    });
    res.sendStatus(204);
  } catch (error) {
    next(error);
  }
};

