const activity = "activity_and_fitness.readonly";
const vitals = "health_metrics_and_measurements.readonly";
const sleep = "sleep.readonly";
const irn = "irn.readonly";
const nutrition = "nutrition.readonly";
const settings = "settings.readonly";
const dayMs = 86_400_000;
const api = "https://health.googleapis.com/v4/users/me";
const scopePrefix = "https://www.googleapis.com/auth/googlehealth.";

function number(value) {
  return (typeof value === "number" || (typeof value === "string" && value.trim())) &&
    Number.isFinite(Number(value)) ? Number(value) : null;
}

function seconds(value) {
  return typeof value === "string" && /^\d+(?:\.\d+)?s$/.test(value) ? number(value.slice(0, -1)) : null;
}

function keys(value, fields) {
  return Object.fromEntries(fields.map((key) => [key, value?.[key] ?? null]));
}

function duration(value) {
  const elapsed = (Date.parse(value.interval?.endTime) - Date.parse(value.interval?.startTime)) / 1000;
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
}

function workout(value) {
  const summary = value.metricsSummary;
  const zones = summary?.heartRateZoneDurations;
  const distance = number(summary?.distanceMillimeters);
  return {
    activity: value.exerciseType ?? null,
    display_name: value.displayName ?? null,
    started_at: value.interval?.startTime ?? null,
    ended_at: value.interval?.endTime ?? null,
    elapsed_seconds: duration(value),
    active_seconds: seconds(value.activeDuration),
    calories_kcal: number(summary?.caloriesKcal),
    average_heart_rate_bpm: number(summary?.averageHeartRateBeatsPerMinute),
    heart_rate_zones_seconds: zones ? Object.fromEntries(
      ["light", "moderate", "vigorous", "peak"].map((zone) => [zone, seconds(zones[`${zone}Time`])]),
    ) : null,
    distance_km: distance === null ? null : distance / 1_000_000,
    steps: number(summary?.steps),
    active_zone_minutes: number(summary?.activeZoneMinutes),
    swim_lengths: number(summary?.totalSwimLengths),
    run_vo2_max_ml_kg_min: number(summary?.runVo2Max),
  };
}

function sleepSession(value) {
  const summary = value.summary;
  const asleep = number(summary?.minutesAsleep);
  const elapsed = duration(value);
  return {
    started_at: value.interval?.startTime ?? null,
    ended_at: value.interval?.endTime ?? null,
    elapsed_seconds: elapsed,
    nap: value.metadata?.nap ?? null,
    main_sleep: value.metadata?.mainSleep ?? null,
    asleep_minutes: asleep,
    awake_minutes: number(summary?.minutesAwake),
    derived_sleep_efficiency_percent: elapsed > 0 && asleep !== null && asleep * 60 <= elapsed
      ? Math.round(asleep * 6000 / elapsed) : null,
    stages: (summary?.stagesSummary ?? []).map(({ type, minutes }) => ({ type, minutes: number(minutes) })),
  };
}

function sample(value, fields) {
  return { measured_at: value.sampleTime?.physicalTime ?? null, ...keys(value, fields) };
}

function rollup(scope, key, transform) {
  return { scope, key, transform, mode: "rollup" };
}

function record(scope, key, mode, time, transform, days = 7) {
  return { scope, key, mode, time, transform, days };
}

const session = (scope, key, transform, days) => record(scope, key, "reconcile", "session", transform, days);
const daily = (scope, key, fields) => record(scope, key, "reconcile", "daily", (p) => keys(p, fields));
const sampled = (scope, key, fields, days) => record(scope, key, "reconcile", "sample", (p) => sample(p, fields), days);

export const metricSpecs = {
  "active-minutes": rollup(activity, "activeMinutes", (p) => p.activeMinutesRollupByActivityLevel?.map(
    ({ activityLevel, activeMinutesSum }) => ({ activity_level: activityLevel, minutes: number(activeMinutesSum) }),
  ) ?? []),
  "active-zone-minutes": rollup(activity, "activeZoneMinutes", (p) => ({
    peak_minutes: number(p.sumInPeakHeartZone), cardio_minutes: number(p.sumInCardioHeartZone),
    fat_burn_minutes: number(p.sumInFatBurnHeartZone),
  })),
  "daily-heart-rate-variability": daily(vitals, "dailyHeartRateVariability", [
    "averageHeartRateVariabilityMilliseconds", "deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds",
  ]),
  "daily-oxygen-saturation": daily(vitals, "dailyOxygenSaturation", [
    "averagePercentage", "lowerBoundPercentage", "upperBoundPercentage",
  ]),
  "daily-respiratory-rate": daily(vitals, "dailyRespiratoryRate", ["breathsPerMinute"]),
  "daily-resting-heart-rate": daily(vitals, "dailyRestingHeartRate", ["beatsPerMinute"]),
  "daily-sleep-temperature-derivations": daily(vitals, "dailySleepTemperatureDerivations", [
    "baselineTemperatureCelsius", "nightlyTemperatureCelsius", "relativeNightlyStddev30dCelsius",
  ]),
  "daily-vo2-max": daily(activity, "dailyVo2Max", ["vo2Max", "cardioFitnessLevel", "estimated"]),
  exercise: session(activity, "exercise", workout, 31),
  floors: rollup(activity, "floors", (p) => ({ floors: number(p.countSum) })),
  "heart-rate": rollup(vitals, "heartRate", (p) => ({
    min_bpm: number(p.beatsPerMinuteMin), average_bpm: number(p.beatsPerMinuteAvg),
    max_bpm: number(p.beatsPerMinuteMax),
  })),
  "heart-rate-variability": sampled(vitals, "heartRateVariability", [
    "rootMeanSquareOfSuccessiveDifferencesMilliseconds", "standardDeviationMilliseconds",
  ], 1),
  "irregular-rhythm-notification": record(irn, "irregularRhythmNotification", "list", null, (p) => ({
    started_at: p.interval?.startTime ?? null, ended_at: p.interval?.endTime ?? null,
    reported_windows: p.alertWindows?.length ?? null,
  })),
  "oxygen-saturation": sampled(vitals, "oxygenSaturation", ["percentage"], 1),
  "respiratory-rate-sleep-summary": record(vitals, "respiratoryRateSleepSummary", "reconcile", "sample", (p) => ({
    measured_at: p.sampleTime?.physicalTime ?? null,
    full_sleep_breaths_per_minute: number(p.fullSleepStats?.breathsPerMinute),
    deep_sleep_breaths_per_minute: number(p.deepSleepStats?.breathsPerMinute),
    light_sleep_breaths_per_minute: number(p.lightSleepStats?.breathsPerMinute),
    rem_sleep_breaths_per_minute: number(p.remSleepStats?.breathsPerMinute),
  })),
  "run-vo2-max": sampled(activity, "runVo2Max", ["runVo2Max"]),
  "sedentary-period": rollup(activity, "sedentaryPeriod", (p) => ({ seconds: seconds(p.durationSum) })),
  sleep: record(sleep, "sleep", "reconcile", "sleep", sleepSession),
  "swim-lengths-data": rollup(activity, "swimLengthsData", (p) => ({ stroke_count: number(p.strokeCountSum) })),
  "vo2-max": sampled(activity, "vo2Max", ["vo2Max", "measurementMethod"]),
  weight: sampled(vitals, "weight", ["weightGrams"]),
  "body-fat": sampled(vitals, "bodyFat", ["percentage"]),
  "nutrition-log": record(nutrition, "nutritionLog", "reconcile", "session", (p) => ({
    ...keys(p, ["foodDisplayName", "mealType", "energy", "serving", "nutrients"]),
    logged_at: p.interval?.startTime ?? null,
  }), 31),
  "hydration-log": record(nutrition, "hydrationLog", "reconcile", "session", (p) => ({
    logged_at: p.interval?.startTime ?? null,
    milliliters: number(p.amountConsumed?.milliliters),
  }), 31),
  "paired-devices": { scope: settings, mode: "devices" },
};

export const fitbitAirTypes = [
  ...Object.keys(metricSpecs).filter((key) =>
    !["weight", "body-fat", "nutrition-log", "hydration-log", "paired-devices"].includes(key)),
  "steps", "distance", "total-calories",
];

export const metricTools = {
  get_sleep: ["sleep", "daily-sleep-temperature-derivations", "daily-oxygen-saturation",
    "oxygen-saturation", "daily-respiratory-rate", "respiratory-rate-sleep-summary"],
  get_hrv: ["daily-heart-rate-variability", "heart-rate-variability"],
  get_resting_heart_rate: ["daily-resting-heart-rate"],
  get_heart_rate: ["heart-rate"],
  get_workouts: ["exercise"],
  get_cardio_fitness: ["daily-vo2-max", "run-vo2-max", "vo2-max"],
  get_body_composition: ["weight", "body-fat"],
  get_recovery_summary: ["sleep", "daily-heart-rate-variability", "daily-resting-heart-rate"],
  get_irregular_rhythm_notifications: ["irregular-rhythm-notification"],
  get_nutrition: ["nutrition-log", "hydration-log"],
};

export const extraActivityTypes = ["active-minutes", "active-zone-minutes", "floors", "sedentary-period", "swim-lengths-data"];
export const healthSummaryTypes = [...new Set([...extraActivityTypes, ...Object.values(metricTools)
  .flat().filter((type) => !["oxygen-saturation", "heart-rate-variability", "irregular-rhythm-notification"].includes(type))])];

export function grantedScopes(scope) {
  const scopes = typeof scope === "string" && scope.trim()
    ? scope.split(/\s+/).map((value) => value.replace(scopePrefix, ""))
    : [activity];
  return new Set(scopes);
}

function dateString(date) {
  if (!date) return null;
  return [String(date.year).padStart(4, "0"), String(date.month).padStart(2, "0"),
    String(date.day).padStart(2, "0")].join("-");
}

function isoDay(value) {
  return new Date(value).toISOString().slice(0, 10);
}

function localDay(timestamp) {
  const value = Date.parse(timestamp);
  return Number.isFinite(value) ? isoDay(value + 330 * 60_000) : null;
}

function civilMidnight(timestamp) {
  const [year, month, day] = isoDay(timestamp).split("-").map(Number);
  return { date: { year, month, day }, time: { hours: 0, minutes: 0, seconds: 0 } };
}

function dataPointDay(spec, value) {
  if (spec.mode === "rollup") return dateString(value.civilStartTime?.date);
  const payload = value[spec.key];
  if (spec.time === "daily") return dateString(payload.date);
  if (spec.time === "sample") return localDay(payload.sampleTime?.physicalTime);
  if (spec.time === "sleep") return localDay(payload.interval?.endTime);
  return localDay(payload.interval?.startTime);
}

function readRequest(type, spec, start, end, pageToken) {
  const url = new URL(`${api}/dataTypes/${type}/dataPoints`);
  const filterKey = type.replaceAll("-", "_");
  if (spec.mode === "rollup") {
    const body = {
      range: { start: civilMidnight(start), end: civilMidnight(end + dayMs) },
      windowSizeDays: 1,
      dataSourceFamily: "users/me/dataSourceFamilies/google-wearables",
      pageToken,
    };
    return [`${url}:dailyRollUp`, { method: "POST", body: JSON.stringify(body) }];
  }

  if (spec.mode === "reconcile") url.pathname += ":reconcile";
  if (pageToken) url.searchParams.set("pageToken", pageToken);
  if (type === "oxygen-saturation") {
    url.searchParams.set("pageSize", "512");
    url.searchParams.set("dataSourceFamily", "users/me/dataSourceFamilies/google-wearables");
  }
  if (spec.time) {
    const field = {
      daily: "date", sample: "sample_time.physical_time",
      session: "interval.civil_start_time", sleep: "interval.civil_end_time",
    }[spec.time];
    const key = `${filterKey}.${field}`;
    const pad = spec.time === "session" || spec.time === "sleep" ? dayMs : 0;
    const from = spec.time === "sample"
      ? new Date(start - 330 * 60_000).toISOString() : isoDay(start - pad);
    const until = spec.time === "sample"
      ? new Date(end + dayMs - 330 * 60_000).toISOString() : isoDay(end + dayMs + pad);
    url.searchParams.set("filter", `${key} >= "${from}" AND ${key} < "${until}"`);
  }
  return [String(url), { method: "GET" }];
}

export async function collectMetric(type, spec, grant, dates, googleJson) {
  const end = dates.end;
  const days = Math.min(spec.days ?? 7, dates.days ?? 31);
  const start = end - (days - 1) * dayMs;
  const byDay = new Map();
  let state = grant.scopes.has(spec.scope) ? "synced" : "permission_required";
  const headers = { Authorization: `Bearer ${grant.token}`, "Content-Type": "application/json" };

  if (state === "synced") {
    try {
      if (spec.mode === "devices") {
        const response = await googleJson(`${api}/pairedDevices`, { headers }, type);
        byDay.set(dates.today, (response.pairedDevices ?? []).map((device) =>
          keys(device, ["deviceVersion", "lastSyncTime"])));
      } else {
        let pageToken;
        const seen = new Set();
        const sampleTimes = new Set();
        let query = spec;
        do {
          let response;
          try {
            const [url, options] = readRequest(type, query, start, end, pageToken);
            response = await googleJson(url, { ...options, headers }, type);
          } catch (error) {
            if (type !== "oxygen-saturation" || pageToken || query.mode !== "reconcile" ||
                ![400, 404, 500, 501, 502].includes(error.status)) throw error;
            query = { ...spec, mode: "list" };
            const [url, options] = readRequest(type, query, start, end, pageToken);
            response = await googleJson(url, { ...options, headers }, type);
          }
          for (const point of response.rollupDataPoints ?? response.dataPoints ?? []) {
            if (point[spec.key] == null) continue;
            const day = dataPointDay(spec, point);
            if (day == null || day < isoDay(start) || day > isoDay(end)) continue;
            const data = spec.transform(point[spec.key]);
            if (type === "oxygen-saturation" && query.mode === "list") {
              if (sampleTimes.has(data.measured_at)) continue;
              sampleTimes.add(data.measured_at);
            }
            if (!byDay.has(day)) byDay.set(day, []);
            byDay.get(day).push(data);
          }
          pageToken = response.nextPageToken;
          if (pageToken && (seen.size >= 7 || seen.has(pageToken))) throw new Error("Incomplete pagination");
          if (pageToken) seen.add(pageToken);
        } while (pageToken);
      }
    } catch (error) {
      const state = [401, 403].includes(error.status) ? "permission_required" : "sync_failed";
      return { type, start: isoDay(start), end: isoDay(end), state, rows: [],
        upstream_status: Number.isInteger(error.status) && error.status > 0 ? error.status : null };
    }
  }

  const rows = Array.from({ length: days }, (_, index) => {
    const day = isoDay(start + index * dayMs);
    return { day, payload: byDay.get(day) ?? [] };
  });
  return { type, start: isoDay(start), end: isoDay(end), state, rows };
}

export function compactMetric(type, values) {
  if (!["oxygen-saturation", "heart-rate-variability"].includes(type)) return values;
  const key = type === "oxygen-saturation" ? "percentage" : "rootMeanSquareOfSuccessiveDifferencesMilliseconds";
  const samples = values.map((value) => number(value[key])).filter((value) => value !== null);
  if (!samples.length) return [];
  return [{
    samples: samples.length,
    minimum: Math.min(...samples),
    maximum: Math.max(...samples),
    mean: samples.reduce((sum, value) => sum + value, 0) / samples.length,
    unit: type === "oxygen-saturation" ? "%" : "ms",
  }];
}
