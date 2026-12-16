// The db API behind claude-shim.js (docs/runtime-api.md).
import { ApiError, Env, SQL_NOW_MS, invalid, readJson, json } from "./http";
import { checkShape } from "./validate";
import { checkSummary, siteSummary, summaryCollections } from "./summary";
import { parseCollectionPath, parseWebDocPath, encodeDoc, deepMerge, canonical, resolveOps } from "./paths";
import type { StaffSession, User } from "./auth";
import { type StaffWritePermission, staffWritePermission, isStaffRecordPath, recordId, requireDelete, requireOwnSignature, requireOwnStaffRecord, requireStaffDayRules, requireWrite } from "./access";
import { canReadEmployeeDoc, docCollection, employeeCollection, employeeData, employeeReadFilter, protectEmployeeWrite } from "./employeePrivacy";
import { isDay } from "./rota/util";

const BUMP_SEQ = "UPDATE meta SET v = v + 1 WHERE k = 'seq'";
const CUR_SEQ = "(SELECT v FROM meta WHERE k = 'seq')";

interface Row {
  data: string | null;
  deleted: number;
  seq: number;
  employee_privacy_version: number | null;
}

async function storedDoc(env: Env, path: string) {
  const row = await env.DB.prepare("SELECT data, deleted, seq, employee_privacy_version FROM docs WHERE path = ?").bind(path).first<Row>();
  const live = row && !row.deleted && row.data != null;
  return { exists: !!live, data: live ? JSON.parse(row!.data!) : undefined, ver: row ? row.seq : 0, verified: !!live && row.employee_privacy_version === row.seq };
}

export async function getDoc(env: Env, path: string) {
  const { verified, ...result } = await storedDoc(env, path);
  return result;
}

async function getVisibleDoc(env: Env, path: string, user: User) {
  const { verified, ...result } = await storedDoc(env, path), collection = docCollection(path);
  return canReadEmployeeDoc(user, collection, result.data, verified)
    ? { ...result, data: result.data && employeeData(collection, result.data, verified) } : { exists: false, ver: 0 };
}

/*
 * Several devices write at once (docs/runtime-api.md, "Changes from several devices"). Every write gets a new
 * version (the global seq), returned to the writer. A write may say which version it was based on (ifVersion):
 * if the document has changed since, it's refused with 409 `conflict` and the current document, so a device never
 * silently overwrites a change it hasn't seen. ifVersion 0 means "only if it doesn't exist yet".
 */
export interface WriteOpts {
  ifVersion?: number;
  guardVer?: number;
  employeePrivacyVerified?: boolean;
  permission?: StaffWritePermission;
}

// Authorisation can change while reading a large body or waiting for a write
// slot. Check both the version allocation and the mutation in the same batch.
// RETURNING avoids a third statement to look the allocated revision up again.
async function commitDoc(env: Env, opts: WriteOpts, write: D1PreparedStatement) {
  const permission = opts.permission;
  const allocate = env.DB.prepare(BUMP_SEQ + (permission?.sql ?? "") + " RETURNING v");
  const [sequence, result] = await env.DB.batch<{v:number}>([
    permission ? allocate.bind(...permission.args) : allocate, write,
  ]);
  if (!sequence.results.length || (!result.meta.changes && permission)) {
    await permission?.check(env);
    if (!sequence.results.length) throw new ApiError(409, "session_changed", "Reload the diary before saving.");
  }
  return {written: result.meta.changes > 0, version: sequence.results[0].v};
}

function conflict(path: string, cur: { exists: boolean; data?: unknown; ver: number }) {
  return new ApiError(409, "conflict", "Someone else changed this on another device just now. It's been updated here: check it and save again.",
    { path, current: cur });
}
/** Thrown when a staff member's rules were checked against a version that changed before the write: check again. */
class Recheck extends Error {}
// A class of devices can submit a whole closing checklist together. Stagger CAS losers rather than
// making them reread the same revision in lockstep; retain a bounded retry budget for hot pages.
const WRITE_RECHECK_ATTEMPTS = 24;
const pauseForRecheck = (attempt: number) =>
  new Promise<void>(resolve => setTimeout(resolve, Math.random() * Math.min(48, attempt * 8)));

function checkVersion(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Number.isInteger(v) || (v as number) < 0) throw invalid("ifVersion is a document version.");
  return v as number;
}

export async function setDoc(env: Env, path: string, data: unknown, by: string, o: WriteOpts = {}): Promise<number> {
  const p = parseWebDocPath(path, "write");
  const text = encodeDoc(resolveOps(data));
  const base = o.ifVersion ?? o.guardVer;
  // Without a version: create or replace. With one: replace only that version (0: only create).
  const guard = base === 0 ? "WHERE docs.deleted = 1 OR docs.data IS NULL" : "";
  // An upsert's conflict arm never runs on a missing path. Check the
  // requested revision in the source of the insert, in the same statement.
  const revision = base ? " AND EXISTS (SELECT 1 FROM docs WHERE path = ? AND seq = ?)" : "";
  const stmt = env.DB.prepare(
    `INSERT INTO docs (path, collection, doc_id, data, updated_at, source, deleted, seq, updated_by, employee_privacy_version)
     SELECT ?, ?, ?, ?, ${SQL_NOW_MS}, 'web', 0, ${CUR_SEQ}, ?, ${o.employeePrivacyVerified ? CUR_SEQ : "NULL"} WHERE 1${o.permission?.sql ?? ""}${revision}
     ON CONFLICT (path) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, source = 'web',
       deleted = 0, seq = excluded.seq, updated_by = excluded.updated_by, employee_privacy_version = excluded.employee_privacy_version ${guard}`,
  );
  const result = await commitDoc(env, o,
    stmt.bind(p.path, p.collection, p.id, text, by, ...(o.permission?.args ?? []), ...(base ? [p.path, base] : [])));
  if (!result.written) {
    if (o.ifVersion === undefined) throw new Recheck();
    throw conflict(p.path, await getDoc(env, p.path));
  }
  return result.version;
}

/** set() for day and week pages: creates the page, or, when it already exists (another device made it first, or
 * someone sends a whole page), merges into it like update(), so nobody's checks are overwritten. */
export async function setOrMergeDoc(env: Env, path: string, data: unknown, by: string, o: WriteOpts = {}): Promise<number> {
  const p = parseWebDocPath(path, "write");
  const text = encodeDoc(resolveOps(data));
  const base = o.ifVersion ?? o.guardVer;
  const revision = base ? " AND EXISTS (SELECT 1 FROM docs WHERE path = ? AND seq = ?)" : "";
  const result = await commitDoc(env, o, env.DB.prepare(
    `INSERT INTO docs (path, collection, doc_id, data, updated_at, source, deleted, seq, updated_by)
     SELECT ?, ?, ?, ?, ${SQL_NOW_MS}, 'web', 0, ${CUR_SEQ}, ? WHERE 1${o.permission?.sql ?? ""}${revision}
     ON CONFLICT (path) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, source = 'web',
       deleted = 0, seq = excluded.seq, updated_by = excluded.updated_by
     WHERE docs.deleted = 1 OR docs.data IS NULL`,
  ).bind(p.path, p.collection, p.id, text, by, ...(o.permission?.args ?? []), ...(base ? [p.path, base] : [])));
  if (result.written) {
    // Created: a staff member's rules were checked against "no page yet", which still holds.
    return result.version;
  }
  return updateDoc(env, p.path, data, by, o);
}

/** Deep-merges `patch` into an existing doc. Read-merge-write guarded by seq, retried on a concurrent change,
 * so two people ticking boxes on the same day at once both keep their ticks (and list operations in the patch
 * apply to whatever the list holds by then). */
export async function updateDoc(env: Env, path: string, patch: unknown, by: string, o: WriteOpts = {}): Promise<number> {
  const p = parseWebDocPath(path, "write");
  encodeDoc(patch);
  const changes = patch as Record<string, unknown>;
  const editsHandoverItems = (p.collection === "handover" || p.collection.endsWith("/handover")) && Object.hasOwn(changes, "items");
  for (let attempt = 0; attempt < 12; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, Math.random() * 20 * attempt));
    const row = await env.DB.prepare("SELECT data, deleted, seq FROM docs WHERE path = ?").bind(p.path).first<Row>();
    if (!row || row.deleted || row.data == null) {
      if (o.ifVersion) throw conflict(p.path, { exists: false, ver: row?.seq ?? 0 });
      throw new ApiError(404, "not_found", `No document at ${p.path}`);
    }
    if (o.ifVersion !== undefined && row.seq !== o.ifVersion) throw conflict(p.path, { exists: true, data: JSON.parse(row.data), ver: row.seq });
    if (o.guardVer !== undefined && row.seq !== o.guardVer) throw new Recheck();
    const current = JSON.parse(row.data);
    // A clear can land before a queued item edit or while it is saving. Check the same row version the merge will update.
    if (editsHandoverItems && current?.kind === "checklist" && current.cleared?.at)
      throw new ApiError(409, "handover_cleared", "This checklist was cleared before your change could be saved.");
    const text = encodeDoc(deepMerge(current, changes));
    const result = await commitDoc(env, o, env.DB.prepare(
      `UPDATE docs SET data = ?, updated_at = ${SQL_NOW_MS}, source = 'web', seq = ${CUR_SEQ}, updated_by = ?, employee_privacy_version = ${o.employeePrivacyVerified ? CUR_SEQ : "NULL"}
       WHERE path = ? AND seq = ? AND deleted = 0${o.permission?.sql ?? ""}`,
    ).bind(text, by, p.path, row.seq, ...(o.permission?.args ?? [])));
    if (result.written) return result.version;
    if (o.ifVersion !== undefined) throw conflict(p.path, await getDoc(env, p.path));
    if (o.guardVer !== undefined) throw new Recheck();
  }
  throw new ApiError(409, "aborted", "The document is being changed by someone else. Try again.");
}

export async function deleteDoc(env: Env, path: string, by: string, o: WriteOpts = {}): Promise<number> {
  const p = parseWebDocPath(path, "write");
  const base = o.ifVersion ?? o.guardVer;
  const stmt = env.DB.prepare(
    `UPDATE docs SET data = NULL, deleted = 1, updated_at = ${SQL_NOW_MS}, source = 'web', seq = ${CUR_SEQ}, updated_by = ?, employee_privacy_version = NULL
     WHERE path = ? AND deleted = 0${base === undefined ? "" : base === 0 ? " AND 0" : " AND seq = ?"}${o.permission?.sql ?? ""}`,
  );
  const result = await commitDoc(env, o, stmt.bind(by, p.path, ...(base ? [base] : []), ...(o.permission?.args ?? [])));
  if (!result.written && base !== undefined) {
    const cur = await getDoc(env, p.path);
    if (!cur.exists) return cur.ver; // already gone: that's what was asked
    if (o.ifVersion === undefined) throw new Recheck();
    throw conflict(p.path, cur);
  }
  return result.version;
}

interface QuerySpec {
  path: string;
  orderBy?: string;
  dir?: "asc" | "desc";
  limit?: number;
}

const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_LIMIT = 2000;

/** Times a record says something happened (ms). One more than a few minutes ahead of the server's clock can only be
 *  a device whose clock is wrong (pages use the server's time: public/shared/core.js), so it's set to now. List
 *  operations ($op) are left as they are: their times are what later operations find entries by. */
const TIME_KEYS = new Set(["at", "lastAt", "createdAt", "updatedAt", "doneAt", "reportedAt", "importedAt", "checksAt"]);
const FUTURE_SLACK_MS = 5 * 60 * 1000;
function clampFuture(v: unknown, now: number, depth = 0): void {
  if (!v || typeof v !== "object" || depth > 12) return;
  if (!Array.isArray(v) && typeof (v as Record<string, unknown>).$op === "string") return;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (TIME_KEYS.has(k) && typeof x === "number" && x > now + FUTURE_SLACK_MS) (v as Record<string, unknown>)[k] = now;
    else if (x && typeof x === "object") clampFuture(x, now, depth + 1);
  }
}

/** Above this many changes since a device's copy, it gets the whole list again (cheaper than merging). */
const MAX_DELTA = 100;

function checkQuery(q: QuerySpec): QuerySpec {
  const path = parseCollectionPath(q.path);
  if (q.orderBy != null && (typeof q.orderBy !== "string" || !FIELD_RE.test(q.orderBy))) throw invalid("Bad orderBy field.");
  if (q.limit != null && (!Number.isInteger(q.limit) || q.limit < 0)) throw invalid("Bad limit.");
  return { path, orderBy: q.orderBy ?? undefined, dir: q.dir === "desc" ? "desc" : "asc", limit: q.limit ?? undefined };
}

type Doc = { id: string; data: Record<string, unknown>; ver?: number };

/*
 * A collection query, sorted and limited by the database rather than here: the page asks for, say, the latest 400 days
 * of a site, and a collection of a few years' days shouldn't be read in full for that. The order is
 * SQLite's own (missing/null first, then numbers, then text; as the page has always had it), with the id breaking ties.
 * The fields pages sort by (date, week, at) have indexes (migration 8), so this reads only the rows it returns.
 */
function queryStatement(env: Env, collection: string, q: QuerySpec, user?: User): D1PreparedStatement {
  const limit = Math.min(q.limit ?? MAX_LIMIT, MAX_LIMIT);
  const scope = employeeReadFilter(user, collection);
  if (!q.orderBy) {
    return env.DB.prepare(`SELECT doc_id, data, seq, employee_privacy_version FROM docs WHERE collection = ? AND deleted = 0${scope.sql} LIMIT ?`).bind(collection, ...scope.values, limit);
  }
  const dir = q.dir === "desc" ? "DESC" : "ASC";
  // orderBy has been checked against FIELD_RE (letters, digits, _), so it is safe in the SQL; written out like this
  // (not bound) so the query matches the expression indexes.
  return env.DB.prepare(
    `SELECT doc_id, data, seq, employee_privacy_version FROM docs WHERE collection = ? AND deleted = 0${scope.sql}
     ORDER BY json_extract(data, '$.${q.orderBy}') ${dir}, doc_id ${dir} LIMIT ?`,
  ).bind(collection, ...scope.values, limit);
}
type DocRow = { doc_id: string; data: string | null; seq: number; employee_privacy_version: number | null };
const toDocs = (rows: DocRow[], collection: string): Doc[] => rows.map((r) => ({ id: r.doc_id, data: employeeData(collection, JSON.parse(r.data as string), r.employee_privacy_version === r.seq), ver: r.seq }));

export async function queryCollection(env: Env, q: QuerySpec, user?: User) {
  const spec = checkQuery(q);
  return { docs: toDocs((await queryStatement(env, spec.path, spec, user).all<DocRow>()).results, spec.path) };
}

// Inspection reads use the day recorded on the document, regardless of when someone entered it.
// A collection revision also covers tombstones and makes a changed multi-page read retryable.
interface InspectionPeriod {
  from?: unknown;
  to?: unknown;
  after?: { day?: unknown; id?: unknown; version?: unknown } | null;
}

async function inspectionPage(env: Env, rawPath: unknown, rawPeriod: unknown, user: User) {
  const path = parseCollectionPath(rawPath), kind = path.split("/").pop()!;
  if (!["days", "weeks", "reviews", "proveit", "deliveries"].includes(kind)) throw invalid("Choose an inspection record collection.");
  const period = rawPeriod as InspectionPeriod | null;
  if (!period || !isDay(period.from) || !isDay(period.to) || period.from > period.to) throw invalid("Choose a valid inspection period.");
  const byId = kind === "days" || kind === "weeks";
  const after = period.after;
  if (after != null) {
    if (!isDay(after.day) || after.day < period.from || after.day > period.to || typeof after.id !== "string" ||
        after.id.includes("/") || (byId && after.id !== after.day) || typeof after.version !== "number" ||
        !Number.isSafeInteger(after.version) || after.version < 0) throw invalid("Invalid inspection page.");
    parseWebDocPath(path + "/" + after.id, "read");
  }
  const day = byId ? "doc_id" : "json_extract(data,'$.date')";
  const scope = employeeReadFilter(user, path);
  const next = after ? byId ? " AND doc_id > ?" : ` AND (${day}, doc_id) > (?, ?)` : "";
  const cursorValues = after ? byId ? [after.id] : [after.day, after.id] : [];
  const size = 200, byteLimit = 1024 * 1024;
  // Rank a bounded set of keys and byte counts before retrieving their JSON. A few large diary
  // entries can fill a page well before the row limit. The lookahead does not transfer their data.
  const [revision, page] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare("SELECT COALESCE(MAX(seq),0) AS version FROM docs WHERE collection=?").bind(path),
    env.DB.prepare(`WITH candidates AS (
      SELECT doc_id,${day} AS report_day,length(CAST(data AS BLOB)) AS bytes FROM docs
      WHERE collection=? AND deleted=0${scope.sql} AND ${day} BETWEEN ? AND ?${next}
      ORDER BY ${byId ? "doc_id" : day + ",doc_id"} LIMIT ?
    ), sized AS (
      SELECT doc_id,report_day,ROW_NUMBER() OVER (ORDER BY report_day,doc_id) AS position,
        SUM(bytes) OVER (ORDER BY report_day,doc_id ROWS UNBOUNDED PRECEDING) AS total_bytes FROM candidates
    )
    SELECT s.doc_id,s.report_day,s.total_bytes,d.data,d.seq,d.employee_privacy_version
    FROM sized s LEFT JOIN docs d ON d.path=? || '/' || s.doc_id AND s.position<=? AND s.total_bytes<=?
    ORDER BY s.position`).bind(path, ...scope.values, period.from, period.to, ...cursorValues, size + 1, path, size, byteLimit),
  ]);
  const version = Number(revision.results[0].version);
  if (after && version !== after.version) throw new ApiError(409, "inspection_changed", "Records changed while the report was being read. Retry for the latest copy.");
  const rows = page.results as unknown as (DocRow & {report_day: string; total_bytes: number})[];
  const included = rows.filter(row => row.data !== null);
  if (rows.length && !included.length) throw new ApiError(422, "inspection_large", "A record is too large to include in the report.");
  const last = included.at(-1);
  const continuation = last && included.length < rows.length ? {day: last.report_day, id: last.doc_id, version} : null;
  return {docs: toDocs(included, path), bytes: last?.total_bytes ?? 0, next: continuation};
}

interface PollQuery extends QuerySpec {
  key: string;
  delta?: boolean;
  kind: "doc" | "col" | "summary";
  ver?: number;
  from?: string;
  to?: string;
}

const MAX_POLL_QUERIES = 200;

/**
 * One request for all of the page's live subscriptions, in at most three D1 queries however many there are.
 * The client sends the global seq it last saw and each query's version (the highest seq among its rows,
 * tombstones included, so deletes count as changes); only results that changed are sent back.
 */
export async function poll(env: Env, body: { since?: number; queries?: PollQuery[] }, user?: User) {
  const raw = Array.isArray(body.queries) ? body.queries : [];
  if (raw.length > MAX_POLL_QUERIES) throw invalid("Too many queries in one poll.");
  const seqRow = await env.DB.prepare("SELECT v FROM meta WHERE k = 'seq'").first<{ v: number }>();
  const seq = seqRow?.v ?? 0;
  const results: Record<string, unknown> = {};
  if (!raw.length) return { seq, results };

  const queries = raw.map((q) => ({
    key: String(q.key),
    kind: q.kind === "doc" ? ("doc" as const) : q.kind === "summary" ? ("sum" as const) : ("col" as const),
    ver: q.ver,
    spec: q.kind === "doc" || q.kind === "summary" ? null : checkQuery(q),
    sum: q.kind === "summary" ? checkSummary(q as { from?: unknown; to?: unknown }) : null,
    path: q.kind === "doc" ? parseWebDocPath(q.path, "read").path : q.kind === "summary" ? "" : parseCollectionPath(q.path),
    scoped: !!user && user.role !== "admin" && employeeCollection(q.kind === "doc" ? docCollection(String(q.path)) : String(q.path)),
  }));
  // Private snapshots are refreshed even at the same version, purging copies cached under older permissions.
  if (body.since === seq && queries.every(q => typeof q.ver === "number" && !q.scoped)) return { seq, results };

  // One statement; each subquery is a single lookup on the (collection, seq) index or the primary key.
  const verRows = await env.DB.prepare(
    `SELECT CAST(j.key AS INTEGER) AS i,
       CASE json_extract(j.value, '$.k')
         WHEN 'doc' THEN (SELECT COALESCE(MAX(seq), 0) FROM docs WHERE path = json_extract(j.value, '$.p'))
         WHEN 'sum' THEN (SELECT COALESCE(MAX(seq), 0) FROM docs WHERE collection IN (SELECT value FROM json_each(json_extract(j.value, '$.p'))))
         ELSE (SELECT COALESCE(MAX(seq), 0) FROM docs WHERE collection = json_extract(j.value, '$.p'))
       END AS v
     FROM json_each(?) j`,
  ).bind(JSON.stringify(queries.map((q) => ({ k: q.kind, p: q.kind === "sum" ? summaryCollections() : q.path })))).all<{ i: number; v: number }>();
  const vers = new Map(verRows.results.map((r) => [r.i, r.v]));
  const changed = queries.map((q, i) => ({ q, v: vers.get(i) ?? 0 })).filter(({ q, v }) => q.scoped || q.ver !== v);
  if (!changed.length) return { seq, results };

  // Every changed query in one round trip, and the changed single documents together. A collection the device
  // already has (it sends `delta` and the version it holds) gets only the documents changed since, deleted ones
  // as {id, deleted}: one reading at a site is a few hundred bytes for each device, not that site's whole history.
  // Otherwise (or when a delta wouldn't be safe: too many changes, or a deletion in a limited list, which leaves a
  // gap only the full list can fill) the whole query, sorted and limited by the database.
  type Row = DocRow & { deleted: number };
  const colQs = changed.filter(({ q }) => q.kind === "col");
  const wantsDelta = (q: (typeof queries)[number]) => !q.scoped && raw[queries.indexOf(q)]?.delta === true && typeof q.ver === "number" && q.ver > 0;
  const paths = [...new Set(changed.filter(({ q }) => q.kind === "doc").map(({ q }) => q.path))];
  const stmts = colQs.map(({ q }) => wantsDelta(q)
    ? env.DB.prepare("SELECT doc_id, data, seq, deleted, employee_privacy_version FROM docs WHERE collection = ? AND seq > ? ORDER BY seq LIMIT ?").bind(q.path, q.ver, MAX_DELTA + 1)
    : queryStatement(env, q.path, q.spec!, user));
  if (paths.length) stmts.push(env.DB.prepare("SELECT path, data, seq, employee_privacy_version FROM docs WHERE deleted = 0 AND path IN (SELECT value FROM json_each(?))").bind(JSON.stringify(paths)));
  async function readSummaries() {
    const summaries: [string, { ver: number; summary: Awaited<ReturnType<typeof siteSummary>> }][] = [];
    for (const { q, v } of changed) if (q.kind === "sum") summaries.push([q.key, { ver: v, summary: await siteSummary(env, q.sum!) }]);
    return summaries;
  }
  const [out, summaries] = await Promise.all([stmts.length ? env.DB.batch(stmts) : [], readSummaries()]);
  const byPath = new Map<string, { data: Record<string, unknown>; verified: boolean }>();
  if (paths.length) for (const r of out[out.length - 1].results as { path: string; data: string; seq: number; employee_privacy_version: number | null }[])
    byPath.set(r.path, { data: JSON.parse(r.data), verified: r.employee_privacy_version === r.seq });
  const again: { q: (typeof queries)[number]; v: number }[] = [];
  colQs.forEach(({ q, v }, i) => {
    const rows = out[i].results as Row[];
    if (!wantsDelta(q)) { results[q.key] = { ver: v, docs: toDocs(rows, q.path) }; return; }
    if (rows.length > MAX_DELTA || (q.spec!.limit != null && rows.some((r) => r.deleted))) { again.push({ q, v }); return; }
    results[q.key] = { ver: v, delta: rows.map((r) => (r.deleted ? { id: r.doc_id, ver: r.seq, deleted: true } : { id: r.doc_id, ver: r.seq, data: employeeData(q.path, JSON.parse(r.data!), r.employee_privacy_version === r.seq) })) };
  });
  if (again.length) {
    const full = await env.DB.batch(again.map(({ q }) => queryStatement(env, q.path, q.spec!, user)));
    again.forEach(({ q, v }, i) => { results[q.key] = { ver: v, docs: toDocs(full[i].results as Row[], q.path) }; });
  }
  for (const { q, v } of changed) if (q.kind === "doc") {
    const record = byPath.get(q.path), collection = docCollection(q.path);
    const visible = !user || canReadEmployeeDoc(user, collection, record?.data, record?.verified);
    results[q.key] = visible ? { ver: v, exists: !!record, data: record && employeeData(collection, record.data, record.verified), docVer: v } : { ver: 0, exists: false, docVer: 0 };
  }
  for (const [key, summary] of summaries) results[key] = summary;
  return { seq, results };
}

/** Names for the "by" ids on records: web:<name> → name; u_… (people from the old Claude diary) → config/people. */
export async function profiles(env: Env, ids: unknown) {
  if (!Array.isArray(ids)) throw invalid("ids must be an array.");
  const out: Record<string, { name: string }> = {};
  let people: Record<string, unknown> | null = null;
  for (const id of ids.slice(0, 500)) {
    if (typeof id !== "string") continue;
    if (id.startsWith("web:")) {
      out[id] = { name: id.slice(4) };
      continue;
    }
    if (people == null) people = (await getDoc(env, "config/people")).data ?? {};
    const n = people![id];
    out[id] = { name: typeof n === "string" ? n : "" };
  }
  return out;
}

const MAX_BODY = 300 * 1024;

const diaryLondonDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });

/** Historical corrections must retain the original reading, including when a cached older page sends a plain update. */
function requireHistoricalTemperatureAmendment(day: string, patch: Record<string, any>, previous: Record<string, any> | undefined): void {
  if (!Object.hasOwn(patch, "temps") || day >= diaryLondonDate.format(new Date()) || !previous?.temps) return;
  for (const [unit, record] of Object.entries(previous.temps as Record<string, any>)) {
    const before = record?.am;
    if (!before || before.v == null && !before.was) continue;
    const nextUnit = patch.temps == null ? null : patch.temps[unit];
    if (nextUnit === undefined) continue;
    const next = nextUnit == null ? null : nextUnit.am;
    if (next === undefined) continue;
    const current = next && !Object.hasOwn(next, "v") ? before.v : next?.v ?? null;
    const first = before.was ?? { v: before.v, by: before.by, at: before.at };
    const firstIntact = next?.was === undefined ? !!before.was : canonical(next.was) === canonical(first);
    const unchanged = canonical(current) === canonical(before.v);
    if (unchanged && next && (next.was === undefined || firstIntact)) continue;
    if (!next || typeof next !== "object" || !firstIntact || next.amended !== true || typeof next.note !== "string" || !next.note.trim())
      throw new ApiError(409, "temperature_amendment_required", "Reload and use Temperature log to change this historical reading. Its original value and your reason must be kept.");
  }
}

/** Routes /api/db/<op> for a signed-in person. Writes are checked against their role. */
/** Write check: the role rules in access.ts, plus staff writing their own Staff training record. */
async function requireWriteDoc(env: Env, user: User, op: "set" | "update" | "delete", path: unknown, data: any, createOnly: boolean): Promise<number | undefined> {
  if (op === "delete") requireDelete(user, path);
  const parsed = parseWebDocPath(path, "write"), privateRecord = employeeCollection(parsed.collection);
  const kind = parsed.collection.split("/").pop();
  const checkFields = kind === "days" ? ["temps", "opening", "closing"] : kind === "weeks" ? ["items"] : [];
  const checks = op !== "delete" && data && typeof data === "object" && !Array.isArray(data)
    && checkFields.some(key => Object.hasOwn(data, key));
  const taskIfLatest = op === "update" && ["cleaning", "extras", "fire"].includes(kind ?? "")
    && data && typeof data === "object" && (Object.hasOwn(data, "taskIfLatest") || Object.hasOwn(data, "taskIfNotNewer"));
  // A create-only handover cannot replace a live note. Check the signature
  // against a new record and let the atomic insert reject an occupied path.
  const cur = createOnly && kind === "handover" && !privateRecord
    ? { exists: false, data: undefined, ver: 0, verified: false }
    : user.role === "staff" || privateRecord || checks || taskIfLatest ? await storedDoc(env, parsed.path) : null;
  if (user.role !== "admin" && isStaffRecordPath(path) && parsed.id.startsWith("employee-") && parsed.id !== "employee-" + user.id && !cur?.exists)
    throw new ApiError(403, "permission_denied", "Create a training record for your own employee account.");
  if (privateRecord) await protectEmployeeWrite(env, user, parsed.collection, op, cur?.data, data, cur?.verified);
  if (user.role !== "admin" && cur && isStaffRecordPath(path)) requireOwnStaffRecord(user, op, cur.data, data);
  else requireWrite(user, path);
  if (cur && op !== "delete") {
    const p = parseWebDocPath(path, "write");
    requireOwnSignature(user, p.collection, data, cur.data, canonical);
    requireStaffDayRules(user, p.collection, p.id, data, cur.data, canonical);
  }
  if (checks && kind === "days" && cur?.exists) requireHistoricalTemperatureAmendment(parsed.id, data, cur.data);
  // A queued check can apply after a signature from another device even if it was typed before that signature.
  // Stamp the applied correction and guard against sign-off racing this check for every writer role.
  if (checks && cur?.data?.signed && !Object.hasOwn(data, "signed")) {
    const merged = deepMerge(cur.data, data) as Record<string, any>;
    if (checkFields.some(key => canonical(merged[key]) !== canonical(cur.data?.[key])))
      data.checksAt = Math.max(Date.now(), (Number(cur.data.signed.at) || 0) + 1);
    else delete data.checksAt; // an unchanged reading or check must not invalidate the signature
  }
  if (taskIfLatest) {
    const notNewer = Object.hasOwn(data, "taskIfNotNewer");
    const expected = notNewer ? data.taskIfNotNewer : data.taskIfLatest;
    delete data.taskIfLatest; // transient guards, not recorded fields
    delete data.taskIfNotNewer;
    if (expected !== null && (typeof expected !== "number" || !Number.isFinite(expected))) throw invalid("Choose the task completion to undo.");
    const latest = cur?.data?.lastAt ?? null;
    if (notNewer ? latest !== null && latest > expected : latest !== expected) {
      // Still remove/reinstate the chosen entry, without resetting a more recent completion.
      delete data.lastAt;
      delete data.lastBy;
      delete data.lastSet;
    }
  }
  return cur ? cur.ver : undefined;
}

// Day and week pages are only ever added to: a set on one that already exists merges (setOrMergeDoc).
const isPagePath = (path: unknown) => typeof path === "string" && ["days", "weeks"].includes(path.split("/").slice(-2, -1)[0]);

export async function handleDb(req: Request, env: Env, op: string, session: StaffSession): Promise<Response> {
  const {user} = session;
  if (req.method !== "POST") throw new ApiError(405, "invalid_argument", "Use POST.");
  const body = await readJson<any>(req, op === "poll" ? 64 * 1024 : MAX_BODY);
  switch (op) {
    case "get":
      return json(await getVisibleDoc(env, parseWebDocPath(body.path, "read").path, user));
    case "query":
      return json(body.inspectionPeriod !== undefined
        ? await inspectionPage(env, body.path, body.inspectionPeriod, user) : await queryCollection(env, body, user));
    case "poll":
      return json(await poll(env, body, user));
    case "profiles":
      return json(await profiles(env, body.ids));
    case "set":
    case "update":
    case "delete": {
      const o: WriteOpts = { ifVersion: checkVersion(body.ifVersion), permission: await staffWritePermission(req, env, user, "diary", session) };
      const originalData = op === "set" ? body.data : op === "update" ? body.patch : undefined;
      if (originalData) clampFuture(originalData, Date.now());
      // A guarded write is checked against the document as it is; if it changes before the write lands,
      // it's checked again against the new one (so a sign-off made meanwhile can't be undone by a stale check).
      for (let attempt = 0; ; attempt++) {
        if (attempt) await pauseForRecheck(attempt);
        // Preserved metadata is a default, never explicit admin intent on a later retry.
        const data = originalData === undefined ? undefined : JSON.parse(JSON.stringify(originalData));
        const checked = await requireWriteDoc(env, user, op, body.path, data, op === "set" && o.ifVersion === 0);
        // After the permission check (so staff still get permission_denied). Day and week pages merge on set, so
        // their set is checked like an update (only what it sends).
        if (attempt === 0 && op !== "delete") checkShape(parseWebDocPath(body.path, "write").collection, data, op === "set" && !isPagePath(body.path) ? "whole" : "patch");
        try {
          if (checked !== undefined && o.ifVersion && o.ifVersion !== checked)
            throw conflict(body.path, await getDoc(env, body.path));
          const g = { ...o, guardVer: checked, employeePrivacyVerified: employeeCollection(docCollection(body.path)) };
          const ver = op === "set" ? await (isPagePath(body.path) ? setOrMergeDoc : setDoc)(env, body.path, data, recordId(user), g)
            : op === "update" ? await updateDoc(env, body.path, data, recordId(user), g)
            : await deleteDoc(env, body.path, recordId(user), g);
          return json({ ok: true, ver });
        } catch (e) {
          if (e instanceof ApiError && e.code === "conflict" && employeeCollection(docCollection(body.path))) {
            // Ownership can change after the initial check. Never leak the new owner's data in a CAS error.
            const latest = await getVisibleDoc(env, body.path, user);
            if (!latest.exists && user.role !== "admin") throw new ApiError(403, "permission_denied", "This private record is no longer available to this account.");
            throw conflict(body.path, latest);
          }
          if (!(e instanceof Recheck) || attempt + 1 >= WRITE_RECHECK_ATTEMPTS) {
            if (e instanceof Recheck) throw new ApiError(409, "aborted", "The document is being changed by someone else. Try again.");
            throw e;
          }
        }
      }
    }
  }
  throw new ApiError(404, "not_found", "Unknown API route.");
}

export const WRITE_OPS = new Set(["set", "update", "delete"]);
