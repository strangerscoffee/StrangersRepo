import { crmFeatureSQL, getCrmFeatures } from "./crmFeatures";
import type { Env } from "./http";
import { crmExternalId, readRetailCrmPage } from "./crmRetail";
import type { CrmMode, CrmSource } from "./crmTypes";
import { crmReorderReviewIndex, type TriggerProfile } from "./crmTriggerRules";
import { readWholesaleCrmPage } from "./crmWholesale";

const PAGE_SIZE = 50;
const REFRESH = 15 * 60_000;
const sources: CrmSource[] = ["consumer", "wholesale"];
const labels = { consumer: "Consumer", wholesale: "Wholesale" };
type SourceRow = {
  id: CrmSource; mode: CrmMode; active_generation: number; generation: number;
  last_sync_at: number | null; lease_until: number; error: string | null; count: number;
};

export async function crmSources(env: Env) {
  const {features} = await getCrmFeatures(env);
  const enabled = new Set(features.filter(f => f.effective).map(f => f.id));
  const result = await env.DB.prepare(`
    SELECT s.*, CASE WHEN ((s.id='consumer' AND s.mode=? AND ${crmFeatureSQL("sources.consumer")})
      OR (s.id='wholesale' AND ${crmFeatureSQL("sources.wholesale")})) THEN
      (SELECT COUNT(*) FROM crm_profiles WHERE source=s.id AND generation=s.active_generation) ELSE 0 END AS count
    FROM crm_sources s ORDER BY s.id
  `).bind(env.CRM_CONSUMER_LIVE==="1"?"live":"preview").all<SourceRow>();
  return result.results.map(row => {
    if (!enabled.has("sources." + row.id)) return { id:row.id, label:labels[row.id], mode:row.id==="consumer" && env.CRM_CONSUMER_LIVE!=="1"?"preview" as const:"live" as const,
      state:"off",lastSyncAt:null,count:0,detail:"Source is switched off." };
    if (row.id === "consumer" && row.mode !== (env.CRM_CONSUMER_LIVE === "1" ? "live" : "preview")) {
      return { id: row.id, mode: env.CRM_CONSUMER_LIVE === "1" ? "live" as const : "preview" as const, label: env.CRM_CONSUMER_LIVE === "1" ? "Consumer" : "Consumer preview", state: row.error ? "error" : "waiting",
        lastSyncAt: null, count: 0, detail: row.error ?? "Waiting for the preview source to refresh." };
    }
    const inProgress = row.generation !== row.active_generation || row.lease_until > Date.now();
    const state = row.error ? "error" : inProgress ? "syncing" : !row.last_sync_at ? "waiting" : row.last_sync_at < Date.now()-30*60_000 ? "stale" : "current";
    const label = row.id === "consumer" && row.mode === "preview" ? "Consumer preview" : labels[row.id];
    return { id: row.id, mode: row.mode, label, state, lastSyncAt: row.last_sync_at, count: row.count, detail: row.error };
  });
}

type Claim = { generation: number; cursor: string | null };

async function syncSource(env: Env, source: CrmSource, force: boolean, scheduled: boolean) {
  const gate = crmFeatureSQL("sources." + source, ...(scheduled ? ["sync.schedule"] : []));
  const token = crypto.randomUUID();
  const now = Date.now();
  const targetMode = source === "consumer" && env.CRM_CONSUMER_LIVE !== "1" ? "preview" : "live";
  const claim = await env.DB.prepare(`
    UPDATE crm_sources
    SET generation = CASE WHEN generation = active_generation OR pending_mode IS NOT ? THEN generation + 1 ELSE generation END,
      cursor = CASE WHEN pending_mode IS NOT ? THEN NULL ELSE cursor END,
      pending_mode = ?,
      lease_token = ?, lease_until = ?, error = NULL
    WHERE id = ? AND lease_until <= ? AND (next_attempt_at <= ? OR ? = 1)
      AND ${gate}
    RETURNING generation, cursor
  `).bind(targetMode, targetMode, targetMode, token, now + 60_000, source, now, now, Number(force)).first<Claim>();
  if (!claim) return false;
  try {
    const page = source === "consumer"
      ? await readRetailCrmPage(env, claim.cursor, PAGE_SIZE)
      : { ...await readWholesaleCrmPage(env, claim.cursor, PAGE_SIZE), mode: "live" as const };
    const { profiles, nextCursor, mode } = page;
    if (mode !== targetMode) throw new Error("CRM source mode changed");
    let lastId = claim.cursor ?? "";
    if (profiles.length > PAGE_SIZE) throw new Error("CRM source returned too many records");
    for (const profile of profiles) {
      if (!crmExternalId.test(profile.externalId) || profile.externalId <= lastId) throw new Error("CRM source order changed");
      lastId = profile.externalId;
    }
    if (nextCursor !== null && (nextCursor !== lastId || !profiles.length)) throw new Error("CRM source cursor did not advance");

    // Referencing the lease in both writes makes a timed-out invocation harmless.
    const completedAt = Date.now();
    const values = profiles.map(profile => {
      const review = source === "consumer" && mode === "live" && profile.status.toLowerCase() === "active"
        ? crmReorderReviewIndex({
          order_count: profile.orderCount, last_order_at: profile.lastOrderAt, orders_json: JSON.stringify(profile.orders),
        }, completedAt)
        : null;
      return { ...profile, sortName: profile.name.toLowerCase(), review: review ? JSON.stringify(review) : null };
    });
    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO crm_profiles (
          source, generation, external_id, name, sort_name, email, status, order_count, last_order_at, net_paid_pence, outstanding_pence, orders_json, reorder_review
        )
        SELECT ?, ?, json_extract(value, '$.externalId'), json_extract(value, '$.name'),
          json_extract(value, '$.sortName'), json_extract(value, '$.email'), json_extract(value, '$.status'),
          json_extract(value, '$.orderCount'), json_extract(value, '$.lastOrderAt'), json_extract(value, '$.netPaidPence'),
          json_extract(value, '$.outstandingPence'), json_extract(value, '$.orders'), json_extract(value, '$.review')
        FROM json_each(?)
        WHERE ${gate} AND EXISTS (SELECT 1 FROM crm_sources WHERE id = ? AND lease_token = ?)
        ON CONFLICT(source,generation,external_id) DO UPDATE SET name=excluded.name, sort_name=excluded.sort_name,
          email=excluded.email, status=excluded.status, order_count=excluded.order_count, last_order_at=excluded.last_order_at,
          net_paid_pence=excluded.net_paid_pence, outstanding_pence=excluded.outstanding_pence, orders_json=excluded.orders_json, reorder_review=excluded.reorder_review
      `).bind(source, claim.generation, JSON.stringify(values), source, token),
      env.DB.prepare(`
        UPDATE crm_sources SET cursor = ?, lease_token = NULL, lease_until = 0,
          active_generation = CASE WHEN ? IS NULL THEN generation ELSE active_generation END,
          mode = CASE WHEN ? IS NULL THEN ? ELSE mode END,
          last_sync_at = CASE WHEN ? IS NULL THEN ? ELSE last_sync_at END,
          next_attempt_at = ?
        WHERE id = ? AND lease_token = ? AND ${gate}
      `).bind(nextCursor, nextCursor, nextCursor, mode, nextCursor, completedAt,
        nextCursor ? completedAt : completedAt + REFRESH, source, token),
      env.DB.prepare(`DELETE FROM crm_profiles WHERE rowid IN (
        SELECT p.rowid FROM crm_profiles p JOIN crm_sources s ON s.id = p.source
        WHERE p.source = ? AND p.generation < s.active_generation LIMIT 250
      )`).bind(source),
    ]);
    return nextCursor !== null;
  } catch {
    const detail = source === "consumer"
      ? "Consumer source could not be refreshed. The last completed data is still available."
      : "Wholesale source could not be refreshed. The last completed data is still available.";
    await env.DB.prepare(`
      UPDATE crm_sources SET error = ?, lease_token = NULL, lease_until = 0, next_attempt_at = ?
      WHERE id = ? AND lease_token = ?
    `).bind(detail, Date.now() + 5 * 60_000, source, token).run();
    return false;
  }
}

export async function syncCrm(env: Env, { force = false, maxPages = 1, scheduled = false } = {}) {
  await Promise.all(sources.map(async source => {
    for (let page = 0; page < maxPages; page++) {
      if (!await syncSource(env, source, force && page === 0, scheduled)) break;
    }
  }));
  return crmSources(env);
}

export async function migrateCrmReorderReview(env: Env) {
  const reorderColumn = async () => {
    const columns = await env.DB.prepare("PRAGMA table_info(crm_profiles)").all<{ name: string; type: string }>();
    return columns.results.find(column => column.name === "reorder_review");
  };
  if (!await reorderColumn()) {
    try {
      await env.DB.prepare("ALTER TABLE crm_profiles ADD COLUMN reorder_review TEXT").run();
    } catch (error) {
      // Another Worker can add the column between the schema read and ALTER.
      // Verify the winning change, then still build the index and backfill.
      if (!/\bduplicate column name:\s*reorder_review(?=\s*:|\s*$)/i.test(String(error))
          || (await reorderColumn())?.type?.toUpperCase() !== "TEXT") throw error;
    }
  }
  await env.DB.prepare(`CREATE INDEX IF NOT EXISTS crm_profiles_reorder_due
    ON crm_profiles(source,generation,json_extract(reorder_review,'$.dueAt'))
    WHERE reorder_review IS NOT NULL`).run();

  // The last completed generation can remain visible while a refresh is in
  // flight. Backfill both generations in index order, a bounded page at a time.
  const state = await env.DB.prepare(`SELECT active_generation,generation,mode,pending_mode
    FROM crm_sources WHERE id='consumer'`).first<{ active_generation: number; generation: number; mode: string; pending_mode: string | null }>();
  if (!state) return;
  const generations = new Set<number>();
  if (state.mode === "live") generations.add(state.active_generation);
  if (state.pending_mode === "live") generations.add(state.generation);
  const now = Date.now();
  const cutoff = now - 100 * 86_400_000;
  for (const generation of generations) {
    let at = cutoff, id = "";
    while (true) {
      const page = await env.DB.prepare(`SELECT external_id,order_count,last_order_at,orders_json FROM crm_profiles
        WHERE source='consumer' AND generation=?1 AND last_order_at BETWEEN ?2 AND ?3
          AND (last_order_at,external_id)>(?2,?4) AND lower(status)='active'
        ORDER BY last_order_at,external_id LIMIT 80`).bind(generation, at, now, id)
        .all<TriggerProfile & { external_id: string; last_order_at: number }>();
      if (!page.results.length) break;
      const updates = page.results.flatMap(profile => {
        const review = crmReorderReviewIndex(profile, now);
        return review ? [env.DB.prepare(`UPDATE crm_profiles SET reorder_review=? WHERE source='consumer' AND generation=?
          AND external_id=? AND orders_json=? AND order_count=? AND last_order_at=?
          AND lower(status)='active' AND reorder_review IS NULL`)
          .bind(JSON.stringify(review), generation, profile.external_id, profile.orders_json, profile.order_count, profile.last_order_at)] : [];
      });
      if (updates.length) await env.DB.batch(updates);
      const last = page.results[page.results.length - 1];
      at = last.last_order_at;
      id = last.external_id;
    }
  }
}
