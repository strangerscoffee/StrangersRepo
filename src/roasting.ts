import type { Env } from "./http";
import type { StaffSession } from "./auth";
import { ApiError, invalid, json } from "./http";
import { staffWritePermission } from "./access";
import { addDays, londonToday } from "./rota/util";
import { catalogue } from "./wholesaleCatalogue";
import { loadRoyalMailConnections, readRoyalMailPolicy } from "./royalMailAppSettings";
import { royalMailCollectionCutoff } from "./royalMailSetupChecks";
import { buildRoastingDemand, roastingDemandStatement } from "./roastingDemand";
import { saveRoasting } from "./roastingWrite";

async function collectionTime(env: Env) {
  const policy = await readRoyalMailPolicy(env);
  if (!policy.enabled) return null;
  const current = await loadRoyalMailConnections(env, policy);
  return royalMailCollectionCutoff(env, policy, current, "royalMail");
}

type Lot = {id: string; coffee: string; title: string; code: string; supplier: string; availableGrams: number; version: number};
type CurrentStock = {coffee: string; grams: number | null; countedDay: string | null; revision: number; dirty: number};
type Production = {coffee: string; releasedGrams: number; heldGrams: number; batchCount: number; heldCount: number};
type Settings = {version: number; chargeGrams: number; yieldGrams: number};

async function dailyPlan(req: Request, env: Env) {
  const params = new URL(req.url).searchParams;
  const ahead = params.get("ahead") || "0", undated = params.get("undated") || "0";
  const search = (params.get("q") || "").trim();
  if (!/^[0-7]$/.test(ahead) || !/^[01]$/.test(undated) || search.length > 100) throw invalid("Check the plan dates or search term.");
  const today = londonToday(), through = addDays(today, Number(ahead));
  // Lot codes are unique only within a coffee. Trace by the stable ID before limiting the ledger.
  const lotId = params.get("lotId");
  const filters: string[] = [], bindings: string[] = [];
  if (lotId !== null) {
    if (!/^[\w-]{16,64}$/.test(lotId)) throw invalid("Choose a green lot.");
    filters.push("b.lot_id=?");
    bindings.push(lotId);
  }
  // A global search result must locate the selected batch even when newer
  // batches mention its code in their notes and crowd it out of the latest 100.
  const batchCode = params.get("batchCode");
  if (batchCode !== null) {
    if (!/^RH-\d{6}-[A-F0-9]{8}$/.test(batchCode)) throw invalid("Choose a roast batch.");
    filters.push("b.code=?");
    bindings.push(batchCode);
  }
  if (params.get("held") === "1") filters.push("b.released_at IS NULL");
  if (search) {
    filters.push("instr(lower(b.code||' '||l.code||' '||l.supplier||' '||l.title||' '||b.operator||' '||b.note),lower(?))>0");
    bindings.push(search);
  }
  const history = env.DB.prepare(`SELECT b.id, b.code, b.lot_id AS lotId, b.at, b.day, b.operator, b.note,
    b.green AS greenGrams,b.roasted AS roastedGrams,b.released_at AS releasedAt,b.released_by AS releasedBy,
    CASE WHEN b.released_at IS NULL THEN 'held' ELSE 'released' END AS status,
    l.code AS lotCode,l.coffee,l.title,l.supplier FROM roasting_batches b JOIN roasting_lots l ON l.id=b.lot_id
    WHERE ${filters.join(" AND ") || "1"} ORDER BY b.at DESC,b.id DESC LIMIT 101`);
  // Orders, counts, lots, settings and production all come from the same D1 transaction.
  // The separate catalogue supplies names only. Never calculate demand from current prices or pack sizes.
  const [coffees, cutoff, [open, counts, green, recent, output, config]] = await Promise.all([
    catalogue(env, true), collectionTime(env),
    env.DB.batch([
      roastingDemandStatement(env),
      env.DB.prepare(`SELECT s.coffee,s.revision,s.dirty,c.grams,c.counted_day AS countedDay
        FROM roasting_stock_state s LEFT JOIN insights_stock_counts c ON c.coffee=s.coffee`),
      env.DB.prepare("SELECT id,coffee,title,code,supplier,grams AS availableGrams,version FROM roasting_lots ORDER BY grams>0 DESC,code"),
      bindings.length ? history.bind(...bindings) : history,
      env.DB.prepare(`SELECT l.coffee,SUM(b.day=?1) AS batchCount, SUM(b.released_at IS NULL) AS heldCount,
        SUM(CASE WHEN b.released_day=?1 THEN b.roasted ELSE 0 END) AS releasedGrams,
        SUM(CASE WHEN b.released_at IS NULL THEN b.roasted ELSE 0 END) AS heldGrams
        FROM roasting_batches b JOIN roasting_lots l ON l.id=b.lot_id WHERE b.day=?1 OR b.released_day=?1 OR b.released_at IS NULL GROUP BY l.coffee`).bind(today),
      env.DB.prepare(`SELECT version, round(1000*json_extract(data,'$.batchKg')) AS chargeGrams,
        round(1000*json_extract(data,'$.yieldKg')) AS yieldGrams FROM insights_settings WHERE id=1`),
    ]),
  ]);
  const raw = config.results[0] as Settings | undefined;
  const settings = raw && raw.chargeGrams > 0 && raw.yieldGrams > 0 && raw.yieldGrams <= raw.chargeGrams
    ? raw : {version:raw?.version || 0, chargeGrams:null, yieldGrams:null};
  const demand = buildRoastingDemand(open.results, today, through, undated === "1");
  const stock = new Map((counts.results as CurrentStock[]).map(x => [x.coffee,x]));
  const daily = new Map((output.results as Production[]).map(x => [x.coffee,x]));
  const lots = green.results as Lot[];
  const available = new Map<string,number>();
  const capacity = new Map<string,number>();
  const products = new Map(coffees.map(p => [p.id,p]));
  const plan = new Map(demand.rows.map(r => [r.coffee,r]));
  const titles = new Map(demand.rows.map(r => [r.coffee,r.title]));
  for (const lot of lots) {
    available.set(lot.coffee, (available.get(lot.coffee) || 0) + lot.availableGrams);
    if (settings.chargeGrams) capacity.set(lot.coffee,(capacity.get(lot.coffee) || 0) + Math.floor(lot.availableGrams / settings.chargeGrams));
    titles.set(lot.coffee, lot.title);
  }
  for (const p of coffees) if (p.active || titles.has(p.id) || stock.has(p.id)) titles.set(p.id, p.title);
  const rows = Array.from(titles, ([coffee,title]) => {
    const p = products.get(coffee), count = stock.get(coffee), production = daily.get(coffee);
    const row = plan.get(coffee) ?? {coffee,demandGrams:0,overdueGrams:0,futureGrams:0,undatedGrams:0,dueDay:null,bags:0,orders:[]};
    const stockGrams = count && !count.dirty && count.countedDay === today ? count.grams : null;
    const remainingGrams = !row.demandGrams ? 0 : stockGrams === null ? null : Math.max(0,row.demandGrams - stockGrams);
    const batchesNeeded = remainingGrams === null || !settings.yieldGrams ? null : Math.ceil(remainingGrams / settings.yieldGrams);
    return {...row, title, origin:p?.origin || "", process:p?.process || "", stockGrams, remainingGrams, batchesNeeded,
      greenBatches:settings.chargeGrams ? capacity.get(coffee) ?? 0 : null,
      greenGrams:available.get(coffee) ?? 0, countedDay:count?.countedDay ?? null, stockVersion:count?.revision ?? 0,
      lastStockGrams:count?.grams ?? null, stockChanged:!!count?.dirty,
      releasedGrams:production?.releasedGrams ?? 0, heldGrams:production?.heldGrams ?? 0, batchCount:production?.batchCount ?? 0};
  });
  const heldCount = Array.from(daily.values()).reduce((n, coffee) => n + coffee.heldCount, 0);
  return {...demand, heldCount, rows, today, through, cutoff, settings, lots, batches:recent.results.slice(0,100), moreBatches:recent.results.length>100};
}

export async function handleRoasting(req: Request, env: Env, session: StaffSession): Promise<Response> {
  const permission = await staffWritePermission(req, env, session.user, "admin", session);
  if (req.method === "POST") return saveRoasting(req, env, session.user, permission);
  if (req.method !== "GET") throw new ApiError(405,"method_not_allowed","Use GET or POST.");
  const data = await dailyPlan(req,env);
  await permission.check(env);
  return json(data);
}
