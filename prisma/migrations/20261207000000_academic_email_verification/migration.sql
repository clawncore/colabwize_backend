CREATE TABLE academic_domains (
  domain TEXT PRIMARY KEY,
  institution_name TEXT NOT NULL,
  country_code CHAR(2) NOT NULL
);

CREATE TABLE academic_email_verifications (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  academic_email TEXT NOT NULL UNIQUE,
  institution_name TEXT NOT NULL,
  country_code CHAR(2) NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE academic_email_challenges (
  id UUID PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email_key TEXT NOT NULL,
  otp_digest TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  consumed_at TIMESTAMPTZ
);
CREATE INDEX academic_challenges_user_time ON academic_email_challenges (user_id, created_at DESC);
CREATE INDEX academic_challenges_email_time ON academic_email_challenges (email_key, created_at DESC);

CREATE TABLE academic_verification_audit (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE academic_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE academic_email_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE academic_email_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE academic_verification_audit ENABLE ROW LEVEL SECURITY;
