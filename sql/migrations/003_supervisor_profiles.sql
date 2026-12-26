CREATE TABLE supervisor_profiles (
 id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
 institution TEXT, experience TEXT, updates BOOLEAN NOT NULL DEFAULT false,
 onboarded_at TIMESTAMP(3), verified_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE supervisor_sessions (
 session_id TEXT PRIMARY KEY REFERENCES review_sessions(id) ON DELETE CASCADE ON UPDATE CASCADE,
 profile_id TEXT NOT NULL REFERENCES supervisor_profiles(id) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX supervisor_sessions_profile_id_idx ON supervisor_sessions(profile_id);
CREATE TABLE reviewer_logins (
 id TEXT PRIMARY KEY, pass_id TEXT NOT NULL REFERENCES review_passes(id) ON DELETE CASCADE ON UPDATE CASCADE,
 email TEXT NOT NULL, name TEXT, digest TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
 expires_at TIMESTAMP(3) NOT NULL, UNIQUE(pass_id,email)
);
CREATE INDEX reviewer_logins_expires_at_idx ON reviewer_logins(expires_at);
ALTER TABLE supervisor_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE supervisor_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE reviewer_logins ENABLE ROW LEVEL SECURITY;
