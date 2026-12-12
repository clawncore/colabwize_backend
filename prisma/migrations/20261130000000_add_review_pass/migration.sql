-- Review Pass: frozen manuscript rounds, access codes, and author-resolved markups.

CREATE TABLE "review_rounds" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "round_number" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "snapshot" JSONB NOT NULL,
    "structure" JSONB,
    "title" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "ready_at" TIMESTAMP(3),

    CONSTRAINT "review_rounds_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "review_passes" (
    "id" TEXT NOT NULL,
    "round_id" TEXT NOT NULL,
    "label" TEXT,
    "code_hash" TEXT NOT NULL,
    "code_salt" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "failed_attempts" INTEGER NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "review_passes_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "review_sessions" (
    "id" TEXT NOT NULL,
    "pass_id" TEXT NOT NULL,
    "round_id" TEXT NOT NULL,
    "reviewer_name" TEXT NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submitted_at" TIMESTAMP(3),
    "user_agent" TEXT,

    CONSTRAINT "review_sessions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "review_annotations" (
    "id" TEXT NOT NULL,
    "round_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "tag" TEXT,
    "anchor" JSONB NOT NULL,
    "comment" TEXT,
    "replacement_text" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "resolved_at" TIMESTAMP(3),
    "resolved_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "review_annotations_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "review_analytics" (
    "id" TEXT NOT NULL,
    "round_id" TEXT NOT NULL,
    "strikeouts" INTEGER NOT NULL DEFAULT 0,
    "highlights" INTEGER NOT NULL DEFAULT 0,
    "replacements" INTEGER NOT NULL DEFAULT 0,
    "notes" INTEGER NOT NULL DEFAULT 0,
    "pending" INTEGER NOT NULL DEFAULT 0,
    "accepted" INTEGER NOT NULL DEFAULT 0,
    "rejected" INTEGER NOT NULL DEFAULT 0,
    "submissions" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "review_analytics_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "review_rounds_project_id_round_number_key" ON "review_rounds"("project_id", "round_number");
CREATE INDEX "review_rounds_project_id_idx" ON "review_rounds"("project_id");
CREATE INDEX "review_rounds_created_by_idx" ON "review_rounds"("created_by");
CREATE INDEX "review_rounds_status_idx" ON "review_rounds"("status");

CREATE INDEX "review_passes_round_id_idx" ON "review_passes"("round_id");
CREATE INDEX "review_sessions_pass_id_idx" ON "review_sessions"("pass_id");
CREATE INDEX "review_sessions_round_id_idx" ON "review_sessions"("round_id");
CREATE INDEX "review_annotations_round_id_idx" ON "review_annotations"("round_id");
CREATE INDEX "review_annotations_session_id_idx" ON "review_annotations"("session_id");
CREATE INDEX "review_annotations_status_idx" ON "review_annotations"("status");
CREATE UNIQUE INDEX "review_analytics_round_id_key" ON "review_analytics"("round_id");

ALTER TABLE "review_rounds" ADD CONSTRAINT "review_rounds_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "review_rounds" ADD CONSTRAINT "review_rounds_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "review_passes" ADD CONSTRAINT "review_passes_round_id_fkey" FOREIGN KEY ("round_id") REFERENCES "review_rounds"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "review_sessions" ADD CONSTRAINT "review_sessions_pass_id_fkey" FOREIGN KEY ("pass_id") REFERENCES "review_passes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "review_sessions" ADD CONSTRAINT "review_sessions_round_id_fkey" FOREIGN KEY ("round_id") REFERENCES "review_rounds"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "review_annotations" ADD CONSTRAINT "review_annotations_round_id_fkey" FOREIGN KEY ("round_id") REFERENCES "review_rounds"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "review_annotations" ADD CONSTRAINT "review_annotations_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "review_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "review_analytics" ADD CONSTRAINT "review_analytics_round_id_fkey" FOREIGN KEY ("round_id") REFERENCES "review_rounds"("id") ON DELETE CASCADE ON UPDATE CASCADE;
