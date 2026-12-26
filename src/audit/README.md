# Citation Audit Architecture

This folder owns the editor-facing citation audit pipeline used by:

- `POST /api/audit/start`
- `GET /api/audit/progress/:auditId`
- `backend/src/audit/pipeline.ts`

It is currently the authoritative path for live document audits because it accepts the full editor document state, extracts citations and references directly from ProseMirror JSON, streams progress, and returns the same `AuditReport` shape consumed by the audit sidebar and report panel.

## Current pipeline

`pipeline.ts` creates an in-memory `AuditJob`, then runs these stages in order:

1. `EXTRACTION` — extracts inline citations, bibliography entries, and structured citation IDs from editor JSON.
2. `DB_VERIFICATION` — matches citations to references and verifies pairs through `services/citationAudit/externalVerification.ts`.
3. `DUPLICATE_DETECTION` — detects duplicate bibliography entries.
4. `URL_VALIDATION` — validates reference URLs and DOI links.
5. `STYLE_CHECK` — checks style-specific inline and bibliography formatting.
6. `SCORE` — calculates the final compliance score and report summary.

Stage failures are captured as audit issues so large or messy documents can still return partial results.

## Other audit layers

Sync adapters outside this folder all call the same stages via `runUnifiedAudit`:

- `backend/src/api/citations/audit.ts` (`POST /api/citations/audit`) — **deprecated**; thin wrapper, returns `pipelineReport`.
- `backend/src/api/citations/audit.ts` (`POST /api/citations/audit/unified`) — sync unified + forensic.
- `backend/src/api/citations/pdf-audit.ts` — GROBID extract → `runUnifiedAudit`.
- `backend/src/api/citations/forensic-audit.ts` — pre-built pairs only (`ForensicAuditService`); not the editor path.

## Remaining follow-ups

1. **Horizontal scale** — in-memory Map is still the hot path; multi-instance needs sticky sessions or Redis.
2. **Auth consolidation** — sync citation routes still do their own Supabase Bearer check.
3. **RESOLVE depth** — Fix opens add-citation with preferred metadata; true one-click library attach can go deeper.
4. **Statistical calibration** — score weights are explainable but not yet empirically calibrated.

## Safe migration path

### Phase 1 — Hardening, completed

- Stronger audit types.
- More resilient extraction.
- Partial-failure tolerant pipeline.
- Frontend compatibility with current backend verification results.

### Phase 2 — Make the pipeline authoritative (completed)

- Authoritative editor path: `POST /api/audit/start` + SSE progress.
- `/api/citations/audit` is deprecated; it calls `runUnifiedAudit` (same `ALL_STAGES`) and returns the real `pipelineReport` — no fabricated verification statuses.
- `/api/citations/audit/unified` and PDF audit are sync adapters over the same stages.
- Forensic endpoint remains for pre-built citation pairs only.
- Dead frontend entry points removed: `CitationAuditAdapter`, `AuditReportModal`, duplicate `(1).tsx` audit widgets.
- Canonical UI: editor rail → `CitationAuditSidebar` → `CitationAuditReportPanel`.

### Phase 3 — Persist jobs and reports (completed)

Prisma models: `AuditJob`, `AuditReport`, `VerificationEvidence`, `IntegrityScoreSnapshot`.

`persistence.ts` upserts jobs without writing a scalar `report` on `AuditJob` (report JSON lives on `AuditReport`). Set `AUDIT_PERSISTENCE_ENABLED=false` to disable writes locally.

### Phase 4 — Durable progress / SSE resume (completed)

- `resolveJobState` = memory Map → DB fallback (warms cache).
- SSE `/progress/:id` polls via `resolveJobState` (250ms); brief miss grace for race after `/start`.
- `GET /job/:id` returns real persisted status/progress/error/report.
- Orphaned `RUNNING` rows after restart surface as `FAILED` with a re-run message.
- `GET /api/audit/latest?documentId=&projectId=` for dashboard resume.

### Phase 5 — Verification classification (completed)

Statuses include: `VERIFIED`, `NOT_FOUND`, `METADATA_MISMATCH`, `INSUFFICIENT_*`, `PROVIDER_ERROR`, `RATE_LIMITED`, `RETRACTED`, `POTENTIAL_FABRICATION`, plus legacy aliases. Provider outages never count as fabrication and carry **0** score penalty.

### Phase 6 — Explainable scoring + fix actions (completed)

- Provisional breakdown in `DB_VERIFICATION`; `SCORE_GENERATION` is final authority (folds style/URL issues).
- Issues emit `action`: `REMOVE` | `SEARCH` | `RESOLVE`.
- Report UI wires Fix CTAs → editor handlers (delete range / open add-citation with query).
- Dashboard store filled on audit complete; page can also load `/api/audit/latest`.
