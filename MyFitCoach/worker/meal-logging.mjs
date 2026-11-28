import { localDate, retentionStart } from "./retention.mjs";

const mealTypes = ["BREAKFAST", "LUNCH", "DINNER", "SNACK", "ANYTIME"];
const nutrientFields = { calories_kcal: 5_000, protein_g: 500, carbohydrate_g: 1_000, fat_g: 600 };

export const mealTool = {
  name: "prepare_meal_log",
  description: "Prepare a meal draft from user-provided details or photo estimates. Show the food, portions, meal time, calories, and macros in chat. Ask the user to confirm this exact draft in a later message before calling confirm_meal_log. Preparing a draft does not write to Google Health.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: {
    type: "object",
    properties: {
      food_and_portion: { type: "string", maxLength: 160 },
      consumed_at: { type: "string", description: "Meal time with an explicit UTC offset" },
      meal_type: { enum: mealTypes },
      estimated: { type: "boolean" },
      ...Object.fromEntries(Object.entries(nutrientFields).map(([key, maximum]) => [key, {
        type: "number", minimum: 0, maximum,
      }])),
    },
    required: ["food_and_portion", "consumed_at", "meal_type", "estimated", ...Object.keys(nutrientFields)],
    additionalProperties: false,
  },
};

export const confirmMealTool = {
  name: "confirm_meal_log",
  description: "Save the exact meal draft to Google Health after the owner explicitly confirms it. Use the draft ID from prepare_meal_log. Set retry_rejected only if the user explicitly requests another attempt on a rejected draft. Prepare and confirm a revised draft when the values change.",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    type: "object",
    properties: {
      draft_id: { type: "string", format: "uuid" },
      confirmed: { type: "boolean", const: true, description: "Set true only after the user approves this draft in chat." },
      retry_rejected: { type: "boolean", description: "Allow a retry after a confirmed rejection and a live duplicate check." },
    },
    required: ["draft_id", "confirmed"],
    additionalProperties: false,
  },
};

function normalize(input) {
  if (!input || typeof input.food_and_portion !== "string" || typeof input.estimated !== "boolean" ||
      !mealTypes.includes(input.meal_type) || typeof input.consumed_at !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})$/.test(input.consumed_at)) return null;
  const food = input.food_and_portion.trim().replace(/\s+/g, " ");
  const time = Date.parse(input.consumed_at);
  const servingOffset = input.consumed_at.match(/(Z|[+-]\d{2}:\d{2})$/)[0];
  const offset = servingOffset === "Z" ? 0 : (servingOffset.startsWith("-") ? -1 : 1) *
    (Number(servingOffset.slice(1, 3)) * 3600 + Number(servingOffset.slice(4)) * 60);
  if (!food || food.length > 160 || !Number.isFinite(time) || time > Date.now() + 300_000) return null;
  if (localDate(new Date(time)) < retentionStart()) return null;
  if (Object.entries(nutrientFields).some(([key, max]) =>
    typeof input[key] !== "number" || !Number.isFinite(input[key]) || input[key] < 0 || input[key] > max)) return null;
  return {
    food_and_portion: food,
    consumed_at: new Date(time).toISOString(),
    utc_offset_seconds: offset,
    meal_type: input.meal_type,
    estimated: input.estimated,
    ...Object.fromEntries(Object.keys(nutrientFields).map((key) => [key, input[key]])),
  };
}

export async function prepareMeal(db, owner, input) {
  const meal = normalize(input);
  if (!meal) return null;
  const payload = JSON.stringify(meal);
  const fingerprint = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload)))]
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const id = crypto.randomUUID();
  await db.prepare(`
    INSERT INTO meal_drafts (owner_id, id, fingerprint, payload, created_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (owner_id, fingerprint) DO NOTHING
  `).bind(owner, id, fingerprint, payload, new Date().toISOString()).run();
  const draft = await db.prepare(`
    SELECT id, state FROM meal_drafts WHERE owner_id = ? AND fingerprint = ?
  `).bind(owner, fingerprint).first();
  return { status: draft.state, draft_id: draft.id, meal };
}

export async function readMeal(db, owner, id) {
  const draft = await db.prepare(`
    SELECT state, payload, google_record_name, google_write_error FROM meal_drafts WHERE owner_id = ? AND id = ?
  `).bind(owner, id).first();
  return draft && {
    state: draft.state,
    meal: JSON.parse(draft.payload),
    record: draft.google_record_name,
    error: draft.google_write_error ? JSON.parse(draft.google_write_error) : null,
  };
}

export async function claimMeal(db, owner, id, previousState) {
  const draft = await db.prepare(`
    UPDATE meal_drafts SET state = 'writing' WHERE owner_id = ? AND id = ? AND state = ?
    RETURNING payload
  `).bind(owner, id, previousState).first();
  return draft && JSON.parse(draft.payload);
}

export async function finishMeal(db, owner, id, state, record = null, error = null) {
  return db.prepare(`
    UPDATE meal_drafts SET state = ?, google_record_name = ?, google_write_error = ?
    WHERE owner_id = ? AND id = ? AND state = 'writing'
  `).bind(state, record, error ? JSON.stringify(error) : null, owner, id).run();
}

export function googleMeal(meal, foodMeasurementUnit) {
  const start = new Date(meal.consumed_at);
  const offset = `${meal.utc_offset_seconds}s`;
  return { nutritionLog: {
    interval: {
      startTime: start.toISOString(), endTime: new Date(start.getTime() + 1000).toISOString(),
      startUtcOffset: offset, endUtcOffset: offset,
    },
    foodDisplayName: meal.estimated ? `Estimated: ${meal.food_and_portion}` : meal.food_and_portion,
    mealType: meal.meal_type,
    energy: { kcal: meal.calories_kcal },
    energyFromFat: { kcal: meal.fat_g * 9 },
    totalCarbohydrate: { grams: meal.carbohydrate_g },
    totalFat: { grams: meal.fat_g },
    nutrients: [{ nutrient: "PROTEIN", quantity: { grams: meal.protein_g } }],
    ...(foodMeasurementUnit && { serving: { amount: 1, foodMeasurementUnit } }),
  } };
}

export async function findServingUnit(token, googleJson) {
  const url = new URL("https://health.googleapis.com/v4/users/me/dataTypes/food-measurement-unit/dataPoints");
  const units = new Map();
  const pageTokens = new Set();
  for (;;) {
    const response = await googleJson(String(url), {
      headers: { Authorization: `Bearer ${token}`, "Accept-Language": "en" },
    }, "food-measurement-unit");
    for (const point of response.dataPoints ?? []) {
      const name = point.foodMeasurementUnit?.displayName?.trim().toLowerCase();
      const resource = point.name;
      if (name && typeof resource === "string" &&
          /^users\/[^/]+\/dataTypes\/food-measurement-unit\/dataPoints\/[^/]+$/.test(resource)) {
        units.set(name, resource);
      }
    }
    if (units.has("serving")) return units.get("serving");
    const pageToken = response.nextPageToken;
    if (!pageToken || pageTokens.has(pageToken) || pageTokens.size >= 7) {
      return units.get("portion") ?? units.get("meal") ?? null;
    }
    pageTokens.add(pageToken);
    url.searchParams.set("pageToken", pageToken);
  }
}

export async function findSavedMeal(meal, token, googleJson) {
  const target = Date.parse(meal.consumed_at);
  const offset = meal.utc_offset_seconds * 1000;
  const from = new Date(target + offset - 60_000).toISOString().slice(0, 19);
  const until = new Date(target + offset + 60_000).toISOString().slice(0, 19);
  const name = googleMeal(meal).nutritionLog.foodDisplayName;
  const url = new URL("https://health.googleapis.com/v4/users/me/dataTypes/nutrition-log/dataPoints");
  url.searchParams.set("filter", `nutrition_log.interval.civil_start_time >= "${from}" AND nutrition_log.interval.civil_start_time < "${until}"`);
  const seen = new Set();
  for (;;) {
    const response = await googleJson(String(url), {
      headers: { Authorization: `Bearer ${token}` },
    }, "meal-duplicate-check");
    if (response.dataPoints !== undefined && !Array.isArray(response.dataPoints)) {
      throw new Error("Invalid nutrition response");
    }
    for (const point of response.dataPoints ?? []) {
      const existing = point.nutritionLog;
      if (existing?.foodDisplayName === name && existing.mealType === meal.meal_type &&
          Math.abs(Date.parse(existing.interval?.startTime) - target) < 60_000 &&
          existing.energy?.kcal === meal.calories_kcal && typeof point.name === "string") return point.name;
    }
    const pageToken = response.nextPageToken;
    if (!pageToken) return null;
    if (seen.has(pageToken) || seen.size >= 7) throw new Error("Incomplete nutrition pagination");
    seen.add(pageToken);
    url.searchParams.set("pageToken", pageToken);
  }
}
