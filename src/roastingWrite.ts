import type { Env } from "./http";
import type { User } from "./auth";
import type { StaffWritePermission } from "./access";
import { ApiError, invalid, json, readJson } from "./http";
import { isDay, londonToday } from "./rota/util";
import { catalogue } from "./wholesaleCatalogue";

type Value = string | number | null;
const conflict = () => new ApiError(409,"conflict","This record has changed or the lot has insufficient stock. Refresh Roasting Hub and check it before saving.");
function text(value: unknown, max: number, field: string, optional = false) {
  if (optional && value === undefined) return "";
  if (typeof value !== "string" || (!optional && !value.trim()) || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw invalid(`Check ${field} (up to ${max} characters).`);
  }
  return value.trim();
}
function weight(value: unknown, max = 5_000_000, zero = false): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (zero ? 0 : 1) || value > max)
    throw invalid("Check that the weight is within range, to the nearest gram.");
  return value;
}
function version(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid("Reload for the current version.");
  return value;
}

// Each command first claims its request ID against the live admin session and
// current stock version. All effects require the same *attempt* inside the D1
// transaction, including the audit entry. A lost response can be retried.
export async function saveRoasting(req: Request, env: Env, user: User, permission: StaffWritePermission): Promise<Response> {
  const data = await readJson<Record<string, unknown>>(req,4096);
  if (!data || typeof data !== "object" || Array.isArray(data)) throw invalid("Choose a roasting action.");
  const action = text(data.action,20,"action"), id = text(data.requestId,64,"request ID");
  if (!/^[a-zA-Z0-9_-]{16,64}$/.test(id)) throw invalid("A unique request ID is required.");
  const at = Date.now(), today = londonToday(new Date(at)), attempt = crypto.randomUUID();
  const db = env.DB, effects: D1PreparedStatement[] = [];
  const applied = "EXISTS (SELECT 1 FROM roasting_events WHERE attempt=?)";
  let check: string, args: Value[], payload: Record<string, Value>;
  const add = (sql: string, ...values: Value[]) => {
    effects.push(db.prepare(sql).bind(...values,attempt));
  };
  // Releasing held coffee never consumes more green. Only an observed, still
  // current count may be incremented. Otherwise keep the free amount unknown.
  function credit(batch: string) {
    const product = "(SELECT l.coffee FROM roasting_batches b JOIN roasting_lots l ON l.id=b.lot_id WHERE b.id=?)";
    add(`INSERT INTO roasting_stock_state(coffee,revision,dirty)
      SELECT ${product},1,1 WHERE ${applied}
      ON CONFLICT(coffee) DO UPDATE SET revision=revision+1`, batch);
    add(`UPDATE insights_stock_counts SET grams=grams+(SELECT roasted FROM roasting_batches WHERE id=?),
      updated_by=?,updated_at=?,version=version+1
      WHERE coffee=${product} AND counted_day=?
      AND EXISTS (SELECT 1 FROM roasting_stock_state s WHERE s.coffee=insights_stock_counts.coffee AND s.dirty=0)
      AND ${applied}`, batch,user.name,at,batch,today);
  }
  if (action === "settings") {
    const chargeGrams = weight(data.chargeGrams,500_000), yieldGrams = weight(data.yieldGrams,chargeGrams);
    if (chargeGrams % 10 || yieldGrams % 10) throw invalid("Enter batch weights in 10 g increments.");
    const v = version(data.ifVersion);
    payload = { chargeGrams,yieldGrams,ifVersion:v };
    check = "COALESCE((SELECT version FROM insights_settings WHERE id=1),0)=?";
    args = [v];
    add(`INSERT INTO insights_settings(id,data,version,updated_at)
      SELECT 1,json_set(COALESCE((SELECT data FROM insights_settings WHERE id=1),'{}'),'$.batchKg',?,'$.yieldKg',?),1,?
      WHERE ${applied} ON CONFLICT(id) DO UPDATE SET data=excluded.data,version=version+1,updated_at=excluded.updated_at`,
      chargeGrams/1000,yieldGrams/1000,at);
  } else if (action === "lot" || action === "stock") {
    const coffee = text(data.coffee,80,"coffee");
    const product = (await catalogue(env,true)).find(p => p.id === coffee);
    if (!product) throw invalid("Choose a coffee in the catalogue.");
    if (action === "lot") {
      const code = text(data.code,64,"lot code"), supplier = text(data.supplier,100,"supplier"), grams = weight(data.grams);
      payload = {coffee,code,supplier,grams};
      check = "NOT EXISTS (SELECT 1 FROM roasting_lots WHERE coffee=? AND code=?)";
      args = [coffee,code];
      add(`INSERT INTO roasting_lots(id,coffee,title,code,supplier,grams,version)
        SELECT ?,?,?,?,?,?,1 WHERE ${applied}`,id,coffee,product.title,code,supplier,grams);
    } else {
      const grams = weight(data.grams,5_000_000,true), v = version(data.ifVersion);
      const countedDay = data.countedDay;
      if (!isDay(countedDay)) throw invalid("Refresh Roasting Hub to confirm the count date.");
      payload = {coffee,grams,ifVersion:v,countedDay};
      // Gate the new claim so an exact retry of yesterday's committed count
      // can still acknowledge that receipt without creating a count for today.
      check = "COALESCE((SELECT revision FROM roasting_stock_state WHERE coffee=?),0)=? AND ?=?";
      args = [coffee,v,countedDay,today];
      add(`INSERT INTO insights_stock_counts(coffee,grams,counted_day,version,updated_at,updated_by)
        SELECT ?,?,?,1,?,? WHERE ${applied} ON CONFLICT(coffee) DO UPDATE SET
        grams=excluded.grams,counted_day=excluded.counted_day,version=version+1,updated_at=excluded.updated_at,updated_by=excluded.updated_by`,
        coffee,grams,today,at,user.name);
    }
  } else if (action === "recount" || action === "batch") {
    const lotId = text(data.lotId,64,"green lot"), v = version(data.ifVersion);
    if (action === "recount") {
      const grams = weight(data.grams,5_000_000,true);
      payload = {lotId,grams,ifVersion:v};
      check = "EXISTS (SELECT 1 FROM roasting_lots WHERE id=? AND version=?)";
      args = [lotId,v];
      add(`UPDATE roasting_lots SET grams=?,version=version+1 WHERE id=? AND ${applied}`,grams,lotId);
    } else {
      const greenGrams = weight(data.greenGrams,500_000), roastedGrams = weight(data.roastedGrams,greenGrams);
      const note = text(data.note,400,"note",true), status = data.status;
      if (status !== "released" && status !== "held") throw invalid("Choose whether to hold or release the batch.");
      payload = {lotId,greenGrams,roastedGrams,status,note,ifVersion:v};
      check = "EXISTS (SELECT 1 FROM roasting_lots WHERE id=? AND version=? AND grams>=?)";
      args = [lotId,v,greenGrams];
      const code = "RH-" + today.slice(2).replaceAll("-","") + "-" + attempt.slice(0,8).toUpperCase();
      const released = status === "released";
      add(`UPDATE roasting_lots SET grams=grams-?,version=version+1 WHERE id=? AND ${applied}`,greenGrams,lotId);
      add(`INSERT INTO roasting_batches(id,code,lot_id,day,at,operator,note,green,roasted,released_at,released_by,released_day)
        SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE ${applied}`,id,code,lotId,today,at,user.name,note,greenGrams,roastedGrams,
        released ? at : null,released ? user.name : null,released ? today : null);
      if (released) credit(id);
    }
  } else if (action === "release") {
    const batchId = text(data.batchId,64,"batch");
    payload = {batchId};
    check = "EXISTS (SELECT 1 FROM roasting_batches WHERE id=? AND released_at IS NULL)";
    args = [batchId];
    add(`UPDATE roasting_batches SET released_at=?,released_by=?,released_day=? WHERE id=? AND ${applied}`,at,user.name,today,batchId);
    credit(batchId);
  } else throw invalid("Choose a roasting action.");

  const saved = JSON.stringify(payload);
  const claim = db.prepare(`INSERT INTO roasting_events(request_id,attempt,action,actor_id,actor,payload,at)
    SELECT ?,?,?,?,?,?,? WHERE ${check}${permission.sql} ON CONFLICT(request_id) DO NOTHING`)
    .bind(id,attempt,action,user.id,user.name,saved,at,...args,...permission.args);
  add(`INSERT INTO audit_log(at,kind,actor,text) SELECT ?,?,?,? WHERE ${applied}`,
    at,"roasting_"+action,user.name,`Roasting Hub · ${action} · ${id}`);
  const [first] = await db.batch([claim,...effects]);
  if (!first.meta.changes) {
    await permission.check(env);
    const prior = await db.prepare("SELECT 1 AS ok FROM roasting_events WHERE request_id=? AND actor_id=? AND action=? AND payload=?")
      .bind(id,user.id,action,saved).first();
    if (!prior && action === "stock" && data.countedDay !== today)
      throw new ApiError(409, "conflict", "The count date changed. Refresh Roasting Hub and recount today's stock.");
    if (!prior) throw conflict();
  }
  return json({ok:true});
}
