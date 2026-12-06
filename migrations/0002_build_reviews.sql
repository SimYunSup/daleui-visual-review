CREATE TABLE build_reviews (
  build_id TEXT NOT NULL,
  reviewer TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'changes_requested')),
  decided_at TEXT NOT NULL,
  PRIMARY KEY (build_id, reviewer)
) WITHOUT ROWID;
