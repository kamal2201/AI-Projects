const protocolVersion = "2026-07-28";
const timeZone = "Asia/Kolkata";
const dayMs = 86_400_000;
const wearables = "users/me/dataSourceFamilies/google-wearables";

const activityMetrics = [
  { type: "steps", key: "steps", field: "countSum", unit: "steps", divisor: 1 },
  { type: "distance", key: "distance", field: "millimetersSum", unit: "km", divisor: 1_000_000 },
  { type: "total-calories", key: "totalCalories", field: "kcalSum", unit: "kcal", divisor: 1 },
];

const readOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const activityTool = {
  name: "get_daily_activity",
  description: "Read Google Health wearable steps, distance, and calories for up to 31 calendar days in Asia/Kolkata.",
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

const mockTool = {
  name: "get_mock_fitness_snapshot",
  description: "Return a synthetic fitness snapshot for the MyFitCoach connection test.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: readOnly,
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

function toolResult(id, data) {
  return rpcResponse(id, {
    result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data },
  });
}

function toolError(id, code, message) {
  const data = { code, message };
  return rpcResponse(id, {
    result: {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(data) }],
      structuredContent: data,
    },
  });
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
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone }).format(now);
  const end = parseDay(args.end_date === undefined ? today : args.end_date);
  const start = args.start_date === undefined ? end - 6 * dayMs : parseDay(args.start_date);
  const days = (end - start) / dayMs + 1;
  if (!(days >= 1 && days <= 31 && end <= parseDay(today))) return null;
  return { start, end, days, today };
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

async function googleJson(url, options, stage) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(url, {
      ...options, redirect: "error", signal: AbortSignal.timeout(6000),
    });
    if (response.ok) return response.json();
    const retryAfter = response.headers.get("Retry-After");
    const delay = retryAfter === null ? 300 : Number(retryAfter) * 1000;
    if (attempt === 0 && [429, 502, 503, 504].includes(response.status) && delay >= 0 && delay <= 1000) {
      await response.body?.cancel();
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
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
  return data.access_token;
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
        "rollup",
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
  return env?.MYFITCOACH_LIVE_GOOGLE_HEALTH === "true" &&
    env.MYFITCOACH_OWNER_USER_ID && env.GOOGLE_HEALTH_CLIENT_ID &&
    env.GOOGLE_HEALTH_CLIENT_SECRET && env.GOOGLE_HEALTH_REFRESH_TOKEN;
}

async function dailyActivity(id, args, env) {
  const now = new Date();
  const dates = activityRange(args, now);
  if (!dates) {
    return toolError(id, "INVALID_DATE_RANGE", "Use valid dates through today and request at most 31 days.");
  }
  try {
    const token = await accessToken(env);
    const values = await Promise.all(activityMetrics.map((metric) => dailyMetric(token, metric, dates)));
    const days = Array.from({ length: dates.days }, (_, index) => {
      const date = isoDay(dates.start + index * dayMs);
      const measurements = Object.fromEntries(activityMetrics.map(({ key, unit }, i) => {
        const value = values[i].get(date) ?? null;
        return [key, { value, unit, status: value === null ? "missing" : "recorded" }];
      }));
      return { date, in_progress: date === dates.today, ...measurements };
    });
    return toolResult(id, { time_zone: timeZone, source: "Google Health v4 wearable rollups",
      retrieved_at: new Date().toISOString(), days });
  } catch (error) {
    if (error instanceof GoogleHealthError &&
        (error.status === 401 || (error.stage === "token" && error.status === 400))) {
      return toolError(id, "GOOGLE_REAUTH_REQUIRED", "Reconnect the Google Health account.");
    }
    if (error instanceof GoogleHealthError && error.status === 403) {
      return toolError(id, "GOOGLE_HEALTH_ACCESS_DENIED", "Google Health denied access. Check the API and the granted read scope.");
    }
    if (error instanceof GoogleHealthError && error.status === 429) {
      return toolError(id, "GOOGLE_RATE_LIMITED", "Google Health is rate-limiting requests. Try again later.");
    }
    return toolError(id, "GOOGLE_HEALTH_UNAVAILABLE", "Google Health did not return a usable response.");
  }
}

export default {
  async fetch(request, env) {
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
        return rpcResponse(id, { result: { tools: liveConfigured(env) ? [mockTool, activityTool] : [mockTool] } });
      case "tools/call":
        // The owner-private Sites gateway authenticates the caller and supplies this header.
        const caller = request.headers.get("oai-authenticated-user-id");
        if (!caller) {
          return new Response(null, { status: 403 });
        }
        if (params?.name === mockTool.name) return toolResult(id, snapshot);
        if (params?.name === activityTool.name && liveConfigured(env)) {
          if (caller !== env.MYFITCOACH_OWNER_USER_ID) return new Response(null, { status: 403 });
          return dailyActivity(id, params.arguments === undefined ? {} : params.arguments, env);
        }
        return rpcError(id, -32602, "Unknown tool");
      default:
        return rpcError(id, -32601, "Method not found");
    }
  },
};
