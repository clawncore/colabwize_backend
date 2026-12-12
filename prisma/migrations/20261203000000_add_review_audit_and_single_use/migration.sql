-- Add single-use enforcement, access audit trail, and reminder tracking to review passes
-- Plus new review_audit_logs table for document-specific send/review audit logging

-- Add single-use and reminder fields to review_passes
ALTER TABLE "review_passes" ADD COLUMN "used_at" TIMESTAMP(3);
ALTER TABLE "review_passes" ADD COLUMN "used_by_ip" TEXT;
ALTER TABLE "review_passes" ADD COLUMN "used_by_user_agent" TEXT;
ALTER TABLE "review_passes" ADD COLUMN "reminder_sent" BOOLEAN NOT NULL DEFAULT false;

-- Create review_audit_logs table for send/review access audit trail
CREATE TABLE "review_audit_logs" (
    "id" TEXT NOT NULL,
    "round_id" TEXT NOT NULL,
    "pass_id" TEXT,
    "action" TEXT NOT NULL,
    "actor_id" TEXT,
    "actor_ip" TEXT,
    "actor_ua" TEXT,
    "metadata" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "review_audit_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "review_audit_logs_round_id_idx" ON "review_audit_logs"("round_id");
CREATE INDEX "review_audit_logs_pass_id_idx" ON "review_audit_logs"("pass_id");
CREATE INDEX "review_audit_logs_action_idx" ON "review_audit_logs"("action");
CREATE INDEX "review_audit_logs_created_at_idx" ON "review_audit_logs"("created_at");

ALTER TABLE "review_audit_logs" ADD CONSTRAINT "review_audit_logs_round_id_fkey" FOREIGN KEY ("round_id") REFERENCES "review_rounds"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "review_audit_logs" ADD CONSTRAINT "review_audit_logs_pass_id_fkey" FOREIGN KEY ("pass_id") REFERENCES "review_passes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
