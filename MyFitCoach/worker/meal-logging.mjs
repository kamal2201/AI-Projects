import { localDate, retentionStart } from "./retention.mjs";

const mealTypes = ["BREAKFAST", "LUNCH", "DINNER", "SNACK", "ANYTIME"];
const nutrientFields = { calories_kcal: 5_000, protein_g: 500, carbohydrate_g: 1_000, fat_g: 600 };

export const mealTool = {
  name: "prepare_meal_log",
  description: "Prepare a Fitbit meal log from user-provided details or photo estimates. Tell the user the estimates and link to review; only the owner can confirm on the private Site.",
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

export async function prepareMeal(db, owner, input, origin) {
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
  return { status: draft.state, review_url: `${origin}/admin/meals/${draft.id}`, meal };
}

export async function readMeal(db, owner, id) {
  const draft = await db.prepare(`
    SELECT state, payload FROM meal_drafts WHERE owner_id = ? AND id = ?
  `).bind(owner, id).first();
  return draft && { state: draft.state, meal: JSON.parse(draft.payload) };
}

export async function claimMeal(db, owner, id) {
  const draft = await db.prepare(`
    UPDATE meal_drafts SET state = 'writing' WHERE owner_id = ? AND id = ? AND state = 'draft'
    RETURNING payload
  `).bind(owner, id).first();
  return draft && JSON.parse(draft.payload);
}

export async function finishMeal(db, owner, id, state, record = null) {
  return db.prepare(`
    UPDATE meal_drafts SET state = ?, google_record_name = ? WHERE owner_id = ? AND id = ? AND state = 'writing'
  `).bind(state, record, owner, id).run();
}

export function googleMeal(meal) {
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
    totalCarbohydrate: { grams: meal.carbohydrate_g },
    totalFat: { grams: meal.fat_g },
    nutrients: [{ nutrient: "PROTEIN", quantity: { grams: meal.protein_g } }],
    serving: { amount: 1 },
  } };
}
