CREATE TABLE fitbit_sync_lease (
  owner_id TEXT PRIMARY KEY,
  lease_id TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
