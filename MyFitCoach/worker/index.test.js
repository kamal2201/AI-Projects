import assert from "node:assert/strict";
import test from "node:test";
import worker from "./index.js";

function call(method, params, authenticated = false) {
  const headers = { "Content-Type": "application/json" };
  if (authenticated) {
    headers["oai-authenticated-user-id"] = "test-owner";
  }
  return worker.fetch(new Request("https://example.test/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }));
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
