import {
  AuthorshipConfidenceReportPayload,
  ConfidenceDimension,
  RiskDimension,
} from "../types/authorshipEvidence";

export const SESSION_GAP_MS = 10 * 60 * 1000;
export const LARGE_INSERT_CHARS = 80;
export const LARGE_INSERT_SHARE = 0.4;
const MIN_OBSERVED_UPDATES = 3;
const MIN_OBSERVED_INSERTS = 100;
const MIN_OBSERVED_MS = 60_000;

export interface ObservedWriting {
  writingMinutes: number;
  insertedChars: number;
  deletedChars: number;
  serverEditCount: number;
  aiSharePercent: number;
  sessionCount: number;
  activeDays: number;
  firstEditAt: string | null;
  lastEditAt: string | null;
  peakEditingHours: number[];
  characterChanges: number;
}

export interface ScoreEvent {
  sessionId?: string | null;
  userId: string;
  evidenceType: string;
  source: string;
  strength: string;
  insertedChars: number;
  deletedChars: number;
  editCount: number;
  aiAssisted: boolean;
  at: Date;
  payload?: Record<string, unknown> | null;
}

export interface ScoreSocketSession {
  sessionId: string;
  userId: string;
  authenticatedAt: Date;
  disconnectedAt: Date | null;
}

export interface ScoreInput {
  projectId: string;
  userId: string;
  generatedAt: string;
  events: ScoreEvent[];
  socketSessions: ScoreSocketSession[];
}

export function countTextDelta(
  before: string,
  after: string
): { inserted: number; deleted: number } | null {
  if (before === after) return { inserted: 0, deleted: 0 };

  let prefix = 0;
  const min = Math.min(before.length, after.length);
  while (prefix < min && before[prefix] === after[prefix]) prefix += 1;

  let suffix = 0;
  while (
    suffix < before.length - prefix &&
    suffix < after.length - prefix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldText = before.slice(prefix, before.length - suffix);
  const newText = after.slice(prefix, after.length - suffix);
  if (!oldText.length || !newText.length) {
    return { inserted: newText.length, deleted: oldText.length };
  }

  // Myers edit distance preserves unchanged runs inside edits. Bound work on
  // large replacements and skip them when exact counts cannot be established.
  let frontier = new Map<number, number>([[1, 0]]);
  let comparisons = 0;
  for (let distance = 0; distance <= Math.min(256, oldText.length + newText.length); distance++) {
    const next = new Map<number, number>();
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      const down = frontier.get(diagonal + 1) ?? -Infinity;
      const right = frontier.get(diagonal - 1) ?? -Infinity;
      let x = diagonal === -distance || (diagonal !== distance && right < down) ? down : right + 1;
      let y = x - diagonal;
      while (x < oldText.length && y < newText.length) {
        if (++comparisons > 1_000_000) return null;
        if (oldText[x] !== newText[y]) break;
        x++;
        y++;
      }
      if (x >= oldText.length && y >= newText.length) {
        return { inserted: (distance + newText.length - oldText.length) / 2,
          deleted: (distance + oldText.length - newText.length) / 2 };
      }
      next.set(diagonal, x);
    }
    frontier = next;
  }
  return null;
}
export function splitSessions(timestamps: number[]): Array<{
  start: number;
  end: number;
  duration: number;
  count: number;
}> {
  if (timestamps.length === 0) return [];

  const sorted = [...timestamps].sort((a, b) => a - b);
  const sessions: Array<{ start: number; end: number; duration: number; count: number }> = [];
  let startIndex = 0;

  for (let index = 1; index <= sorted.length; index += 1) {
    const gap = index < sorted.length ? sorted[index] - sorted[index - 1] : Infinity;
    if (gap > SESSION_GAP_MS) {
      const slice = sorted.slice(startIndex, index);
      const start = slice[0];
      const end = slice[slice.length - 1];
      sessions.push({
        start,
        end,
        duration: Math.max(0, end - start),
        count: slice.length,
      });
      startIndex = index;
    }
  }

  return sessions;
}

export function isServerObserved(event: ScoreEvent): boolean {
  return event.source === "hocuspocus_v2" && event.strength === "strong" &&
    event.evidenceType === "server_observed_edit";
}
export function sanitizeClientEvidence<
  T extends { source: string; strength: string; evidenceType: string }
>(evidence: T): T {
  const claimsServerAuthority =
    evidence.source === "hocuspocus" || evidence.source === "hocuspocus_v2" ||
    evidence.evidenceType === "server_observed_edit" ||
    evidence.strength === "strong";

  if (!claimsServerAuthority) return evidence;

  return {
    ...evidence,
    source: "editor_api",
    strength: "weak",
    evidenceType:
      evidence.evidenceType === "server_observed_edit"
        ? "client_telemetry"
        : evidence.evidenceType,
  };
}

interface AnomalyFlag {
  type: string;
  severity: "low" | "medium" | "high" | "critical";
  message: string;
  score: number;
}

export function scoreAuthorship(input: ScoreInput): AuthorshipConfidenceReportPayload & {
  observed: ObservedWriting;
} {
  const userEvents = input.events.filter((event) => event.userId === input.userId);
  const serverEvents = userEvents.filter(isServerObserved);
  const allServerEvents = input.events.filter(isServerObserved);
  const userInserted = sum(serverEvents, (event) => event.insertedChars);
  const userDeleted = sum(serverEvents, (event) => event.deletedChars);
  const allInserted = sum(allServerEvents, (event) => event.insertedChars);
  const trustedAiEvents = serverEvents.filter(event => event.aiAssisted);
  const aiChars = sum(trustedAiEvents, event => event.insertedChars);
  const serverEditCount = sum(serverEvents, (event) => event.editCount || 1);
  const userSocketSessions = input.socketSessions.filter(
    (session) => session.userId === input.userId
  );
  const writers = new Set(
    allServerEvents.filter((event) => event.insertedChars > 0).map((event) => event.userId)
  );

  const connections = new Map(userSocketSessions.map(session => [session.sessionId, session]));
  const editsByConnection = new Map<string, number[]>();
  let coveredUpdates = 0;
  let coveredInserted = 0;
  for (const event of serverEvents) {
    const connection = event.sessionId ? connections.get(event.sessionId) : undefined;
    const timestamp = event.at.getTime();
    if (!connection || !Number.isFinite(timestamp) ||
        timestamp < connection.authenticatedAt.getTime() ||
        (connection.disconnectedAt && timestamp > connection.disconnectedAt.getTime())) continue;
    const timestamps = editsByConnection.get(connection.sessionId) ?? [];
    const first = typeof event.payload?.firstReceivedAt === "string" ? Date.parse(event.payload.firstReceivedAt) : NaN;
    if (first >= connection.authenticatedAt.getTime() && first < timestamp &&
        timestamp - first <= SESSION_GAP_MS) timestamps.push(first);
    timestamps.push(timestamp);
    coveredInserted += event.insertedChars;
    editsByConnection.set(connection.sessionId, timestamps);
    coveredUpdates += event.editCount || 1;
  }

  const writingSessions = Array.from(editsByConnection.values()).flatMap(splitSessions);
  const orderedSessions = [...writingSessions].sort((a, b) => a.start - b.start);
  let writingMs = 0;
  let coveredUntil = -Infinity;
  for (const session of orderedSessions) {
    writingMs += Math.max(0, session.end - Math.max(session.start, coveredUntil));
    coveredUntil = Math.max(coveredUntil, session.end);
  }
  const writingMinutes = Math.round(writingMs / 60_000);
  const aiSharePercent =
    userInserted > 0 ? clamp(Math.round((aiChars / userInserted) * 100)) : 0;

  const sufficientEvidence = coveredUpdates >= MIN_OBSERVED_UPDATES &&
    coveredInserted >= MIN_OBSERVED_INSERTS && writingMs >= MIN_OBSERVED_MS;
  const anomalyFlags = detectAnomalies(serverEvents, userInserted);
  const anomalyScore = anomalyFlags.reduce(
    (max, flag) => Math.max(max, flag.score),
    0
  );

  const attribution = dimension(
    sufficientEvidence ? 100 : 0,
    !sufficientEvidence,
    serverEditCount,
    !sufficientEvidence ? [`Requires ${MIN_OBSERVED_UPDATES} connection-matched updates, ${MIN_OBSERVED_INSERTS} inserted characters, and 1 minute between observed edits.`]
      : [
          `${userInserted.toLocaleString()} server-observed characters across ${serverEditCount.toLocaleString()} update(s).`,
        ]
  );

  const contributionShare =
    allInserted > 0 ? clamp(Math.round((userInserted / allInserted) * 100)) : 0;
  const contribution = dimension(
    contributionShare,
    allInserted === 0,
    serverEditCount,
    allInserted === 0
      ? ["No server-observed characters on this project."]
      : [
          `${contributionShare}% of observed inserted characters (${userInserted.toLocaleString()} of ${allInserted.toLocaleString()}).`,
        ]
  );

  const collaboration = scoreCollaboration(writers, userSocketSessions.filter(session => editsByConnection.has(session.sessionId)), userInserted);
  const completeness = scoreCompleteness(
    serverEditCount,
    coveredUpdates,
    writingMinutes,
    writingSessions.length
  );

  const ai = dimension(
    aiSharePercent,
    userInserted === 0,
    trustedAiEvents.length,
    userInserted === 0
      ? ["AI share is not recorded until server-observed characters exist."]
      : [
          `${aiSharePercent}% of observed characters were flagged as product AI applies.`,
        ]
  );

  const anomaly = riskDimension(anomalyScore, anomalyFlags);
  const overallScore =
    attribution.label === "Insufficient" || completeness.label === "Insufficient"
      ? 0
      : Math.min(attribution.score, completeness.score);
  const overallInsufficient =
    attribution.label === "Insufficient" || completeness.label === "Insufficient";

  const ordered = [...serverEvents].sort((a, b) => a.at.getTime() - b.at.getTime());
  const firstEdit = ordered[0]?.at ?? null;
  const lastEdit = ordered[ordered.length - 1]?.at ?? null;

  return {
    projectId: input.projectId,
    userId: input.userId,
    generatedAt: input.generatedAt,
    attributionConfidence: attribution,
    contributionConfidence: contribution,
    collaborationClarity: collaboration,
    evidenceCompleteness: completeness,
    aiAssistanceTransparency: ai,
    anomalyRisk: anomaly,
    overallReliability: {
      label: labelFromScore(overallScore, overallInsufficient),
      score: overallScore,
      confidenceInterval: [overallScore, overallScore],
      rationale: [
        "Overall reliability reflects sufficient authenticated edit evidence and connection coverage. Large inserts are reported separately.",
        "Client playback does not raise this score.",
        "This is observed writing evidence, not proof of human authorship.",
      ],
    },
    limitations: [
      "This certificate measures characters the collaboration server observed for this account.",
      "It does not prove human authorship or academic intent.",
      "Clipboard and playback logs stay weak evidence and cannot raise attribution.",
      "Earlier evidence and edits whose character counts cannot be determined reliably are excluded from verification.",
      "AI share only reflects server-observed AI markers. External AI use is unknown.",
      ...(userInserted === 0
        ? ["No server-observed characters were available for this account."]
        : []),
      ...(anomalyFlags.length > 0
        ? ["A large share of the document arrived in one update. Review that finding before relying on the certificate."]
        : []),
    ],
    evidenceSummary: {
      totalEvidence: userEvents.length,
      strongEvidence: serverEvents.length,
      mediumEvidence: userEvents.filter((event) => event.strength === "medium").length,
      weakEvidence: userEvents.filter((event) => event.strength === "weak").length,
      serverObservedEvidence: serverEvents.length,
      aiAssistedEvidence: trustedAiEvents.length,
      collaborationSessions: userSocketSessions.length,
      anomalies: anomalyFlags.length,
    },
    observed: {
      writingMinutes,
      insertedChars: userInserted,
      deletedChars: userDeleted,
      serverEditCount,
      aiSharePercent,
      sessionCount: writingSessions.length,
      activeDays: new Set(ordered.map((event) => event.at.toDateString())).size,
      firstEditAt: firstEdit ? firstEdit.toISOString() : null,
      lastEditAt: lastEdit ? lastEdit.toISOString() : null,
      peakEditingHours: peakHours(ordered.map((event) => event.at)),
      characterChanges: userInserted + userDeleted,
    },
  };
}

function scoreCollaboration(
  writers: Set<string>,
  userSocketSessions: ScoreSocketSession[],
  userInserted: number
): ConfidenceDimension {
  if (userSocketSessions.length === 0 || userInserted === 0) {
    return dimension(
      0,
      true,
      userSocketSessions.length,
      ["No authenticated collaboration session covers this account's observed characters."]
    );
  }

  if (writers.size <= 1) {
    return dimension(100, false, userSocketSessions.length, [
      "Sole author. Characters are tied to this account's authenticated sessions.",
    ]);
  }

  return dimension(100, false, userSocketSessions.length, [
    `${writers.size} contributors have server-observed characters.`,
    "Each contributor's share is the characters observed on their authenticated session.",
  ]);
}

function scoreCompleteness(
  serverUpdateCount: number,
  coveredUpdates: number,
  writingMinutes: number,
  writingSessionCount: number
): ConfidenceDimension {
  if (coveredUpdates === 0) {
    return dimension(0, true, serverUpdateCount, [
      "Completeness requires server-observed characters inside an authenticated session.",
    ]);
  }

  const coverage = Math.floor(coveredUpdates / serverUpdateCount * 100);
  return dimension(coverage, false, coveredUpdates, [
    `${coveredUpdates} of ${serverUpdateCount} server updates fall within their authenticated connection.`,
    `${writingMinutes} minute(s) of observed writing in ${writingSessionCount} session(s). Disconnected intervals, overlapping time, and gaps over 10 minutes are excluded.`,
  ]);
}

function detectAnomalies(
  serverEvents: ScoreEvent[],
  userInserted: number
): AnomalyFlag[] {
  if (userInserted <= 0) return [];

  const flags: AnomalyFlag[] = [];

  for (const event of serverEvents) {
    const peak = event.editCount > 1 ? event.payload?.maxInsertedChars : event.insertedChars;
    if (typeof peak !== "number" || !Number.isSafeInteger(peak) || peak > event.insertedChars) continue;
    const share = peak / userInserted;
    if (peak >= LARGE_INSERT_CHARS && share >= LARGE_INSERT_SHARE) {
      flags.push({
        type: "pipeline:large_insert",
        severity: severityForShare(share),
        score: clamp(Math.round(share * 100)),
        message: `${peak.toLocaleString()} characters arrived in one server update (${Math.round(share * 100)}% of observed characters).`,
      });
    }
  }

  return flags.sort((a, b) => b.score - a.score).slice(0, 20);
}

function riskDimension(score: number, flags: AnomalyFlag[]): RiskDimension {
  const label =
    score >= 80 ? "Critical" : score >= 60 ? "High" : score >= 35 ? "Medium" : "Low";
  return {
    score,
    label,
    confidenceInterval: [score, score],
    flags: flags.map((flag) => ({
      type: flag.type,
      severity: flag.severity,
      message: flag.message,
    })),
  };
}

function severityForShare(share: number): AnomalyFlag["severity"] {
  const score = share * 100;
  if (score >= 80) return "critical";
  if (score >= 60) return "high";
  if (score >= 40) return "medium";
  return "low";
}

function dimension(
  score: number,
  insufficient: boolean,
  evidenceCount: number,
  rationale: string[]
): ConfidenceDimension {
  const bounded = clamp(Math.round(score));
  return {
    score: insufficient ? 0 : bounded,
    label: labelFromScore(bounded, insufficient),
    confidenceInterval: [insufficient ? 0 : bounded, insufficient ? 0 : bounded],
    evidenceCount,
    rationale,
  };
}

function labelFromScore(
  score: number,
  insufficient: boolean
): "High" | "Medium" | "Low" | "Insufficient" {
  if (insufficient) return "Insufficient";
  if (score >= 80) return "High";
  if (score >= 60) return "Medium";
  if (score >= 35) return "Low";
  return "Low";
}

function peakHours(dates: Date[]): number[] {
  const counts = new Array(24).fill(0);
  dates.forEach((date) => {
    counts[date.getHours()] += 1;
  });
  return counts
    .map((count, hour) => ({ count, hour }))
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 3)
    .map((item) => item.hour);
}

function sum<T>(items: T[], read: (item: T) => number): number {
  return items.reduce((total, item) => total + (read(item) || 0), 0);
}

function clamp(value: number): number {
  return Math.max(0, Math.min(100, value));
}
