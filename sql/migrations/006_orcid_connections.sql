CREATE TABLE IF NOT EXISTS orcid_connection_states (
  state_hash TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS orcid_connection_states_expiry ON orcid_connection_states (expires_at);

CREATE TABLE IF NOT EXISTS orcid_connections (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  orcid_id TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'member')),
  connected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (environment, orcid_id)
);

ALTER TABLE orcid_connection_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE orcid_connections ENABLE ROW LEVEL SECURITY;
