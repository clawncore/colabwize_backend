/**
 * Playback trail persistence — R2 primary, Supabase Storage fallback.
 * Compacts cold segments (strip stepJSON), applies retention, keeps continuous meta.
 */
import logger from "../monitoring/logger";
import { R2Storage } from "./r2Storage";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export const PLAYBACK_WARM_DAYS = 14;
export const PLAYBACK_DEFAULT_RETENTION_DAYS = 30;
export const PLAYBACK_SCHEMA_VERSION = 1;

/** Rough planning constants for capacity messaging */
export const PLAYBACK_CAPACITY = {
  /** Average compressed segment bytes per active writing hour (after cold compact) */
  bytesPerActiveHourCompact: 180_000,
  /** Before compact (with stepJSON) */
  bytesPerActiveHourRaw: 900_000,
  /** Assumed monthly active writers for planning */
  targetConcurrentWriters: 5_000,
  /** Hours of writing per heavy user per month */
  hoursPerHeavyUserMonth: 40,
} as const;

export interface PlaybackSegmentMeta {
  day: string;
  editCount: number;
  firstTime: number;
  lastTime: number;
  path: string;
  compacted?: boolean;
  summary?: {
    inserts: number;
    deletes: number;
    pasteChars: number;
    aiChars: number;
    netChars: number;
  };
}

export interface PlaybackCheckpointMeta {
  time: number;
  path: string;
  editSeq: number;
  day: string;
}

export interface PlaybackTrailMeta {
  projectId: string;
  schemaVersion: number;
  firstTime: number | null;
  lastTime: number | null;
  retentionDays: number;
  segments: PlaybackSegmentMeta[];
  checkpoints: PlaybackCheckpointMeta[];
  updatedAt: string;
  backend?: "r2" | "supabase";
}

type TrailEdit = {
  ty?: string;
  text?: string;
  loc?: number;
  si?: number;
  ei?: number;
  time: number;
  userId?: string;
  stepJSON?: unknown;
  origin?: string;
  aiAssisted?: boolean;
  sessionId?: string;
  seq?: number;
  kind?: string;
  charDelta?: number;
  pauseMs?: number;
  sectionHint?: string;
};

function supabaseAdmin(): SupabaseClient | null {
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false } });
}

function metaKey(projectId: string) {
  return `playback/${projectId}/meta.json`;
}

function segmentKey(projectId: string, day: string) {
  return `playback/${projectId}/day-${day}.json`;
}

function checkpointKey(projectId: string, time: number) {
  return `playback/${projectId}/checkpoints/cp-${time}.json`;
}

function clipKey(shareId: string) {
  return `playback/clips/${shareId}.json`;
}

function dayKey(time: number) {
  return new Date(time).toISOString().slice(0, 10);
}

function emptyMeta(projectId: string): PlaybackTrailMeta {
  return {
    projectId,
    schemaVersion: PLAYBACK_SCHEMA_VERSION,
    firstTime: null,
    lastTime: null,
    retentionDays: PLAYBACK_DEFAULT_RETENTION_DAYS,
    segments: [],
    checkpoints: [],
    updatedAt: new Date().toISOString(),
  };
}

function summarizeEdits(edits: TrailEdit[]) {
  let inserts = 0;
  let deletes = 0;
  let pasteChars = 0;
  let aiChars = 0;
  let netChars = 0;
  for (const e of edits) {
    const delta =
      typeof e.charDelta === "number"
        ? e.charDelta
        : e.ty === "is"
          ? e.text?.length ?? 0
          : e.ty === "ds" && typeof e.si === "number" && typeof e.ei === "number"
            ? -(e.ei - e.si)
            : 0;
    netChars += delta;
    if (e.ty === "is") inserts += 1;
    if (e.ty === "ds") deletes += 1;
    if (e.origin === "clipboard" || e.kind === "paste") pasteChars += Math.max(0, delta);
    if (e.aiAssisted || e.kind === "ai") aiChars += Math.max(0, delta);
  }
  return { inserts, deletes, pasteChars, aiChars, netChars };
}

/** Drop ProseMirror stepJSON — keeps offsets/text for continuous trail without format-perfect replay. */
export function compactEdits(edits: TrailEdit[]): TrailEdit[] {
  return edits.map((edit) => {
    const { stepJSON: _drop, ...rest } = edit;
    return rest;
  });
}

async function putBytes(key: string, body: Buffer, contentType = "application/json"): Promise<"r2" | "supabase"> {
  if (R2Storage.enabled()) {
    await R2Storage.put(key, body, contentType);
    return "r2";
  }
  const client = supabaseAdmin();
  if (!client) throw new Error("Neither R2 nor Supabase storage is configured");
  const { error } = await client.storage.from("writing_analysis").upload(key, body, {
    contentType,
    upsert: true,
  });
  if (error) throw error;
  return "supabase";
}

async function getBytes(key: string): Promise<Buffer | null> {
  if (R2Storage.enabled()) {
    try {
      return await R2Storage.get(key);
    } catch {
      /* fall through */
    }
  }
  const client = supabaseAdmin();
  if (!client) return null;
  const { data, error } = await client.storage.from("writing_analysis").download(key);
  if (error || !data) return null;
  return Buffer.from(await data.arrayBuffer());
}

async function deleteBytes(key: string): Promise<void> {
  if (R2Storage.enabled()) {
    await R2Storage.delete(key);
  }
  const client = supabaseAdmin();
  if (client) {
    await client.storage.from("writing_analysis").remove([key]);
  }
}

async function upsertCatalog(args: {
  sharedId: string;
  path: string;
  projectId: string;
  userId: string | null;
  documentName: string;
}) {
  const client = supabaseAdmin();
  if (!client) return;
  try {
    await client.from("writing_reports").upsert(
      {
        shared_id: args.sharedId,
        storage_path: args.path,
        salt: "server",
        iv: "server",
        document_name: args.documentName,
        owner_id: args.userId,
        project_id: args.projectId,
      },
      { onConflict: "shared_id" },
    );
  } catch (err: any) {
    logger.warn("playback catalog upsert skipped", { error: err?.message });
  }
}

export class PlaybackTrailService {
  static backendLabel(): "r2" | "supabase" | "none" {
    if (R2Storage.enabled()) return "r2";
    if (supabaseAdmin()) return "supabase";
    return "none";
  }

  static capacityEstimate() {
    const backend = PlaybackTrailService.backendLabel();
    const heavyMonthBytes =
      PLAYBACK_CAPACITY.bytesPerActiveHourCompact * PLAYBACK_CAPACITY.hoursPerHeavyUserMonth;
    const rawMonthBytes =
      PLAYBACK_CAPACITY.bytesPerActiveHourRaw * PLAYBACK_CAPACITY.hoursPerHeavyUserMonth;
    // 10h continuous document trail after compact
    const tenHourCompact = PLAYBACK_CAPACITY.bytesPerActiveHourCompact * 10;
    const tenHourRaw = PLAYBACK_CAPACITY.bytesPerActiveHourRaw * 10;
    return {
      backend,
      warmDays: PLAYBACK_WARM_DAYS,
      defaultRetentionDays: PLAYBACK_DEFAULT_RETENTION_DAYS,
      perUser: {
        tenHourDocumentCompactMB: +(tenHourCompact / (1024 * 1024)).toFixed(2),
        tenHourDocumentRawMB: +(tenHourRaw / (1024 * 1024)).toFixed(2),
        heavyMonthCompactMB: +(heavyMonthBytes / (1024 * 1024)).toFixed(1),
        heavyMonthRawMB: +(rawMonthBytes / (1024 * 1024)).toFixed(1),
      },
      /** Users writing ≥10h/doc/month before ~1 TiB cold trail (compacted) */
      planning: {
        usersAt1TiBCompact: Math.floor(
          (1024 * 1024 * 1024 * 1024) / Math.max(heavyMonthBytes, 1),
        ),
        usersAt100GiBCompact: Math.floor(
          (100 * 1024 * 1024 * 1024) / Math.max(heavyMonthBytes, 1),
        ),
        note: "Assumes compaction strips stepJSON after warm window; dual-write disabled.",
      },
    };
  }

  static async getMeta(projectId: string): Promise<PlaybackTrailMeta> {
    const buf = await getBytes(metaKey(projectId));
    if (!buf) return emptyMeta(projectId);
    try {
      return JSON.parse(buf.toString("utf8")) as PlaybackTrailMeta;
    } catch {
      return emptyMeta(projectId);
    }
  }

  static async putMeta(
    projectId: string,
    meta: PlaybackTrailMeta,
    userId: string | null,
  ): Promise<PlaybackTrailMeta> {
    const next: PlaybackTrailMeta = {
      ...meta,
      projectId,
      schemaVersion: PLAYBACK_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      backend: PlaybackTrailService.backendLabel() === "none" ? undefined : PlaybackTrailService.backendLabel() as "r2" | "supabase",
    };
    const backend = await putBytes(metaKey(projectId), Buffer.from(JSON.stringify(next), "utf8"));
    next.backend = backend;
    await upsertCatalog({
      sharedId: `trail-meta-${projectId}`,
      path: metaKey(projectId),
      projectId,
      userId,
      documentName: "trail-meta",
    });
    return next;
  }

  static async putSegment(args: {
    projectId: string;
    userId: string | null;
    day: string;
    edits: TrailEdit[];
  }): Promise<PlaybackSegmentMeta> {
    const path = segmentKey(args.projectId, args.day);
    const existingBuf = await getBytes(path);
    let existing: TrailEdit[] = [];
    if (existingBuf) {
      try {
        const parsed = JSON.parse(existingBuf.toString("utf8")) as { edits?: TrailEdit[] };
        existing = parsed.edits ?? [];
      } catch {
        existing = [];
      }
    }
    const map = new Map<string, TrailEdit>();
    for (const e of [...existing, ...args.edits]) {
      const key = `${e.seq ?? ""}:${e.time}:${e.ty}:${e.loc ?? e.si ?? ""}:${e.charDelta ?? ""}`;
      map.set(key, e);
    }
    const merged = [...map.values()].sort(
      (a, b) => a.time - b.time || (a.seq ?? 0) - (b.seq ?? 0),
    );
    const warmCutoff = Date.now() - PLAYBACK_WARM_DAYS * 24 * 60 * 60 * 1000;
    const dayEnd = merged[merged.length - 1]?.time ?? Date.now();
    const shouldCompact = dayEnd < warmCutoff;
    const storeEdits = shouldCompact ? compactEdits(merged) : merged;
    const payload = {
      projectId: args.projectId,
      day: args.day,
      edits: storeEdits,
      compacted: shouldCompact,
      savedAt: new Date().toISOString(),
    };
    await putBytes(path, Buffer.from(JSON.stringify(payload), "utf8"));
    await upsertCatalog({
      sharedId: `trail-seg-${args.projectId}-${args.day}`,
      path,
      projectId: args.projectId,
      userId: args.userId,
      documentName: `trail-${args.day}`,
    });
    return {
      day: args.day,
      path,
      editCount: storeEdits.length,
      firstTime: merged[0]?.time ?? Date.now(),
      lastTime: dayEnd,
      compacted: shouldCompact,
      summary: summarizeEdits(storeEdits),
    };
  }

  static async getSegment(
    projectId: string,
    day: string,
  ): Promise<{ edits: TrailEdit[]; compacted?: boolean } | null> {
    const buf = await getBytes(segmentKey(projectId, day));
    if (!buf) return null;
    try {
      const parsed = JSON.parse(buf.toString("utf8")) as {
        edits?: TrailEdit[];
        compacted?: boolean;
      };
      return { edits: parsed.edits ?? [], compacted: parsed.compacted };
    } catch {
      return null;
    }
  }

  static async putCheckpoint(args: {
    projectId: string;
    userId: string | null;
    time: number;
    editSeq: number;
    contentJson: string;
  }): Promise<PlaybackCheckpointMeta> {
    const path = checkpointKey(args.projectId, args.time);
    const payload = {
      projectId: args.projectId,
      time: args.time,
      editSeq: args.editSeq,
      contentJson: args.contentJson,
      savedAt: new Date().toISOString(),
    };
    await putBytes(path, Buffer.from(JSON.stringify(payload), "utf8"));
    return {
      time: args.time,
      path,
      editSeq: args.editSeq,
      day: dayKey(args.time),
    };
  }

  static async getCheckpoint(path: string): Promise<{ contentJson: string } | null> {
    const buf = await getBytes(path);
    if (!buf) return null;
    try {
      const parsed = JSON.parse(buf.toString("utf8")) as { contentJson?: string };
      return parsed.contentJson ? { contentJson: parsed.contentJson } : null;
    } catch {
      return null;
    }
  }

  static async putClip(args: {
    shareId: string;
    projectId: string;
    userId: string | null;
    payload: unknown;
  }): Promise<string> {
    const path = clipKey(args.shareId);
    await putBytes(path, Buffer.from(JSON.stringify(args.payload), "utf8"));
    await upsertCatalog({
      sharedId: args.shareId,
      path,
      projectId: args.projectId,
      userId: args.userId,
      documentName: "playback-clip",
    });
    return path;
  }

  static async getClip(shareId: string): Promise<unknown | null> {
    const buf = await getBytes(clipKey(shareId));
    if (!buf) return null;
    try {
      return JSON.parse(buf.toString("utf8"));
    } catch {
      return null;
    }
  }

  static async applyRetention(meta: PlaybackTrailMeta): Promise<PlaybackTrailMeta> {
    const days = meta.retentionDays || PLAYBACK_DEFAULT_RETENTION_DAYS;
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    const keep: PlaybackSegmentMeta[] = [];
    for (const seg of meta.segments) {
      if (seg.lastTime >= cutoff) {
        keep.push(seg);
      } else {
        await deleteBytes(seg.path);
      }
    }
    meta.segments = keep;
    const keepCp: PlaybackCheckpointMeta[] = [];
    for (const cp of meta.checkpoints) {
      if (cp.time >= cutoff) keepCp.push(cp);
      else await deleteBytes(cp.path);
    }
    meta.checkpoints = keepCp.slice(-40);
    meta.firstTime = meta.segments[0]?.firstTime ?? null;
    meta.lastTime = meta.segments[meta.segments.length - 1]?.lastTime ?? null;
    return meta;
  }

  /**
   * Compact cold segments: strip stepJSON, attach day summaries, keep continuity.
   */
  static async compactProject(
    projectId: string,
    userId: string | null,
  ): Promise<{ compactedDays: number; meta: PlaybackTrailMeta }> {
    let meta = await PlaybackTrailService.getMeta(projectId);
    const warmCutoff = Date.now() - PLAYBACK_WARM_DAYS * 24 * 60 * 60 * 1000;
    let compactedDays = 0;

    for (const seg of meta.segments) {
      if (seg.lastTime >= warmCutoff || seg.compacted) {
        if (!seg.summary) {
          const loaded = await PlaybackTrailService.getSegment(projectId, seg.day);
          if (loaded) seg.summary = summarizeEdits(loaded.edits);
        }
        continue;
      }
      const loaded = await PlaybackTrailService.getSegment(projectId, seg.day);
      if (!loaded?.edits?.length) continue;
      const compacted = compactEdits(loaded.edits);
      const path = segmentKey(projectId, seg.day);
      await putBytes(
        path,
        Buffer.from(
          JSON.stringify({
            projectId,
            day: seg.day,
            edits: compacted,
            compacted: true,
            savedAt: new Date().toISOString(),
          }),
          "utf8",
        ),
      );
      seg.compacted = true;
      seg.editCount = compacted.length;
      seg.summary = summarizeEdits(compacted);
      compactedDays += 1;
    }

    meta = await PlaybackTrailService.applyRetention(meta);
    meta = await PlaybackTrailService.putMeta(projectId, meta, userId);
    return { compactedDays, meta };
  }

  /**
   * Worker tick: compact all trail-meta catalog rows.
   */
  static async runWorkerPass(): Promise<{ projects: number; compactedDays: number }> {
    const client = supabaseAdmin();
    if (!client) {
      logger.warn("playback worker skipped — no Supabase admin client for catalog");
      return { projects: 0, compactedDays: 0 };
    }

    const { data: rows, error } = await client
      .from("writing_reports")
      .select("project_id, owner_id")
      .eq("document_name", "trail-meta")
      .limit(200);

    if (error) {
      logger.warn("playback worker catalog read failed", { error: error.message });
      return { projects: 0, compactedDays: 0 };
    }

    let compactedDays = 0;
    const list = rows ?? [];
    for (const row of list) {
      if (!row.project_id) continue;
      try {
        const result = await PlaybackTrailService.compactProject(
          row.project_id,
          row.owner_id,
        );
        compactedDays += result.compactedDays;
      } catch (err: any) {
        logger.warn("playback compact failed", {
          projectId: row.project_id,
          error: err?.message,
        });
      }
    }
    return { projects: list.length, compactedDays };
  }

  static describeLifecycle(meta: PlaybackTrailMeta): string {
    if (!meta.firstTime || !meta.lastTime) {
      return "No continuous trail yet — write in the editor to begin capture.";
    }
    const from = new Date(meta.firstTime).toLocaleDateString();
    const to = new Date(meta.lastTime).toLocaleDateString();
    const compacted = meta.segments.filter((s) => s.compacted).length;
    const lastCp = meta.checkpoints[meta.checkpoints.length - 1];
    const cp = lastCp ? ` · checkpoint ${new Date(lastCp.time).toLocaleString()}` : "";
    return `Continuous ${from} → ${to} · ${meta.segments.length} day segment(s) · ${compacted} compacted · retention ${meta.retentionDays}d · ${meta.backend || PlaybackTrailService.backendLabel()}${cp}`;
  }
}
