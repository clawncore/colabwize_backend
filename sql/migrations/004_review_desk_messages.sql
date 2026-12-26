CREATE TABLE review_desk_messages (
  id TEXT PRIMARY KEY,
  pass_id TEXT NOT NULL REFERENCES review_passes(id) ON DELETE CASCADE ON UPDATE CASCADE,
  author TEXT NOT NULL CHECK (author IN ('supervisor', 'student')),
  author_name TEXT NOT NULL,
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX review_desk_messages_pass_id_created_at_id_idx
  ON review_desk_messages(pass_id, created_at, id);

ALTER TABLE review_desk_messages ENABLE ROW LEVEL SECURITY;
