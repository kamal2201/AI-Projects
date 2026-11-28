import assert from "node:assert/strict";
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
};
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

test("refreshes once, follows pagination, and preserves missing readings and zero", async (t) => {
  const firstDay = { year: 2025, month: 1, day: 1 };
  const secondDay = { ...firstDay, day: 2 };
  const firstPoint = { civilStartTime: { date: firstDay } };
  const secondPoint = { civilStartTime: { date: secondDay } };
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "https://oauth2.googleapis.com/token") {
      assert.equal(options.body.get("grant_type"), "refresh_token");
      return Response.json({ access_token: "fixture-access-token" });
    }
    assert.equal(options.headers.Authorization, "Bearer fixture-access-token");
    const body = JSON.parse(options.body);
    assert.equal(body.dataSourceFamily, "users/me/dataSourceFamilies/google-wearables");
    assert.deepEqual(body.range.start.date, firstDay);
    assert.deepEqual(body.range.end.date, { ...firstDay, day: 3 });
    if (url.includes("/steps/")) {
      if (body.pageToken === "next") {
        return Response.json({ rollupDataPoints: [{ ...secondPoint, steps: { countSum: "528" } }] });
      }
      return Response.json({
        rollupDataPoints: [{ ...firstPoint, steps: { countSum: "0" } }],
        nextPageToken: "next",
      });
    }
    if (url.includes("/distance/")) {
      return Response.json({ rollupDataPoints: [{ ...firstPoint, distance: { millimetersSum: "1250000" } }] });
    }
    return Response.json({ rollupDataPoints: [{ ...firstPoint, totalCalories: { kcalSum: 412.5 } }] });
  });

  const response = await call("tools/call", activityCall, true, liveEnv);
  const { result } = await response.json();
  assert.equal(fetch.mock.callCount(), 5);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(result.structuredContent.days, [
    {
      date: "2025-01-01", in_progress: false,
      steps: { value: 0, unit: "steps", status: "recorded" },
      distance: { value: 1.25, unit: "km", status: "recorded" },
      totalCalories: { value: 412.5, unit: "kcal", status: "recorded" },
    },
    {
      date: "2025-01-02", in_progress: false,
      steps: { value: 528, unit: "steps", status: "recorded" },
      distance: { value: null, unit: "km", status: "missing" },
      totalCalories: { value: null, unit: "kcal", status: "missing" },
    },
  ]);
});

test("reports revoked authorization without including Google's error body", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json(
    { error: "invalid_grant", secret: "should-never-be-returned" },
    { status: 400 },
  ));
  const response = await call("tools/call", activityCall, true, liveEnv);
  const body = await response.text();
  assert.equal(JSON.parse(body).result.structuredContent.code, "GOOGLE_REAUTH_REQUIRED");
  assert.doesNotMatch(body, /should-never-be-returned/);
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
      stepRanges.push([range.start.date.day, range.end.date.day]);
    }
    return Response.json({});
  });

  const request = {
    ...activityCall, arguments: { start_date: "2025-01-01", end_date: "2025-01-31" },
  };
  const { result } = await (await call("tools/call", request, true, liveEnv)).json();
  assert.equal(attempts, 4);
  assert.deepEqual(stepRanges, [[1, 15], [15, 29], [29, 1]]);
  assert.equal(result.structuredContent.days.length, 31);
  assert.equal(result.structuredContent.days.at(-1).date, "2025-01-31");
});
