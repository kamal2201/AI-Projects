const dayMs = 86_400_000;
const retentionDays = 90;

export function localDate(date) {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Kolkata" }).format(date);
}

export function retentionStart(now = new Date()) {
  const today = Date.parse(localDate(now));
  return new Date(today - (retentionDays - 1) * dayMs).toISOString().slice(0, 10);
}

export async function pruneExpired(db, owner, now = new Date()) {
  const retained_from = retentionStart(now);
  const results = await db.batch([
    db.prepare("DELETE FROM daily_activity WHERE owner_id = ? AND day < ?").bind(owner, retained_from),
    db.prepare("DELETE FROM daily_health_metrics WHERE owner_id = ? AND day < ?").bind(owner, retained_from),
    db.prepare(`
      DELETE FROM meal_drafts WHERE owner_id = ?
      AND date(json_extract(payload, '$.consumed_at'), '+5 hours', '+30 minutes') < ?
    `).bind(owner, retained_from),
  ]);
  const deleted = Object.fromEntries(["activity_days", "metric_days", "meal_drafts"]
    .map((name, index) => [name, results[index].meta.changes]));
  const size = results.at(-1).meta.size_after;
  return { retained_from, deleted, database_bytes: Number.isFinite(size) ? size : null };
}
