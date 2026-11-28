import {
  collectMetric, compactMetric, extraActivityTypes, fitbitAirTypes,
  grantedScopes, healthSummaryTypes, metricSpecs, metricTools,
} from "./fitness-metrics.mjs";
import {
  claimMeal, confirmMealTool, findSavedMeal, findServingUnit, finishMeal, googleMeal, mealTool, prepareMeal, readMeal,
} from "./meal-logging.mjs";
import { localDate, pruneExpired, retentionStart } from "./retention.mjs";

const protocolVersion = "2026-07-28";
const timeZone = "Asia/Kolkata";
const dayMs = 86_400_000;
const wearables = "users/me/dataSourceFamilies/google-wearables";

const activityMetrics = [
  { type: "steps", key: "steps", field: "countSum", column: "steps", unit: "steps", divisor: 1 },
  { type: "distance", key: "distance", field: "millimetersSum", column: "distance_km", unit: "km", divisor: 1_000_000 },
  { type: "total-calories", key: "totalCalories", field: "kcalSum", column: "total_calories_kcal", unit: "kcal", divisor: 1 },
];

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const activityTool = {
  name: "get_daily_activity",
  description: "Read saved Fitbit steps, distance, and calories for up to 31 days in Asia/Kolkata. Includes sync freshness.",
  inputSchema: {
    type: "object",
    properties: {
      start_date: { type: "string", format: "date" },
      end_date: { type: "string", format: "date" },
    },
    additionalProperties: false,
  },
  annotations: readOnly,
};

const syncTool = {
  name: "sync_fitness_data",
  description: "Refresh the latest three days from Google Health into the private Fitbit datastore when the owner asks to sync now.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { ...readOnly, readOnlyHint: false },
};

const toolDescriptions = {
  get_sleep: "Read synced sleep sessions, stages, temperature, oxygen, and breathing metrics.",
  get_hrv: "Read synced daily and interval heart rate variability in milliseconds.",
  get_resting_heart_rate: "Read synced daily resting heart rate.",
  get_heart_rate: "Read synced daily minimum, average, and maximum heart rate.",
  get_workouts: "Read recorded sports and workout sessions, including durations, calories, and available heart-rate zones.",
  get_cardio_fitness: "Read recorded daily, running, and measured VO₂ max.",
  get_body_composition: "Read weight and recorded body fat.",
  get_recovery_summary: "Read sleep, HRV, and resting heart rate together.",
  get_health_summary: "Read a compact snapshot of the latest available synced health measurements.",
  get_data_availability: "Read Fitbit Air metric coverage, latest stored data, and paired-device sync timestamps where authorized.",
  get_irregular_rhythm_notifications: "Read irregular-rhythm notifications recorded by Google Health.",
  get_nutrition: "Read saved Google Health meal log entries.",
};

const healthTools = Object.entries(toolDescriptions).map(([name, description]) => ({
  ...activityTool, name, description,
}));

function rpcResponse(id, payload) {
  return Response.json({ jsonrpc: "2.0", id, ...payload }, {
    headers: { "Cache-Control": "no-store" },
  });
}

function rpcError(id, code, message) {
  return rpcResponse(id, { error: { code, message } });
}

function toolResult(id, data) {
  return rpcResponse(id, {
    result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data },
  });
}

function toolError(id, code, message, details) {
  const data = { code, message, ...(details && { details }) };
  return rpcResponse(id, {
    result: {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(data) }],
      structuredContent: data,
    },
  });
}

function safeGoogleWriteError(status, error) {
  const codePattern = /^[A-Z][A-Z_0-9]{1,90}$/;
  const fieldPattern = /^[a-zA-Z_][a-zA-Z_.0-9\[\]]{0,119}$/;
  const source = Array.isArray(error?.details) ? error.details : [];
  const reasons = source.flatMap((detail) => codePattern.test(detail.reason ?? "") ? [detail.reason] : []);
  const fields = source.flatMap((detail) => Array.isArray(detail.fieldViolations) ? detail.fieldViolations
    .map((violation) => violation.field).filter((field) => fieldPattern.test(field ?? "")) : []);
  const message = typeof error?.message === "string" ? error.message
    .replace(/["'\x60][^"'\x60]*["'\x60]/g, "[redacted]")
    .replace(/(?:https?:\/\/|Bearer\s+|ya29\.|GOCSPX-|1\/\/)[^\s,;]+/gi, "[redacted]")
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, "[redacted]")
    .replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 240) : undefined;
  return {
    http_status: status || null,
    google_status: codePattern.test(error?.status ?? "") ? error.status : null,
    reasons: [...new Set(reasons)].slice(0, 5),
    fields: [...new Set(fields)].slice(0, 8),
    ...(message && { provider_message: message }),
  };
}

function isoDay(timestamp) {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function parseDay(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && isoDay(timestamp) === value ? timestamp : NaN;
}

function activityRange(args, now) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const today = localDate(now);
  const end = parseDay(args.end_date === undefined ? today : args.end_date);
  const start = args.start_date === undefined ? end - 6 * dayMs : parseDay(args.start_date);
  const days = (end - start) / dayMs + 1;
  if (!(days >= 1 && days <= 31 && end <= parseDay(today))) return null;
  return { start, end, days, today, retentionStart: retentionStart(now) };
}

function civilMidnight(timestamp) {
  const [year, month, day] = isoDay(timestamp).split("-").map(Number);
  return { date: { year, month, day }, time: { hours: 0, minutes: 0, seconds: 0 } };
}

class GoogleHealthError extends Error {
  constructor(status, stage) {
    super("Google Health request failed");
    this.status = status;
    this.stage = stage;
  }
}

async function googleJson(url, options, stage, retry = true) {
  for (let attempt = 0; attempt < (retry ? 2 : 1); attempt++) {
    let response;
    try {
      response = await fetch(url, {
        // Workers supports manual redirects. The non-OK handling below rejects them.
        ...options, redirect: "manual", signal: AbortSignal.timeout(6000),
      });
    } catch {
      throw new GoogleHealthError(0, stage);
    }
    if (response.ok) return response.json();
    const retryAfter = response.headers.get("Retry-After");
    const delay = retryAfter === null ? 300 : Number(retryAfter) * 1000;
    if (retry && attempt === 0 && [429, 502, 503, 504].includes(response.status) && delay >= 0 && delay <= 1000) {
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    if (stage === "nutrition-log" && !retry) {
      const body = await response.json().catch(() => null);
      throw Object.assign(new GoogleHealthError(response.status, stage), {
        diagnostic: safeGoogleWriteError(response.status, body?.error),
      });
    }
    await response.body?.cancel();
    throw new GoogleHealthError(response.status, stage);
  }
}

async function accessToken(env) {
  const data = await googleJson("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: env.GOOGLE_HEALTH_CLIENT_ID,
      client_secret: env.GOOGLE_HEALTH_CLIENT_SECRET,
      refresh_token: env.GOOGLE_HEALTH_REFRESH_TOKEN,
      grant_type: "refresh_token",
    }),
  }, "token");
  if (typeof data.access_token !== "string" || !data.access_token) {
    throw new GoogleHealthError(502, "token");
  }
  return { token: data.access_token, scopes: grantedScopes(data.scope) };
}

async function dailyMetric(token, metric, dates) {
  const values = new Map();
  for (let start = dates.start; start <= dates.end; start += 14 * dayMs) {
    const end = Math.min(start + 14 * dayMs, dates.end + dayMs);
    const request = {
      range: { start: civilMidnight(start), end: civilMidnight(end) },
      windowSizeDays: 1,
      dataSourceFamily: wearables,
    };

    const seen = new Set();
    do {
      const response = await googleJson(
        `https://health.googleapis.com/v4/users/me/dataTypes/${metric.type}/dataPoints:dailyRollUp`,
        {
          method: "POST",
          headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify(request),
        },
        metric.type,
      );
      for (const point of response.rollupDataPoints ?? []) {
        const date = point.civilStartTime?.date;
        const value = point[metric.key]?.[metric.field];
        if (date && value != null && value !== "" && Number.isFinite(Number(value))) {
          const dateText = [String(date.year).padStart(4, "0"), String(date.month).padStart(2, "0"),
            String(date.day).padStart(2, "0")].join("-");
          const timestamp = parseDay(dateText);
          if (timestamp >= start && timestamp < end) values.set(dateText, Number(value) / metric.divisor);
        }
      }
      request.pageToken = response.nextPageToken;
      if (request.pageToken && (seen.has(request.pageToken) || seen.size >= 14)) {
        throw new GoogleHealthError(502, "rollup");
      }
      seen.add(request.pageToken);
    } while (request.pageToken);
  }
  return values;
}

function liveConfigured(env) {
  return env?.MYFITCOACH_LIVE_GOOGLE_HEALTH === "true" && env.MYFITCOACH_OWNER_USER_ID && env.DB;
}

function canSync(env) {
  return liveConfigured(env) && env.GOOGLE_HEALTH_CLIENT_ID &&
    env.GOOGLE_HEALTH_CLIENT_SECRET && env.GOOGLE_HEALTH_REFRESH_TOKEN;
}

function mealWritingEnabled(env) {
  return canSync(env) && env.MYFITCOACH_NUTRITION_WRITES === "true";
}

function page(html) {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>MyFitCoach</title>${html}</html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
    },
  });
}

function mealSaved(id, draftId, record) {
  return toolResult(id, { status: "saved", draft_id: draftId, google_health_record_id: record.split("/").at(-1) });
}

function mealStatus(id, draftId, draft) {
  if (draft.state === "saved" && draft.record) return mealSaved(id, draftId, draft.record);
  if (draft.state === "failed") {
    return toolError(id, "MEAL_WRITE_FAILED", "Google Health rejected this meal.", draft.error);
  }
  if (draft.state === "writing") return toolError(id, "MEAL_WRITE_IN_PROGRESS", "This meal is already being saved.");
  return toolError(id, "MEAL_STATUS_UNCERTAIN", "Check the meal in Google Health before attempting another save.", draft.error);
}

async function confirmMeal(id, env, caller, args) {
  const draftId = args?.draft_id;
  if (typeof draftId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(draftId)) {
    return toolError(id, "INVALID_MEAL_DRAFT", "Use the draft ID returned by prepare_meal_log.");
  }
  if (args?.confirmed !== true) {
    return toolError(id, "MEAL_CONFIRMATION_REQUIRED", "Ask the user to confirm this meal draft in chat.");
  }
  const draft = await readMeal(env.DB, caller, draftId);
  if (!draft) return toolError(id, "MEAL_NOT_FOUND", "This meal draft is unavailable.");
  if (localDate(new Date(draft.meal.consumed_at)) < retentionStart()) {
    return toolError(id, "MEAL_DRAFT_EXPIRED", "This meal is outside the 90-day Site retention window.");
  }
  const retryRejected = draft.state === "failed" && args.retry_rejected === true;
  if (draft.state !== "draft" && !retryRejected) return mealStatus(id, draftId, draft);
  let grant;
  try {
    grant = await accessToken(env);
  } catch {
    return toolError(id, "GOOGLE_REAUTH_REQUIRED", "Reconnect the Google Health account.");
  }
  if (!grant.scopes.has("nutrition.writeonly")) {
    return toolError(id, "NUTRITION_WRITE_SCOPE_REQUIRED", "Google Health needs permission to write meal logs.");
  }
  let existingRecord;
  if (retryRejected) {
    if (!grant.scopes.has("nutrition.readonly")) {
      return toolError(id, "NUTRITION_READ_SCOPE_REQUIRED", "Google Health read access is required to check the rejected meal before retrying.");
    }
    try {
      existingRecord = await findSavedMeal(draft.meal, grant.token, googleJson);
    } catch {
      return toolError(id, "MEAL_DUPLICATE_CHECK_FAILED", "Google Health could not verify whether the previous attempt was saved.");
    }
  }
  let servingUnit;
  if (!existingRecord && grant.scopes.has("nutrition.readonly")) {
    try {
      servingUnit = await findServingUnit(grant.token, googleJson);
    } catch {
      return toolError(id, "MEAL_SERVING_LOOKUP_FAILED", "Google Health could not look up a serving unit. Try again later.");
    }
  }
  const meal = await claimMeal(env.DB, caller, draftId, draft.state);
  if (!meal) {
    const current = await readMeal(env.DB, caller, draftId);
    return mealStatus(id, draftId, current ?? { state: "uncertain" });
  }
  if (existingRecord) {
    await finishMeal(env.DB, caller, draftId, "saved", existingRecord);
    return mealSaved(id, draftId, existingRecord);
  }
  let record;
  try {
    const operation = await googleJson("https://health.googleapis.com/v4/users/me/dataTypes/nutrition-log/dataPoints", {
      method: "POST",
      headers: { Authorization: `Bearer ${grant.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(googleMeal(meal, servingUnit)),
    }, "nutrition-log", false);
    if (operation.done && !operation.error && typeof operation.response?.name === "string") {
      record = operation.response.name;
    }
    if (operation.done && operation.error) {
      const diagnostic = safeGoogleWriteError(200, operation.error);
      await finishMeal(env.DB, caller, draftId, "failed", null, diagnostic);
      return mealStatus(id, draftId, { state: "failed", error: diagnostic });
    }
  } catch (error) {
    const state = error.status >= 400 && error.status < 500 && ![408, 409].includes(error.status) ? "failed" : "uncertain";
    const diagnostic = error.diagnostic ?? safeGoogleWriteError(error.status);
    await finishMeal(env.DB, caller, draftId, state, null, diagnostic);
    return mealStatus(id, draftId, { state, error: diagnostic });
  }
  await finishMeal(env.DB, caller, draftId, record ? "saved" : "uncertain", record);
  return mealStatus(id, draftId, record ? { state: "saved", record } : { state: "uncertain" });
}

async function dailyActivity(id, args, env) {
  const now = new Date();
  const dates = activityRange(args, now);
  if (!dates) {
    return toolError(id, "INVALID_DATE_RANGE", "Use valid dates through today and request at most 31 days.");
  }
  try {
    const days = await savedDailyActivity(env, dates);
    const extended_activity = await savedMetrics(env, extraActivityTypes, dates);
    return toolResult(id, { time_zone: timeZone, source: "Synced Google Health v4 wearable rollups",
      retained_from: dates.retentionStart, days, extended_activity });
  } catch {
    return toolError(id, "DATASTORE_UNAVAILABLE", "The Fitbit datastore could not be read.");
  }
}

async function savedDailyActivity(env, dates) {
    const { results } = await env.DB.prepare(`
      SELECT day, steps, distance_km, total_calories_kcal, synced_at
      FROM daily_activity WHERE owner_id = ? AND day BETWEEN ? AND ?
    `).bind(env.MYFITCOACH_OWNER_USER_ID,
      isoDay(Math.max(dates.start, Date.parse(dates.retentionStart))), isoDay(dates.end)).all();
    const rows = new Map(results.map((row) => [row.day, row]));
    return Array.from({ length: dates.days }, (_, index) => {
      const date = isoDay(dates.start + index * dayMs);
      const row = rows.get(date);
      const measurements = Object.fromEntries(activityMetrics.map(({ key, unit, column }) => {
        const value = row?.[column] ?? null;
        const status = value !== null ? "recorded" : row ? "missing"
          : date < dates.retentionStart ? "outside_retention" : "not_synced";
        return [key, { value, unit, status }];
      }));
      return { date, in_progress: date === dates.today, synced_at: row?.synced_at ?? null, ...measurements };
    });
}

async function savedMetrics(env, types, dates) {
  const { results } = await env.DB.prepare(`
    SELECT metric, day, state, payload, synced_at
    FROM daily_health_metrics
    WHERE owner_id = ? AND day BETWEEN ? AND ? AND metric IN (${types.map(() => "?").join(",")})
    ORDER BY day DESC
  `).bind(env.MYFITCOACH_OWNER_USER_ID,
    isoDay(Math.max(dates.start, Date.parse(dates.retentionStart))), isoDay(dates.end), ...types).all();
  const defaultStatus = isoDay(dates.end) < dates.retentionStart ? "outside_retention" : "not_synced";
  const grouped = Object.fromEntries(types.map((type) => [type, { status: defaultStatus, days: [] }]));
  for (const row of results) {
    const metric = grouped[row.metric];
    const records = compactMetric(row.metric, JSON.parse(row.payload));
    const status = row.state === "synced" ? (records.length ? "recorded" : "missing") : row.state;
    if (metric.status === "not_synced" || status === "recorded") metric.status = status;
    metric.days.push({ date: row.day, synced_at: row.synced_at, status, records });
  }
  return grouped;
}

async function readHealthTool(id, name, args, env) {
  const dates = activityRange(args, new Date());
  if (!dates) return toolError(id, "INVALID_DATE_RANGE", "Use valid dates through today and request at most 31 days.");
  try {
    const overview = name === "get_health_summary" || name === "get_data_availability";
    const types = name === "get_data_availability" ? Object.keys(metricSpecs)
      : name === "get_health_summary" ? healthSummaryTypes : metricTools[name];
    const metrics = await savedMetrics(env, types, dates);
    const base = { time_zone: timeZone, source: "Saved Google Health v4 measurements", retained_from: dates.retentionStart };
    if (!overview) return toolResult(id, { ...base, metrics });

    const daily = await savedDailyActivity(env, dates);
    if (name === "get_health_summary") {
      const latest = Object.fromEntries(types.map((type) => {
        const metric = metrics[type];
        return [type, { status: metric.status, latest: metric.days.find((day) => day.status === "recorded") ?? null }];
      }));
      return toolResult(id, { ...base, daily_activity: daily.at(-1), metrics: latest });
    }

    const availability = Object.fromEntries(types.map((type) => {
      const metric = metrics[type];
      return [type, {
        status: metric.status, latest_record_date: metric.days.find((day) => day.status === "recorded")?.date ?? null,
        last_synced_at: metric.days[0]?.synced_at ?? null, read_scope: metricSpecs[type].scope,
      }];
    }));
    for (const { key, type } of activityMetrics) {
      const latest = daily.findLast((day) => day[key].status === "recorded");
      availability[type] = {
        status: latest ? "recorded" : daily.at(-1)[key].status,
        latest_record_date: latest?.date ?? null,
        last_synced_at: daily.findLast((day) => day.synced_at)?.synced_at ?? null,
      };
    }
    return toolResult(id, { ...base, fitbit_air_types: fitbitAirTypes, metrics: availability,
      paired_devices: metrics["paired-devices"].days.find((day) => day.records.length)?.records ?? [] });
  } catch {
    return toolError(id, "DATASTORE_UNAVAILABLE", "The Fitbit datastore could not be read.");
  }
}

async function syncOtherMetrics(env, grant, dates, syncedAt) {
  const entries = Object.entries(metricSpecs);
  const states = {};
  const errors = {};
  const insert = env.DB.prepare(`
    INSERT INTO daily_health_metrics (owner_id, metric, day, state, payload, synced_at)
    SELECT ?, ?, json_extract(value, '$.day'), ?, json_extract(value, '$.payload'), ?
    FROM json_each(?) WHERE 1
    ON CONFLICT (owner_id, metric, day) DO UPDATE SET
      state = excluded.state, payload = excluded.payload, synced_at = excluded.synced_at
    WHERE excluded.synced_at >= daily_health_metrics.synced_at
      AND excluded.state != 'sync_failed'
  `);
  for (let offset = 0; offset < entries.length; offset += 4) {
    const batch = entries.slice(offset, offset + 4);
    const collected = await Promise.all(batch.map(([type, spec]) => collectMetric(type, spec, grant, dates, googleJson)));
    const writes = [];
    for (const metric of collected) {
      states[metric.type] = metric.state;
      if (Object.hasOwn(metric, "upstream_status")) errors[metric.type] = metric.upstream_status;
      const rows = metric.rows.length ? metric.rows : [{ day: dates.today, payload: [] }];
      writes.push(insert.bind(env.MYFITCOACH_OWNER_USER_ID, metric.type, metric.state, syncedAt, JSON.stringify(rows)));
    }
    await env.DB.batch(writes);
  }
  return { states, errors };
}

function privateJson(data, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

async function syncFitness(env, owner, days) {
  if (!canSync(env)) return privateJson({ code: "SYNC_UNAVAILABLE" }, 503);

  const now = new Date();
  const { end, today } = activityRange({}, now);
  const dates = { start: end - (days - 1) * dayMs, end, today, days };
  const leaseId = crypto.randomUUID();
  let stage = "datastore";
  let leased = false;
  try {
    const lease = await env.DB.prepare(`
      INSERT INTO fitbit_sync_lease (owner_id, lease_id, expires_at) VALUES (?, ?, ?)
      ON CONFLICT (owner_id) DO UPDATE SET lease_id = excluded.lease_id, expires_at = excluded.expires_at
      WHERE fitbit_sync_lease.expires_at <= ?
      RETURNING lease_id
    `).bind(owner, leaseId, new Date(now.getTime() + 180_000).toISOString(), now.toISOString()).first();
    if (!lease) return privateJson({ status: "in_progress" });
    leased = true;
    stage = "token";
    const grant = await accessToken(env);
    stage = "rollup";
    const values = await Promise.all(activityMetrics.map((metric) => dailyMetric(grant.token, metric, dates)));
    stage = "datastore";
    const statement = env.DB.prepare(`
      INSERT INTO daily_activity
        (owner_id, day, steps, distance_km, total_calories_kcal, synced_at)
      SELECT ?, json_extract(value, '$.day'), json_extract(value, '$.steps'),
        json_extract(value, '$.distance'), json_extract(value, '$.calories'), ?
      FROM json_each(?) WHERE 1
      ON CONFLICT (owner_id, day) DO UPDATE SET
        steps = excluded.steps,
        distance_km = excluded.distance_km,
        total_calories_kcal = excluded.total_calories_kcal,
        synced_at = excluded.synced_at
      WHERE excluded.synced_at >= daily_activity.synced_at
    `);
    const rows = Array.from({ length: dates.days }, (_, index) => {
      const day = isoDay(dates.start + index * dayMs);
      const [steps, distance, calories] = values.map((metric) => metric.get(day) ?? null);
      return { day, steps, distance, calories };
    });
    await env.DB.batch([statement.bind(owner, now.toISOString(), JSON.stringify(rows))]);
    const { states: metrics, errors: metric_errors } = await syncOtherMetrics(env, grant, dates, now.toISOString());
    const retention = await pruneExpired(env.DB, owner, now);
    return privateJson({ status: "synced", through: dates.today, synced_at: now.toISOString(), days: dates.days,
      metrics, metric_errors, retention });
  } catch (error) {
    if (error instanceof GoogleHealthError) {
      const details = { stage: error.stage, upstream_status: error.status || null };
      if (error.status === 401 || (error.stage === "token" && error.status === 400)) {
        return privateJson({ code: "GOOGLE_REAUTH_REQUIRED", ...details }, 502);
      }
      if (error.status === 403) {
        return privateJson({ code: "GOOGLE_HEALTH_ACCESS_DENIED", ...details }, 502);
      }
      if (error.status === 429) {
        return privateJson({ code: "GOOGLE_RATE_LIMITED", ...details }, 503);
      }
      return privateJson({ code: error.status ? "GOOGLE_REQUEST_FAILED" : "GOOGLE_UNREACHABLE", ...details }, 502);
    }
    return privateJson({ code: "SYNC_FAILED", stage }, 502);
  } finally {
    if (leased) {
      try {
        await env.DB.prepare("DELETE FROM fitbit_sync_lease WHERE owner_id = ? AND lease_id = ?")
          .bind(owner, leaseId).run();
      } catch {
        // The lease expires if the datastore is temporarily unavailable.
      }
    }
  }
}

async function syncDailyActivity(request, env, origin, caller, automated = false) {
  const isOwner = caller && caller === env?.MYFITCOACH_OWNER_USER_ID && request.headers.get("Origin") === origin;
  // The Sites gateway verifies private service access before forwarding the request.
  const isPrivateService = automated && !caller && !request.headers.has("Origin")
    && request.headers.get("X-MyFitCoach-Maintenance") === "sync";
  if (!isOwner && !isPrivateService) return privateJson({ code: "FORBIDDEN" }, 403);
  return syncFitness(env, env?.MYFITCOACH_OWNER_USER_ID, automated ? 3 : 31);
}

async function maintainRetention(request, env, origin, caller) {
  // Sites authenticates service requests before forwarding to this owner-private Site.
  const isOwner = caller && caller === env?.MYFITCOACH_OWNER_USER_ID && request.headers.get("Origin") === origin;
  const isPrivateService = !caller && !request.headers.has("Origin")
    && request.headers.get("X-MyFitCoach-Maintenance") === "retention";
  if (!liveConfigured(env) || (!isOwner && !isPrivateService)) return privateJson({ code: "FORBIDDEN" }, 403);
  try {
    return privateJson(await pruneExpired(env.DB, env.MYFITCOACH_OWNER_USER_ID));
  } catch {
    return privateJson({ code: "RETENTION_FAILED" }, 502);
  }
}

export default {
  async fetch(request, env) {
    const { pathname, origin } = new URL(request.url);
    const caller = request.headers.get("oai-authenticated-user-id");
    if (pathname === "/admin/sync" && request.method === "POST") {
      return syncDailyActivity(request, env, origin, caller);
    }
    if (pathname === "/admin/auto-sync" && request.method === "POST") {
      return syncDailyActivity(request, env, origin, caller, true);
    }
    if (pathname === "/admin/retention" && request.method === "POST") {
      return maintainRetention(request, env, origin, caller);
    }
    if (pathname === "/admin/identity" && request.method === "GET" && caller) {
      return privateJson({ site_user_id: caller });
    }
    if (pathname === "/" && request.method === "GET") {
      if (canSync(env) && caller === env.MYFITCOACH_OWNER_USER_ID) {
        return page(`<h1>MyFitCoach</h1><form method="post" action="/admin/sync"><button>Sync Fitbit activity</button></form>`);
      }
      return new Response("MyFitCoach. Configure Google Health in Site settings to enable sync.", {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (pathname !== "/mcp") {
      return new Response(null, { status: 404 });
    }
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }

    let message;
    try {
      message = await request.json();
    } catch {
      return rpcError(null, -32700, "Parse error");
    }
    if (message?.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return rpcError(null, -32600, "Invalid request");
    }
    if (!Object.hasOwn(message, "id")) {
      return new Response(null, { status: 202 });
    }

    const { id, method, params } = message;
    switch (method) {
      case "server/discover":
        return rpcResponse(id, {
          result: { supportedVersions: [protocolVersion], capabilities: { tools: {} } },
        });
      case "tools/list":
        return rpcResponse(id, { result: { tools: liveConfigured(env)
          ? [activityTool, ...healthTools, ...(canSync(env) ? [syncTool] : []),
            ...(mealWritingEnabled(env) ? [mealTool, confirmMealTool] : [])] : [] } });
      case "tools/call":
        // The owner-private Sites gateway authenticates the caller and supplies this header.
        if (!caller) {
          return new Response(null, { status: 403 });
        }
        if (params?.name === syncTool.name && canSync(env)) {
          if (caller !== env.MYFITCOACH_OWNER_USER_ID) return new Response(null, { status: 403 });
          const response = await syncFitness(env, caller, 3);
          const result = await response.json();
          return response.ok ? toolResult(id, result)
            : toolError(id, result.code, "Fitbit sync could not complete. Check the private Site.");
        }
        if ((params?.name === mealTool.name || params?.name === confirmMealTool.name) && mealWritingEnabled(env)) {
          if (caller !== env.MYFITCOACH_OWNER_USER_ID) return new Response(null, { status: 403 });
          if (params.name === confirmMealTool.name) {
            try {
              return await confirmMeal(id, env, caller, params.arguments);
            } catch {
              return toolError(id, "MEAL_STATUS_UNCERTAIN", "Check the meal in Google Health before attempting another save.");
            }
          }
          try {
            const draft = await prepareMeal(env.DB, caller, params.arguments);
            return draft ? toolResult(id, draft) : toolError(id, "INVALID_MEAL",
              "Supply a meal time with timezone, food and portion, and reviewed nutrition values.");
          } catch {
            return toolError(id, "MEAL_DRAFT_UNAVAILABLE", "The meal draft could not be prepared.");
          }
        }
        if (liveConfigured(env) && (params?.name === activityTool.name || Object.hasOwn(toolDescriptions, params?.name))) {
          if (caller !== env.MYFITCOACH_OWNER_USER_ID) return new Response(null, { status: 403 });
          const args = params.arguments === undefined ? {} : params.arguments;
          return params.name === activityTool.name ? dailyActivity(id, args, env) : readHealthTool(id, params.name, args, env);
        }
        return rpcError(id, -32602, "Unknown tool");
      default:
        return rpcError(id, -32601, "Method not found");
    }
  },
};
