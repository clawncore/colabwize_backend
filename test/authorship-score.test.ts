import {
  countTextDelta,
  sanitizeClientEvidence,
  scoreAuthorship,
  splitSessions,
  SESSION_GAP_MS,
  ScoreEvent,
  ScoreSocketSession,
} from "../src/services/authorshipScore";

const at = (iso: string) => new Date(iso);

function serverEvent(userId: string, insertedChars: number, when: string, sessionId = `socket-${userId}`): ScoreEvent {
  return {
    userId,
    evidenceType: "server_observed_edit",
    source: "hocuspocus_v2",
    strength: "strong",
    insertedChars,
    deletedChars: 0,
    editCount: 1,
    sessionId,
    aiAssisted: false,
    at: at(when),
  };
}

function socket(userId: string): ScoreSocketSession {
  return {
    userId,
    sessionId: `socket-${userId}`,
    authenticatedAt: at("2026-12-08T10:00:00.000Z"),
    disconnectedAt: at("2026-12-08T11:00:00.000Z"),
  };
}

describe("authorship score pipeline", () => {
  it("counts a text replacement as inserted and deleted characters", () => {
    expect(countTextDelta("hello world", "hello there")).toEqual({
      inserted: 4,
      deleted: 4,
    });
  });

  it("splits every gap over 10 minutes, including the gap before the last edit", () => {
    const start = Date.parse("2026-12-08T10:00:00.000Z");
    const sessions = splitSessions([
      start,
      start + 60_000,
      start + SESSION_GAP_MS + 120_000,
    ]);

    expect(sessions).toHaveLength(2);
    expect(sessions[0].duration).toBe(60_000);
    expect(sessions[1].duration).toBe(0);
    expect(sessions[0].duration + sessions[1].duration).toBeLessThan(SESSION_GAP_MS);
  });

  it("scores a sole author from server characters", () => {
    const report = scoreAuthorship({
      projectId: "project-1",
      userId: "user-1",
      generatedAt: "2026-12-08T12:00:00.000Z",
      socketSessions: [socket("user-1")],
      events: [
        serverEvent("user-1", 250, "2026-12-08T10:05:00.000Z"),
        serverEvent("user-1", 250, "2026-12-08T10:07:00.000Z"),
        serverEvent("user-1", 250, "2026-12-08T10:08:00.000Z"),
        serverEvent("user-1", 250, "2026-12-08T10:10:00.000Z"),
      ],
    });

    expect(report.attributionConfidence).toMatchObject({ score: 100, label: "High" });
    expect(report.contributionConfidence.score).toBe(100);
    expect(report.collaborationClarity.label).toBe("High");
    expect(report.evidenceCompleteness.score).toBe(100);
    expect(report.overallReliability).toMatchObject({ score: 100, label: "High" });
    expect(report.observed?.writingMinutes).toBe(5);
    expect(report.observed?.insertedChars).toBe(1000);
    expect(report.aiAssistanceTransparency.score).toBe(0);
  });

  it("excludes time between a disconnect and a reconnect under ten minutes", () => {
    const report = scoreAuthorship({
      projectId: "project-1",
      userId: "user-1",
      generatedAt: "2026-12-08T12:00:00Z",
      socketSessions: [
        { ...socket("user-1"), sessionId: "first", disconnectedAt: at("2026-12-08T10:00:30Z") },
        { ...socket("user-1"), sessionId: "second", authenticatedAt: at("2026-12-08T10:09:00Z") },
      ],
      events: [
        serverEvent("user-1", 12, "2026-12-08T10:00:00Z", "first"),
        serverEvent("user-1", 12, "2026-12-08T10:09:00Z", "second"),
      ],
    });

    expect(report.observed).toMatchObject({ writingMinutes: 0, sessionCount: 2, insertedChars: 24 });
    expect(report.evidenceCompleteness.score).toBe(100);
  });

  it("counts overlapping time once and reports unmatched evidence as incomplete", () => {
    const report = scoreAuthorship({
      projectId: "project-1",
      userId: "user-1",
      generatedAt: "2026-12-08T12:00:00Z",
      socketSessions: [
        { ...socket("user-1"), sessionId: "first" },
        { ...socket("user-1"), sessionId: "second" },
      ],
      events: [
        serverEvent("user-1", 10, "2026-12-08T10:00:00Z", "first"),
        serverEvent("user-1", 10, "2026-12-08T10:04:00Z", "first"),
        serverEvent("user-1", 10, "2026-12-08T10:02:00Z", "second"),
        serverEvent("user-1", 10, "2026-12-08T10:06:00Z", "second"),
        { ...serverEvent("user-1", 10, "2026-12-08T10:03:00Z", "unknown"), editCount: 3 },
        serverEvent("user-1", 10, "2026-12-08T11:01:00Z", "second"),
      ],
    });

    expect(report.observed).toMatchObject({ writingMinutes: 6, sessionCount: 2, insertedChars: 60 });
    expect(report.evidenceCompleteness.score).toBe(50);
  });

  it("stays Insufficient when the server observed no characters", () => {
    const report = scoreAuthorship({
      projectId: "project-1",
      userId: "user-1",
      generatedAt: "2026-12-08T12:00:00.000Z",
      socketSessions: [],
      events: [
        {
          ...serverEvent("user-1", 0, "2026-12-08T10:05:00.000Z"),
          evidenceType: "client_telemetry",
          source: "editor_api",
          strength: "weak",
          insertedChars: 5000,
        },
      ],
    });

    expect(report.overallReliability).toMatchObject({ score: 0, label: "Insufficient" });
    expect(report.attributionConfidence.label).toBe("Insufficient");
  });

  it("gives each author their share of observed characters", () => {
    const events = [
      serverEvent("user-1", 400, "2026-12-08T10:05:00.000Z"),
      serverEvent("user-1", 400, "2026-12-08T10:06:00.000Z"),
      serverEvent("user-2", 70, "2026-12-08T10:07:00.000Z"),
      serverEvent("user-2", 70, "2026-12-08T10:08:00.000Z"),
      serverEvent("user-2", 60, "2026-12-08T10:09:00.000Z"),
    ];
    const minority = scoreAuthorship({
      projectId: "project-1",
      userId: "user-2",
      generatedAt: "2026-12-08T12:00:00.000Z",
      socketSessions: [socket("user-1"), socket("user-2")],
      events,
    });

    expect(minority.contributionConfidence.score).toBe(20);
    expect(minority.attributionConfidence.score).toBe(100);
    expect(minority.overallReliability.label).toBe("High");
  });

  it("flags a large individual update without making a paste or reliability claim", () => {
    const report = scoreAuthorship({
      projectId: "project-1",
      userId: "user-1",
      generatedAt: "2026-12-08T12:00:00.000Z",
      socketSessions: [socket("user-1")],
      events: [
        serverEvent("user-1", 50, "2026-12-08T10:05:00.000Z"),
        serverEvent("user-1", 900, "2026-12-08T10:06:00.000Z"),
        serverEvent("user-1", 50, "2026-12-08T10:07:00.000Z"),
      ],
    });

    expect(report.anomalyRisk.score).toBe(90);
    expect(report.anomalyRisk.flags[0].type).toBe("pipeline:large_insert");
    expect(report.overallReliability.score).toBe(100);
  });

  it("strips a client claim of strong server evidence", () => {
    expect(
      sanitizeClientEvidence({
        source: "hocuspocus_v2",
        strength: "strong",
        evidenceType: "server_observed_edit",
      })
    ).toEqual({
      source: "editor_api",
      strength: "weak",
      evidenceType: "client_telemetry",
    });
  });
});

it("counts distant replacements without counting the text between them", () => {
  const unchanged = "An unchanged passage. ".repeat(25);
  expect(countTextDelta("A " + unchanged + " Z", "B " + unchanged + " Y")).toEqual({ inserted: 2, deleted: 2 });
});

it("leaves a single small update insufficient", () => {
  const report = scoreAuthorship({
    projectId: "p", userId: "u", generatedAt: "2026-12-08T12:00:00Z",
    socketSessions: [socket("u")],
    events: [serverEvent("u", 12, "2026-12-08T10:05:00Z")],
  });
  expect(report.overallReliability).toMatchObject({ label: "Insufficient", score: 0 });
});

it("uses the largest observed update and never treats client paste hints as server proof", () => {
  const event = { ...serverEvent("u", 120, "2026-12-08T10:05:00Z"), editCount: 12, payload: { maxInsertedChars: 10 } };
  const report = scoreAuthorship({
    projectId: "p", userId: "u", generatedAt: "2026-12-08T12:00:00Z",
    socketSessions: [socket("u")],
    events: [event, { ...event, source: "editor_api", strength: "weak", evidenceType: "anomaly", payload: { copyPasteChars: 120 } }],
  });
  expect(report.anomalyRisk.flags).toHaveLength(0);
  expect(report.overallReliability.label).toBe("Insufficient");
});
