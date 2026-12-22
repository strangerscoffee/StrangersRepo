// Sample data for the staging site, from /staging/data (README-deploy.md, "Sample data"). src/staging.ts loads this with
// a dynamic import, only on staging and only for a signed-in staging admin, so the live Worker never runs any of it.
//
// The page asks for one small step at a time. A step runs a few units of the plan and saves how far it got, so each
// request stays well inside the Worker's limits. Every unit is safe to run twice: rows have fixed ids and are only
// added when missing, and anything saved through the site's own routes carries the same request id each time.
import { signToken, hashPassword, newId, sessionUser } from "./auth";
import { ApiError, invalid, readJson, type Env } from "./http";
import { notifyLive } from "./live";
import { londonToday } from "./rota/util";
import { addDays, ukMidnight } from "./shopSalesMath";
import { siteOrigins, STAGING } from "./staging";
import { checkShape } from "./validate";
import { diaryUnits } from "./stagingSeedDiary";
import { peopleUnits, rotaUnits } from "./stagingSeedRota";
import { tradeUnits } from "./stagingSeedTrade";

export { sampleStaff } from "./stagingSeedRota";
export { sampleBusinesses } from "./stagingSeedTrade";
export const MIN_SAMPLE_PASSWORD = 12;
// D1 on Workers Free allows 50 queries a request. The largest unit uses about 30 and signing in a few, so no new unit
// starts in a step once this many have run.
const STEP_QUERIES = 8;
const LEASE_MS = 60_000; // a step that was cut off can be tried again after this
const STATE_TABLE = "CREATE TABLE IF NOT EXISTS staging_seed (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL, lease INTEGER NOT NULL DEFAULT 0)";

type Value = string | number | null;
type SiteFetch = (req: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;
export interface Unit { label: string; run(s: Seeder): Promise<unknown> }
export interface SeedState { phase: "clearing" | "filling" | "done"; unit: number; total: number; label: string; day: string; at: number; hash?: string; salt?: string;
  /** What one unit worked out for the next (reviewed). */
  notes?: Record<string, unknown> }

/** Rows made here have ids starting with this, so "Start again" knows a sample account from one made by hand. */
export const SAMPLE_ID = "5a3b1e";

/* ---------- counting queries ---------- */

// The number of statements a step has used, whoever made them. One wrapper per database, because the site remembers
// per database that its tables are ready.
const counters = new WeakMap<object, { db: Env["DB"]; used: number }>();
function counted(db: Env["DB"]) {
  let counter = counters.get(db);
  if (!counter) {
    const made = { used: 0 } as { db: Env["DB"]; used: number };
    made.db = new Proxy(db, { get(target, key) {
      if (key === "prepare") return (sql: string) => { made.used++; return target.prepare(sql); };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    counters.set(db, counter = made);
  }
  return counter;
}

/* ---------- what a unit works with ---------- */

export class Seeder {
  readonly db: Env["DB"];
  private people?: Map<string, { id: string; ver: number }>;
  constructor(readonly env: Env, private site: SiteFetch, private ctx: ExecutionContext, readonly admin: { id: string; name: string }, readonly state: SeedState) {
    this.db = env.DB;
  }
  /** The day the data is built around (when filling started), UK time. */
  get today() { return this.state.day; }
  day(offset: number) { return addDays(this.today, offset); }
  /** A UK clock time on a day, as ms. */
  at(day: string, time: string) {
    const [h, m] = time.split(":").map(Number);
    const at = ukMidnight(day) + (h * 60 + m) * 60_000;
    return at;
  }
  private async digest(name: string) {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("strangers-sample:" + name)));
    return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
  }
  /** The same id for the same name every time: 24 hex characters, as the site's own ids are. */
  async id(name: string) { return SAMPLE_ID + (await this.digest(name)).slice(0, 18); }
  async uuid(name: string) {
    const h = await this.digest(name);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  }

  /** Adds the rows that aren't there yet, all in one statement. */
  async insert(table: string, columns: string[], rows: Value[][]) {
    if (!rows.length) return;
    await this.db.prepare(`INSERT OR IGNORE INTO ${table} (${columns.join(", ")})
      SELECT ${columns.map((_, i) => `json_extract(value,'$[${i}]')`).join(", ")} FROM json_each(?)`).bind(JSON.stringify(rows)).run();
  }

  /** Diary documents, checked like any write to the diary. One already there is left alone. */
  async docs(docs: { path: string; data: Record<string, unknown>; by: string; at: number }[]) {
    if (!docs.length) return;
    const rows = docs.map(({ path, data, by, at }) => {
      const parts = path.split("/"), id = parts.pop()!, collection = parts.join("/");
      checkShape(collection, data, "whole");
      const secret = ["staff", "contacts", "onboarding", "accidents"].includes(parts.at(-1)!);
      return [path, collection, id, JSON.stringify(data), at, "web:" + by, secret ? 1 : 0];
    });
    const seq = "(SELECT v FROM meta WHERE k='seq')", at = (i: number) => `json_extract(value,'$[${i}]')`;
    await this.db.batch([
      this.db.prepare("UPDATE meta SET v=v+1 WHERE k='seq'"),
      this.db.prepare(`INSERT INTO docs (path, collection, doc_id, data, updated_at, source, deleted, seq, updated_by, employee_privacy_version)
        SELECT ${at(0)}, ${at(1)}, ${at(2)}, ${at(3)}, ${at(4)}, 'web', 0, ${seq}, ${at(5)}, CASE ${at(6)} WHEN 1 THEN ${seq} END FROM json_each(?) WHERE 1
        ON CONFLICT(path) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at, source='web', deleted=0, seq=excluded.seq,
          updated_by=excluded.updated_by, employee_privacy_version=excluded.employee_privacy_version WHERE docs.deleted=1`).bind(JSON.stringify(rows)),
    ]);
  }

  /** A sample person's account, by username. */
  async person(username: string) {
    if (!this.people) {
      const { results } = await this.db.prepare("SELECT id, username, session_ver FROM users WHERE id LIKE ?").bind(SAMPLE_ID + "%").all<{ id: string; username: string; session_ver: number }>();
      this.people = new Map(results.map(r => [r.username, { id: r.id, ver: r.session_ver }]));
    }
    const found = this.people.get(username);
    if (!found) throw new Error(`The sample account ${username} is missing. Press Start again.`);
    return found;
  }

  /** Calls one of the site's own routes as `who`: a sample person's username, or "" for the admin filling staging.
   *  With `mail`, the emails it sends are saved in staging's Emails. */
  async call<T = any>(who: string, method: string, address: `${"staff" | "rota" | "admin" | "wholesale"}/${string}`, body?: unknown, { cookie, mail }: { cookie?: string; mail?: boolean } = {}): Promise<T> {
    const slash = address.indexOf("/"), origin = siteOrigins[address.slice(0, slash) as "staff"], path = address.slice(slash);
    if (!cookie) {
      const user = who ? await this.person(who)
        : { id: this.admin.id, ver: (await this.db.prepare("SELECT session_ver AS ver FROM users WHERE id=?").bind(this.admin.id).first<{ ver: number }>())!.ver };
      cookie = "sfbb_session=" + await signToken(this.env, "", { u: user.id, v: user.ver, s: newId(16), e: Date.now() + 600_000 });
    }
    const res = await this.site(new Request(origin + path, {
      method, headers: { origin, cookie, "content-type": "application/json", accept: "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    }), mail ? { ...this.env, RESEND_API_KEY: "staging-outbox" } : this.env, this.ctx);
    const text = await res.text();
    let data: any; try { data = JSON.parse(text); } catch { /* not JSON */ }
    if (!res.ok) throw new Error(`${method} ${path.split("?")[0]} answered ${res.status}${data?.message ? ": " + data.message : ""}`);
    return data as T;
  }
}

/** Two units for something the site reviews before it saves. The review is only kept until it's used, so trying again
 *  after a problem starts from a fresh one. */
export function reviewed<T>(label: string, review: (s: Seeder) => Promise<T | null>, save: (s: Seeder, answer: T) => Promise<unknown>): Unit[] {
  return [
    { label, run: async s => { const answer = await review(s); s.state.notes = answer === null ? undefined : { answer }; } },
    { label, run: async s => {
      const answer = s.state.notes ? s.state.notes.answer as T : await review(s);
      delete s.state.notes;
      if (answer !== null) await save(s, answer);
    } },
  ];
}

/* ---------- the plan ---------- */

export function plan(): Unit[] {
  return [...peopleUnits(), ...diaryUnits(), ...rotaUnits(), ...tradeUnits(), { label: "Finishing", run: async s => {
    await s.db.prepare("UPDATE meta SET v=v+1 WHERE k IN ('rota','accounts','rotaPlanning','rotaPayroll')").run();
    await notifyLive(s.env).catch(() => {}); // open pages would notice within a minute anyway
  } }];
}

/* ---------- clearing ---------- */

// Never emptied: the site's own keys, its migration list and counters, and single rows its migrations made. Accounts,
// their passkeys and their orders access go only for sample people. Diary documents become tombstones, so a device that
// has them saved drops them. test/staging-data.test.mjs fails if a migration adds a row that isn't listed here.
export const KEEP = new Set([
  "schema_migrations", "secrets", "meta", "users", "docs", "staff_passkeys", "staff_passkey_challenges", "staff_order_access", "revoked_sessions",
  "rate_limits", "staging_seed", "staging_outbox", "bike_courier_connection", "crm_sources", "crm_trigger_cursor", "qb_history_automation", "qb_history_report_upgrade", "qb_history_settings",
  "qb_payment_register_revision", "quickbooks_app_settings", "quickbooks_connection", "quickbooks_connections", "quickbooks_installation", "quickbooks_settings",
  "reporting_revision", "rota_leave_state", "shop_sales_sync", "wholesale_royal_mail_public_monitor", "wholesale_royal_mail_settings",
  "wholesale_royal_mail_setup_checks", "workspace_revisions",
]);
const CLEAR_TABLES = 12;

/** Empties the next few tables that have anything in them, children before parents. True when there is nothing left. */
async function clearSome(db: Env["DB"]): Promise<boolean> {
  const { results } = await db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table','trigger') AND name NOT LIKE '\\_cf%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'")
    .all<{ type: string; name: string; tbl_name: string; sql: string }>();
  const parents = new Map(results.filter(r => r.type === "table" && !KEEP.has(r.name))
    .map(r => [r.name, [...r.sql.matchAll(/\bREFERENCES\s+"?(\w+)/gi)].map(m => m[1])]));
  const depth = (name: string, seen: string[] = []): number => seen.includes(name) ? 0 : 1 + Math.max(0, ...(parents.get(name) ?? []).map(p => depth(p, [...seen, name])));
  const names = [...parents.keys()].sort((a, b) => depth(b) - depth(a));
  const filled: string[] = [];
  for (let i = 0; i < names.length; i += 80) {
    const part = names.slice(i, i + 80);
    const row = await db.prepare("SELECT " + part.map(n => `EXISTS(SELECT 1 FROM "${n}") AS "${n}"`).join(", ")).first<Record<string, number>>();
    filled.push(...part.filter(n => row![n]));
  }
  const statements = filled.slice(0, CLEAR_TABLES).flatMap(name => {
    // Number corrections refuse to be deleted. Their guard comes straight back, in the same transaction.
    const guards = results.filter(r => r.type === "trigger" && r.tbl_name === name && /\bBEFORE\s+DELETE\b[\s\S]*\bRAISE\b/i.test(r.sql));
    return [...guards.map(g => db.prepare(`DROP TRIGGER "${g.name}"`)), db.prepare(`DELETE FROM "${name}"`), ...guards.map(g => db.prepare(g.sql))];
  });
  if (statements.length) await db.batch(statements);
  if (filled.length > CLEAR_TABLES) return false;
  const sample = SAMPLE_ID + "%";
  await db.batch([
    db.prepare("UPDATE meta SET v=v+1 WHERE k IN ('seq','rota','accounts','rotaPlanning','rotaPayroll')"),
    db.prepare("UPDATE docs SET data=NULL, deleted=1, seq=(SELECT v FROM meta WHERE k='seq'), employee_privacy_version=NULL, updated_at=? WHERE deleted=0").bind(Date.now()),
    ...["staff_passkeys", "staff_passkey_challenges", "staff_order_access"].map(t => db.prepare(`DELETE FROM ${t} WHERE user_id LIKE ?`).bind(sample)),
    db.prepare("DELETE FROM users WHERE id LIKE ?").bind(sample),
    db.prepare("UPDATE crm_sources SET active_generation=0, generation=0, cursor=NULL, pending_mode=NULL, lease_token=NULL, lease_until=0, next_attempt_at=0, last_sync_at=NULL, error=NULL"),
    db.prepare("UPDATE shop_sales_sync SET next_day=NULL, refreshed_at=NULL, last_run=NULL, last_error=NULL, lease=0"),
    db.prepare("UPDATE meta SET v=0 WHERE k='wholesaleCatalogueCount'"),
  ]);
  return true;
}

/* ---------- the steps ---------- */

async function readState(db: Env["DB"]): Promise<{ state: SeedState | null; lease: number }> {
  const [, { results }] = await db.batch<{ data: string; lease: number }>([db.prepare(STATE_TABLE), db.prepare("SELECT data, lease FROM staging_seed WHERE id=1")]);
  return results[0] ? { state: JSON.parse(results[0].data), lease: results[0].lease } : { state: null, lease: 0 };
}
const busy = () => new ApiError(409, "seed_busy", "Another step is still running. This carries on by itself in a moment.");

async function start(env: Env, body: Record<string, unknown>): Promise<SeedState> {
  const { password, again } = body;
  if (typeof password !== "string" || password.length < MIN_SAMPLE_PASSWORD) throw invalid(`Choose a password of at least ${MIN_SAMPLE_PASSWORD} characters.`);
  if (password.length > 128) throw invalid("Passwords can be up to 128 characters.");
  const { state, lease } = await readState(env.DB);
  if (lease > Date.now()) throw busy();
  if (state && again !== true) throw new ApiError(409, "seed_exists", "Staging already has sample data. Use Start again to clear it and fill it afresh.");
  const day = londonToday(), { hash, salt } = await hashPassword(password);
  const next: SeedState = { phase: again === true ? "clearing" : "filling", unit: 0, total: plan().length, label: again === true ? "Clearing" : "People", day, at: Date.now(), hash, salt };
  await env.DB.prepare("INSERT INTO staging_seed (id, data, lease) VALUES (1, ?, 0) ON CONFLICT(id) DO UPDATE SET data=excluded.data, lease=0").bind(JSON.stringify(next)).run();
  return next;
}

async function step(raw: Env, ctx: ExecutionContext, site: SiteFetch, admin: { id: string; name: string }): Promise<SeedState & { queries: number }> {
  const counter = counted(raw.DB), before = counter.used, lease = Date.now() + LEASE_MS;
  if (!(await readState(raw.DB)).state) throw invalid("Press Fill with sample data first.");
  const claimed = await raw.DB.prepare("UPDATE staging_seed SET lease=? WHERE id=1 AND lease<? RETURNING data").bind(lease, Date.now()).first<{ data: string }>();
  if (!claimed) throw busy();
  const state = JSON.parse(claimed.data) as SeedState;
  const save = (release: boolean) => raw.DB.prepare("UPDATE staging_seed SET data=?, lease=? WHERE id=1 AND lease=?").bind(JSON.stringify(state), release ? 0 : lease, lease).run();
  // No mail key while filling, so hundreds of made-up events don't fill the saved emails (a few calls ask for one), and
  // no limit on how much one person writes in 15 minutes.
  const env = { ...raw, DB: counter.db, RESEND_API_KEY: undefined, WRITE_LIMIT_PER_15_MIN: "100000" } as unknown as Env;
  try {
    if (state.phase === "clearing") {
      if (await clearSome(env.DB)) { state.phase = "filling"; state.unit = 0; state.label = "People"; }
    } else if (state.phase === "filling") {
      const units = plan(), seeder = new Seeder(env, site, ctx, admin, state);
      state.total = units.length;
      while (state.unit < units.length && counter.used - before < STEP_QUERIES) {
        const unit = units[state.unit];
        try { await unit.run(seeder); }
        catch (error) {
          console.error(JSON.stringify({ event: "staging_seed_failed", unit: unit.label, error: String((error as Error)?.message) }));
          throw new ApiError(500, "seed_failed", `${unit.label}: ${(error as Error)?.message || "something went wrong"}`);
        }
        state.unit++;
        state.label = units[state.unit]?.label ?? "Done";
      }
      if (state.unit >= units.length) { state.phase = "done"; delete state.hash; delete state.salt; }
    }
  } finally { await save(true); }
  return { ...state, queries: counter.used - before };
}

/** What the page and its script may know: never the hash. */
const shown = ({ phase, unit, total, label, at }: SeedState) => ({ phase, unit, total, label, at });

export async function seedStatus(env: Env) {
  const { state } = await readState(env.DB);
  return state && shown(state);
}

/** POST /staging/data, after src/staging.ts has checked that this is staging, a signed-in admin and the page's own request. */
export async function seedRequest(req: Request, env: Env, ctx: ExecutionContext, site: SiteFetch): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  try {
    if (!STAGING) throw new ApiError(404, "not_found", "Not found.");
    const user = await sessionUser(req, env);
    if (user?.role !== "admin") throw new ApiError(403, "permission_denied", "Admins only.");
    const body = await readJson<Record<string, unknown>>(req, 2048);
    if (body?.action === "start") return Response.json(shown(await start(env, body)), { headers });
    if (body?.action === "step") {
      const done = await step(env, ctx, site, user);
      return Response.json({ ...shown(done), queries: done.queries }, { headers });
    }
    throw invalid("Choose Fill with sample data or Start again.");
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return Response.json({ code: error.code, message: error.message }, { status: error.status, headers });
  }
}
