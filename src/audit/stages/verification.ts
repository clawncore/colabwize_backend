import { v4 as uuidv4 } from "uuid";
import { AuditIssueCategory, AuditJob, AuditContext, AuditPipelineStage, ExtractedReference } from "../types";
import { CitationMatcher } from "../../services/citationAudit/citationMatcher";
import { ExternalVerificationService } from "../../services/citationAudit/externalVerification";
import { resolveLibraryPairs } from "../../services/citationAudit/libraryBackbone";
import { VerificationResult } from "../../types/citationAudit";

/**
 * Stage: Database Verification
 * Replaces the basic "map.ts" logic with intelligent cross-referencing and
 * external DB checks (CrossRef, PubMed, arXiv) to detect hallucinations.
 */
export const VerificationStage: AuditPipelineStage = {
    name: "DB_VERIFICATION",
    weight: 30, // Heavier weight since we are making external DB calls
    execute: async (job: AuditJob, context: AuditContext) => {
        const { citations, bibliography } = context;

        // Resolve library ids first, then try unambiguous matches for unlinked citations.
        const pairs = await resolveLibraryPairs(job.projectId, citations, bibliography);

        // Update the context mapping for later stages
        const refMap = new Map<string, ExtractedReference>();
        bibliography.forEach(ref => {
            if (ref.id) refMap.set(ref.id, ref);
        });
        context.citationIdMap = refMap;

        const verificationResults: VerificationResult[] = await ExternalVerificationService.verifyCitationPairs(pairs, context.userId);

        // Map a library id back onto the bibliography entry that carries the same id.
        verificationResults.forEach((res, idx) => {
            const libraryId = pairs[idx].reference?.libraryId;
            const bibIndex = libraryId ? bibliography.findIndex((ref) => ref.id === libraryId) : pairs[idx].reference?.index ?? -1;
            res.referenceIndex = bibIndex >= 0 ? bibIndex : undefined;
            (res as VerificationResult & { citationId?: string }).citationId = pairs[idx]?.inline.citationId;
        });

        // 6. Calculate stats and map flags (status taxonomy — never treat outages as fabrication)
        let confirmed = 0;
        let notFound = 0;
        let mismatches = 0;
        let providerIssues = 0;
        let insufficient = 0;
        let retracted = 0;
        let fabricationSignals = 0;
        let unsupported = 0;

        job.report!.flags = [];
        job.report!.issues = job.report!.issues || [];

        let brokenCitations = 0;

        verificationResults.forEach((res, idx) => {
            const location = { startPos: res.inlineLocation.start, endPos: res.inlineLocation.end };
            const citationText = res.inlineLocation.text;
            const pair = pairs[idx];

            if (res.status === "VERIFIED") {
                if (res.semanticSupport?.status !== "DISPUTED") {
                    confirmed++;
                } else {
                    unsupported++;
                }
                return;
            }

            if (res.status === "RETRY_REQUIRED" || res.status === "PROVIDER_ERROR" || res.status === "RATE_LIMITED") {
                providerIssues++;
                job.report!.issues.push({
                    id: uuidv4(),
                    category: "VERIFICATION",
                    type: "PROVIDER_UNAVAILABLE",
                    severity: "INFO",
                    location,
                    message: res.message,
                    suggestedFix: "Retry the audit when academic databases are available. This does not count against integrity.",
                    autoFixAvailable: false,
                    citationText,
                });
                return;
            }

            if (res.status === "INSUFFICIENT_INFO" || res.status === "INSUFFICIENT_EVIDENCE") {
                insufficient++;
                job.report!.issues.push({
                    id: uuidv4(),
                    category: "VERIFICATION",
                    type: "INSUFFICIENT_EVIDENCE",
                    severity: "MINOR",
                    location,
                    message: res.message,
                    suggestedFix: "Add a DOI, fuller title, or library metadata, then re-run the audit.",
                    suggestedItems: res.suggestedMatches,
                    autoFixAvailable: true,
                    action: "SEARCH",
                    citationText,
                });
                return;
            }

            if (res.status === "METADATA_MISMATCH") {
                mismatches++;
                brokenCitations++;
                job.report!.issues.push({
                    id: uuidv4(),
                    category: "VERIFICATION",
                    type: "METADATA_MISMATCH",
                    severity: "MAJOR",
                    location,
                    message: res.message,
                    suggestedFix: "Update the citation metadata to match the database record, or search for the correct source.",
                    suggestedItems: res.suggestedMatches,
                    autoFixAvailable: true,
                    action: "SEARCH",
                    citationText,
                    selectedSource: res.foundPaper
                        ? { title: res.foundPaper.title, doi: res.foundPaper.doi, url: res.foundPaper.url }
                        : undefined,
                });
                return;
            }

            if (res.status === "RETRACTED") {
                retracted++;
                brokenCitations++;
                job.report!.issues.push({
                    id: uuidv4(),
                    category: "VERIFICATION",
                    type: "RETRACTED_REFERENCE",
                    severity: "CRITICAL",
                    location,
                    message: res.message,
                    suggestedFix: "Remove this citation or replace it with a non-retracted source.",
                    autoFixAvailable: true,
                    action: "REMOVE",
                    citationText,
                });
                return;
            }

            if (res.status === "POTENTIAL_FABRICATION") {
                fabricationSignals++;
                brokenCitations++;
                job.report!.flags!.push({
                    ruleId: "POTENTIAL_FABRICATION",
                    message: res.message,
                    anchor: res.inlineLocation,
                    reason: "Strong fabrication signal from verification.",
                    action: "Provide a real reference or remove the citation.",
                });
                job.report!.issues.push({
                    id: uuidv4(),
                    category: "VERIFICATION",
                    type: "POTENTIAL_FABRICATION",
                    severity: "CRITICAL",
                    location,
                    message: res.message,
                    suggestedFix: "Remove or replace with a verified academic source.",
                    suggestedItems: res.suggestedMatches,
                    autoFixAvailable: true,
                    action: "REMOVE",
                    citationText,
                });
                return;
            }

            if (res.status === "UNMATCHED_REFERENCE") {
                brokenCitations++;
                job.report!.issues.push({
                    id: uuidv4(),
                    category: "MAPPING",
                    type: "BROKEN_REFERENCE",
                    severity: "MAJOR",
                    location,
                    message: res.message,
                    suggestedFix: pair?.inline.citationId
                        ? "The citation id is missing from this project's library. Insert the source again from the citation library."
                        : "Check the bibliography for a unique matching entry or link this citation to a library source.",
                    suggestedItems: res.suggestedMatches,
                    autoFixAvailable: true,
                    action: "SEARCH",
                    citationText,
                });
                return;
            }

            // NOT_FOUND / VERIFICATION_FAILED (legacy) — not found, not fabrication
            if (res.status === "NOT_FOUND" || res.status === "VERIFICATION_FAILED" || res.status === "UNVERIFIED") {
                notFound++;
                brokenCitations++;
                job.report!.flags!.push({
                    ruleId: "UNVERIFIED_SOURCE",
                    message: res.message,
                    anchor: res.inlineLocation,
                    reason: "Source could not be found in academic databases.",
                    action: "Provide a real reference or remove the citation.",
                });
                job.report!.issues.push({
                    id: uuidv4(),
                    category: "VERIFICATION",
                    type: "UNVERIFIED_SOURCE",
                    severity: "CRITICAL",
                    location,
                    message: res.message,
                    suggestedFix: "Search for a matching source or remove the citation.",
                    suggestedItems: res.suggestedMatches,
                    autoFixAvailable: true,
                    action: "SEARCH",
                    citationText,
                });
                return;
            }

            mismatches++;
        });

        // Alias for score breakdown labels
        const hallucinations = fabricationSignals; // only real fabrication signals

        job.report!.verificationResults = verificationResults;
        job.report!.citationRecords = pairs.map((pair, index) => {
            const result = verificationResults[index];
            return {
                citationId: pair.inline.citationId || null,
                label: pair.inline.text,
                position: { start: pair.inline.start, end: pair.inline.end },
                link: pair.reference?.libraryId ? "library-id" : "unlinked",
                library: pair.reference
                    ? {
                        id: pair.reference.libraryId,
                        title: pair.reference.extractedTitle,
                        author: pair.reference.extractedAuthor,
                        year: pair.reference.extractedYear,
                        doi: pair.reference.extractedDOI,
                        journal: pair.reference.journal,
                        abstract: pair.reference.abstract,
                    }
                    : null,
                database: result?.foundPaper
                    ? {
                        name: result.foundPaper.database,
                        title: result.foundPaper.title,
                        year: result.foundPaper.year,
                        authors: result.foundPaper.authors,
                        url: result.foundPaper.url,
                        abstract: result.foundPaper.abstract,
                    }
                    : null,
                status: result?.status || "UNVERIFIED",
                similarity: result?.similarity ?? null,
                notes: result?.issues || [],
                message: result?.message || "",
                otherHits: result?.suggestedMatches || [],
            };
        });

        // --- NEW V2 METRICS ---
        const startTime = Date.now();

        // 1. Uncited References
        const citedIndices = new Set(verificationResults.map(r => r.referenceIndex).filter(idx => idx !== undefined));
        const uncitedEntries = bibliography.filter((_, idx) => !citedIndices.has(idx));

        // 2. Duplicate Detection
        const duplicates: Array<{ entry1: ExtractedReference; entry2: ExtractedReference; index1: number; index2: number }> = [];
        const extractedMetas = bibliography.map((ref, idx) => ({
            index: idx,
            title: CitationMatcher.extractTitle(ref.text)?.toLowerCase().trim(),
            doi: CitationMatcher.extractDOI(ref.text)?.toLowerCase().trim(),
            year: CitationMatcher.extractYear(ref.text)
        }));

        for (let i = 0; i < extractedMetas.length; i++) {
            for (let j = i + 1; j < extractedMetas.length; j++) {
                const a = extractedMetas[i];
                const b = extractedMetas[j];
                const doiMatch = a.doi && b.doi && a.doi === b.doi;
                const titleMatch = a.title && b.title && a.title === b.title && a.year === b.year;
                if (doiMatch || titleMatch) {
                    duplicates.push({ entry1: bibliography[i], entry2: bibliography[j], index1: i, index2: j });
                }
            }
        }

        // 3. Source Health & URL Validation
        let peerReviewed = 0;
        let webSources = 0;
        let unknownSources = 0;
        let invalidUrls = 0;

        const urlRegex = /https?:\/\/[^\s$.?#].[^\s]*/gi;

        bibliography.forEach((ref, index) => {
            const sourceText = ref.text;
            const hasDoi = !!CitationMatcher.extractDOI(sourceText);
            const urls = sourceText.match(urlRegex);

            const isVerified = verificationResults.some(
                (r) => r.referenceIndex === index && r.status === "VERIFIED",
            );

            if (isVerified || hasDoi) {
                peerReviewed++;
            } else if (urls && urls.length > 0) {
                webSources++;
                urls.forEach((u: string) => {
                    if (u.length < 10 || !u.includes(".")) invalidUrls++;
                });
            } else {
                unknownSources++;
            }
        });

        // Provisional score — ScoreStage recomputes after later stages fold in.
        const checked = confirmed + unsupported + mismatches + notFound + retracted + fabricationSignals;
        job.report!.verificationCoverage = { checked, total: citations.length };
        if (providerIssues > 0 || checked === 0) job.report!.partial = true;

        const totalCitations = Math.max(1, citations.length);
        const totalBib = Math.max(1, bibliography.length);

        const notFoundPenaltyEach = Math.min(8, 60 / totalCitations);
        const mismatchPenaltyEach = Math.min(5, 30 / totalCitations);
        const retractedPenaltyEach = Math.min(12, 80 / totalCitations);
        const fabricationPenaltyEach = Math.min(15, 90 / totalCitations);
        const uncitedPenaltyEach = Math.min(2, 10 / totalBib);
        const dupPenaltyEach = Math.min(3, 15 / totalBib);
        const urlPenaltyEach = 2.5;
        // Provider outages: 0 integrity penalty (explainable row only)

        const unmatchedCount = Math.max(
            0,
            brokenCitations - notFound - mismatches - retracted - fabricationSignals,
        );

        const penalties: Array<{
            id: string;
            label: string;
            count: number;
            penalty: number;
            impact: AuditIssueCategory | string;
        }> = [
            {
                id: "fabrication",
                label: "Potential Fabrication Signals",
                count: fabricationSignals,
                penalty: parseFloat((fabricationSignals * fabricationPenaltyEach).toFixed(2)),
                impact: "CRITICAL",
            },
            {
                id: "retracted",
                label: "Retracted Sources",
                count: retracted,
                penalty: parseFloat((retracted * retractedPenaltyEach).toFixed(2)),
                impact: "CRITICAL",
            },
            {
                id: "not_found",
                label: "Sources Not Found",
                count: notFound,
                penalty: parseFloat((notFound * notFoundPenaltyEach).toFixed(2)),
                impact: "CRITICAL",
            },
            {
                id: "metadata_mismatch",
                label: "Metadata Mismatches",
                count: mismatches,
                penalty: parseFloat((mismatches * mismatchPenaltyEach).toFixed(2)),
                impact: "MAJOR",
            },
            {
                id: "unmatched",
                label: "Broken / Unlinked References",
                count: unmatchedCount,
                penalty: parseFloat((unmatchedCount * mismatchPenaltyEach).toFixed(2)),
                impact: "MAJOR",
            },
            {
                id: "uncited",
                label: "Uncited Bibliography Entries",
                count: uncitedEntries.length,
                penalty: parseFloat((uncitedEntries.length * uncitedPenaltyEach).toFixed(2)),
                impact: "MINOR",
            },
            {
                id: "duplicates",
                label: "Duplicate References",
                count: duplicates.length,
                penalty: parseFloat((duplicates.length * dupPenaltyEach).toFixed(2)),
                impact: "MINOR",
            },
            {
                id: "invalid_urls",
                label: "Invalid/Broken URLs",
                count: invalidUrls,
                penalty: parseFloat((invalidUrls * urlPenaltyEach).toFixed(2)),
                impact: "MAJOR",
            },
            {
                id: "provider_issues",
                label: "Provider / Rate-Limit Issues (no score impact)",
                count: providerIssues,
                penalty: 0,
                impact: "INFO",
            },
            {
                id: "insufficient",
                label: "Insufficient Evidence",
                count: insufficient,
                penalty: parseFloat((insufficient * Math.min(2, 10 / totalCitations)).toFixed(2)),
                impact: "MINOR",
            },
        ];

        // Keep legacy id for older UIs
        penalties.push({
            id: "unverified",
            label: "Unverified Sources (legacy)",
            count: hallucinations,
            penalty: 0,
            impact: "CRITICAL",
        });

        const totalPenalty = penalties.reduce((sum, p) => sum + p.penalty, 0);
        const integrityIndex = parseFloat(Math.max(0, 100 - totalPenalty).toFixed(2));

        duplicates.forEach((dup) => {
            job.report!.issues.push({
                id: uuidv4(),
                category: "DUPLICATES",
                type: "DUPLICATE_REFERENCE",
                severity: "MINOR",
                message: `Duplicate entries found in bibliography. Entry #${dup.index1 + 1} and #${dup.index2 + 1} appear identical.`,
                suggestedFix: "Merge these entries into a single bibliography item.",
                autoFixAvailable: true,
                action: "REMOVE",
            });
        });

        uncitedEntries.forEach((entry) => {
            const shortRef = entry.text.substring(0, 50) + "...";
            job.report!.issues.push({
                id: uuidv4(),
                category: "BIBLIOGRAPHY",
                type: "UNCITED_REFERENCE",
                severity: "MINOR",
                message: `Reference "${shortRef}" is listed in the bibliography but never cited in the text.`,
                suggestedFix: "Remove this reference if it's not used, or add an in-text citation.",
                autoFixAvailable: true,
                action: "REMOVE",
                citationText: entry.text,
            });
        });

        job.report!.issues.forEach((issue) => {
            if (!issue.category) {
                if (issue.type === "UNVERIFIED_SOURCE" || issue.type === "POTENTIAL_FABRICATION") {
                    issue.category = "VERIFICATION";
                } else if (issue.type === "BROKEN_REFERENCE") {
                    issue.category = "MAPPING";
                } else {
                    issue.category = "FORMATTING";
                }
            }
        });

        const auditDuration = ((Date.now() - startTime) / 1000).toFixed(1) + "s";

        job.report!.scoreBreakdown = penalties;
        job.report!.integrityIndex = integrityIndex;
        job.report!.summary = {
            totalInTextCitations: citations.length,
            uniqueBibliographyEntries: bibliography.length,
            brokenCitations,
            uncitedReferences: uncitedEntries.length,
            duplicatesDetected: duplicates.length,
            invalidUrls,
            formattingErrors: 0,
            complianceScore: integrityIndex,
            sourceHealth: {
                peerReviewed,
                web: webSources,
                unknown: unknownSources,
            },
            auditTime: auditDuration,
        };

        console.log(
            `[Stage] DB_VERIFICATION: NotFound=${notFound}, Fabrication=${fabricationSignals}, Retracted=${retracted}, Provider=${providerIssues}, Verified=${confirmed}, Score=${integrityIndex}/100. Duration=${auditDuration}`,
        );
    }
};
