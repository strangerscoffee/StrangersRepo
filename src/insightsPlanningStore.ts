import { audit } from "./audit";
import { ApiError, type Env, invalid, json, readJson } from "./http";
import { addDays, mondayOf, ukDay } from "./insightsMath";
import { dispatchAccuracy, type CapturedCoffee, type DispatchOrder, type ForecastObservation, type InventoryCount, type SavedForecast } from "./insightsOperations";
import { isDay } from "./rota/util";

export async function migrateInsightsPlanning(env: Env) {
  const invalidate = ["INSERT", "UPDATE", "DELETE"].map(operation => {
    const rows = [...(operation !== "INSERT" ? ["OLD"] : []), ...(operation !== "DELETE" ? ["NEW"] : [])];
    const filter = rows.map(row => row + ".kind='customer'").join(" OR ");
    return env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS insights_customer_${operation} AFTER ${operation} ON wholesale_preview
      WHEN ${filter} BEGIN UPDATE reporting_revision SET revision=revision+1 WHERE id=1; END`);
  });
  await env.DB.batch([
    ...invalidate,
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS insights_stock_counts (
      coffee TEXT PRIMARY KEY, grams INTEGER NOT NULL CHECK(grams>=0), counted_day TEXT NOT NULL,
      version INTEGER NOT NULL CHECK(version>0), updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS insights_forecast_decisions (
      week TEXT PRIMARY KEY, captured_at INTEGER NOT NULL, captured_by TEXT NOT NULL, input_generated_at INTEGER NOT NULL, data TEXT NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS insights_forecast_observations (
      week TEXT NOT NULL, coffee TEXT NOT NULL, data TEXT NOT NULL, version INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL, PRIMARY KEY(week,coffee)) WITHOUT ROWID`),
  ]);
}

export async function insightStock(env: Env) {
  // Read both tokens together. A release or packing change can precede the
  // first physical count. Keep invalidated quantities out of older planners.
  const { results } = await env.DB.prepare(`SELECT s.coffee,s.revision AS stockRevision,s.dirty,
      c.grams,c.counted_day AS countedDay,c.updated_at AS updatedAt,COALESCE(c.version,0) AS version
    FROM roasting_stock_state s LEFT JOIN insights_stock_counts c ON c.coffee=s.coffee`)
    .all<InventoryCount & { stockRevision: number; dirty: number }>();
  const counts: InventoryCount[] = [];
  const stockVersions = results.map(({ coffee, version, stockRevision, dirty, grams, countedDay, updatedAt }) => {
    if (version && !dirty) counts.push({ coffee, grams, countedDay, updatedAt, version });
    return { coffee, version, stockRevision, dirty: !!dirty };
  });
  return { counts, stockVersions };
}

export async function saveInsightStock(req: Request, env: Env, actor: string, today: string, isCoffee: (id: string) => boolean) {
  const { coffee, grams, countedDay, ifVersion, stockRevision } = await readJson<Partial<InventoryCount> & { ifVersion?: number; stockRevision?: number }>(req, 4096);
  if (typeof coffee !== "string" || !isCoffee(coffee)) throw invalid("Choose a coffee in the catalogue.");
  if (!Number.isSafeInteger(grams) || grams! < 0 || grams! > 5_000_000) throw invalid("Enter a stock weight between 0 and 5,000 kg.");
  if (!isDay(countedDay) || countedDay > today || countedDay < addDays(today, -90)) throw invalid("Enter a count date in the last 90 days.");
  if (!Number.isSafeInteger(ifVersion) || ifVersion! < 0) throw invalid("Reload to get the current stock count.");
  if (stockRevision !== undefined && (!Number.isSafeInteger(stockRevision) || stockRevision < 0)) throw invalid("Reload to check the latest stock movement.");
  const at = Date.now();
  // Check the revision shown when the sheet opened in the write itself.
  // Older tabs can only create untouched stock or update a current clean
  // count. In that case every release also increments the count version.
  const saved = await (ifVersion === 0
    ? env.DB.prepare(`INSERT INTO insights_stock_counts(coffee,grams,counted_day,updated_at,updated_by,version)
        SELECT ?1,?2,?3,?4,?5,1 WHERE COALESCE((SELECT revision FROM roasting_stock_state WHERE coffee=?1),0)=?6
        ON CONFLICT(coffee) DO NOTHING RETURNING version`)
      .bind(coffee, grams, countedDay, at, actor, stockRevision ?? 0)
    : env.DB.prepare(`UPDATE insights_stock_counts SET grams=?2,counted_day=?3,updated_at=?4,updated_by=?5,version=version+1
        WHERE coffee=?1 AND version=?6 AND EXISTS (
          SELECT 1 FROM roasting_stock_state s WHERE s.coffee=?1 AND
            (s.revision=?7 OR (?7 IS NULL AND s.dirty=0 AND insights_stock_counts.counted_day=?8))
        ) RETURNING version`)
      .bind(coffee, grams, countedDay, at, actor, ifVersion, stockRevision ?? null, today)
  ).first<{ version: number }>();
  if (!saved) throw new ApiError(409, "conflict", "Stock changed while you were counting. Reload and recount before saving.");
  await audit(env, "insights_stock_count", actor, `${actor} recorded ${grams! / 1000} kg for coffee ${coffee} counted on ${countedDay}.`);
  return json({ coffee, grams, countedDay, updatedAt: at, version: saved.version });
}

interface ForecastRow { week: string; at: number; data: string }
export async function forecastReview(env: Env, today: string, readOrders: () => Promise<DispatchOrder[]>) {
  const [saved, recorded] = await env.DB.batch([
    env.DB.prepare("SELECT week,captured_at AS at,data FROM insights_forecast_decisions ORDER BY week DESC LIMIT 26"),
    env.DB.prepare(`SELECT week,coffee,data,version,updated_at AS updatedAt FROM insights_forecast_observations
      WHERE week>=(SELECT COALESCE(MIN(week),'') FROM (SELECT week FROM insights_forecast_decisions ORDER BY week DESC LIMIT 26))`),
  ]);
  const forecasts = (saved.results as unknown as ForecastRow[]).map(row => ({ week: row.week, at: row.at, rows: JSON.parse(row.data) as CapturedCoffee[] }));
  const observations = (recorded.results as unknown as (Omit<ForecastObservation, "condition" | "topUps" | "leftoverGrams"> & { data: string })[])
    .map(({week, coffee, version, updatedAt, data}) => ({ ...JSON.parse(data), week, coffee, version, updatedAt }) as ForecastObservation);
  // Only closed forecasts can have an actual outcome. Avoid reading every order for a new planner.
  const orders = forecasts.some(row => addDays(row.week, 7) <= today) ? await readOrders() : [];
  return dispatchAccuracy(today, orders, forecasts, observations);
}

export async function recordForecast(env: Env, actor: string, today: string, proposal: CapturedCoffee[],
  { week, generatedAt }: { week?: string; generatedAt?: number }) {
  const target = addDays(mondayOf(today), 7);
  if (week !== target || !Number.isSafeInteger(generatedAt) || generatedAt! > Date.now() || ukDay(generatedAt!) !== today) throw invalid("Reload and review the current forecast before saving.");
  if (!proposal.length) throw invalid("An estimate or booked demand is needed before saving a forecast.");
  const at = Date.now();
  const write = await env.DB.prepare(`INSERT INTO insights_forecast_decisions(week,captured_at,captured_by,input_generated_at,data)
    VALUES(?,?,?,?,?) ON CONFLICT(week) DO NOTHING`).bind(target, at, actor, generatedAt, JSON.stringify(proposal)).run();
  if (!write.meta.changes) throw new ApiError(409, "conflict", "This week's forecast is already saved. Open Forecast to review it.");
  await audit(env, "insights_forecast_decision", actor, `${actor} saved the dispatch forecast for the week of ${target}.`);
  return json({ week: target, at });
}

export async function saveForecastObservation(req: Request, env: Env, actor: string, today: string) {
  const { week, coffee, condition, topUps, leftoverGrams, ifVersion } = await readJson<Partial<ForecastObservation> & { ifVersion?: number }>(req, 4096);
  if (!isDay(week) || week !== mondayOf(week) || addDays(week, 7) > today || typeof coffee !== "string" ||
    !["observed", "stockout", "paused"].includes(condition || "")) throw invalid("Choose a closed forecast and an availability observation.");
  const valid = (value: number | null | undefined, max: number) => value === null || (Number.isSafeInteger(value) && value! >= 0 && value! <= max);
  if (!valid(topUps, 1000) || !valid(leftoverGrams, 5_000_000)) throw invalid("Enter valid top-up batches and leftover stock, or leave them blank.");
  if (!Number.isSafeInteger(ifVersion) || ifVersion! < 0) throw invalid("Reload to get the current observation.");
  const capture = await env.DB.prepare("SELECT data FROM insights_forecast_decisions WHERE week=?").bind(week).first<{ data: string }>();
  if (!capture || !(JSON.parse(capture.data) as CapturedCoffee[]).some(row => row.coffee === coffee)) throw invalid("That coffee is not in the saved estimate.");
  const data = JSON.stringify({ condition, topUps, leftoverGrams }), at = Date.now();
  const saved = await env.DB.prepare(ifVersion === 0
    ? "INSERT INTO insights_forecast_observations(week,coffee,data,updated_at,updated_by,version) VALUES(?,?,?,?,?,1) ON CONFLICT(week,coffee) DO NOTHING RETURNING version"
    : "UPDATE insights_forecast_observations SET data=?3,updated_at=?4,updated_by=?5,version=version+1 WHERE week=?1 AND coffee=?2 AND version=?6 RETURNING version")
    .bind(week, coffee, data, at, actor, ...(ifVersion === 0 ? [] : [ifVersion])).first<{ version: number }>();
  if (!saved) throw new ApiError(409, "conflict", "Another person changed this observation. Reload and review it before saving.");
  await audit(env, "insights_forecast_observation", actor, `${actor} recorded ${condition} evidence for ${coffee} in the week of ${week}.`);
  return json({ week, coffee, condition, topUps, leftoverGrams, updatedAt: at, version: saved.version });
}
