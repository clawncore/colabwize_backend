import { resolveLibraryPairs } from "../services/citationAudit/libraryBackbone";
import { ScoreStage } from "../audit/stages/score";
import type { AuditJob, AuditContext } from "../audit/types";
import { prisma } from "../lib/prisma";

jest.mock("../lib/prisma", () => ({
    prisma: {
        verificationCache: {
            findUnique: jest.fn(async () => null),
            upsert: jest.fn(async () => ({})),
        },
    },
}));

import { ExternalVerificationService } from "../services/citationAudit/externalVerification";

/**
 * Tests for verification status classification behaviour in
 * ExternalVerificationService. We only exercise the public
 * verifyCitationPairs entry point with stubbed internals via
 * provider-free inputs so the tests can run without network access
 * or secrets.
 */

const makePair = (overrides: Record<string, unknown> = {}) => ({
    inline: {
        text: "(Smith, 2020)",
        start: 0,
        end: 13,
        context: "Prior findings were significant.",
    },
    reference: {
        rawText: "Smith, J. (2020). Prior findings. Journal of Examples. 12(3), 45-67.",
        index: 0,
        start: 0,
        end: 80,
        extractedTitle: "Prior findings",
        extractedAuthor: "Smith, J.",
        extractedYear: 2020,
        extractedDOI: "10.1234/example",
        ...overrides,
    },
});

describe("ExternalVerificationService status classification", () => {
    it("returns UNMATCHED_REFERENCE when the reference is missing", async () => {
        const result = await ExternalVerificationService.verifyCitationPairs([
            { inline: makePair().inline, reference: undefined as unknown as any },
        ]);

        expect(result).toHaveLength(1);
        expect(result[0].status).toBe("UNMATCHED_REFERENCE");
    });

    it("returns INSUFFICIENT_INFO for very short references", async () => {
        const result = await ExternalVerificationService.verifyCitationPairs([
            makePair({ rawText: "Smith 20" }),
        ]);

        expect(result).toHaveLength(1);
        expect(result[0].status).toBe("INSUFFICIENT_INFO");
    });
});


it("retains a cached negative verdict and uses the new citation position", async () => {
    const lookup = prisma.verificationCache.findUnique as jest.Mock;
    lookup.mockResolvedValueOnce({
        created_at: new Date(),
        result_json: { status: "NOT_FOUND", inlineLocation: { start: 0, end: 13, text: "(Smith, 2020)" } },
    });
    const pair = makePair();
    pair.inline.start = 50;
    pair.inline.end = 63;
    const [result] = await ExternalVerificationService.verifyCitationPairs([pair]);
    expect(result.status).toBe("NOT_FOUND");
    expect(result.inlineLocation).toEqual({ start: 50, end: 63, text: pair.inline.text });
});

it("retries cached provider failures", async () => {
    (prisma.verificationCache.findUnique as jest.Mock).mockResolvedValueOnce({
        created_at: new Date(),
        result_json: { status: "PROVIDER_ERROR" },
    });
    const [result] = await ExternalVerificationService.verifyCitationPairs([makePair({ rawText: "Smith 20" })]);
    expect(result.status).toBe("INSUFFICIENT_INFO");
});

it("matches a unique imported reference and leaves ambiguous author-year matches unresolved", async () => {
    const cite = { text: "(Smith, 2020)", start: 5, end: 18, source: "manual" as const };
    const reference = { text: "Smith, J. (2020). Prior findings.", start: 80, end: 113 };
    const [matched] = await resolveLibraryPairs("project", [cite], [reference]);
    const [ambiguous] = await resolveLibraryPairs("project", [cite], [reference, { ...reference, text: "Smith, A. (2020). Other findings." }]);
    expect(matched.reference?.rawText).toBe(reference.text);
    expect(ambiguous.reference).toBeNull();
});

it("withholds the final score for a partial audit", async () => {
    const job = { report: { partial: true, integrityIndex: 100, summary: { complianceScore: 100 }, issues: [] } } as unknown as AuditJob;
    await ScoreStage.execute(job, {} as AuditContext);
    expect(job.report?.summary.complianceScore).toBeNull();
    expect(job.report?.integrityIndex).toBeUndefined();
});
