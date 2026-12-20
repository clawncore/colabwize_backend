CREATE TABLE IF NOT EXISTS "deleted_accounts" (
  "id" TEXT NOT NULL,
  "email_hash" TEXT NOT NULL,
  "had_paid_plan" BOOLEAN NOT NULL DEFAULT false,
  "deleted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "deleted_accounts_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "deleted_accounts_email_hash_key" ON "deleted_accounts"("email_hash");
