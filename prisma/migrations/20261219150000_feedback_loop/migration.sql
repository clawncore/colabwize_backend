ALTER TABLE "user_feedback" ADD COLUMN IF NOT EXISTS "assigned_to" TEXT;
ALTER TABLE "user_feedback" ADD COLUMN IF NOT EXISTS "first_response_at" TIMESTAMP(3);
ALTER TABLE "user_feedback" ADD COLUMN IF NOT EXISTS "last_team_activity_at" TIMESTAMP(3);
ALTER TABLE "user_feedback" ADD COLUMN IF NOT EXISTS "last_user_reply_at" TIMESTAMP(3);
ALTER TABLE "user_feedback" ADD COLUMN IF NOT EXISTS "user_seen_at" TIMESTAMP(3);
ALTER TABLE "feedback_comments" ADD COLUMN IF NOT EXISTS "author_role" TEXT NOT NULL DEFAULT 'user';
CREATE TABLE IF NOT EXISTS "feedback_events" (
  "id" TEXT NOT NULL,
  "feedback_id" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "from_status" TEXT,
  "to_status" TEXT,
  "actor" TEXT NOT NULL,
  "actor_email" TEXT,
  "note" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "feedback_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "feedback_events_feedback_id_fkey" FOREIGN KEY ("feedback_id") REFERENCES "user_feedback"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "feedback_events_feedback_id_idx" ON "feedback_events"("feedback_id");
CREATE INDEX IF NOT EXISTS "feedback_events_created_at_idx" ON "feedback_events"("created_at");
CREATE INDEX IF NOT EXISTS "user_feedback_last_user_reply_at_idx" ON "user_feedback"("last_user_reply_at");
ALTER TABLE "user_feedback" ADD COLUMN IF NOT EXISTS "awaiting_team" BOOLEAN NOT NULL DEFAULT true;
UPDATE "user_feedback" SET "awaiting_team" = false WHERE "status" IN ('resolved', 'closed');
CREATE INDEX IF NOT EXISTS "user_feedback_awaiting_team_idx" ON "user_feedback"("awaiting_team");
