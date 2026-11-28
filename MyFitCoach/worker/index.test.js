import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import worker from "./index.js";
import { localDate, retentionStart } from "./retention.mjs";
import { collectMetric, compactMetric, metricSpecs } from "./fitness-metrics.mjs";
import { findServingUnit } from "./meal-logging.mjs";

function call(method, params, authenticated = false, env) {
  const headers = { "Content-Type": "application/json" };
  if (authenticated) {
    headers["oai-authenticated-user-id"] = authenticated === true ? "test-owner" : authenticated;
  }
  return worker.fetch(new Request("https://example.test/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), env);
}

test("returns the supported MCP version for Sites discovery", async () => {
  const discovery = await (await call("server/discover")).json();
  assert.deepEqual(discovery.result.supportedVersions, ["2026-07-28"]);
  assert.deepEqual(discovery.result.capabilities, { tools: {} });
});

const liveEnv = {
  MYFITCOACH_LIVE_GOOGLE_HEALTH: "true",
  MYFITCOACH_OWNER_USER_ID: "test-owner",
  GOOGLE_HEALTH_CLIENT_ID: "fixture-id",
  GOOGLE_HEALTH_CLIENT_SECRET: "fixture-secret",
  GOOGLE_HEALTH_REFRESH_TOKEN: "fixture-refresh-token",
  DB: {},
};
const origin = "https://example.test";
const migrations = ["0000_daily_activity", "0001_health_metrics", "0002_meal_drafts", "0003_sync_lease",
  "0004_meal_write_error"].map((name) =>
  readFileSync(new URL(`../drizzle/${name}.sql`, import.meta.url), "utf8"));

function sqliteD1(t) {
  const database = new DatabaseSync(":memory:");
  for (const migration of migrations) database.exec(migration);
  t.after(() => database.close());
  return {
    prepare(sql) {
      const statement = database.prepare(sql);
      return { bind: (...args) => ({
        all: () => ({ results: statement.all(...args) }),
        first: () => statement.get(...args) ?? null,
        run: () => statement.run(...args),
      }) };
    },
    async batch(statements) {
      database.exec("BEGIN");
      try {
        const results = statements.map((statement) => {
          const { changes } = statement.run();
          const { page_count } = database.prepare("PRAGMA page_count").get();
          const { page_size } = database.prepare("PRAGMA page_size").get();
          return { meta: { changes, size_after: page_count * page_size } };
        });
        database.exec("COMMIT");
        return results;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function sync(env, caller = "test-owner", requestOrigin = origin) {
  return worker.fetch(new Request(`${origin}/admin/sync`, {
    method: "POST",
    headers: { Origin: requestOrigin, "oai-authenticated-user-id": caller },
  }), env);
}
const activityCall = {
  name: "get_daily_activity",
  arguments: { start_date: "2025-01-01", end_date: "2025-01-02" },
};

test("lists 16 configured tools and blocks unauthenticated and other identities", async () => {
  const disabled = await (await call("tools/list")).json();
  assert.deepEqual(disabled.result.tools, []);
  const enabled = await (await call("tools/list", {}, false, liveEnv)).json();
  const activity = enabled.result.tools.find(({ name }) => name === activityCall.name);
  assert.equal(activity.annotations.readOnlyHint, true);
  const fullEnv = { ...liveEnv, MYFITCOACH_NUTRITION_WRITES: "true" };
  const configured = await (await call("tools/list", {}, false, fullEnv)).json();
  assert.equal(configured.result.tools.length, 16);
  for (const caller of [false, "other-user"]) {
    const denied = await call("tools/call", activityCall, caller, liveEnv);
    assert.equal(denied.status, 403);
    assert.equal(await denied.text(), "");
  }
});

test("rejects invalid ranges before requesting Google access", async () => {
  const invalid = {
    ...activityCall,
    arguments: { start_date: "2025-02-30", end_date: "2025-03-02" },
  };
  const response = await (await call("tools/call", invalid, true, liveEnv)).json();
  assert.equal(response.result.isError, true);
  assert.equal(response.result.structuredContent.code, "INVALID_DATE_RANGE");
});

test("syncs Fitbit into D1 and reads the saved data without reaching Google", async (t) => {
  const env = { ...liveEnv, DB: sqliteD1(t) };
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Kolkata" }).format(new Date());
  const [year, month, day] = today.split("-").map(Number);
  const point = { civilStartTime: { date: { year, month, day } } };
  let syncedSteps = "0";
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.redirect, "manual");
    if (url === "https://oauth2.googleapis.com/token") {
      assert.equal(options.body.get("grant_type"), "refresh_token");
      return Response.json({ access_token: "fixture-access-token" });
    }
    assert.equal(options.headers.Authorization, "Bearer fixture-access-token");
    if (url.includes("/exercise/")) {
      const startedAt = `${today}T09:00:00+05:30`;
      return Response.json({ dataPoints: [{ exercise: {
        interval: { startTime: startedAt, endTime: `${today}T09:40:00+05:30` },
        exerciseType: "BADMINTON",
        activeDuration: "2100s",
        metricsSummary: { caloriesKcal: 220, averageHeartRateBeatsPerMinute: "131",
          heartRateZoneDurations: { vigorousTime: "500s" } },
      } }] });
    }
    if (options.method === "GET") return Response.json({});
    const body = JSON.parse(options.body);
    assert.equal(body.dataSourceFamily, "users/me/dataSourceFamilies/google-wearables");
    if (url.includes("/steps/")) {
      if (body.pageToken === "next") {
        return Response.json({ rollupDataPoints: [{ ...point, steps: { countSum: syncedSteps } }] });
      }
      return Response.json({ nextPageToken: "next" });
    }
    if (url.includes("/distance/")) {
      return Response.json({ rollupDataPoints: [{ ...point, distance: { millimetersSum: "1250000" } }] });
    }
    return Response.json({});
  });

  const request = { ...activityCall, arguments: { start_date: today, end_date: today } };
  const unsynced = await (await call("tools/call", request, true, env)).json();
  assert.equal(unsynced.result.structuredContent.days[0].steps.status, "not_synced");
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal((await sync(env, "other-user")).status, 403);
  assert.equal((await sync(env, "test-owner", "https://other.test")).status, 403);
  const syncResult = await (await sync(env)).json();
  assert.equal(syncResult.status, "synced");
  assert.equal(syncResult.metrics.exercise, "synced");
  assert.equal(syncResult.metrics.sleep, "permission_required");
  const remoteRequests = fetch.mock.callCount();

  const response = await call("tools/call", request, true, env);
  const { result } = await response.json();
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.equal(fetch.mock.callCount(), remoteRequests);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(result.structuredContent.days, [{
    date: today, in_progress: true, synced_at: syncResult.synced_at,
    steps: { value: 0, unit: "steps", status: "recorded" },
    distance: { value: 1.25, unit: "km", status: "recorded" },
    totalCalories: { value: null, unit: "kcal", status: "missing" },
  }]);
  const workouts = await (await call("tools/call", { ...request, name: "get_workouts" }, true, env)).json();
  const workout = workouts.result.structuredContent.metrics.exercise.days[0].records[0];
  assert.equal(workout.activity, "BADMINTON");
  assert.equal(workout.elapsed_seconds, 2400);
  assert.equal(workout.average_heart_rate_bpm, 131);
  assert.equal(workout.heart_rate_zones_seconds.vigorous, 500);
  const availability = await (await call("tools/call", {
    ...request, name: "get_data_availability",
  }, true, env)).json();
  assert.equal(new Set(availability.result.structuredContent.fitbit_air_types).size, 23);
  assert.equal(availability.result.structuredContent.metrics.sleep.status, "permission_required");
  assert.equal(fetch.mock.callCount(), remoteRequests);
  syncedSteps = "528";
  assert.equal((await sync(env)).status, 200);
  const updated = await (await call("tools/call", request, true, env)).json();
  assert.equal(updated.result.structuredContent.days[0].steps.value, 528);
});

test("reports revoked authorization without including Google's error body", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json(
    { error: "invalid_grant", secret: "should-never-be-returned" },
    { status: 400 },
  ));
  const response = await sync({ ...liveEnv, DB: sqliteD1(t) });
  const body = await response.text();
  assert.equal(JSON.parse(body).code, "GOOGLE_REAUTH_REQUIRED");
  assert.doesNotMatch(body, /should-never-be-returned/);
});

test("rejects a redirect without forwarding the OAuth request", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(options.redirect, "manual");
    return new Response(null, { status: 302, headers: { Location: "https://elsewhere.test/" } });
  });
  const response = await sync({ ...liveEnv, DB: sqliteD1(t) });
  assert.deepEqual(await response.json(), {
    code: "GOOGLE_REQUEST_FAILED", stage: "token", upstream_status: 302,
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test("splits a 31-day range at Google's 14-day limit and retries a throttled request", async (t) => {
  const stepRanges = [];
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.includes("oauth2.googleapis.com")) {
      return Response.json({ access_token: "fixture-access-token" });
    }
    if (url.includes("/steps/")) {
      attempts += 1;
      if (attempts === 1) return new Response(null, { status: 429, headers: { "Retry-After": "0" } });
      const { range } = JSON.parse(options.body);
      const day = ({ year, month, day: dayOfMonth }) => Date.UTC(year, month - 1, dayOfMonth);
      stepRanges.push((day(range.end.date) - day(range.start.date)) / 86_400_000);
    }
    return Response.json({});
  });

  const result = await (await sync({ ...liveEnv, DB: sqliteD1(t) })).json();
  assert.equal(attempts, 4);
  assert.deepEqual(stepRanges, [14, 14, 3]);
  assert.equal(result.days, 31);
});

function sampleMeal() {
  return {
    food_and_portion: "Dal and rice <one plate>",
    consumed_at: `${localDate(new Date(Date.now() - 86_400_000))}T12:15:00+05:30`,
    meal_type: "LUNCH", estimated: true, calories_kcal: 460, protein_g: 18,
    carbohydrate_g: 70, fat_g: 10,
  };
}

async function callTool(name, args, env) {
  const response = await call("tools/call", { name, arguments: args }, true, env);
  return (await response.json()).result.structuredContent;
}

test("rejects invalid meal input and distinguishes revoked access, missing scope, and catalog failure", async (t) => {
  const env = { ...liveEnv, DB: sqliteD1(t), MYFITCOACH_NUTRITION_WRITES: "true" };
  const meal = sampleMeal();
  let mode = "revoked";
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("oauth2.googleapis.com")) {
      if (mode === "revoked") return Response.json({ error: "invalid_grant" }, { status: 400 });
      const prefix = "https://www.googleapis.com/auth/googlehealth.";
      return Response.json({ access_token: "fixture-access", scope: mode === "read-only"
        ? `${prefix}nutrition.readonly` : `${prefix}nutrition.readonly ${prefix}nutrition.writeonly` });
    }
    assert.match(url, /food-measurement-unit/);
    return new Response(null, { status: 403 });
  });
  for (const changes of [{ calories_kcal: -1 }, { meal_type: "invalid" }, { consumed_at: "2020-01-01T12:00:00Z" }]) {
    assert.equal((await callTool("prepare_meal_log", { ...meal, ...changes }, env)).code, "INVALID_MEAL");
  }
  const { draft_id } = await callTool("prepare_meal_log", meal, env);
  for (const [failure, code] of [["revoked", "GOOGLE_REAUTH_REQUIRED"], ["read-only", "NUTRITION_WRITE_SCOPE_REQUIRED"],
    ["catalog-denied", "MEAL_SERVING_LOOKUP_FAILED"]]) {
    mode = failure;
    assert.equal((await callTool("confirm_meal_log", { draft_id, confirmed: true }, env)).code, code);
    assert.equal((await callTool("prepare_meal_log", meal, env)).status, "draft");
  }
  assert.equal(fetch.mock.callCount(), 4);
});

test("concurrent meal confirmations produce one Google write", async (t) => {
  const env = { ...liveEnv, DB: sqliteD1(t), MYFITCOACH_NUTRITION_WRITES: "true" };
  const { draft_id } = await callTool("prepare_meal_log", sampleMeal(), env);
  const { promise: writing, resolve: started } = Promise.withResolvers();
  const { promise: response, resolve: finish } = Promise.withResolvers();
  let writes = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.includes("oauth2.googleapis.com")) return Response.json({ access_token: "fixture-access",
      scope: "https://www.googleapis.com/auth/googlehealth.nutrition.writeonly" });
    assert.equal(options.method, "POST");
    writes += 1;
    started();
    return response;
  });
  const confirm = (retry_rejected = false) => callTool("confirm_meal_log", { draft_id, confirmed: true, retry_rejected }, env);
  const first = confirm();
  await writing;
  assert.equal((await confirm(true)).code, "MEAL_WRITE_IN_PROGRESS");
  finish(Response.json({ done: true, response: { name: "users/me/dataTypes/nutrition-log/dataPoints/601" } }));
  assert.equal((await first).google_health_record_id, "601");
  assert.equal((await confirm()).google_health_record_id, "601");
  assert.equal(writes, 1);
});

test("serving lookup handles pagination, prefers serving to portion, and handles an empty catalog", async () => {
  const resource = (id) => `users/me/dataTypes/food-measurement-unit/dataPoints/${id}`;
  const point = (id, displayName) => ({ name: resource(id), foodMeasurementUnit: { displayName } });
  const lookup = (result) => findServingUnit("fixture", (url) => result(new URL(url).searchParams.get("pageToken")));
  assert.equal(await lookup((page) => page === "next" ? { dataPoints: [point(2, " Serving ")] }
    : { dataPoints: [point(1, "Portion")], nextPageToken: "next" }), resource(2));
  assert.equal(await lookup(() => ({ dataPoints: [point(1, "Portion")] })), resource(1));
  assert.equal(await lookup(() => ({ dataPoints: [point(3, "Milliliter")] })), null);
});

test("prepares and confirms a photo-estimated meal through MCP with a single Google write", async (t) => {
  const env = { ...liveEnv, DB: sqliteD1(t), MYFITCOACH_NUTRITION_WRITES: "true" };
  const params = { name: "prepare_meal_log", arguments: sampleMeal() };
  const servingUnit = "users/me/dataTypes/food-measurement-unit/dataPoints/304";
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "https://oauth2.googleapis.com/token") {
      const prefix = "https://www.googleapis.com/auth/googlehealth.";
      return Response.json({ access_token: "fixture-access",
        scope: `${prefix}nutrition.readonly ${prefix}nutrition.writeonly` });
    }
    if (url.includes("/food-measurement-unit/")) {
      return Response.json({ dataPoints: [{ name: servingUnit, foodMeasurementUnit: { displayName: "Serving" } }] });
    }
    assert.equal(url, "https://health.googleapis.com/v4/users/me/dataTypes/nutrition-log/dataPoints");
    assert.equal(options.headers.Authorization, "Bearer fixture-access");
    const { nutritionLog } = JSON.parse(options.body);
    assert.equal(nutritionLog.foodDisplayName, "Estimated: Dal and rice <one plate>");
    assert.equal(nutritionLog.interval.startUtcOffset, "19800s");
    assert.deepEqual(nutritionLog.energy, { kcal: 460 });
    assert.deepEqual(nutritionLog.energyFromFat, { kcal: 90 });
    assert.deepEqual(nutritionLog.serving, { amount: 1, foodMeasurementUnit: servingUnit });
    return Response.json({ done: true, response: { name: "users/test/dataTypes/nutrition-log/dataPoints/321" } });
  });
  const prepared = await (await call("tools/call", params, true, env)).json();
  const repeated = await (await call("tools/call", params, true, env)).json();
  const draft = prepared.result.structuredContent;
  assert.equal(draft.draft_id, repeated.result.structuredContent.draft_id);
  assert.equal(draft.status, "draft");
  assert.equal(draft.meal.food_and_portion, params.arguments.food_and_portion);
  assert.equal(Object.hasOwn(draft, "review_url"), false);
  assert.equal(fetch.mock.callCount(), 0);
  const tools = await (await call("tools/list", {}, false, env)).json();
  const tool = tools.result.tools.find(({ name }) => name === "confirm_meal_log");
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.equal(tool.annotations.openWorldHint, true);
  const confirm = (confirmed = true, caller = true) => call("tools/call", {
    name: "confirm_meal_log", arguments: { draft_id: draft.draft_id, confirmed },
  }, caller, env);
  assert.equal((await confirm(true, "other-user")).status, 403);
  const unconfirmed = await (await confirm(false)).json();
  assert.equal(unconfirmed.result.structuredContent.code, "MEAL_CONFIRMATION_REQUIRED");
  const oldReview = await worker.fetch(new Request(`${origin}/admin/meals/${draft.draft_id}`, {
    method: "POST", headers: { Origin: origin, "oai-authenticated-user-id": "test-owner" },
  }), env);
  assert.equal(oldReview.status, 404);
  assert.equal(fetch.mock.callCount(), 0);
  const saved = await (await confirm()).json();
  assert.deepEqual(saved.result.structuredContent, {
    status: "saved", draft_id: draft.draft_id, google_health_record_id: "321",
  });
  const again = await (await confirm()).json();
  assert.deepEqual(again.result.structuredContent, saved.result.structuredContent);
  assert.equal(fetch.mock.callCount(), 3);
});

test("locks an uncertain meal write and avoids retrying it", async (t) => {
  const env = { ...liveEnv, DB: sqliteD1(t), MYFITCOACH_NUTRITION_WRITES: "true" };
  const prepared = await (await call("tools/call", {
    name: "prepare_meal_log", arguments: sampleMeal(),
  }, true, env)).json();
  const params = { name: "confirm_meal_log",
    arguments: { draft_id: prepared.result.structuredContent.draft_id, confirmed: true } };
  const fetch = t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("oauth2.googleapis.com")) {
      return Response.json({ access_token: "fixture-access",
        scope: "https://www.googleapis.com/auth/googlehealth.nutrition.writeonly" });
    }
    return new Response(null, { status: 503 });
  });
  for (let count = 0; count < 2; count++) {
    const result = await (await call("tools/call", params, true, env)).json();
    assert.equal(result.result.structuredContent.code, "MEAL_STATUS_UNCERTAIN");
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test("keeps sanitized Google validation details and checks for duplicates before an explicit retry", async (t) => {
  const env = { ...liveEnv, DB: sqliteD1(t), MYFITCOACH_NUTRITION_WRITES: "true" };
  const meal = sampleMeal();
  const prepared = await (await call("tools/call", {
    name: "prepare_meal_log", arguments: meal,
  }, true, env)).json();
  const draftId = prepared.result.structuredContent.draft_id;
  const storedName = "users/test/dataTypes/nutrition-log/dataPoints/321";
  let duplicate = false;
  let writes = 0;
  let checks = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url.includes("oauth2.googleapis.com")) {
      const prefix = "https://www.googleapis.com/auth/googlehealth.";
      return Response.json({ access_token: "fixture-access",
        scope: `${prefix}nutrition.readonly ${prefix}nutrition.writeonly` });
    }
    if (url.includes("/food-measurement-unit/")) return Response.json({ dataPoints: [] });
    if (options.method !== "POST") {
      checks += 1;
      const filter = new URL(url).searchParams.get("filter");
      assert.match(filter, /T12:14:00.*T12:16:00/);
      return Response.json({ dataPoints: duplicate ? [{
        name: storedName,
        nutritionLog: { foodDisplayName: `Estimated: ${meal.food_and_portion}`,
          mealType: meal.meal_type, energy: { kcal: meal.calories_kcal },
          interval: { startTime: meal.consumed_at } },
      }] : [] });
    }
    writes += 1;
    return Response.json({ error: {
      status: "INVALID_ARGUMENT", message: "Invalid field for person@example.com with Bearer private-token",
      details: [{ reason: "BAD_FIELD", fieldViolations: [{ field: "nutrition_log.energy_from_fat" }] }],
    } }, { status: 400 });
  });
  const confirm = (retry_rejected = false) => call("tools/call", {
    name: "confirm_meal_log", arguments: { draft_id: draftId, confirmed: true, retry_rejected },
  }, true, env);
  const failed = await (await confirm()).json();
  assert.equal(failed.result.structuredContent.details.http_status, 400);
  assert.deepEqual(failed.result.structuredContent.details.fields, ["nutrition_log.energy_from_fat"]);
  assert.doesNotMatch(JSON.stringify(failed), /private-token|person@example\.com/);
  assert.deepEqual((await (await confirm()).json()).result.structuredContent, failed.result.structuredContent);
  assert.equal(writes, 1);
  assert.equal(checks, 0);
  assert.equal((await (await confirm(true)).json()).result.structuredContent.code, "MEAL_WRITE_FAILED");
  assert.equal(writes, 2);
  assert.equal(checks, 1);
  duplicate = true;
  const recovered = await (await confirm(true)).json();
  assert.equal(recovered.result.structuredContent.google_health_record_id, "321");
  assert.equal(writes, 2);
  assert.equal(checks, 2);
});

test("prunes days older than 90 Kolkata calendar dates for the Site owner", async (t) => {
  assert.equal(retentionStart(new Date("2026-11-27T18:29:59Z")), "2026-08-30");
  assert.equal(retentionStart(new Date("2026-11-27T18:30:00Z")), "2026-08-31");
  const env = { ...liveEnv, DB: sqliteD1(t) };
  const cutoff = retentionStart();
  const expired = new Date(Date.parse(cutoff) - 86_400_000).toISOString().slice(0, 10);
  for (const [owner, day] of [["test-owner", expired], ["test-owner", cutoff], ["other-user", expired]]) {
    env.DB.prepare("INSERT INTO daily_activity (owner_id, day, synced_at) VALUES (?, ?, ?)").bind(owner, day, day).run();
    env.DB.prepare(`INSERT INTO daily_health_metrics (owner_id, metric, day, state, payload, synced_at)
      VALUES (?, 'exercise', ?, 'synced', '[]', ?)`).bind(owner, day, day).run();
    env.DB.prepare(`INSERT INTO meal_drafts (owner_id, id, fingerprint, payload, created_at)
      VALUES (?, ?, ?, ?, ?)`).bind(owner, day, day, JSON.stringify({ consumed_at: `${day}T10:00:00Z` }), day).run();
  }

  const oldDate = { start_date: expired, end_date: expired };
  const read = await (await call("tools/call", { ...activityCall, arguments: oldDate }, true, env)).json();
  assert.equal(read.result.structuredContent.days[0].steps.status, "outside_retention");

  const cleanup = (headers) => worker.fetch(new Request(`${origin}/admin/retention`, {
    method: "POST", headers,
  }), env);
  assert.equal((await cleanup({})).status, 403);
  assert.equal((await cleanup({ "x-myfitcoach-maintenance": "retention", Origin: "https://other.test" })).status, 403);
  const response = await cleanup({ "x-myfitcoach-maintenance": "retention" });
  const { retained_from, deleted, database_bytes } = await response.json();
  assert.equal(retained_from, cutoff);
  assert.deepEqual(deleted, { activity_days: 1, metric_days: 1, meal_drafts: 1 });
  assert.ok(database_bytes > 0);
  for (const table of ["daily_activity", "daily_health_metrics", "meal_drafts"]) {
    const count = env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).bind().first();
    assert.equal(count.n, 2);
  }
  const rerun = await cleanup({ "x-myfitcoach-maintenance": "retention" });
  assert.deepEqual((await rerun.json()).deleted, { activity_days: 0, metric_days: 0, meal_drafts: 0 });
});

test("falls back to the supported oxygen sample list without duplicating timestamps", async () => {
  const dates = { end: Date.parse("2026-11-28"), today: "2026-11-28" };
  const grant = { token: "fixture-access", scopes: new Set(["health_metrics_and_measurements.readonly"]) };
  const oxygenSaturation = { percentage: 97, sampleTime: { physicalTime: "2026-11-28T01:00:00Z" } };
  const queries = [];
  const result = await collectMetric("oxygen-saturation", metricSpecs["oxygen-saturation"], grant, dates, async (url) => {
    queries.push(url);
    if (url.includes(":reconcile")) throw Object.assign(new Error(), { status: 500 });
    return { dataPoints: [{ oxygenSaturation }, { oxygenSaturation }] };
  });
  assert.equal(result.state, "synced");
  assert.equal(result.rows[0].payload.length, 1);
  assert.doesNotMatch(queries[1], /:reconcile/);
});

test("sync and availability cover each Fitbit Air type and distinguish missing from upstream failure", async (t) => {
  const expected = `active-minutes active-zone-minutes daily-heart-rate-variability daily-oxygen-saturation
    daily-respiratory-rate daily-resting-heart-rate daily-sleep-temperature-derivations daily-vo2-max distance
    exercise floors heart-rate heart-rate-variability irregular-rhythm-notification oxygen-saturation
    respiratory-rate-sleep-summary run-vo2-max sedentary-period sleep steps swim-lengths-data total-calories vo2-max`
    .split(/\s+/).sort();
  const today = localDate(new Date());
  const env = { ...liveEnv, DB: sqliteD1(t) };
  const attempted = new Set();
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("oauth2.googleapis.com")) {
      const scopes = [...new Set(Object.values(metricSpecs).map(({ scope }) => scope))];
      return Response.json({ access_token: "fixture-access", scope: scopes
        .map((scope) => `https://www.googleapis.com/auth/googlehealth.${scope}`).join(" ") });
    }
    const type = new URL(url).pathname.split("/")[5] ?? "paired-devices";
    attempted.add(type);
    if (type === "oxygen-saturation") return new Response(null, { status: 501 });
    if (type === "irregular-rhythm-notification") return new Response(null, { status: 403 });
    return Response.json({});
  });
  const result = await (await sync(env)).json();
  assert.equal(result.status, "synced");
  assert.equal(result.metric_errors["oxygen-saturation"], 501);
  assert.equal(result.metric_errors["irregular-rhythm-notification"], 403);
  const { fitbit_air_types, metrics } = await callTool("get_data_availability", { start_date: today, end_date: today }, env);
  assert.deepEqual([...fitbit_air_types].sort(), expected);
  assert.ok(expected.every((type) => attempted.has(type) && Object.hasOwn(metrics, type)));
  assert.equal(metrics["oxygen-saturation"].status, "sync_failed");
  assert.equal(metrics["irregular-rhythm-notification"].status, "permission_required");
  assert.equal(metrics.steps.status, "missing");
  assert.equal(metrics.steps.latest_record_date, null);
});

test("compact interval measurements preserve zero and report units without substituting for absent samples", () => {
  assert.deepEqual(compactMetric("oxygen-saturation", [{ percentage: null }, { percentage: "96" }, { percentage: 98 }]),
    [{ samples: 2, minimum: 96, maximum: 98, mean: 97, unit: "%" }]);
  assert.deepEqual(compactMetric("heart-rate-variability", [{ rootMeanSquareOfSuccessiveDifferencesMilliseconds: 0 }]),
    [{ samples: 1, minimum: 0, maximum: 0, mean: 0, unit: "ms" }]);
  assert.deepEqual(compactMetric("oxygen-saturation", [{ percentage: null }]), []);
});

test("a failed metric refresh preserves the last successful reading and its original timestamp", async (t) => {
  const today = localDate(new Date());
  const previousSync = new Date(Date.now() - 3_600_000).toISOString();
  const env = { ...liveEnv, DB: sqliteD1(t) };
  env.DB.prepare(`INSERT INTO daily_health_metrics (owner_id, metric, day, state, payload, synced_at)
    VALUES ('test-owner', 'daily-resting-heart-rate', ?, 'synced', '[{"beatsPerMinute":62}]', ?)`)
    .bind(today, previousSync).run();
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("oauth2.googleapis.com")) return Response.json({ access_token: "fixture-access",
      scope: "https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly" });
    if (url.includes("/daily-resting-heart-rate/")) return new Response(null, { status: 501 });
    return Response.json({});
  });
  const refreshed = await (await sync(env)).json();
  assert.equal(refreshed.metrics["daily-resting-heart-rate"], "sync_failed");
  const { metrics } = await callTool("get_resting_heart_rate", { start_date: today, end_date: today }, env);
  assert.deepEqual(metrics["daily-resting-heart-rate"].days, [{ date: today, synced_at: previousSync,
    status: "recorded", records: [{ beatsPerMinute: 62 }] }]);
});

test("shares a three-day sync between the owner tool and private service with a concurrency lease", async (t) => {
  const env = { ...liveEnv, DB: sqliteD1(t) };
  const params = { name: "sync_fitness_data", arguments: {} };
  const auto = (headers = {}) => worker.fetch(new Request(`${origin}/admin/auto-sync`, {
    method: "POST", headers,
  }), env);
  let releaseToken;
  const pendingToken = new Promise((resolve) => { releaseToken = resolve; });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    requests += 1;
    if (url.includes("oauth2.googleapis.com")) {
      await pendingToken;
      return Response.json({ access_token: "fixture-access-token" });
    }
    return Response.json({});
  });
  assert.equal((await auto()).status, 403);
  assert.equal((await call("tools/call", params, "other-user", env)).status, 403);
  const syncRequest = auto({ "x-myfitcoach-maintenance": "sync" });
  await new Promise((resolve) => setImmediate(resolve));
  const competing = await (await call("tools/call", params, true, env)).json();
  assert.deepEqual(competing.result.structuredContent, { status: "in_progress" });
  assert.equal(requests, 1);
  releaseToken();
  assert.equal((await (await syncRequest).json()).days, 3);
  const manual = await (await call("tools/call", params, true, env)).json();
  assert.equal(manual.result.structuredContent.days, 3);
});
