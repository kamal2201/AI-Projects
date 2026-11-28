import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import worker from "./index.js";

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

test("advertises the mock tool for Sites discovery", async () => {
  const discovery = await (await call("server/discover")).json();
  assert.deepEqual(discovery.result.supportedVersions, ["2026-07-28"]);
  const tools = await (await call("tools/list")).json();
  assert.equal(tools.result.tools[0].name, "get_mock_fitness_snapshot");
  assert.equal(tools.result.tools[0].annotations.readOnlyHint, true);
});

test("returns the synthetic snapshot with a gateway identity", async () => {
  const response = await call("tools/call", { name: "get_mock_fitness_snapshot" }, true);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const { result } = await response.json();
  assert.equal(result.structuredContent.synthetic, true);
  assert.equal(result.structuredContent.steps.value, 7420);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
});

test("blocks tool calls without a gateway identity", async () => {
  const response = await call("tools/call", { name: "get_mock_fitness_snapshot" });
  assert.equal(response.status, 403);
  assert.equal(await response.text(), "");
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
const migration = readFileSync(new URL("../drizzle/0000_daily_activity.sql", import.meta.url), "utf8");

function sqliteD1(t) {
  const database = new DatabaseSync(":memory:");
  database.exec(migration);
  t.after(() => database.close());
  return {
    prepare(sql) {
      const statement = database.prepare(sql);
      return { bind: (...args) => ({
        all: () => ({ results: statement.all(...args) }),
        run: () => statement.run(...args),
      }) };
    },
    async batch(statements) {
      database.exec("BEGIN");
      try {
        for (const statement of statements) statement.run();
        database.exec("COMMIT");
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

test("keeps live activity hidden by default and blocks other identities when enabled", async () => {
  const disabled = await (await call("tools/list")).json();
  assert.deepEqual(disabled.result.tools.map(({ name }) => name), ["get_mock_fitness_snapshot"]);
  const enabled = await (await call("tools/list", {}, false, liveEnv)).json();
  assert.ok(enabled.result.tools.some(({ name }) => name === activityCall.name));
  const denied = await call("tools/call", activityCall, "other-user", liveEnv);
  assert.equal(denied.status, 403);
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
  assert.equal(fetch.mock.callCount(), 13);

  const response = await call("tools/call", request, true, env);
  const { result } = await response.json();
  assert.equal(fetch.mock.callCount(), 13);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(result.structuredContent.days, [{
    date: today, in_progress: true, synced_at: syncResult.synced_at,
    steps: { value: 0, unit: "steps", status: "recorded" },
    distance: { value: 1.25, unit: "km", status: "recorded" },
    totalCalories: { value: null, unit: "kcal", status: "missing" },
  }]);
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
  const response = await sync(liveEnv);
  const body = await response.text();
  assert.equal(JSON.parse(body).code, "GOOGLE_REAUTH_REQUIRED");
  assert.doesNotMatch(body, /should-never-be-returned/);
});

test("rejects a redirect without forwarding the OAuth request", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(options.redirect, "manual");
    return new Response(null, { status: 302, headers: { Location: "https://elsewhere.test/" } });
  });
  const response = await sync(liveEnv);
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
