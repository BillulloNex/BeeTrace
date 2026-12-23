-- Uploads that failed every retry. Written before the last attempt, so a loss is never silent.
CREATE TABLE dead_letters (
  key TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  first_seen INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX dead_letters_status ON dead_letters(status, updated_at);
