import express, { Request, Response } from "express";
import { startAudit, getJobState, resolveJobState } from "./pipeline";
import { loadLatestAuditJob } from "./persistence";
import { createClient } from "@supabase/supabase-js";
import { BillingGateway, BillingError } from "../billing/BillingGateway";
import { authenticateExpressRequest } from "../middleware/auth";

const router = express.Router();

/**
 * POST /api/audit/start
 * Kicks off a background citation audit job.
 * Returns { auditId } immediately.
 * NOTE: this router is mounted WITHOUT the global header-auth middleware
 * (see main-server.ts) because GET /progress is an EventSource stream and
 * browsers cannot set Authorization headers on EventSource. Each route
 * below authenticates itself: /start and /job via header auth, /progress
 * via ?token= verification.
 */
router.post("/start", authenticateExpressRequest, async (req, res) => {
    try {
        const userId = (req as unknown as { user?: { id?: string } }).user?.id || "";
        const { documentId, projectId, docState, style } = req.body as {
            documentId?: unknown;
            projectId?: unknown;
            docState?: unknown;
            style?: unknown;
        };

        if (!documentId || !projectId || !docState) {
            return res.status(400).json({ success: false, error: "Missing documentId, projectId, or docState fields" });
        }

        let eventId: string;
        try {
            const hold = await BillingGateway.hold(userId, "citation_audit");
            eventId = hold.eventId;
        } catch (billingError: unknown) {
            if (billingError instanceof BillingError) {
                const status = billingError.code === "INSUFFICIENT_CREDITS" ? 402 : 403;
                return res.status(status).json({
                    success: false,
                    message: billingError.message,
                    code: billingError.code,
                    ...billingError.data,
                });
            }
            const message = billingError instanceof Error ? billingError.message : "Billing hold failed";
            console.error("[AuditEngine] Billing hold failed:", message);
            return res.status(503).json({ success: false, error: "Citation audit billing is temporarily unavailable." });
        }

        const auditId = startAudit(
            String(documentId),
            String(projectId),
            docState,
            typeof style === "string" ? style : "APA",
            userId,
            {
                confirm: () => BillingGateway.confirm(eventId),
                release: () => BillingGateway.release(eventId, "Citation audit did not produce a complete report"),
            },
        );
        return res.status(202).json({ success: true, data: { auditId }, message: "Audit background job queued." });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : "Audit start failed";
        console.error("[AuditEngine] Failed to start task:", error);
        return res.status(500).json({ success: false, error: message });
    }
});

/**
 * GET /api/audit/progress/:auditId
 * Server-Sent Events (SSE) route to stream real-time progress.
 * Auth token arrives as ?token= query param since EventSource cannot set headers.
 * Polls memory first, then persisted jobs (restart / resume safe).
 */
router.get("/progress/:auditId", async (req, res) => {
    const { auditId } = req.params;
    const tokenParam = req.query.token as string | undefined;

    if (!tokenParam) {
        return res.status(401).json({ success: false, error: "Missing auth token" });
    }

    try {
        const supabase = createClient(
            process.env.SUPABASE_URL || "",
            process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || "",
        );
        const { data, error } = await supabase.auth.getUser(tokenParam);
        if (error || !data.user) {
            return res.status(401).json({ success: false, error: "Unauthorized" });
        }
    } catch (authError) {
        console.error("[AuditSSE] Token verification error:", authError);
        return res.status(401).json({ success: false, error: "Token verification failed" });
    }

    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    res.write("data: connected\n\n");

    let isClosed = false;
    let missCount = 0;
    const MAX_MISSES = 20; // ~5s of misses before giving up (250ms poll)

    const emit = (job: NonNullable<Awaited<ReturnType<typeof resolveJobState>>>) => {
        res.write(
            `data: ${JSON.stringify({
                auditId: job.auditId,
                status: job.status,
                progress: job.progress,
                currentStage: job.currentStage,
                error: job.error,
                report: job.status === "COMPLETED" ? job.report : undefined,
            })}\n\n`,
        );
    };

    const poll = async () => {
        if (isClosed) return;

        try {
            const job = await resolveJobState(auditId);

            if (!job) {
                // Brief grace for race between /start response and first persist.
                missCount += 1;
                if (missCount >= MAX_MISSES) {
                    res.write(`data: ${JSON.stringify({ error: "Job not found" })}\n\n`);
                    clearInterval(interval);
                    res.end();
                }
                return;
            }

            missCount = 0;
            emit(job);

            if (job.status === "COMPLETED" || job.status === "FAILED") {
                clearInterval(interval);
                res.end();
            }
        } catch (pollError) {
            console.error("[AuditSSE] Poll error:", pollError);
        }
    };

    const interval = setInterval(() => {
        void poll();
    }, 250);

    // Immediate first poll
    void poll();

    req.on("close", () => {
        isClosed = true;
        clearInterval(interval);
    });
});

/**
 * GET /api/audit/job/:auditId
 * Memory first, then persisted job with real status/progress/error/report.
 */
router.get("/job/:auditId", authenticateExpressRequest, async (req: Request, res: Response) => {
    try {
        const { auditId } = req.params as { auditId: string };
        const cached = getJobState(auditId);

        if (cached) {
            return res.json({
                success: true,
                data: {
                    auditId: cached.auditId,
                    status: cached.status,
                    progress: cached.progress,
                    currentStage: cached.currentStage,
                    error: cached.error ?? null,
                    report: cached.report ?? null,
                    source: "memory" as const,
                },
            });
        }

        const persisted = await resolveJobState(auditId);
        if (!persisted) {
            return res.status(404).json({
                success: false,
                error: "Audit job not found in memory or persisted store",
            });
        }

        return res.json({
            success: true,
            data: {
                auditId: persisted.auditId,
                status: persisted.status,
                progress: persisted.progress,
                currentStage: persisted.currentStage,
                error: persisted.error ?? null,
                report: persisted.report ?? null,
                source: "database" as const,
            },
        });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : "Failed to fetch audit job";
        console.error("[AuditEngine] GET /job failed:", error);
        return res.status(500).json({ success: false, error: message });
    }
});

/**
 * GET /api/audit/latest?documentId=&projectId=
 * Latest completed audit report for dashboard / resume.
 */
router.get("/latest", authenticateExpressRequest, async (req: Request, res: Response) => {
    try {
        const documentId = typeof req.query.documentId === "string" ? req.query.documentId : undefined;
        const projectId = typeof req.query.projectId === "string" ? req.query.projectId : undefined;
        const userId = (req as unknown as { user?: { id?: string } }).user?.id;

        if (!documentId && !projectId) {
            return res.status(400).json({
                success: false,
                error: "Provide documentId and/or projectId",
            });
        }

        const job = await loadLatestAuditJob({ documentId, projectId, userId });
        if (!job) {
            return res.status(404).json({
                success: false,
                error: "No completed audit found",
            });
        }

        return res.json({
            success: true,
            data: {
                auditId: job.auditId,
                status: job.status,
                progress: job.progress,
                currentStage: job.currentStage,
                error: job.error ?? null,
                report: job.report ?? null,
                completedAt: job.completedAt,
                documentId: job.documentId,
                projectId: job.projectId,
                source: "database" as const,
            },
        });
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : "Failed to fetch latest audit";
        console.error("[AuditEngine] GET /latest failed:", error);
        return res.status(500).json({ success: false, error: message });
    }
});

export default router;
