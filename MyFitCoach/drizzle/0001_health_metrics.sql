CREATE TABLE daily_health_metrics (
  owner_id TEXT NOT NULL,
  metric TEXT NOT NULL,
  day TEXT NOT NULL,
  state TEXT NOT NULL,
  payload TEXT NOT NULL,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, metric, day)
);
