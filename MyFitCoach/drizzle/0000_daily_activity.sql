CREATE TABLE daily_activity (
  owner_id TEXT NOT NULL,
  day TEXT NOT NULL,
  steps INTEGER,
  distance_km REAL,
  total_calories_kcal REAL,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, day)
);
