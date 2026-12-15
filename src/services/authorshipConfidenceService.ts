import { prisma } from "../lib/prisma";
import logger from "../monitoring/logger";
import { AuthorshipConfidenceReportPayload } from "../types/authorshipEvidence";
import {
  ScoreEvent,
  ScoreSocketSession,
  scoreAuthorship,
} from "./authorshipScore";

export class AuthorshipConfidenceService {
  static async generateProjectReport(
    projectId: string,
    userId: string
  ): Promise<AuthorshipConfidenceReportPayload> {
    const report = await this.evaluate(projectId, userId);
    await this.persistAnomalies(projectId, userId, report);

    const saved = await prisma.authorshipConfidenceReport.create({
      select: { id: true },
      data: {
        project_id: projectId,
        user_id: userId,
        report_json: report,
        attribution_confidence: report.attributionConfidence.score,
        contribution_confidence: report.contributionConfidence.score,
        collaboration_clarity: report.collaborationClarity.score,
        evidence_completeness: report.evidenceCompleteness.score,
        ai_transparency: report.aiAssistanceTransparency.score,
        anomaly_risk: report.anomalyRisk.score,
        overall_reliability: report.overallReliability.label,
        generated_at: new Date(report.generatedAt),
      },
    });

    logger.info("Authorship confidence report generated", {
      reportId: saved.id,
      projectId,
      userId,
      overallReliability: report.overallReliability.label,
    });

    return report;
  }

  static async evaluate(
    projectId: string,
    userId: string
  ): Promise<AuthorshipConfidenceReportPayload> {
    const [evidence, socketSessions] = await Promise.all([
      prisma.authorshipEvidence.findMany({
        where: { project_id: projectId },
        orderBy: { server_received_at: "asc" },
        select: {
          user_id: true, evidence_type: true, source: true, strength: true,
          inserted_chars: true, deleted_chars: true, edit_count: true, ai_assisted: true,
          event_timestamp: true, server_received_at: true, payload: true,
          batch: { select: { session_id: true, source: true } },
          collaborationSession: { select: { server_session_id: true } },
        },
      }),
      prisma.authorshipCollaborationSession.findMany({
        where: { project_id: projectId },
        select: { user_id: true, server_session_id: true, authenticated_at: true, disconnected_at: true },
      }),
    ]);

    type EvidenceItem = {
      user_id: string | null;
      evidence_type: string;
      source: string;
      strength: string;
      inserted_chars: number;
      deleted_chars: number;
      edit_count: number;
      ai_assisted: boolean;
      event_timestamp: Date | null;
      server_received_at: Date;
      payload: unknown;
      batch: { session_id: string | null; source: string } | null;
      collaborationSession: { server_session_id: string } | null;
    };
    type SocketSessionItem = {
      user_id: string;
      server_session_id: string;
      authenticated_at: Date;
      disconnected_at: Date | null;
    };
    const events: ScoreEvent[] = (evidence as EvidenceItem[])
      .filter((item: EvidenceItem) => item.user_id)
      .map((item: EvidenceItem) => {
        const payload = item.payload && typeof item.payload === "object" && !Array.isArray(item.payload)
          ? item.payload as Record<string, unknown>
          : null;
        const fromServerBatch = item.batch?.source === "server_observed";
        const received = fromServerBatch && typeof payload?.serverReceivedAt === "string"
          ? Date.parse(payload.serverReceivedAt)
          : NaN;
        return {
          userId: item.user_id as string,
          evidenceType: item.evidence_type,
          source: item.source,
          strength: item.strength,
          insertedChars: item.inserted_chars,
          deletedChars: item.deleted_chars,
          editCount: item.edit_count,
          aiAssisted: item.ai_assisted,
          at: item.event_timestamp ?? (Number.isFinite(received) ? new Date(received) : item.server_received_at),
          sessionId: item.collaborationSession?.server_session_id ??
            (fromServerBatch ? item.batch?.session_id : null),
          payload,
        };
      });
    const sessions: ScoreSocketSession[] = (socketSessions as SocketSessionItem[]).map((session: SocketSessionItem) => ({
      userId: session.user_id,
      sessionId: session.server_session_id,
      authenticatedAt: session.authenticated_at,
      disconnectedAt: session.disconnected_at,
    }));

    return scoreAuthorship({
      projectId,
      userId,
      generatedAt: new Date().toISOString(),
      events,
      socketSessions: sessions,
    });
  }

  static async getLatestReport(projectId: string, userId: string) {
    const report = await prisma.authorshipConfidenceReport.findFirst({
      where: { project_id: projectId, user_id: userId },
      orderBy: { generated_at: "desc" },
    });

    return report?.report_json as AuthorshipConfidenceReportPayload | null;
  }

  private static async persistAnomalies(
    projectId: string,
    userId: string,
    report: AuthorshipConfidenceReportPayload
  ) {
    await prisma.authorshipAnomaly.deleteMany({
      where: {
        project_id: projectId,
        user_id: userId,
        anomaly_type: { startsWith: "pipeline:" },
      },
    });

    if (report.anomalyRisk.flags.length === 0) return;

    await prisma.authorshipAnomaly.createMany({
      data: report.anomalyRisk.flags.map((flag) => ({
        project_id: projectId,
        user_id: userId,
        anomaly_type: flag.type,
        severity: flag.severity,
        score: report.anomalyRisk.score,
        message: flag.message,
        metadata: { source: "pipeline" },
      })),
    });
  }
}
