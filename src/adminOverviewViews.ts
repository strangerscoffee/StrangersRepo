// Database-local summaries shared by Admin readers. Only non-personal facts belong here.
// A claim is a short lease, never a promise shared between Cloudflare request contexts.
// Source versions advance inside the writing transaction, including writes by other Workers.
import { ApiError, type Env } from "./http";
import { backupSummary, listBackups, type BackupSummary } from "./backup";
import { workspaceInputs } from "./workspaceRevisions";
import { dailyBusiness } from "./adminOverview";

type Part = "overview" | "overviewTrade" | "backup";
type Model<T> = { overview: T; overviewTrade: Awaited<ReturnType<typeof dailyBusiness>>; backup: BackupSummary };
type Row = { part: Part; source: string; revision: string | null; data: string | null; expires_at: number | null; lease: string | null };
const dateKey = (day: string, token: string) => `v2/${day}/${token}`;

// Verify that dependencies still exist even after a schema change with no row mutations.
// An unavailable read store falls back to the underlying reads, with normal per-source errors.
// Name resolution catches a missing source without scanning sqlite_master or any source rows.
// CROSS JOIN fixes join order for the planner. WHERE 0 makes this a zero-row dependency check.
const required = [...new Set([...workspaceInputs.overview, ...workspaceInputs.overviewTrade])];
function missingStore(error: unknown) {
  if (/no such (?:table|column|index):/i.test(String(error))) return null;
  throw error;
}
const current = `WITH parts AS (
    SELECT scope AS part,revision AS source FROM workspace_revisions WHERE scope IN ('overview','overviewTrade')
    UNION ALL SELECT 'backup','v1'
  ) SELECT p.part,p.source,v.revision,v.data,v.expires_at,v.lease
    FROM parts p LEFT JOIN admin_overview_views v ON v.part=p.part
    WHERE EXISTS (SELECT 1 FROM schema_migrations WHERE id=118)
    AND NOT EXISTS (SELECT 1 FROM ${required.join(" CROSS JOIN ")} WHERE 0)`;

// A broken or incompatible saved view cannot be evidence of zero outstanding work.
function readable(part: Part, value: any) {
  if (part === "backup") return value === null || Number.isSafeInteger(value?.count) && Number.isSafeInteger(value?.at);
  if (part === "overview") return value?.thisW && value.nextW && value.rota && Array.isArray(value.sites)
    && Array.isArray(value.cover?.shifts) && Array.isArray(value.cover?.sites) && Array.isArray(value.cover?.staffing);
  return value?.sources?.orders && value.sources.approvals && value.sources.invoices && value.sources.staffHandovers
    && value.orders && Number.isSafeInteger(value.invoices?.outstandingPence) && value.leave && value.roast?.available;
}

type Claim = { part: Part; revision: string; source: string };
// Do not let a slow, older request evict a newer view. A completed KV backup updates its own row.
const claim = `INSERT INTO admin_overview_views(part,revision,expires_at,lease)
  SELECT value->>'$.part',value->>'$.revision',?,? FROM json_each(?)
  WHERE value->>'$.part'='backup' OR EXISTS (SELECT 1 FROM workspace_revisions
    WHERE scope=value->>'$.part' AND revision=value->>'$.source')
  ON CONFLICT(part) DO UPDATE SET revision=excluded.revision,expires_at=excluded.expires_at,
    lease=excluded.lease,data=NULL
  WHERE admin_overview_views.expires_at<=? OR admin_overview_views.revision<>excluded.revision
  RETURNING part`;

async function publish(db: D1Database, item: Claim, lease: string, data: unknown, ttl: number) {
  const result = await db.prepare(`UPDATE admin_overview_views SET data=?,expires_at=?,lease=NULL
    WHERE part=? AND revision=? AND lease=? AND (part='backup' OR EXISTS (
      SELECT 1 FROM workspace_revisions WHERE scope=admin_overview_views.part AND revision=?
    )) RETURNING part`).bind(JSON.stringify(data), Date.now() + ttl, item.part, item.revision, lease, item.source)
    .first<{ part: Part }>();
  return result?.part === item.part;
}

type Build<T> = () => Promise<T>;
export function overviewViews<T>(env: Env, today: string, next: string, planning: Build<T>): Promise<Model<T>>;
export function overviewViews<T>(env: Env, today: string, next: string, planning: Build<T>, prewarm: true): Promise<boolean>;
export async function overviewViews<T>(env: Env, today: string, next: string, planning: Build<T>, prewarm = false): Promise<Model<T> | boolean> {
  const db = env.DB;
  const builders = {
    overview: planning,
    overviewTrade: () => dailyBusiness(env, today, next),
    backup: async () => backupSummary(await listBackups(env)),
  };
  async function direct() {
    // Never run a speculative uncached build when the store is unavailable.
    if (prewarm) return false;
    const [overview, overviewTrade, backup] = await Promise.all([builders.overview(), builders.overviewTrade(), builders.backup()]);
    return { overview, overviewTrade, backup };
  }
  if (env.WORKSPACE_READ_MODE === "direct") return direct();
  // Requests which lose the lease wait briefly for its owner. Bound recovery if that Worker exits.
  for (let attempt = 0; attempt < (prewarm ? 1 : 6); attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, (25 + Math.random() * 35) * 2 ** (attempt - 1)));
    const view = {} as Model<T>;
    const rows = await db.prepare(current).all<Row>().catch(missingStore);
    if (rows?.results.length !== 3) return direct();
    const now = Date.now();
    const missing: Claim[] = [];
    let pending = false;
    for (const row of rows.results) {
      if (prewarm && row.part === "backup") continue;
      const revision = row.part === "backup" ? row.source : dateKey(today, row.source);
      if (row.revision === revision && (row.expires_at || 0) > now) {
        if (row.lease) { pending = true; continue; }
        try {
          const data = row.data && JSON.parse(row.data);
          if (!row.data || !readable(row.part, data)) return direct();
          view[row.part] = data;
        } catch { return direct(); }
        continue;
      }
      missing.push({ part: row.part, source: row.source, revision });
    }
    if (!missing.length) {
      if (pending) continue;
      return prewarm || view;
    }
    const lease = crypto.randomUUID();
    const held = await db.prepare(claim).bind(now + 8000, lease, JSON.stringify(missing), now)
      .all<{ part: Part }>().catch(missingStore);
    if (!held) return direct();
    const won = missing.filter(item => held.results.some(r => r.part === item.part));
    const valid = await Promise.all(won.map(async item => {
      const data = await builders[item.part]().catch(async error => {
        await db.prepare("DELETE FROM admin_overview_views WHERE part=? AND lease=?")
          .bind(item.part, lease).run().catch(() => {});
        throw error;
      });
      Object.assign(view, { [item.part]: data });
      // A failed dependency can never publish a false all-clear.
      const complete = readable(item.part, data);
      const ttl = !complete ? 0 : item.part === "backup" ? 300_000 : 3_600_000;
      const published = await publish(db, item, lease, data, ttl);
      return published && (complete || !prewarm);
    }));
    if (won.length === missing.length && !pending && valid.every(Boolean)) return prewarm || view;
  }
  // A slow owner can still be building. Never turn a crowded or unhealthy
  // database into one full recomputation per waiting employee.
  if (prewarm) return false;
  throw new ApiError(503, "overview_busy", "The overview is still refreshing. Try again shortly.");
}
