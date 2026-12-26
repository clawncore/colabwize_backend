import type { AuditJob, AuditReport } from "./types";
import type { VerificationResult } from "../types/citationAudit";

interface VerificationEvidenceInput {
    audit_job_id: string;
    reference_index: number | null;
    inline_start: number | null;
    inline_end: number | null;
    inline_text: string | null;
    status: string;
    message: string;
    evidence_json: unknown;
}

interface ScoreSnapshotInput {
    audit_job_id: string;
    integrity_index: number;
    compliance_score: number;
    score_breakdown: unknown;
    summary: unknown;
}

const isPersistenceEnabled = (): boolean => process.env.AUDIT_PERSISTENCE_ENABLED !== "false";

/**
 * Get the shared Prisma client singleton from src/lib/prisma.
 * This ensures we always use the properly configured client (with adapter, etc.)
 * rather than creating a separate bare PrismaClient instance.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function getPrismaClient(): any {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { prisma } = require("../lib/prisma");
    return prisma;
}

function getVerificationEvidence(job: AuditJob): VerificationEvidenceInput[] {
    const results = Array.isArray(job.report?.verificationResults)
        ? (job.report.verificationResults as VerificationResult[])
        : [];

    return results.map((result) => {
        const inlineStart = typeof result.inlineLocation?.start === "number" ? result.inlineLocation.start : null;
        const inlineEnd = typeof result.inlineLocation?.end === "number" ? result.inlineLocation.end : null;

        return {
            audit_job_id: job.auditId,
            reference_index: typeof result.referenceIndex === "number" ? result.referenceIndex : null,
            inline_start: inlineStart,
            inline_end: inlineEnd,
            inline_text: result.inlineLocation?.text ?? null,
            status: result.status,
            message: result.message,
            evidence_json: result,
        };
    });
}

function getScoreSnapshot(job: AuditJob): ScoreSnapshotInput | null {
    const report = job.report;
    if (!report || report.partial || report.summary.complianceScore === null) return null;

    return {
        audit_job_id: job.auditId,
        integrity_index: report.integrityIndex ?? report.summary.complianceScore,
        compliance_score: report.summary.complianceScore,
        score_breakdown: report.scoreBreakdown ?? null,
        summary: report.summary,
    };
}

async function persistJobReport(client: any, job: AuditJob, report: AuditReport) {

    const verificationEvidence = getVerificationEvidence(job);
    const scoreSnapshot = getScoreSnapshot(job);

    await client.auditReport.upsert({
        where: { audit_job_id: job.auditId },
        create: {
            audit_job_id: job.auditId,
            report_json: report,
        },
        update: {
            report_json: report,
        },
    });

    await client.verificationEvidence.deleteMany({ where: { audit_job_id: job.auditId } });
    if (verificationEvidence.length > 0) {
        await client.verificationEvidence.createMany({ data: verificationEvidence });
    }

    if (scoreSnapshot) {
        await client.integrityScoreSnapshot.create({
            data: scoreSnapshot,
        });
    }
}

export async function persistAuditJob(job: AuditJob): Promise<void> {
    if (!isPersistenceEnabled()) return;

    const client = getPrismaClient();
    if (!client.auditJob) {
        throw new Error("Audit persistence is unavailable");
    }
    // Publish the completed status and report together.
    await client.$transaction(async (transaction: any) => {
        await transaction.auditJob.upsert({
            where: { id: job.auditId },
            create: {
                id: job.auditId,
                user_id: job.userId || null,
                project_id: job.projectId || null,
                document_id: job.documentId || null,
                status: job.status,
                current_stage: job.currentStage,
                progress: job.progress,
                started_at: new Date(job.startedAt),
                completed_at: job.completedAt ? new Date(job.completedAt) : null,
                error: job.error || null,
            },
            update: {
                status: job.status,
                current_stage: job.currentStage,
                progress: job.progress,
                completed_at: job.completedAt ? new Date(job.completedAt) : null,
                error: job.error || null,
            },
        });

        if (job.report && job.status === "COMPLETED") {
            await persistJobReport(transaction, job, job.report);
        }
    });
}

export function persistAuditJobInBackground(job: AuditJob) {
    persistAuditJob(job).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "Unknown persistence error";
        console.error(`[AuditPersistence] Failed to persist job ${job.auditId}:`, message);
    });
}

/**
 * Load a job (+ report) from Prisma. Used when the in-memory Map misses
 * (restart, multi-instance, client resume).
 */
export async function loadAuditJobFromDatabase(auditId: string): Promise<AuditJob | null> {
    if (!isPersistenceEnabled()) return null;

    const client = getPrismaClient();
    if (!client.auditJob) return null;

    try {
        const row = await client.auditJob.findUnique({
            where: { id: auditId },
            include: { report: { select: { report_json: true } } },
        });
        if (!row) return null;

        return mapPersistedRowToJob(row);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : "Unknown load error";
        console.error(`[AuditPersistence] Failed to load job ${auditId}:`, message);
        return null;
    }
}

/**
 * Latest completed audit for a document (or project if documentId omitted).
 */
export async function loadLatestAuditJob(params: {
    documentId?: string;
    projectId?: string;
    userId?: string;
}): Promise<AuditJob | null> {
    if (!isPersistenceEnabled()) return null;

    const client = getPrismaClient();
    if (!client.auditJob) return null;

    const where: Record<string, unknown> = { status: "COMPLETED" };
    if (params.documentId) where.document_id = params.documentId;
    if (params.projectId) where.project_id = params.projectId;
    if (params.userId) where.user_id = params.userId;
    if (!params.documentId && !params.projectId) return null;

    try {
        const row = await client.auditJob.findFirst({
            where,
            orderBy: [{ completed_at: "desc" }, { created_at: "desc" }],
            include: { report: { select: { report_json: true } } },
        });
        if (!row) return null;
        return mapPersistedRowToJob(row);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : "Unknown load error";
        console.error("[AuditPersistence] Failed to load latest job:", message);
        return null;
    }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapPersistedRowToJob(row: any): AuditJob {
    let status = row.status as AuditJob["status"];
    let error = row.error as string | undefined;

    // Orphaned RUNNING rows after restart cannot continue — surface as failed.
    if (status === "RUNNING") {
        status = "FAILED";
        error = error || "Audit interrupted (server restart). Please re-run the citation audit.";
    }

    return {
        auditId: row.id,
        documentId: row.document_id || "",
        projectId: row.project_id || "",
        userId: row.user_id || undefined,
        status,
        progress: typeof row.progress === "number" ? row.progress : 0,
        currentStage: row.current_stage || "UNKNOWN",
        startedAt: row.started_at ? new Date(row.started_at).toISOString() : new Date().toISOString(),
        completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
        error,
        report: (row.report?.report_json as AuditReport) ?? null,
    };
}

/**
 * Lightweight status-only persistence for intermediate pipeline stages.
 * Only writes status/progress/stage — NOT the full report JSON.
 * This reduces DB write volume by ~80% during audit execution.
 * Full report persistence only happens on completion/failure via persistAuditJobInBackground.
 */
export function persistAuditJobStatusInBackground(job: AuditJob) {
    if (!isPersistenceEnabled()) return;

    const client = getPrismaClient();
    if (!client.auditJob) {
        return; // Persistence not available (e.g. Prisma client not regenerated)
    }
    return client.auditJob.upsert({
        where: { id: job.auditId },
        create: {
            id: job.auditId,
            user_id: job.userId || null,
            project_id: job.projectId || null,
            document_id: job.documentId || null,
            status: job.status,
            current_stage: job.currentStage,
            progress: job.progress,
            started_at: new Date(job.startedAt),
            completed_at: job.completedAt ? new Date(job.completedAt) : null,
            error: job.error || null,
            // No report field on create for intermediate stages
        },
        update: {
            status: job.status,
            current_stage: job.currentStage,
            progress: job.progress,
            completed_at: job.completedAt ? new Date(job.completedAt) : null,
            error: job.error || null,
            // No report field on update for intermediate stages
        },
    }).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "Unknown persistence error";
        console.error(`[AuditPersistence] Failed to persist job status ${job.auditId}:`, message);
    });
}
