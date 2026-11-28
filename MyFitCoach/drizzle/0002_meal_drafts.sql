CREATE TABLE meal_drafts (
  owner_id TEXT NOT NULL,
  id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'draft',
  created_at TEXT NOT NULL,
  google_record_name TEXT,
  PRIMARY KEY (owner_id, id),
  UNIQUE (owner_id, fingerprint)
);
