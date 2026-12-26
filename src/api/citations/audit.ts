import express, { Request, Response } from "express";
import { AuditRequest } from "../../types/citationAudit";
import { runUnifiedAudit } from "../../audit/unified-audit";
import { BillingGateway, BillingError } from "../../billing/BillingGateway";

const router = express.Router();

/**
 * @deprecated Prefer `POST /api/audit/start` (async SSE) for editor audits.
 *
 * Kept for older sync clients. Delegates to the same stage pipeline via
 * `runUnifiedAudit` and returns the full pipeline AuditReport (plus forensic
 * extras) — no separate scoring or fabricated verification statuses.
 */
router.post("/audit", async (req: Request, res: Response) => {
    console.log("\n\n[DEPRECATED] /api/citations/audit called — delegating to unified audit.\n");

    try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith("Bearer ")) {
            return res.status(401).json({ error: "Missing or invalid authorization header" });
        }

        const { getSupabaseClient } = await import("../../lib/supabase/client.js");
        const token = authHeader.substring(7);
        let userId: string;

        try {
            const client = await getSupabaseClient();
            if (!client) throw new Error("Supabase client missing");
            const { data: { user }, error } = await client.auth.getUser(token);
            if (error || !user) throw new Error("Invalid token");
            userId = user.id;
        } catch {
            return res.status(401).json({ error: "Invalid or expired token" });
        }

        const {
            declaredStyle,
            patterns,
            wordCount,
            documentId,
            projectId,
        } = req.body as AuditRequest & {
            wordCount?: number;
            documentId?: string;
            projectId?: string;
            docState?: unknown;
        };

        const docWordCount = wordCount || 1000;
        const docState =
            (req.body as { docState?: unknown }).docState ??
            (patterns
                ? { content: [{ type: "paragraph", text: patterns.map((p) => p.text).join(" ") }] }
                : null);

        let unifiedReport;
        try {
            unifiedReport = await BillingGateway.withFeature(
                userId,
                "citation_audit",
                { wordCount: docWordCount },
                () =>
                    runUnifiedAudit({
                        documentId: documentId ?? "unknown",
                        projectId: projectId ?? "unknown",
                        userId,
                        style: declaredStyle,
                        includeForensic: true,
                        includeSemantic: true,
                        docState,
                    }),
            );
        } catch (e: unknown) {
            if (e instanceof BillingError) {
                const status = e.code === "INSUFFICIENT_CREDITS" ? 402 : 403;
                return res.status(status).json({
                    success: false,
                    message: "Plan limit reached",
                    code: e.code,
                    ...e.data,
                });
            }
            throw e;
        }

        // Pass through the same AuditReport shape the editor SSE path uses.
        const pipelineReport = unifiedReport.pipelineReport;
        const report = {
            ...pipelineReport,
            style: declaredStyle ?? pipelineReport.metadata?.style,
            timestamp: unifiedReport.timestamp.toISOString(),
            integrityIndex:
                pipelineReport.partial ? null : pipelineReport.integrityIndex ?? pipelineReport.summary?.complianceScore ?? null,
            // Forensic extras for clients that still expect them on this route
            forensic: unifiedReport.forensic,
            unified: unifiedReport,
            warnings: unifiedReport.warnings,
            errors: unifiedReport.errors,
        };

        res.setHeader("Deprecation", "true");
        res.setHeader("Sunset", new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toUTCString());
        res.setHeader("Link", '</api/audit/start>; rel="successor-version"');

        return res.status(200).json(report);
    } catch (error) {
        console.error("Audit Backend Error:", error);
        return res.status(500).json({ error: "Internal Audit Error" });
    }
});

/**
 * POST /api/citations/audit/unified
 *
 * Sync unified audit: same stages as `/api/audit/start`, plus optional forensic
 * layer. Prefer async `/api/audit/start` for editor UX.
 */
router.post("/audit/unified", async (req: Request, res: Response) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith("Bearer ")) {
            return res.status(401).json({ success: false, error: "Missing or invalid authorization header" });
        }

        const { getSupabaseClient } = await import("../../lib/supabase/client.js");
        const token = authHeader.substring(7);
        let userId: string;

        try {
            const client = await getSupabaseClient();
            if (!client) throw new Error("Supabase client missing");
            const { data: { user }, error } = await client.auth.getUser(token);
            if (error || !user) throw new Error("Invalid token");
            userId = user.id;
        } catch {
            return res.status(401).json({ success: false, error: "Invalid or expired token" });
        }

        const { documentId, projectId, style, includeForensic, includeSemantic, docState } =
            req.body as {
                documentId?: string;
                projectId?: string;
                style?: string;
                includeForensic?: boolean;
                includeSemantic?: boolean;
                docState?: unknown;
            };

        if (!documentId || !projectId) {
            return res.status(400).json({ success: false, error: "Missing documentId or projectId" });
        }

        const docWordCount = (req.body as { wordCount?: number })?.wordCount;

        try {
            const unifiedReport = await BillingGateway.withFeature(
                userId,
                "citation_audit",
                { wordCount: docWordCount },
                () =>
                    runUnifiedAudit({
                        documentId,
                        projectId,
                        userId,
                        style,
                        includeForensic,
                        includeSemantic,
                        docState,
                    }),
            );

            return res.status(200).json({ success: true, data: unifiedReport });
        } catch (e: unknown) {
            if (e instanceof BillingError) {
                const status = e.code === "INSUFFICIENT_CREDITS" ? 402 : 403;
                return res.status(status).json({
                    success: false,
                    message: "Plan limit reached",
                    code: e.code,
                    ...e.data,
                });
            }
            throw e;
        }
    } catch (error) {
        console.error("Unified Audit Backend Error:", error);
        return res.status(500).json({ success: false, error: "Internal Unified Audit Error" });
    }
});

export default router;
