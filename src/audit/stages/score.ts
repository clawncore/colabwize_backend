import { AuditJob, AuditContext, AuditPipelineStage } from "../types";

type BreakdownRow = {
    id: string;
    label: string;
    count: number;
    penalty: number;
    impact: string;
};

/**
 * Stage: Score Finalization
 *
 * Single authority for the integrity index after all stages have run.
 * Recomputes from scoreBreakdown (verification) plus late-stage issue types
 * (style / URL) so the UI "How the score was reached" matches the number.
 */
export const ScoreStage: AuditPipelineStage = {
    name: "SCORE_GENERATION",
    weight: 5,
    execute: async (job: AuditJob, _context: AuditContext) => {
        const report = job.report!;
        const existing = Array.isArray(report.scoreBreakdown)
            ? ([...report.scoreBreakdown] as BreakdownRow[])
            : [];

        const byId = new Map<string, BreakdownRow>();
        for (const row of existing) {
            if (row?.id) byId.set(row.id, { ...row });
        }

        const formattingErrors = report.issues.filter(
            (i) => i.category === "FORMATTING" || i.type?.includes("STYLE") || i.type?.includes("FORMAT"),
        ).length;
        const urlIssues = report.issues.filter(
            (i) => i.category === "URL" || i.type === "INVALID_URL",
        ).length;

        // Prefer issue counts from later stages when they exceed the provisional tally
        if (formattingErrors > 0) {
            const prior = byId.get("formatting")?.count ?? 0;
            const count = Math.max(prior, formattingErrors);
            byId.set("formatting", {
                id: "formatting",
                label: "Style / Formatting Issues",
                count,
                penalty: parseFloat((count * 1.5).toFixed(2)),
                impact: "MINOR",
            });
            report.summary.formattingErrors = count;
        }

        if (urlIssues > 0) {
            const prior = byId.get("invalid_urls");
            const count = Math.max(prior?.count ?? 0, urlIssues);
            byId.set("invalid_urls", {
                id: "invalid_urls",
                label: "Invalid/Broken URLs",
                count,
                penalty: parseFloat((count * 2.5).toFixed(2)),
                impact: "MAJOR",
            });
            report.summary.invalidUrls = count;
        }

        // Drop zero-penalty legacy duplicate row from the visible breakdown sum
        // but keep provider_issues (0) for transparency.
        const penalties = Array.from(byId.values()).filter(
            (row) => row.id !== "unverified" || row.count > 0,
        );

        if (report.partial) {
            report.integrityIndex = undefined;
            report.summary.complianceScore = null;
            return;
        }

        const totalPenalty = penalties.reduce((sum, p) => sum + (Number(p.penalty) || 0), 0);
        const finalScore = parseFloat(Math.max(0, Math.min(100, 100 - totalPenalty)).toFixed(2));

        report.scoreBreakdown = penalties;
        report.summary.complianceScore = finalScore;
        report.integrityIndex = finalScore;

        console.log(
            `[Stage] SCORE_GENERATION: Final Compliance Score ${finalScore}/100 (penalty ${totalPenalty.toFixed(2)}).`,
        );
    },
};
