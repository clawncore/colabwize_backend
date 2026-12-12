CREATE TABLE review_writing_replays (
  round_id TEXT PRIMARY KEY REFERENCES review_rounds(id) ON DELETE CASCADE ON UPDATE CASCADE,
  sealed TEXT NOT NULL
);
ALTER TABLE review_writing_replays ENABLE ROW LEVEL SECURITY;
