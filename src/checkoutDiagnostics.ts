import { ApiError, Env, json, readJson } from "./http";

export const CHECKOUT_DIAGNOSTICS_PATH = "/api/retail/checkout-diagnostics";
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const WINDOW_HOURS = 24;
const RETENTION_DAYS = 7;
const HOURLY_LIMIT = 120;
const MIN_TIMING_SAMPLE = 10;
const stages = ["details", "review", "submit", "complete", "recover"] as const;
const bands = ["under-100ms", "100-249ms", "250-499ms", "500-999ms", "1-2s", "3-9s", "10s-or-more"] as const;
const uuidV4 = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/;

export async function migrateCheckoutDiagnostics(env: Env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS retail_checkout_diagnostics (
      attempt TEXT PRIMARY KEY, first_seen INTEGER NOT NULL,
      details INTEGER, review INTEGER, submit INTEGER, complete INTEGER, recover INTEGER
    ) WITHOUT ROWID`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS retail_checkout_diagnostics_age ON retail_checkout_diagnostics(first_seen)`),
  ]);
}

function allowsAnonymousMeasurement(req: Request) {
  const dnt = req.headers.get("dnt")?.toLowerCase();
  return req.headers.get("sec-gpc") !== "1" && dnt !== "1" && dnt !== "yes" &&
    !req.headers.has("cookie") && !req.headers.has("authorization");
}

export async function handleCheckoutDiagnostics(req: Request, env: Env, url: URL): Promise<Response> {
  if (req.method !== "GET" && req.method !== "POST") return json({ code: "method_not_allowed" }, 405, { allow: "GET, POST" });
  if (url.search) return json({ code: "invalid_diagnostics" }, 400);
  const allowed = allowsAnonymousMeasurement(req);
  if (req.method === "GET") {
    if (!allowed) return json({ enabled: false });
    try {
      await env.DB.prepare("SELECT 1 FROM retail_checkout_diagnostics LIMIT 1").first();
      return json({ enabled: true });
    } catch {
      return json({ enabled: false });
    }
  }
  const fetchSite = req.headers.get("sec-fetch-site");
  if (!allowed || req.headers.get("origin") !== url.origin || (fetchSite && fetchSite !== "same-origin")) {
    return json({ code: "diagnostics_not_allowed" }, 403);
  }
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type") || "")) {
    return json({ code: "unsupported_media_type" }, 415);
  }
  const event = await readJson<{ optIn?: unknown; attempt?: unknown; stage?: unknown; timing?: unknown } | null>(req, 256);
  const stage = stages.find(value => value === event?.stage);
  const timing = bands.findIndex(value => value === event?.timing);
  if (!event || Array.isArray(event) || Object.keys(event).length !== 4 || event.optIn !== true ||
      typeof event.attempt !== "string" || !uuidV4.test(event.attempt) || !stage || (event.timing !== null && timing < 0)) {
    throw new ApiError(400, "invalid_diagnostics", "Check the checkout diagnostic event.");
  }
  // Store a digest of the random per-checkout reference and minute of first receipt.
  // The only other values are stage markers and coarse device timing bands.
  const bytes = new TextEncoder().encode(event.attempt);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const attempt = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  const minute = Math.floor(Date.now() / MINUTE) * MINUTE;
  const hour = Math.floor(minute / HOUR) * HOUR;
  try {
    const saved = await env.DB.prepare(`INSERT INTO retail_checkout_diagnostics(attempt, first_seen, ${stage})
      SELECT ?1, ?2, ?3
      WHERE EXISTS (SELECT 1 FROM retail_checkout_diagnostics WHERE attempt = ?1)
        OR (SELECT COUNT(*) FROM retail_checkout_diagnostics WHERE first_seen >= ?4 AND first_seen < ?5) < ?6
      ON CONFLICT(attempt) DO UPDATE SET ${stage} = excluded.${stage}
        WHERE retail_checkout_diagnostics.first_seen > ?7 AND retail_checkout_diagnostics.${stage} IS NULL
      RETURNING 1 AS recorded`).bind(attempt, minute, timing, hour, hour + HOUR, HOURLY_LIMIT, minute - WINDOW_HOURS * HOUR).first();
    if (!saved && !await env.DB.prepare("SELECT 1 FROM retail_checkout_diagnostics WHERE attempt = ?").bind(attempt).first()) {
      return json({ code: "diagnostics_capacity" }, 429);
    }
  } catch {
    // This optional request never reports request metadata to staff error tracking.
    return json({ code: "diagnostics_unavailable" }, 503);
  }
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}

export async function pruneCheckoutDiagnostics(env: Env, now = Date.now()) {
  await env.DB.prepare("DELETE FROM retail_checkout_diagnostics WHERE first_seen <= ?")
    .bind(now - RETENTION_DAYS * 24 * HOUR).run();
}

const groupStages = stages.flatMap(stage => [
  `COUNT(CASE WHEN details IS NOT NULL AND ${stage} IS NOT NULL THEN 1 END) AS ${stage}_seen`,
  ...bands.map((_, index) => `COUNT(CASE WHEN details IS NOT NULL AND ${stage} = ${index} THEN 1 END) AS ${stage}_${index}`),
]);

export async function checkoutDiagnosticsReport(env: Env, now = Date.now()) {
  const aged = now - WINDOW_HOURS * HOUR;
  const rangeStart = now - RETENTION_DAYS * 24 * HOUR;
  // Only journeys with an unbroken sequence can contribute to the estimates.
  // Recover can arrive before submit and can coexist with complete after retry.
  const stats = await env.DB.prepare(`WITH observations AS (
    SELECT details, review, submit, complete, recover, first_seen <= ?1 AS aged,
      details IS NULL OR (review IS NULL AND (submit IS NOT NULL OR complete IS NOT NULL))
        OR (submit IS NULL AND (complete IS NOT NULL OR recover IS NOT NULL)) AS has_gap
    FROM retail_checkout_diagnostics WHERE first_seen > ?2 AND first_seen <= ?3
  ) SELECT COUNT(*) AS attempts, ${groupStages.join(", ")},
    COUNT(CASE WHEN aged AND has_gap THEN 1 END) AS aged_incomplete,
    COUNT(CASE WHEN aged AND NOT has_gap AND complete IS NOT NULL THEN 1 END) AS aged_confirmed,
    COUNT(CASE WHEN aged AND NOT has_gap AND complete IS NULL AND submit IS NOT NULL THEN 1 END) AS after_submit,
    COUNT(CASE WHEN aged AND NOT has_gap AND complete IS NULL AND submit IS NULL AND review IS NOT NULL THEN 1 END) AS after_review,
    COUNT(CASE WHEN aged AND NOT has_gap AND complete IS NULL AND submit IS NULL AND review IS NULL THEN 1 END) AS after_details,
    COUNT(CASE WHEN NOT aged AND complete IS NULL THEN 1 END) AS observing
    FROM observations`).bind(aged, rangeStart, now).first<Record<string, number>>();
  if (!stats) throw new Error("Checkout diagnostics could not be read.");
  const fullHours = await env.DB.prepare(`SELECT COUNT(*) AS hours FROM (
    SELECT 1 FROM retail_checkout_diagnostics WHERE first_seen > ?1 AND first_seen <= ?2
    GROUP BY first_seen / ?3 HAVING COUNT(*) >= ?4
  )`).bind(rangeStart, now, HOUR, HOURLY_LIMIT).first<{ hours: number }>();
  return {
    observedAt: new Date(now).toISOString(), retentionDays: RETENTION_DAYS, windowHours: WINDOW_HOURS,
    attempts: stats.attempts, started: stats.details_seen, observing: stats.observing,
    aged: {
      confirmed: stats.aged_confirmed, incomplete: stats.aged_incomplete,
      unconfirmed: { details: stats.after_details, review: stats.after_review, submit: stats.after_submit },
    },
    stages: stages.map(stage => {
      const durations = bands.map((band, index) => ({ band, count: stats[`${stage}_${index}`] }));
      const timed = durations.reduce((total, value) => total + value.count, 0);
      return { stage, observed: stats[`${stage}_seen`], timed, durations: timed >= MIN_TIMING_SAMPLE ? durations : [] };
    }),
    minimumSample: MIN_TIMING_SAMPLE,
    capacityReached: Boolean(fullHours?.hours),
  };
}
