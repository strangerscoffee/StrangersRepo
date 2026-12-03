import { handleCrmCampaign } from "./crmCampaigns";
import { builtInSegments, sourceNames, segmentFilter, findSegment, onePaidOrderSQL, type Segment, type SegmentRule } from "./crmSegments";
import { crmView } from "./crmScope";
import { crmDisabled, crmFeatureSQL, crmFeaturesEnabled, getCrmFeatures, requireCrmFeatures, updateCrmFeature } from "./crmFeatures";
import { crmChannels, crmOccasions, crmExampleContext, crmDraftSuggestion, renderCrmMessage } from "./crmMessages";
import { handleCrmFollowups, listCrmFollowups, paidCohort } from "./crmFollowups";
import { handleCrmDelivery } from "./crmDelivery";
import { crmInsights } from "./crmInsights";
import { crmExternalId } from "./crmRetail";
import { crmSources, syncCrm } from "./crmSync";
import type { CrmMode, CrmOrder, CrmSource } from "./crmTypes";
import { ApiError, invalid, json, readJson, type Env } from "./http";

type Actor = { id: string; name: string };
type DbProfile = {
  source: CrmSource; mode: CrmMode; external_id: string; name: string; sort_name: string; email: string | null;
  status: string; order_count: number; last_order_at: number | null; net_paid_pence: number | null;
  outstanding_pence: number | null; orders_json: string;
};

const DAY = 86_400_000;
const directoryPageSize = 30;
const columns = `p.source,s.mode,p.external_id,p.name,p.sort_name,p.email,p.status,
  p.order_count,p.last_order_at,p.net_paid_pence,p.outstanding_pence`;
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
  const [insights, recordedPermission] = await Promise.all([
    crmFeaturesEnabled(env,"insights").then(on => on ? crmInsights(row.source,row.mode,orders) : null),
    row.mode === "live" ? env.DB.prepare(`SELECT 1 FROM crm_delivery_consent c JOIN crm_delivery_contacts d
      USING (source,external_id,channel,destination_hash) LEFT JOIN crm_delivery_optouts u USING (channel,destination_hash)
      WHERE c.source=? AND c.external_id=? AND c.granted=1 AND u.destination_hash IS NULL
      AND (d.channel<>'email' OR d.destination=lower(trim(?))) AND ${crmFeatureSQL("messages")}
      AND EXISTS(SELECT 1 FROM crm_features WHERE id='channel.'||c.channel AND enabled=1)
      AND EXISTS(SELECT 1 FROM crm_features WHERE id='occasion.'||c.occasion AND enabled=1) LIMIT 1`)
      .bind(row.source,row.external_id,row.email).first() : null,
  ]);
  return { customer: { ...customerSummary(row), orders, insights, permissions: { marketing: recordedPermission ? "scoped" : "unverified" } } };
}

async function overview(env: Env) {
  const now = Date.now();
  const [sources, recent, followUps, cohort] = await Promise.all([
    crmSources(env),
    env.DB.prepare(`SELECT COUNT(*) AS count ${crmView(env)} WHERE s.mode='live' AND p.last_order_at>=?`).bind(now-30*DAY).first<{count:number}>(),
    crmFeaturesEnabled(env,"followups").then(on=>on ? listCrmFollowups(env) : []),
    crmFeaturesEnabled(env,"insights","sources.consumer").then(on=>on ? paidCohort(env) : null),
  ]);
  return { sources, totalProfiles:sources.reduce((n,s)=>n+s.count,0), recentAccounts:recent?.count ?? 0, cohort,
    followUps:followUps.filter(row=>row.status==="ready").slice(0,8) };
}

async function listSegments(env: Env) {
  const { results } = await env.DB.prepare("SELECT id,name,source,rule FROM crm_segments ORDER BY created_at DESC,id LIMIT 100")
    .all<Omit<Segment, "system">>();
  const segments = [...builtInSegments, ...results.map(row => ({ ...row, system: false }))];
  // Count each rule once per source, even when many saved audiences reuse it.
  const now = Date.now();
  const counts = await env.DB.prepare(`SELECT p.source,COUNT(*) AS customers,
    SUM(p.order_count=0) AS never_ordered, SUM(COALESCE(p.last_order_at>=?,0)) AS recent,
    SUM(COALESCE(p.last_order_at<?,0)) AS lapsed, SUM(COALESCE(p.outstanding_pence>0,0)) AS outstanding,
    SUM(${onePaidOrderSQL}) AS single_paid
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
  if (body.rule === "single_paid" && body.source === "wholesale") throw invalid("The first paid order audience is for consumer accounts.");
  const id = crypto.randomUUID();
  const [insert] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO crm_segments (id,name,source,rule,created_at,created_by)
      SELECT ?,?,?,?,?,? WHERE ${crmFeatureSQL("segments")} AND (SELECT COUNT(*) FROM crm_segments)<100`).bind(id, name, body.source, body.rule, Date.now(), actor.id),
    env.DB.prepare(`INSERT INTO audit_log (at,kind,actor,text)
      SELECT ?,'crm',?,'Saved CRM segment' WHERE EXISTS (SELECT 1 FROM crm_segments WHERE id=?)`).bind(Date.now(), actor.name, id),
  ]);
  if (!insert.meta.changes) throw new ApiError(409, "segment_limit", "Remove a saved segment before creating another.");
  return json({ id }, 201);
}

async function deleteSegment(env: Env, id: string, actor: Actor) {
  const [remove] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM crm_segments WHERE id=? AND ${crmFeatureSQL("segments")}`).bind(id),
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
  const segment=await findSegment(env,segmentId);
  if (!segment) throw missing();
  if (!segment.system) await requireCrmFeatures(env,"segments");
  const [filter, values] = segmentFilter(segment, Date.now());
  const id = crypto.randomUUID();
  const at = Date.now();
  const [insert] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO crm_drafts (id,segment_id,segment_name,subject,body,created_at,created_by,matched_count)
      SELECT ?,?,?,?,?,?,?,(SELECT COUNT(*) ${crmView(env)}${filter}) WHERE (?=1 OR EXISTS (SELECT 1 FROM crm_segments WHERE id=?))
        AND ${crmFeatureSQL("drafts", ...(segment.system ? [] : ["segments"]))} AND (SELECT COUNT(*) FROM crm_drafts)<500
      RETURNING matched_count AS matchedCount`)
      .bind(id, segment.id, segment.name, subject, body, at, actor.id, ...values, Number(segment.system), segment.id),
    env.DB.prepare(`INSERT INTO audit_log (at,kind,actor,text)
      SELECT ?,'crm',?,'Saved CRM campaign draft' WHERE EXISTS (SELECT 1 FROM crm_drafts WHERE id=?)`).bind(at, actor.name, id),
  ]);
  if (!insert.meta.changes) throw new ApiError(409, "draft_unavailable", "This segment changed or the draft limit was reached.");
  return json({ id, matchedCount: (insert.results[0] as { matchedCount: number }).matchedCount, eligibleCount: null }, 201);
}

export async function handleCrm(req: Request, env: Env, route: string, actor: Actor, ctx?: ExecutionContext): Promise<Response> {
  const { origin, searchParams } = new URL(req.url);
  if (req.method !== "GET" && req.headers.get("origin") !== origin) {
    throw new ApiError(403, "bad_origin", "Make CRM changes from the Admin site.");
  }
  if (req.method === "GET" && route === "features") return json(await getCrmFeatures(env));
  const feature = /^features\/([a-z.-]+)$/.exec(route);
  if (req.method === "PUT" && feature) return updateCrmFeature(req, env, feature[1], actor);
  await requireCrmFeatures(env,"workspace");
  const account = /^customers\/([^/]+)\/account(?:\/(records|price|billing|address|standing)(?:\/([a-z0-9-]+))?)?$/.exec(route);
  if (account) {
    const { handleAccountWorkspace } = await import("./crmAccountWorkspace");
    return handleAccountWorkspace(req,env,account[1],account[2]||"",account[3]||"",actor,ctx);
  }
  if (req.method==="POST" && route==="drafts/suggest") {
    await requireCrmFeatures(env,"drafts.assist","occasion.general");
    const data = await fields(req, ["segmentId","channel","occasion"]);
    const channel = crmChannels.find(c => c.id === data.channel);
    if (!channel || data.occasion !== "general") throw invalid("Choose a general campaign channel.");
    await requireCrmFeatures(env,"channel."+channel.id);
    const segment = await findSegment(env,field(data.segmentId,120,"segment"));
    if (!segment) throw missing();
    if (!segment.system) await requireCrmFeatures(env,"segments");
    if (segment.source === "wholesale") throw invalid("Choose a consumer audience for general campaign copy.");
    return json(crmDraftSuggestion(channel.id));
  }
  const campaign = /^drafts\/([0-9a-f-]{36})\/(review|queue)$/.exec(route);
  if (req.method==="POST" && campaign) return handleCrmCampaign(req,env,actor,campaign[1],campaign[2]);
  if (route==="messages" || route==="messages/preview") return messageStudio(req,env,route);
  if (route.startsWith("delivery/")) return handleCrmDelivery(req,env,route,actor);
  if (route==="activity" || route==="followups" || /^customers\/[^/]+\/followups$/.test(route)) return handleCrmFollowups(req,env,route,actor);
  if (route==="health" && req.method==="GET") return json({sources:await crmSources(env)});
  if (route==="sync") {
    const {features}=await getCrmFeatures(env);
    if (!features.some(f=>f.effective && f.id.startsWith("sources."))) throw crmDisabled();
  } else {
    const section=route.split("/")[0] || "overview";
    if (!["overview","customers","segments","drafts"].includes(section)) throw missing();
    await requireCrmFeatures(env,section);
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
        created_at AS createdAt,matched_count AS matchedCount,NULL AS eligibleCount FROM crm_drafts ORDER BY created_at DESC,id LIMIT 40`).all();
      const segments=await crmFeaturesEnabled(env,"segments") ? (await listSegments(env)).segments :
        builtInSegments;
      return json({ drafts: records.results, segments });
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
      env.DB.prepare(`DELETE FROM crm_drafts WHERE id=? AND ${crmFeatureSQL("drafts")}`).bind(draft[1]),
      env.DB.prepare(`INSERT INTO audit_log (at,kind,actor,text) SELECT ?,'crm',?,'Removed CRM draft' WHERE changes()>0`)
        .bind(Date.now(), actor.name),
    ]);
    if (!remove.meta.changes) throw missing();
    return json({ id: draft[1] });
  }
  throw missing();
}


async function messageStudio(req: Request, env: Env, route: string) {
  await requireCrmFeatures(env,"messages");
  if (route==="messages" && req.method==="GET") {
    const {features}=await getCrmFeatures(env);
    const active=new Set(features.filter(f=>f.effective).map(f=>f.id));
    return json({occasions:crmOccasions.filter(o=>active.has("occasion."+o.id)).map(o=>({...o,channels:o.channels.filter(c=>active.has("channel."+c))})),
      channels:crmChannels.filter(c=>active.has("channel."+c.id))});
  }
  if (route!=="messages/preview" || !["GET","POST"].includes(req.method)) throw missing();
  const data=req.method==="GET" ? Object.fromEntries(new URL(req.url).searchParams) : await fields(req,["occasion","channel","subject","body"],32*1024);
  const occasion=crmOccasions.find(o=>o.id===data.occasion);
  if (!occasion || typeof data.channel!=="string" || !occasion.channels.some(c=>c===data.channel)) throw invalid("Choose a supported message and channel.");
  await requireCrmFeatures(env,"occasion."+occasion.id,"channel."+data.channel);
  const context=crmExampleContext(occasion.id);
  if(data.subject!==undefined) context.subject=field(data.subject,150,"subject");
  if(data.body!==undefined) context.body=field(data.body,6000,"message",true);
  return json(renderCrmMessage(occasion.id,data.channel,context));
}
