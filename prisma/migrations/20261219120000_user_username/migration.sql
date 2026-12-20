ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "username" TEXT;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "username_changed_at" TIMESTAMP(3);
CREATE UNIQUE INDEX IF NOT EXISTS "users_username_key" ON "users"("username");
