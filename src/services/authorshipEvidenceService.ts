import { createHash } from "crypto";
import { prisma } from "../lib/prisma";
import logger from "../monitoring/logger";
import {
  AuthorshipEvidenceBatchPayload,
  AuthorshipEvidencePayload,
  AuthorshipAnomalyPayload,
} from "../types/authorshipEvidence";
import { sanitizeClientEvidence } from "./authorshipScore";

export interface RecordedEvidenceBatchResult {
  batchId: string;
  evidenceIds: string[];
}

export interface ServerObservedEditInput {
  projectId: string;
  userId: string;
  sessionId: string;
  clientSessionId?: string;
  updateHash: string;
  receivedAt?: Date;
  blockIds?: string[];
  insertedChars?: number;
  deletedChars?: number;
  editCount?: number;
  payload?: Record<string, unknown>;
}

export interface WritingSessionSnapshotInput {
  projectId: string;
  userId?: string;
  clientSessionId?: string;
  initialContentHash?: string;
  savedAt?: string;
  sessions: Array<{
    startTime: string;
    endTime: string;
    duration: number;
    revisions: number;
    editCount: number;
  }>;
  copyPastes: Array<{
    text?: string;
    time: number;
    copyPasteReason: "largeSingleEvent" | "rapidInsertionBurst" | "clipboard";
    copyPasteChars: number;
    copyPasteDurationMs: number;
    copyPasteSourceEdits: number;
  }>;
  aiInserts?: Array<{
    chars: number;
    time: number;
  }>;
  metrics?: {
    totalTimeMs: number;
    editCount: number;
    averageTypingSpeedCPM: number;
    thinkPauseRatio: number;
    copyPasteCount: number;
  };
}

export class AuthorshipEvidenceService {
  static hashPayload(payload: unknown): string {
    return createHash("sha256")
      .update(JSON.stringify(payload ?? {}))
      .digest("hex");
  }

  static async recordEvidenceBatch(
    input: AuthorshipEvidenceBatchPayload
  ): Promise<RecordedEvidenceBatchResult> {
    const normalizedEvidence = input.evidence.map((e) =>
      this.normalizeEvidenceInput(input, e)
    );

    if (normalizedEvidence.length === 0) {
      throw new Error("Authorship evidence batch must contain at least one evidence item");
    }

    const userId = normalizedEvidence[0].userId;
    if (normalizedEvidence.some((e) => e.userId !== userId || e.projectId !== input.projectId)) {
      throw new Error("Authorship evidence batch must contain evidence for one user and project");
    }

    const batch = await prisma.authorshipEvidenceBatch.create({
      select: { id: true },
      data: {
        project_id: input.projectId,
        user_id: userId,
        session_id: input.sessionId,
        client_session_id: input.clientSessionId,
        source: input.source,
        evidence_count: normalizedEvidence.length,
        raw_payload: input.rawPayload ?? {},
        status: "received",
      },
    });

    await prisma.authorshipEvidence.createMany({
      data: normalizedEvidence.map((e) => ({
        project_id: e.projectId,
        user_id: e.userId,
        batch_id: batch.id,
        collaboration_session_id: e.collaborationSessionId,
        evidence_id: e.evidenceId,
        evidence_type: e.evidenceType,
        evidence_hash: e.evidenceHash,
        source: e.source,
        strength: e.strength,
        server_received_at: e.serverReceivedAt
          ? new Date(e.serverReceivedAt)
          : new Date(),
        event_timestamp: e.eventTimestamp ? new Date(e.eventTimestamp) : null,
        block_id: e.blockId?.trim() || "__document",
        section_title: e.sectionTitle,
        content_hash: e.contentHash,
        inserted_chars: e.insertedChars ?? 0,
        deleted_chars: e.deletedChars ?? 0,
        edit_count: e.editCount ?? (e.evidenceType === "server_observed_edit" ? 1 : 0),
        ai_assisted: e.aiAssisted ?? false,
        anomaly_score: e.anomalyScore ?? 0,
        payload: e.payload ?? {},
      })),
      skipDuplicates: true,
    });

    await prisma.authorshipEvidenceBatch.update({
      select: { id: true },
      where: { id: batch.id },
      data: {
        status: "processed",
        processed_at: new Date(),
      },
    });

    const evidenceIds = normalizedEvidence.map((e) => e.evidenceId);

    logger.info("Authorship evidence batch recorded", {
      batchId: batch.id,
      projectId: input.projectId,
      evidenceCount: evidenceIds.length,
    });

    return {
      batchId: batch.id,
      evidenceIds,
    };
  }

  static async recordWritingSessionSnapshot(
    input: WritingSessionSnapshotInput
  ): Promise<RecordedEvidenceBatchResult> {
    if (!input.userId) {
      throw new Error("Writing session snapshot must include a user id");
    }

    const sessionId = input.clientSessionId ?? `client-${this.hashPayload({ projectId: input.projectId, userId: input.userId })}`;
    const savedAt = input.savedAt ? new Date(input.savedAt) : new Date();

    const previousBatches = await prisma.authorshipEvidenceBatch.findMany({
      where: {
        project_id: input.projectId,
        user_id: input.userId,
        session_id: sessionId,
        source: "client_batch",
      },
      select: { id: true },
    });
    if (previousBatches.length > 0) {
      const batchIds = previousBatches.map((batch: { id: string }) => batch.id);
      await prisma.authorshipEvidence.deleteMany({
        where: { batch_id: { in: batchIds } },
      });
      await prisma.authorshipEvidenceBatch.deleteMany({
        where: { id: { in: batchIds } },
      });
    }
    const evidence: AuthorshipEvidencePayload[] = [
      {
        projectId: input.projectId,
        userId: input.userId,
        evidenceId: `ws-snapshot-${sessionId}-${this.hashPayload({ savedAt: savedAt.toISOString(), editCount: input.metrics?.editCount ?? 0 }).slice(0, 16)}`,
        evidenceType: "client_telemetry",
        source: "editor_api",
        strength: "weak",
        sessionId,
        clientSessionId: input.clientSessionId,
        eventTimestamp: input.savedAt,
        editCount: input.metrics?.editCount ?? input.sessions.reduce((total, session) => total + session.editCount, 0),
        payload: {
          kind: "writing_session_snapshot",
          initialContentHash: input.initialContentHash,
          metrics: input.metrics ?? {},
        },
      },
    ];

    input.sessions.forEach((session, index) => {
      evidence.push({
        projectId: input.projectId,
        userId: input.userId!,
        evidenceId: `ws-session-${sessionId}-${index}-${this.hashPayload(session).slice(0, 16)}`,
        evidenceType: "client_telemetry",
        source: "editor_api",
        strength: "weak",
        sessionId,
        clientSessionId: input.clientSessionId,
        eventTimestamp: session.startTime,
        editCount: session.editCount,
        payload: {
          kind: "writing_session",
          session,
        },
      });
    });

    (input.aiInserts ?? []).forEach((aiInsert, index) => {
      evidence.push({
        projectId: input.projectId,
        userId: input.userId!,
        evidenceId: `ws-ai-${sessionId}-${index}-${this.hashPayload(aiInsert).slice(0, 16)}`,
        evidenceType: "ai_assistance",
        source: "editor_api",
        strength: "medium",
        sessionId,
        clientSessionId: input.clientSessionId,
        eventTimestamp: new Date(aiInsert.time).toISOString(),
        insertedChars: aiInsert.chars,
        editCount: 1,
        aiAssisted: true,
        payload: {
          kind: "ai_apply",
          chars: aiInsert.chars,
        },
      });
    });

    input.copyPastes.forEach((copyPaste, index) => {
      evidence.push({
        projectId: input.projectId,
        userId: input.userId!,
        evidenceId: `ws-paste-${sessionId}-${index}-${this.hashPayload(copyPaste).slice(0, 16)}`,
        evidenceType: "anomaly",
        source: "editor_api",
        strength: "weak",
        sessionId,
        clientSessionId: input.clientSessionId,
        eventTimestamp: new Date(copyPaste.time).toISOString(),
        editCount: copyPaste.copyPasteSourceEdits,
        insertedChars: copyPaste.copyPasteChars,
        anomalyScore: Math.min(100, 40 + copyPaste.copyPasteChars / 20),
        payload: {
          kind: "copy_paste_finding",
          copyPasteReason: copyPaste.copyPasteReason,
          copyPasteChars: copyPaste.copyPasteChars,
          copyPasteDurationMs: copyPaste.copyPasteDurationMs,
          copyPasteSourceEdits: copyPaste.copyPasteSourceEdits,
          snippetLength: copyPaste.text?.length ?? 0,
        },
      });
    });

    return this.recordEvidenceBatch({
      projectId: input.projectId,
      sessionId,
      clientSessionId: input.clientSessionId,
      source: "client_batch",
      rawPayload: {
        kind: "writing_session_snapshot",
        savedAt: savedAt.toISOString(),
        initialContentHash: input.initialContentHash,
        metrics: input.metrics ?? {},
        sessionCount: input.sessions.length,
        copyPasteCount: input.copyPastes.length,
      },
      evidence,
    });
  }

  static async recordServerObservedEdit(
    input: ServerObservedEditInput
  ): Promise<string> {
    const evidenceId = `srv-${input.sessionId}-${input.updateHash.slice(0, 24)}`;
    const blockIds = input.blockIds ?? [];

    await this.recordEvidenceBatch({
      projectId: input.projectId,
      sessionId: input.sessionId,
      clientSessionId: input.clientSessionId,
      source: "server_observed",
      rawPayload: input.payload ?? {},
      evidence: (blockIds.length > 0 ? blockIds : [undefined]).map((blockId) => ({
        projectId: input.projectId,
        userId: input.userId,
        evidenceId: blockId ? `${evidenceId}-${blockId}` : evidenceId,
        evidenceType: "server_observed_edit",
        source: "hocuspocus_v2",
        strength: "strong",
        evidenceHash: input.updateHash,
        eventTimestamp: input.receivedAt?.toISOString(),
        blockId,
        insertedChars: input.insertedChars ?? 0,
        deletedChars: input.deletedChars ?? 0,
        editCount: input.editCount ?? 1,
        payload: input.payload ?? {},
      })),
    });

    return evidenceId;
  }

  static async recordAnomaly(input: AuthorshipAnomalyPayload): Promise<string> {
    const anomaly = await prisma.authorshipAnomaly.create({
      data: {
        project_id: input.projectId,
        user_id: input.userId ?? null,
        evidence_id: input.evidenceId ?? null,
        anomaly_type: input.anomalyType,
        severity: input.severity,
        score: input.score,
        message: input.message,
        metadata: input.metadata ?? {},
        detected_at: input.detectedAt ? new Date(input.detectedAt) : new Date(),
      },
    });

    logger.info("Authorship anomaly recorded", {
      anomalyId: anomaly.id,
      projectId: input.projectId,
      type: input.anomalyType,
      severity: input.severity,
    });

    return anomaly.id;
  }

  static async getProjectEvidenceSummary(projectId: string, userId: string) {
    const evidence = await prisma.authorshipEvidence.findMany({
      where: { project_id: projectId, user_id: userId },
      select: {
        id: true,
        evidence_type: true,
        source: true,
        strength: true,
        inserted_chars: true,
        deleted_chars: true,
        edit_count: true,
        ai_assisted: true,
        server_received_at: true,
        block_id: true,
      },
    });

    const collaborationSessions = await prisma.authorshipCollaborationSession.count({
      where: { project_id: projectId, user_id: userId },
    });

    const anomalies = await prisma.authorshipAnomaly.findMany({
      where: { project_id: projectId, user_id: userId },
      orderBy: { detected_at: "desc" },
      take: 50,
    });

    return {
      evidence,
      collaborationSessions,
      anomalies,
    };
  }

  static async getProjectContributions(projectId: string) {
    const contributions = await prisma.$queryRaw<Array<{
      user_id: string; email: string; full_name: string | null; avatar_url: string | null;
      inserted_chars: number; deleted_chars: number; edit_count: number;
      server_observed_edits: number; ai_assisted_edits: number; contribution_score: number;
      evidence_count: number; first_contribution_at: Date; last_contribution_at: Date; user_last_evidence_at: Date;
    }>>`
      WITH grouped AS (
        SELECT user_id, COALESCE(NULLIF(BTRIM(block_id), ''), '__document') AS block_id,
          SUM(CASE WHEN observed THEN inserted_chars ELSE 0 END) AS inserted_chars,
          SUM(CASE WHEN observed THEN deleted_chars ELSE 0 END) AS deleted_chars,
          SUM(CASE WHEN observed THEN edit_count ELSE 0 END) AS edit_count,
          SUM(CASE WHEN observed THEN COALESCE(NULLIF(edit_count, 0), 1) ELSE 0 END) AS server_observed_edits,
          SUM(CASE WHEN ai_assisted OR evidence_type = 'ai_assistance' THEN COALESCE(NULLIF(edit_count, 0), 1) ELSE 0 END) AS ai_assisted_edits,
          COUNT(*) AS evidence_count,
          MIN(server_received_at) AS first_contribution_at,
          MAX(server_received_at) AS last_contribution_at
        FROM (
          SELECT *, (source = 'hocuspocus_v2' AND evidence_type = 'server_observed_edit' AND strength = 'strong') AS observed
          FROM authorship_evidence WHERE project_id = ${projectId}
        ) evidence
        GROUP BY user_id, COALESCE(NULLIF(BTRIM(block_id), ''), '__document')
      ), scored AS (
        SELECT grouped.*,
          COALESCE(ROUND(100 * SUM(inserted_chars) OVER (PARTITION BY user_id) /
            NULLIF(SUM(inserted_chars) OVER (), 0)), 0) AS contribution_score,
          SUM(evidence_count) OVER (PARTITION BY user_id) AS user_evidence_count,
          MAX(last_contribution_at) OVER (PARTITION BY user_id) AS user_last_evidence_at
        FROM grouped
      )
      SELECT scored.user_id, users.email, users.full_name, users.avatar_url,
        inserted_chars::double precision, deleted_chars::double precision, edit_count::double precision,
        server_observed_edits::double precision, ai_assisted_edits::double precision,
        contribution_score::double precision, user_evidence_count::double precision AS evidence_count,
        first_contribution_at, last_contribution_at, user_last_evidence_at
      FROM scored JOIN users ON users.id = scored.user_id
      ORDER BY contribution_score DESC, scored.user_id, scored.block_id
    `;
    const sessions = await prisma.authorshipCollaborationSession.findMany({
      where: { project_id: projectId },
      select: {
        user_id: true,
        authenticated_at: true,
        disconnected_at: true,
      },
    });

    const lastEvidenceAt = new Map(contributions.map((row: { user_id: string; user_last_evidence_at: Date }) => [row.user_id, row.user_last_evidence_at]));
    const sessionCounts = sessions.reduce((counts: Record<string, number>, item: any) => {
      counts[item.user_id] = (counts[item.user_id] ?? 0) + 1;
      return counts;
    }, {} as Record<string, number>);

    const sessionMinutes = sessions.reduce((counts: Record<string, number>, item: any) => {
      const end = item.disconnected_at ?? lastEvidenceAt.get(item.user_id) ?? item.authenticated_at;
      const minutes = Math.max(
        0,
        Math.round((end.getTime() - item.authenticated_at.getTime()) / 60_000)
      );
      counts[item.user_id] = (counts[item.user_id] ?? 0) + minutes;
      return counts;
    }, {} as Record<string, number>);

    return contributions.map((contribution: typeof contributions[number]) => ({
      userId: contribution.user_id,
      userName: contribution.full_name || contribution.email.split("@")[0] || "Unknown user",
      userEmail: contribution.email,
      avatarUrl: contribution.avatar_url,
      insertedChars: contribution.inserted_chars,
      deletedChars: contribution.deleted_chars,
      editCount: contribution.edit_count,
      serverObservedEdits: contribution.server_observed_edits,
      aiAssistedEdits: contribution.ai_assisted_edits,
      offlineEdits: 0,
      contributionScore: contribution.contribution_score,
      collaborationSessions: sessionCounts[contribution.user_id] ?? 0,
      evidenceCount: contribution.evidence_count,
      activeMinutes: sessionMinutes[contribution.user_id] ?? 0,
      firstContributionAt: contribution.first_contribution_at?.toISOString() ?? null,
      lastContributionAt: contribution.last_contribution_at?.toISOString() ?? null,
    }));
  }

  static async userCanAccessProject(projectId: string, userId: string): Promise<boolean> {
    const project = await prisma.project.findFirst({
      where: {
        id: projectId,
        OR: [
          { user_id: userId },
          { collaborators: { some: { user_id: userId } } },
          { workspace: { members: { some: { user_id: userId } } } },
        ],
      },
      select: { id: true },
    });
    return Boolean(project);
  }

  private static normalizeEvidenceInput(
    batch: AuthorshipEvidenceBatchPayload,
    evidence: AuthorshipEvidencePayload
  ): AuthorshipEvidencePayload {
    const clientBatch = batch.source !== "server_observed";
    const sanitized = clientBatch ? sanitizeClientEvidence(evidence) : evidence;
    const evidenceHash =
      sanitized.evidenceHash ??
      this.hashPayload({
        projectId: sanitized.projectId,
        userId: sanitized.userId,
        evidenceId: sanitized.evidenceId,
        evidenceType: sanitized.evidenceType,
        source: sanitized.source,
        eventTimestamp: sanitized.eventTimestamp,
        blockId: sanitized.blockId,
        insertedChars: sanitized.insertedChars,
        deletedChars: sanitized.deletedChars,
        payload: sanitized.payload,
      });

    const projectId = sanitized.projectId || batch.projectId;
    const blockId = sanitized.blockId?.trim() || "__document";

    return {
      ...sanitized,
      projectId,
      blockId,
      evidenceHash,
      serverReceivedAt: sanitized.serverReceivedAt ?? new Date().toISOString(),
    };
  }
}
