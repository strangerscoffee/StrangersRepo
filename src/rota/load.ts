// Reading the rota (and what it needs from the diary) from D1, and the shared writes and lookups.
import { invalid, Env } from "../http";
import { toShift } from "./shift";
import { Ctx, Person, ROTA_SITES, Shift, ShiftRow, SiteInfo, TimeOff, WeekRow } from "./types";
import { addDays, cleanDayHours, mondayOf, notFound, nowMs, parseJson } from "./util";

/* ---------- loading what the checks need ---------- */

type SetupRow = { path: string; data: string };
type SiteRow = { site: string; opens_at: string | null; closes_at: string | null; min_people: number; day_hours: string | null };
const setupPaths = ROTA_SITES.filter(s => s.prefix != null).map(s => s.prefix + "settings/main");
const siteReads = (env: Env) => [
  env.DB.prepare(`SELECT path, data FROM docs WHERE deleted = 0 AND path IN (${setupPaths.map(() => "?").join(",")})`).bind(...setupPaths),
  env.DB.prepare("SELECT site, opens_at, closes_at, min_people, day_hours FROM rota_sites"),
];

export async function loadSites(env: Env): Promise<Map<string, SiteInfo>> {
  const [docs, rows] = await env.DB.batch(siteReads(env));
  return sitesOf(docs.results as SetupRow[], rows.results as SiteRow[]);
}

function sitesOf(docs: SetupRow[], rows: SiteRow[]) {
  const out = new Map<string, SiteInfo>();
  for (const s of ROTA_SITES) {
    const doc = s.prefix == null ? null : docs.find((d) => d.path === s.prefix + "settings/main");
    let data: any = null;
    try { data = doc ? JSON.parse(doc.data) : null; } catch { data = null; }
    const r = rows.find((x) => x.site === s.id);
    if (s.adHoc) {
      // Used as needed: on the rota every day, whether or not it has a diary, with no hours or cover to check.
      out.set(s.id, { id: s.id, name: s.name, inUse: true, adHoc: true, closedDays: [], trainingOff: [], opensAt: null, closesAt: null, minPeople: 0, dayHours: {} });
      continue;
    }
    out.set(s.id, {
      id: s.id, name: s.name, inUse: !!data, adHoc: false,
      closedDays: Array.isArray(data?.closedDays) ? data.closedDays.filter((n: unknown) => Number.isInteger(n)) : [],
      trainingOff: Array.isArray(data?.trainingOff) ? data.trainingOff : [],
      opensAt: r?.opens_at ?? null, closesAt: r?.closes_at ?? null, minPeople: r?.min_people ?? 1,
      dayHours: cleanDayHours(parseJson(r?.day_hours, {})),
    });
  }
  return out;
}

type ClosureRow = { collection: string; doc_id: string; reason: string | null };
function closureRead(env: Env, from: string, to: string) {
  const cols = ROTA_SITES.filter((s) => s.prefix != null && !s.adHoc).map((s) => s.prefix + "days");
  return env.DB.prepare(
    `SELECT collection, doc_id, json_extract(data, '$.closed.reason') AS reason FROM docs
     WHERE deleted = 0 AND collection IN (${cols.map(() => "?").join(",")}) AND doc_id BETWEEN ? AND ?
       AND json_type(data, '$.closed') = 'object'`,
  ).bind(...cols, from, to);
}

/** Days marked closed in the diary (Today → closed, or Setup → Closures & holidays), by site: {day: reason}. */
export async function loadClosures(env: Env, from: string, to: string): Promise<Map<string, Record<string, string>>> {
  return closuresOf((await closureRead(env, from, to).all<ClosureRow>()).results);
}

function closuresOf(rows: ClosureRow[]) {
  const out = new Map<string, Record<string, string>>();
  for (const s of ROTA_SITES) out.set(s.id, {});
  for (const row of rows) {
    const site = ROTA_SITES.find((s) => s.prefix != null && s.prefix + "days" === row.collection);
    if (site) out.get(site.id)![row.doc_id] = row.reason || "Closed";
  }
  return out;
}

/** Each person's colour: the nth account made gets the hue n golden angles round the wheel (starting at blue),
 *  so people next to each other in that order are far apart in colour, and a new person never changes anyone's. */
export const personHue = (seq: number) => Math.round(210 + seq * 137.508) % 360;

/** The sites someone can be rota'd at: their primary site first, then the others ticked. */
export const withPrimary = (primary: string | null | undefined, others: string[]) => (primary ? [primary, ...others.filter((s) => s !== primary)] : others);

type PersonRow = {
  id: string; name: string; role: string; contract_min: number | null; contract_max: number | null;
  sites: string | null; pattern: string | null; primary_site: string | null; seq: number; duplicate_first?: number;
};

function peopleRead(env: Env, userId?: string) {
  const columns = "u.id, u.name, u.role, p.contract_min, p.contract_max, p.sites, p.pattern, p.primary_site";
  // Rank all accounts, including inactive accounts and tied creation dates,
  // before the active filter. An individual read only needs one index range.
  if (userId === undefined) return env.DB.prepare(`WITH ranked AS (
      SELECT id,name,name_key,role,active,ROW_NUMBER() OVER (ORDER BY created_at,id)-1 AS seq FROM users
    ) SELECT ${columns},u.seq FROM ranked u LEFT JOIN rota_people p ON p.user_id=u.id
      WHERE u.active=1 ORDER BY u.name_key`);
  // Preserve the original short names in problem descriptions without
  // fetching colleagues' identities, hours or contracts into a staff request.
  return env.DB.prepare(`SELECT ${columns},
      (SELECT COUNT(*) FROM users o WHERE (o.created_at,o.id)<(u.created_at,u.id)) AS seq,
      EXISTS(SELECT 1 FROM users other WHERE other.active=1 AND other.id<>u.id
        AND substr(other.name,1,instr(other.name||' ',' ')-1)=substr(u.name,1,instr(u.name||' ',' ')-1)) AS duplicate_first
    FROM users u LEFT JOIN rota_people p ON p.user_id=u.id WHERE u.active=1 AND u.id=?`).bind(userId);
}

export async function loadPeople(env: Env, userId?: string): Promise<Map<string, Person>> {
  return peopleOf((await peopleRead(env, userId).all<PersonRow>()).results);
}

function peopleOf(rows: PersonRow[]) {
  const out = new Map<string, Person>();
  for (const u of rows) {
    out.set(u.id, {
      id: u.id, name: u.name, role: u.role, contractMin: u.contract_min ?? null, contractMax: u.contract_max ?? null, contractHours: u.contract_max ?? null,
      sites: withPrimary(u.primary_site, parseJson(u.sites, [])), primarySite: u.primary_site || null, pattern: parseJson(u.pattern, {}), hue: personHue(u.seq),
    });
  }
  return out;
}

export async function loadShifts(env: Env, from: string, to: string, userId?: string): Promise<Shift[]> {
  const r = await env.DB.prepare(`SELECT * FROM rota_shifts WHERE day BETWEEN ? AND ?${userId ? " AND user_id = ?" : ""}
    ORDER BY day, start, site, id`).bind(from, to, ...(userId ? [userId] : [])).all<ShiftRow>();
  return r.results.map(toShift);
}

type TimeOffRow = {
  id: string; user_id: string; from_day: string; to_day: string; reason: string; status: string;
  kind: string; from_time: string | null; to_time: string | null;
};

function timeOffRead(env: Env, from: string, to: string, status: string, userId?: string) {
  return env.DB.prepare(
    `SELECT id, user_id, from_day, to_day, reason, status, kind, from_time, to_time FROM rota_time_off
     WHERE status = ? AND from_day <= ? AND to_day >= ?${userId !== undefined ? " AND user_id = ?" : ""} ORDER BY from_day, id`,
  ).bind(status, to, from, ...(userId !== undefined ? [userId] : []));
}

export async function loadTimeOff(env: Env, from: string, to: string, status = "approved", userId?: string): Promise<TimeOff[]> {
  return timeOffOf((await timeOffRead(env, from, to, status, userId).all<TimeOffRow>()).results);
}

function timeOffOf(rows: TimeOffRow[]): TimeOff[] {
  return rows.map((t) => ({ id: t.id, userId: t.user_id, from: t.from_day, to: t.to_day, reason: t.reason, status: t.status, kind:t.kind,fromTime:t.from_time,toTime:t.to_time }));
}

export async function weekRow(env: Env, week: string): Promise<WeekRow | null> {
  return env.DB.prepare("SELECT * FROM rota_weeks WHERE week = ?").bind(week).first<WeekRow>();
}
export async function publishedWeeks(env: Env, from: string, to: string): Promise<Set<string>> {
  const r = await env.DB.prepare("SELECT week FROM rota_weeks WHERE published_at IS NOT NULL AND week BETWEEN ? AND ?")
    .bind(mondayOf(from), to).all<{ week: string }>();
  return new Set(r.results.map((w) => w.week));
}

// Employee reads need both adjacent days for rest checks, and open shifts
// inside this week. Don't even return former assignees' notes or amendments
// to the Worker. UNION ALL keeps each branch on the (user_id, day) index.
function weekShiftRead(env: Env, week: string, userId?: string) {
  const from = addDays(week, -1), to = addDays(week, 7);
  if (userId === undefined) return env.DB.prepare(`SELECT * FROM rota_shifts
    WHERE day BETWEEN ? AND ? ORDER BY day,start,site,id`).bind(from, to);
  return env.DB.prepare(`WITH published AS (
      SELECT 1 FROM rota_weeks WHERE week=?1 AND published_at IS NOT NULL
    )
    SELECT id,site,day,start,end,break_mins,job,user_id,note,updated_at,
      actual_start,actual_end,actual_break,adjust_note,adjusted_by,adjusted_at
    FROM rota_shifts WHERE user_id=?2 AND day BETWEEN ?3 AND ?4 AND EXISTS(SELECT 1 FROM published)
    UNION ALL
    SELECT id,site,day,start,end,break_mins,job,NULL,'',updated_at,NULL,NULL,NULL,NULL,NULL,NULL
    FROM rota_shifts WHERE user_id IS NULL AND day BETWEEN ?1 AND ?5 AND EXISTS(SELECT 1 FROM published)
    ORDER BY day,start,site,id`).bind(week, userId, from, to, addDays(week, 6));
}

/** Publication, people, leave, closures, shifts and optional Admin routine links
 *  must describe the same committed week. One D1 batch gives us that snapshot. */
export async function weekSnapshot(env: Env, week: string, userId?: string, routines?: D1PreparedStatement) {
  const days = Array.from({ length: 7 }, (_, i) => addDays(week, i));
  const [docs, sites, closures, people, shifts, timeOff, state, links] = await env.DB.batch([
    ...siteReads(env), closureRead(env, week, days[6]), peopleRead(env, userId),
    weekShiftRead(env, week, userId), timeOffRead(env, week, days[6], "approved", userId),
    env.DB.prepare(userId === undefined ? "SELECT * FROM rota_weeks WHERE week=?"
      : "SELECT week,published_at,changes FROM rota_weeks WHERE week=?").bind(week),
    ...(routines && userId === undefined ? [routines] : []),
  ]);
  const rows = people.results as PersonRow[];
  const ctx: Ctx = {
    week, days, sites: sitesOf(docs.results as SetupRow[], sites.results as SiteRow[]),
    closures: closuresOf(closures.results as ClosureRow[]), people: peopleOf(rows),
    shifts: (shifts.results as ShiftRow[]).map(toShift), timeOff: timeOffOf(timeOff.results as TimeOffRow[]),
  };
  return { ctx, row: (state.results[0] as WeekRow | undefined) ?? null,
    duplicateName: !!rows[0]?.duplicate_first, links: links?.results };
}

export async function loadCtx(env: Env, week: string): Promise<Ctx> {
  const days = Array.from({ length: 7 }, (_, i) => addDays(week, i));
  const [sites, closures, people, shifts, timeOff] = await Promise.all([
    loadSites(env), loadClosures(env, days[0], days[6]), loadPeople(env),
    loadShifts(env, addDays(week, -1), addDays(week, 7)), loadTimeOff(env, days[0], days[6]),
  ]);
  return { week, days, sites, closures, people, shifts, timeOff };
}

export async function activeUser(env: Env, id: unknown): Promise<string> {
  if (typeof id !== "string" || !id) throw invalid("Choose a person from the list.");
  const u = await env.DB.prepare("SELECT id FROM users WHERE id = ? AND active = 1").bind(id).first();
  if (!u) throw invalid("That person isn't an active account.");
  return id;
}

/** Marks a week changed; once published, each change counts towards "N changes since publishing". */
export function touchWeek(env: Env, week: string, shift?: { id: string; updatedAt: number }) {
  const unchanged = shift ? " WHERE EXISTS (SELECT 1 FROM rota_shifts WHERE id = ? AND updated_at = ?)" : " WHERE 1";
  return env.DB.prepare(
    `INSERT INTO rota_weeks (week, changed_at, changes) SELECT ?, ?, 0${unchanged}
     ON CONFLICT (week) DO UPDATE SET changed_at = excluded.changed_at,
       changes = rota_weeks.changes + CASE WHEN rota_weeks.published_at IS NULL THEN 0 ELSE 1 END`,
  ).bind(week, nowMs(), ...(shift ? [shift.id, shift.updatedAt] : []));
}

export async function getShift(env: Env, id: string): Promise<Shift> {
  const r = await env.DB.prepare("SELECT * FROM rota_shifts WHERE id = ?").bind(id).first<ShiftRow>();
  if (!r) throw notFound("That shift has gone. Refresh and try again.");
  return toShift(r);
}

export async function approvers(env: Env): Promise<string[]> {
  const r = await env.DB.prepare("SELECT name FROM users WHERE active = 1 AND role = 'admin' ORDER BY name_key").all<{ name: string }>();
  return r.results.map((x) => x.name);
}
