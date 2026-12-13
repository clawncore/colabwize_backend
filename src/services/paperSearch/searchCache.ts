import { createHash } from "crypto";
import type { AcademicPaper } from "../semanticScholarService";
import logger from "../../monitoring/logger";

interface CacheEntry {
  papers: AcademicPaper[];
  timestamp: number;
}

const CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const memory = new Map<string, CacheEntry>();

const sweeper = setInterval(() => {
  const removed = evictExpired();
  if (removed > 0) {
    logger.info(`[PaperSearchCache] Evicted ${removed} expired entries.`);
  }
}, 15 * 60 * 1000);
sweeper.unref();

export function paperSearchCacheKey(parts: string): string {
  return createHash("sha256").update(parts).digest("hex");
}

export function getMemoryCached(key: string): AcademicPaper[] | null {
  const cached = memory.get(key);
  if (!cached) return null;
  if (Date.now() - cached.timestamp > CACHE_TTL_MS) {
    memory.delete(key);
    return null;
  }
  return cached.papers;
}

export function setMemoryCached(key: string, papers: AcademicPaper[]): void {
  evictExpired();
  memory.set(key, { papers, timestamp: Date.now() });
  if (memory.size <= MAX_CACHE_ENTRIES) return;
  const oldest = [...memory.entries()].sort((a, b) => a[1].timestamp - b[1].timestamp);
  const extra = memory.size - MAX_CACHE_ENTRIES;
  for (const [entryKey] of oldest.slice(0, extra)) memory.delete(entryKey);
}

export function clearPaperSearchCache(): void {
  memory.clear();
}

export function paperSearchCacheStats(): { size: number; maxEntries: number; ttlMs: number } {
  return { size: memory.size, maxEntries: MAX_CACHE_ENTRIES, ttlMs: CACHE_TTL_MS };
}

function evictExpired(): number {
  const now = Date.now();
  let removed = 0;
  for (const [key, entry] of memory) {
    if (now - entry.timestamp > CACHE_TTL_MS) {
      memory.delete(key);
      removed += 1;
    }
  }
  return removed;
}

function redisConfig(): { base: string; token: string } | null {
  const base = process.env.UPSTASH_REDIS_REST_URL
    || (process.env.REDIS_URL?.startsWith("http") ? process.env.REDIS_URL : "");
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || "";
  if (!base || !token) return null;
  return { base: base.replace(/\/$/, ""), token };
}

export async function getSharedCached(key: string): Promise<AcademicPaper[] | null> {
  const local = getMemoryCached(key);
  if (local) return local;

  const redis = redisConfig();
  if (!redis) return null;
  try {
    const response = await fetch(`${redis.base}/get/${encodeURIComponent(`paper-search:v2:${key}`)}`, {
      headers: { Authorization: `Bearer ${redis.token}` },
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { result?: unknown };
    if (typeof body.result !== "string" || !body.result) return null;
    const parsed = JSON.parse(body.result) as unknown;
    if (!Array.isArray(parsed)) return null;
    const papers = parsed as AcademicPaper[];
    setMemoryCached(key, papers);
    return papers;
  } catch (error) {
    logger.warn("[PaperSearchCache] Shared cache read failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function setSharedCached(key: string, papers: AcademicPaper[]): Promise<void> {
  setMemoryCached(key, papers);
  const redis = redisConfig();
  if (!redis) return;
  try {
    await fetch(`${redis.base}/set/${encodeURIComponent(`paper-search:v2:${key}`)}?EX=3600`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${redis.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(JSON.stringify(papers)),
      signal: AbortSignal.timeout(1500),
    });
  } catch (error) {
    logger.warn("[PaperSearchCache] Shared cache write failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
