CREATE TABLE decisions (
  build_id TEXT NOT NULL,
  story_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  reviewer TEXT NOT NULL,
  decided_at TEXT NOT NULL,
  PRIMARY KEY (build_id, story_id)
) WITHOUT ROWID;
