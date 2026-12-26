CREATE TABLE academic_document_reviews (
  id UUID PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  claimed_name TEXT NOT NULL,
  institution_name TEXT NOT NULL,
  document_kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING_REVIEW'
    CHECK (status IN ('PENDING_REVIEW', 'VERIFIED', 'REJECTED', 'EXPIRED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  review_deadline TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '7 days'),
  decided_at TIMESTAMPTZ,
  enrollment_expires_at TIMESTAMPTZ,
  decided_by TEXT
);
CREATE INDEX academic_document_reviews_user_time ON academic_document_reviews (user_id, created_at DESC);
CREATE INDEX academic_document_reviews_queue ON academic_document_reviews (status, review_deadline);

CREATE TABLE academic_document_evidence (
  review_id UUID PRIMARY KEY REFERENCES academic_document_reviews(id) ON DELETE CASCADE,
  mime_type TEXT NOT NULL,
  ciphertext BYTEA NOT NULL
);

ALTER TABLE academic_document_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE academic_document_evidence ENABLE ROW LEVEL SECURITY;
