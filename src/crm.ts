import { crmInsights } from "./crmInsights";
import { crmExternalId } from "./crmRetail";
import { crmSources, syncCrm } from "./crmSync";
import type { CrmMode, CrmOrder, CrmSource } from "./crmTypes";
import { ApiError, invalid, json, readJson, type Env } from "./http";

type SegmentSource = "all" | CrmSource;
type SegmentRule = "customers" | "never_ordered" | "recent" | "lapsed" | "outstanding";
type Segment = { id: string; name: string; source: SegmentSource; rule: SegmentRule; system: boolean };
type Actor = { id: string; name: string };
type DbProfile = {
  source: CrmSource; mode: CrmMode; external_id: string; name: string; sort_name: string; email: string | null;
  status: string; order_count: number; last_order_at: number | null; net_paid_pence: number | null;
  outstanding_pence: number | null; orders_json: string;
};

const DAY = 86_400_000;
const directoryPageSize = 30;
function crmView(env: Env) {
  const mode = env.CRM_CONSUMER_LIVE === "1" ? "" : " AND (s.id <> 'consumer' OR s.mode='preview')";
  return `FROM crm_sources s JOIN crm_profiles p ON p.source=s.id AND p.generation=s.active_generation${mode}`;
}
const columns = `p.source,s.mode,p.external_id,p.name,p.sort_name,p.email,p.status,
  p.order_count,p.last_order_at,p.net_paid_pence,p.outstanding_pence`;
const sourceNames = new Set(["all", "consumer", "wholesale"]);
const builtInSegments: Segment[] = [
  { id: "all-customers", name: "All customers", source: "all", rule: "customers", system: true },
  { id: "first-order", name: "Yet to order", source: "all", rule: "never_ordered", system: true },
  { id: "recent-buyers", name: "Recent order activity", source: "all", rule: "recent", system: true },
  { id: "lapsed-buyers", name: "Due for a follow-up", source: "all", rule: "lapsed", system: true },
  { id: "outstanding-balance", name: "Outstanding balance", source: "wholesale", rule: "outstanding", system: true },
];

const missing = () => new ApiError(404, "not_found", "This CRM record could not be found.");
const customerId = (row: DbProfile) => row.source + ":" + row.external_id;
const customerSummary = (row: DbProfile) => ({
  id: customerId(row), source: row.source, mode: row.mode, name: row.name, email: row.email,
  status: row.status, orderCount: row.order_count, lastOrderAt: row.last_order_at,
  netPaidPence: row.net_paid_pence, outstandingPence: row.outstanding_pence,
});

function encodeCursor(value: { name: string; source: string; id: string }) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
function decodeCursor(value: string | null) {
  if (!value) return null;
  if (!/^[A-Za-z0-9_-]{1,2400}$/.test(value)) throw invalid("Check the customer list cursor.");
  try {
    const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), character => character.charCodeAt(0));
    const row = JSON.parse(new TextDecoder().decode(bytes));
    if (row && typeof row.name === "string" && row.name.length <= 480 && /^[a-z]+$/.test(row.source)
      && ["consumer", "wholesale"].includes(row.source) && crmExternalId.test(row.id) && typeof row.id === "string") {
      return row as { name: string; source: CrmSource; id: string };
    }
  } catch { /* A malformed cursor is a bad request. */ }
  throw invalid("Check the customer list cursor.");
}

async function customerDirectory(env: Env, query: URLSearchParams) {
  const source = query.get("source") || "all";
  const q = (query.get("q") || "").trim().toLowerCase();
  if (!sourceNames.has(source) || q.length > 120 || /[\u0000-\u001f\u007f]/.test(q)) throw invalid("Check the customer search filters.");
  const cursor = decodeCursor(query.get("cursor"));
  const where: string[] = [];
  const values: Array<string | number> = [];
  if (source !== "all") { where.push("p.source=?"); values.push(source); }
  if (q) {
    where.push("(instr(p.sort_name,?)>0 OR instr(lower(p.email),?)>0 OR instr(lower(p.external_id),?)>0)");
    values.push(q, q, q);
  }
  if (cursor) {
    where.push("(p.sort_name,p.source,p.external_id)>(?,?,?)");
    values.push(cursor.name, cursor.source, cursor.id);
  }
  const { results } = await env.DB.prepare(`
    SELECT ${columns} ${crmView(env)} ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY p.sort_name,p.source,p.external_id LIMIT ?
  `).bind(...values, directoryPageSize + 1).all<DbProfile>();
  const visible = results.slice(0, directoryPageSize);
  const last = visible.at(-1);
  return {
    customers: visible.map(customerSummary),
    nextCursor: results.length > directoryPageSize && last
      ? encodeCursor({ name: last.sort_name, source: last.source, id: last.external_id }) : null,
  };
}

async function customerDetail(env: Env, id: string) {
  const separator = id.indexOf(":");
  if (separator < 1) throw missing();
  const source = id.slice(0, separator), externalId = id.slice(separator + 1);
  if (!["consumer", "wholesale"].includes(source) || !crmExternalId.test(externalId)) throw missing();
  const row = await env.DB.prepare(`SELECT ${columns},p.orders_json ${crmView(env)}
    WHERE p.source=? AND p.external_id=?`).bind(source, externalId).first<DbProfile>();
  if (!row) throw missing();
  const orders: CrmOrder[] = JSON.parse(row.orders_json);
  return { customer: { ...customerSummary(row), orders, insights: crmInsights(row.source, row.mode, orders),
    permissions: { marketing: "unverified" } } };
}

async function overview(env: Env) {
  const now = Date.now();
  const [sources, recent, followUps] = await Promise.all([
    crmSources(env),
    env.DB.prepare(`SELECT COUNT(*) AS count ${crmView(env)} WHERE s.mode='live' AND p.last_order_at>=?`)
      .bind(now - 30 * DAY).first<{ count: number }>(),
    env.DB.prepare(`SELECT ${columns},
      CASE WHEN p.outstanding_pence > 0 THEN 'Outstanding invoice balance' ELSE 'No order in the last 60 days' END AS reason
      ${crmView(env)} WHERE s.mode='live' AND p.status IN ('Active','active') AND
        (p.outstanding_pence>0 OR p.last_order_at<?) ORDER BY p.outstanding_pence>0 DESC,p.last_order_at ASC,p.external_id LIMIT 8`)
      .bind(now - 60 * DAY).all<DbProfile & { reason: string }>(),
  ]);
  return {
    sources, totalProfiles: sources.reduce((sum, source) => sum + source.count, 0),
    recentAccounts: recent?.count ?? 0,
    followUps: followUps.results.map(row => ({
      id: customerId(row), source: row.source, name: row.name, reason: row.reason, lastOrderAt: row.last_order_at,
    })),
  };
}

function segmentFilter(segment: Segment, now: number): [string, Array<string | number>] {
  const conditions: string[] = [];
  const values: Array<string | number> = [];
  if (segment.source !== "all") { conditions.push("p.source=?"); values.push(segment.source); }
  switch (segment.rule) {
    case "never_ordered": conditions.push("p.order_count=0"); break;
    case "recent": conditions.push("p.last_order_at>=?"); values.push(now - 30 * DAY); break;
    case "lapsed": conditions.push("p.last_order_at<?"); values.push(now - 60 * DAY); break;
    case "outstanding": conditions.push("p.outstanding_pence>0"); break;
  }
  return [conditions.length ? " WHERE " + conditions.join(" AND ") : "", values];
}

async function listSegments(env: Env) {
  const { results } = await env.DB.prepare("SELECT id,name,source,rule FROM crm_segments ORDER BY created_at DESC,id LIMIT 100")
    .all<Omit<Segment, "system">>();
  const segments = [...builtInSegments, ...results.map(row => ({ ...row, system: false }))];
  // Only two source rows and five supported conditions. Aggregate each combination once.
  const now = Date.now();
  const counts = await env.DB.prepare(`SELECT p.source,COUNT(*) AS customers,
    SUM(p.order_count=0) AS never_ordered, SUM(COALESCE(p.last_order_at>=?,0)) AS recent,
    SUM(COALESCE(p.last_order_at<?,0)) AS lapsed, SUM(COALESCE(p.outstanding_pence>0,0)) AS outstanding
    ${crmView(env)} GROUP BY p.source`).bind(now - 30 * DAY, now - 60 * DAY).all<{ source: CrmSource } & Record<SegmentRule, number>>();
  return { segments: segments.map(segment => ({
    ...segment, count: counts.results.reduce((sum, row) => sum + (segment.source === "all" || row.source === segment.source ? row[segment.rule] : 0), 0),
  })) };
}

function audit(env: Env, actor: Actor, text: string) {
  return env.DB.prepare("INSERT INTO audit_log (at,kind,actor,text) VALUES (?,'crm',?,?)").bind(Date.now(), actor.name, text);
}

function field(value: unknown, max: number, label: string, multiline = false) {
  if (typeof value !== "string" || !value.trim() || value.length > max ||
    (multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(value)) {
    throw invalid(`Check the ${label}.`);
  }
  return value.trim();
}

async function fields(req: Request, keys: string[], maxBytes = 4096) {
  const body = await readJson<Record<string, unknown>>(req, maxBytes);
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some(key => !keys.includes(key))) {
    throw invalid("Check the CRM form fields.");
  }
  return body;
}

async function createSegment(req: Request, env: Env, actor: Actor) {
  const body = await fields(req, ["name", "source", "rule"]);
  const name = field(body.name, 80, "segment name");
  if (typeof body.source !== "string" || !sourceNames.has(body.source) || !builtInSegments.some(segment => segment.rule === body.rule)) {
    throw invalid("Choose a source and a supported segment rule.");
  }
  if (body.rule === "outstanding" && body.source === "consumer") throw invalid("Outstanding balances are available for wholesale accounts.");
  const id = crypto.randomUUID();
  const [insert] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO crm_segments (id,name,source,rule,created_at,created_by)
      SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM crm_segments)<100`).bind(id, name, body.source, body.rule, Date.now(), actor.id),
    env.DB.prepare(`INSERT INTO audit_log (at,kind,actor,text)
      SELECT ?,'crm',?,'Saved CRM segment' WHERE EXISTS (SELECT 1 FROM crm_segments WHERE id=?)`).bind(Date.now(), actor.name, id),
  ]);
  if (!insert.meta.changes) throw new ApiError(409, "segment_limit", "Remove a saved segment before creating another.");
  return json({ id }, 201);
}

async function deleteSegment(env: Env, id: string, actor: Actor) {
  const [remove] = await env.DB.batch([
    env.DB.prepare("DELETE FROM crm_segments WHERE id=?").bind(id),
    env.DB.prepare(`INSERT INTO audit_log (at,kind,actor,text) SELECT ?,'crm',?,'Removed CRM segment' WHERE changes()>0`)
      .bind(Date.now(), actor.name),
  ]);
  if (!remove.meta.changes) throw missing();
  return json({ id });
}

async function createDraft(req: Request, env: Env, actor: Actor) {
  const data = await fields(req, ["segmentId", "subject", "body"], 32 * 1024);
  const segmentId = field(data.segmentId, 120, "segment");
  const subject = field(data.subject, 150, "subject");
  const body = field(data.body, 6000, "message", true);
  const system = builtInSegments.find(item => item.id === segmentId);
  const saved = system ? null : await env.DB.prepare("SELECT id,name,source,rule FROM crm_segments WHERE id=?")
    .bind(segmentId).first<Omit<Segment, "system">>();
  const segment = system || (saved && { ...saved, system: false });
  if (!segment) throw missing();
  const [filter, values] = segmentFilter(segment, Date.now());
  const id = crypto.randomUUID();
  const at = Date.now();
  const [insert] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO crm_drafts (id,segment_id,segment_name,subject,body,created_at,created_by,matched_count)
      SELECT ?,?,?,?,?,?,?,(SELECT COUNT(*) ${crmView(env)}${filter}) WHERE (?=1 OR EXISTS (SELECT 1 FROM crm_segments WHERE id=?))
        AND (SELECT COUNT(*) FROM crm_drafts)<500
      RETURNING matched_count AS matchedCount`)
      .bind(id, segment.id, segment.name, subject, body, at, actor.id, ...values, Number(segment.system), segment.id),
    env.DB.prepare(`INSERT INTO audit_log (at,kind,actor,text)
      SELECT ?,'crm',?,'Saved CRM campaign draft' WHERE EXISTS (SELECT 1 FROM crm_drafts WHERE id=?)`).bind(at, actor.name, id),
  ]);
  if (!insert.meta.changes) throw new ApiError(409, "draft_unavailable", "This segment changed or the draft limit was reached.");
  return json({ id, matchedCount: (insert.results[0] as { matchedCount: number }).matchedCount, eligibleCount: 0 }, 201);
}

export async function handleCrm(req: Request, env: Env, route: string, actor: Actor): Promise<Response> {
  const { origin, searchParams } = new URL(req.url);
  if (req.method !== "GET" && req.headers.get("origin") !== origin) {
    throw new ApiError(403, "bad_origin", "Make CRM changes from the Admin site.");
  }
  const customer = /^customers\/([^/]+)$/.exec(route);
  const segment = /^segments\/([0-9a-f-]{36})$/.exec(route);
  const draft = /^drafts\/([0-9a-f-]{36})$/.exec(route);
  if (req.method === "GET") {
    if (route === "overview" || route === "") return json(await overview(env));
    if (route === "customers") return json(await customerDirectory(env, searchParams));
    if (customer) {
      let id: string;
      try { id = decodeURIComponent(customer[1]); } catch { throw missing(); }
      return json(await customerDetail(env, id));
    }
    if (route === "segments") return json(await listSegments(env));
    if (route === "drafts") {
      const records = await env.DB.prepare(`SELECT id,segment_id AS segmentId,segment_name AS segmentName,subject,body,
        created_at AS createdAt,matched_count AS matchedCount,0 AS eligibleCount FROM crm_drafts ORDER BY created_at DESC,id LIMIT 40`).all();
      return json({ drafts: records.results });
    }
  }
  if (req.method === "POST") {
    if (route === "segments") return createSegment(req, env, actor);
    if (route === "drafts") return createDraft(req, env, actor);
    if (route === "sync") {
      await fields(req, []);
      const sources = await syncCrm(env, { force: true });
      await audit(env, actor, "Requested CRM data refresh").run();
      return json({ sources });
    }
  }
  if (req.method === "DELETE" && segment) return deleteSegment(env, segment[1], actor);
  if (req.method === "DELETE" && draft) {
    const [remove] = await env.DB.batch([
      env.DB.prepare("DELETE FROM crm_drafts WHERE id=?").bind(draft[1]),
      env.DB.prepare(`INSERT INTO audit_log (at,kind,actor,text) SELECT ?,'crm',?,'Removed CRM draft' WHERE changes()>0`)
        .bind(Date.now(), actor.name),
    ]);
    if (!remove.meta.changes) throw missing();
    return json({ id: draft[1] });
  }
  throw missing();
}
