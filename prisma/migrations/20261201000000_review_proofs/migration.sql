ALTER TABLE review_passes
 ADD COLUMN source_pass_id TEXT REFERENCES review_passes(id) ON DELETE CASCADE,
 ADD COLUMN draft JSONB, ADD COLUMN draft_version INTEGER NOT NULL DEFAULT 0,
 ADD COLUMN submitted_at TIMESTAMP(3), ADD COLUMN sealed_proof TEXT;
CREATE INDEX review_passes_source_pass_id_idx ON review_passes(source_pass_id);
UPDATE review_passes p SET submitted_at = s.latest
FROM (SELECT pass_id, MAX(submitted_at) AS latest FROM review_sessions GROUP BY pass_id) s
WHERE p.id = s.pass_id AND s.latest IS NOT NULL;
CREATE TABLE review_replies (
 id TEXT PRIMARY KEY, pass_id TEXT REFERENCES review_passes(id) ON DELETE CASCADE, draft_id TEXT, annotation_id TEXT REFERENCES review_annotations(id) ON DELETE CASCADE,
 author TEXT NOT NULL, body TEXT NOT NULL, created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX review_replies_annotation_id_idx ON review_replies(annotation_id);
CREATE INDEX review_replies_pass_id_draft_id_idx ON review_replies(pass_id, draft_id);
ALTER TABLE review_analytics ADD COLUMN stamps INTEGER NOT NULL DEFAULT 0;
