ALTER TABLE "user_surveys" ADD COLUMN IF NOT EXISTS "last_published_on" DATE;
ALTER TABLE "user_surveys" ADD COLUMN IF NOT EXISTS "willing_to_publish" BOOLEAN;
