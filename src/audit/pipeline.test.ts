import { startAudit, getJobState } from "./pipeline";
import { persistAuditJob } from "./persistence";
import { ALL_STAGES } from "./stages";

jest.mock("./stages", () => ({
    ALL_STAGES: [{ name: "DB_VERIFICATION", weight: 100, execute: jest.fn() }],
}));
jest.mock("./persistence", () => ({
    persistAuditJob: jest.fn(),
    persistAuditJobInBackground: jest.fn(),
    persistAuditJobStatusInBackground: jest.fn(),
}));

async function awaitAudit(auditId: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
        const job = getJobState(auditId);
        if (job && job.status !== "RUNNING") return job;
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error("Audit did not finish");
}

it("confirms billing after saving a completed report", async () => {
    const actions: string[] = [];
    (persistAuditJob as jest.Mock).mockImplementationOnce(async () => { actions.push("saved"); });
    const auditId = startAudit("doc", "project", {}, "APA", "user", {
        confirm: async () => { actions.push("confirmed"); },
        release: async () => { actions.push("released"); },
    });

    expect((await awaitAudit(auditId)).status).toBe("COMPLETED");
    expect(actions).toEqual(["saved", "confirmed"]);
});

it("releases billing and withholds the score when verification fails", async () => {
    (ALL_STAGES[0].execute as jest.Mock).mockRejectedValueOnce(new Error("Provider unavailable"));
    const confirm = jest.fn();
    const release = jest.fn();
    const auditId = startAudit("doc", "project", {}, "APA", "user", { confirm, release });

    const { report } = await awaitAudit(auditId);
    expect(report?.partial).toBe(true);
    expect(report?.summary.complianceScore).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
});

it("releases billing when a completed report cannot be saved", async () => {
    (persistAuditJob as jest.Mock).mockRejectedValueOnce(new Error("Storage unavailable"));
    const confirm = jest.fn();
    const release = jest.fn(async () => {});
    const auditId = startAudit("doc", "project", {}, "APA", "user", { confirm, release });

    expect((await awaitAudit(auditId)).status).toBe("FAILED");
    expect(confirm).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
});
