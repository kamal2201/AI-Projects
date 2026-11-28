const protocolVersion = "2026-07-28";

const mockTool = {
  name: "get_mock_fitness_snapshot",
  description: "Return a synthetic fitness snapshot for the MyFitCoach connection test.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const snapshot = {
  synthetic: true,
  verificationCode: "MYFITCOACH-MOCK-742",
  date: "2026-01-15",
  timezone: "Asia/Kolkata",
  steps: { value: 7420, unit: "steps" },
};

function rpcResponse(id, payload) {
  return Response.json({ jsonrpc: "2.0", id, ...payload }, {
    headers: { "Cache-Control": "no-store" },
  });
}

function rpcError(id, code, message) {
  return rpcResponse(id, { error: { code, message } });
}

export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/" && request.method === "GET") {
      return new Response("MyFitCoach is running a synthetic connection test.", {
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
        return rpcResponse(id, { result: { tools: [mockTool] } });
      case "tools/call":
        // The owner-private Sites gateway authenticates the caller and supplies this header.
        if (!request.headers.get("oai-authenticated-user-id")) {
          return new Response(null, { status: 403 });
        }
        if (params?.name !== mockTool.name) {
          return rpcError(id, -32602, "Unknown tool");
        }
        return rpcResponse(id, {
          result: {
            content: [{ type: "text", text: JSON.stringify(snapshot) }],
            structuredContent: snapshot,
          },
        });
      default:
        return rpcError(id, -32601, "Method not found");
    }
  },
};
