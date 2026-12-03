import { crmEnabledSince, requireCrmFeatures } from "./crmFeatures";
import { crmView } from "./crmScope";
import { crmExternalId } from "./crmRetail";
import type { AccountScope } from "./crmAccountWorkspace";
import { retailServiceRequest } from "./retailService";
import { ApiError, invalid, json, readBytes, readJson, type Env } from "./http";

const path = "/api/control/consumer/crm/support";
const refPattern = /^HELP-[A-F0-9]{8}$/;
const timePattern = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const modeFor = (env: Env) => env.CRM_CONSUMER_LIVE === "1" ? "live" : "preview";
const unavailable = () => new ApiError(503, "support_unavailable", "Linked enquiries are temporarily unavailable. Open the shared support inbox.");
const missing = () => new ApiError(404, "not_found", "This account enquiry is unavailable.");
const validTime = (s: unknown): s is string => typeof s === "string" && timePattern.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
function cursor(value: unknown) {
  if (value === null) return null;
  if (typeof value !== "string" || value.length !== 38 || !validTime(value.slice(0,24)) ||
      value[24] !== "|" || !refPattern.test(value.slice(25))) throw invalid("Check the enquiry cursor.");
  return value;
}
async function upstream(env: Env, suffix: string, search: URLSearchParams, method = "GET", body?: string) {
  const response = await retailServiceRequest(env, path + suffix + "?" + search, { method, body }).catch(() => {throw unavailable();});
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404 && suffix) throw missing();
    if (response.status === 409 && suffix) throw new ApiError(409,"support_changed","This enquiry changed. Reload its current status.");
    throw unavailable();
  }
  try {
    const data = JSON.parse(new TextDecoder().decode(await readBytes(response, 256 * 1024, "Enquiry response is too large.")));
    if (data.schemaVersion === 1 && data.mode === modeFor(env)) return data;
  } catch { /* Unexpected source data cannot be used to link a message. */ }
  throw unavailable();
}

type Line = {name:string; size:string|null; quantity:number|null};
type OrderContext = {reference:string; method:"collection"|"delivery"|null; location:string|null;
  collectionDate:string|null; items:Line[]; moreItems:number};
type Message = { customerId: string; reference: string; createdAt: string; subject: string; message: string;
  email: string; orderReference: string | null; relatedOrder?: OrderContext|null; resolved: boolean; revision: number };
const text = (s: unknown, len: number) => typeof s === "string" && s.length > 0 && s.length <= len;
const label = (s: unknown, len: number) => typeof s === "string" && text(s,len) && !/[\u0000-\u001f\u007f]/.test(s);
function orderContext(order:OrderContext|null|undefined, reference:string|null) {
  if(order==null)return null; // Older bridges carry only the verified order reference.
  if(!reference || order.reference!==reference || ![null,"delivery","collection"].includes(order.method) ||
    (order.location!==null && (order.method!=="collection" || !label(order.location,180))) ||
    (order.collectionDate!==null && (order.method!=="collection" || !/^\d{4}-\d\d-\d\d$/.test(order.collectionDate) ||
      !validTime(order.collectionDate+"T00:00:00.000Z"))) || !Array.isArray(order.items) || order.items.length>5 ||
    !Number.isSafeInteger(order.moreItems) || order.moreItems<0)throw unavailable();
  const items=order.items.map(line=>{
    if(!line || !label(line.name,180) || (line.size!==null && !label(line.size,48)) ||
      (line.quantity!==null && (!Number.isSafeInteger(line.quantity) || line.quantity<1)))throw unavailable();
    return {name:line.name,size:line.size,quantity:line.quantity};
  });
  return {reference,method:order.method,location:order.location,collectionDate:order.collectionDate,items,moreItems:order.moreItems};
}
function validatePage(data: any, id: string | null) {
  const open = id === null;
  if (data.customerId !== id || data.open !== open || !Array.isArray(data.messages) || data.messages.length > (open ? 40 : 20)) throw unavailable();
  const seen = new Set<string>();
  const messages = data.messages.map((m: Message) => {
    if (!m || typeof m.customerId !== "string" || !crmExternalId.test(m.customerId) || !validTime(m.createdAt) ||
        typeof m.reference !== "string" || !refPattern.test(m.reference) || seen.has(m.reference)) throw unavailable();
    seen.add(m.reference);
    const item = { customerId:m.customerId, reference:m.reference, createdAt:m.createdAt };
    if (open) return item;
    if (m.customerId !== id || !text(m.subject,180) || /[\u0000-\u001f\u007f]/.test(m.subject) || !text(m.message,2000) || !text(m.email,254) ||
        !/^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(m.email) ||
        (m.orderReference !== null && (typeof m.orderReference !== "string" || !/^SC-[A-F0-9]{8}$/.test(m.orderReference))) ||
        typeof m.resolved !== "boolean" || !Number.isSafeInteger(m.revision) || m.revision < 1) throw unavailable();
    return { ...item, subject:m.subject, message:m.message, email:m.email, orderReference:m.orderReference,
      relatedOrder:orderContext(m.relatedOrder,m.orderReference), resolved:m.resolved, revision:m.revision };
  });
  let nextCursor;
  try { nextCursor = cursor(data.nextCursor); } catch { throw unavailable(); }
  const last = messages.at(-1);
  if (nextCursor !== null && (!last || nextCursor !== last.createdAt + "|" + last.reference)) throw unavailable();
  return { messages, nextCursor };
}
async function visible(env: Env, a: AccountScope) {
  await requireCrmFeatures(env, "account.support");
  if (a.source !== "consumer" || a.mode !== modeFor(env) || !crmExternalId.test(a.externalId) ||
      !await env.DB.prepare(`SELECT 1 ${crmView(env)} WHERE p.source='consumer' AND s.mode=? AND p.external_id=?`)
        .bind(a.mode,a.externalId).first()) throw missing();
}
export async function handleAccountSupport(req: Request, env: Env, a: AccountScope, route: string,
  _actor?: { id: string; name: string }, _ctx?: ExecutionContext) {
  await visible(env,a);
  const match = /^\/?support(?:\/(HELP-[A-F0-9]{8}))?$/.exec(route);
  if (!match) throw missing();
  const reference=match[1], search=new URLSearchParams({ mode:a.mode, customer:a.externalId });
  if (req.method === "GET") {
    const after = cursor(new URL(req.url).searchParams.get("cursor"));
    if (after && reference) throw invalid("Choose a single enquiry.");
    if (after) search.set("cursor", after);
    const response=validatePage(await upstream(env,reference ? "/"+reference : "",search),a.externalId);
    if (reference && (response.messages.length!==1 || response.messages[0].reference!==reference)) throw unavailable();
    await visible(env,a);
    return json(response);
  }
  if (!reference || req.method !== "PATCH") throw new ApiError(405,"method_not_allowed","Choose an available enquiry action.");
  const state = await readJson<{resolved?:boolean; revision?:number}>(req,512);
  if (!state || Object.keys(state).length!==2 || typeof state.resolved!=="boolean" || !Number.isSafeInteger(state.revision) || state.revision!<1) throw invalid("Choose a valid enquiry status.");
  const data=await upstream(env,"/"+reference,search,"PATCH",JSON.stringify({resolved:state.resolved,revision:state.revision}));
  if (data.customerId!==a.externalId || data.reference!==reference || data.resolved!==state.resolved || data.revision!==state.revision!+1) throw unavailable();
  await visible(env,a);
  return json({ reference, resolved:data.resolved, revision:data.revision });
}

async function queue(env:Env,after:string|null) {
  const flags=["account.support","followups"];
  const since=await crmEnabledSince(env,...flags);
  if(since===null)return {followUps:[],nextCursor:null};
  const search=new URLSearchParams({mode:modeFor(env),open:"1"});
  if(after)search.set("cursor",after);
  const {messages,nextCursor}=validatePage(await upstream(env,"",search),null);
  const ids=JSON.stringify(messages.map((m:Message)=>m.customerId));
  const names=await env.DB.prepare(`SELECT p.name,p.external_id ${crmView(env)} WHERE p.source='consumer' AND s.mode=?
    AND p.external_id IN (SELECT value FROM json_each(?))`).bind(modeFor(env),ids).all<{name:string;external_id:string}>();
  if(await crmEnabledSince(env,...flags)!==since)return {followUps:[],nextCursor:null};
  const byId=new Map(names.results.map(row=>[row.external_id,row.name]));
  return {nextCursor,followUps:messages.flatMap((m:Message)=>{
    const name=byId.get(m.customerId), id="consumer:"+m.customerId;
    if(!name)return [];
    return [{id,name,source:"consumer",mode:modeFor(env),locationId:null,type:"consumer_support",item:m.reference,
      href:"#crm/customers/"+encodeURIComponent(id)+"?tab=history&item="+m.reference,reason:"Open support enquiry",
      detail:m.reference,status:"ready",receivedAt:Date.parse(m.createdAt),dueAt:Date.parse(m.createdAt)}];
  })};
}
export async function handleCrmSupportFollowups(req: Request, env: Env) {
  if(req.method!=="GET")throw new ApiError(405,"method_not_allowed","Open the support follow-ups to review enquiries.");
  await requireCrmFeatures(env,"account.support","followups");
  return json(await queue(env,cursor(new URL(req.url).searchParams.get("cursor"))));
}

async function checkedCustomers(env: Env, ids: string[]) {
  const {results}=await env.DB.prepare(`SELECT p.external_id ${crmView(env)}
    WHERE p.source='consumer' AND s.mode=? AND p.external_id IN (SELECT value FROM json_each(?))
    ORDER BY p.external_id`).bind(modeFor(env),JSON.stringify(ids)).all<{external_id:string}>();
  return results.map(row=>row.external_id);
}

export async function handleCrmSupportStatuses(req: Request, env: Env) {
  if(req.method!=="GET")throw new ApiError(405,"method_not_allowed","Read enquiry status from the directory.");
  await requireCrmFeatures(env,"account.support","customers");
  const epoch=await crmEnabledSince(env,"account.support","customers");
  let input: unknown;
  const raw=new URL(req.url).searchParams.get("ids");
  try { input=raw && raw.length<=4000 ? JSON.parse(raw) : null; } catch { input=null; }
  if(!Array.isArray(input) || input.length>30 || input.some(id=>typeof id!=="string" || !id.startsWith("consumer:") ||
    !crmExternalId.test(id.slice(9))) || new Set(input).size!==input.length) throw invalid("Choose up to 30 consumer accounts.");
  const ids:string[]=input.map(id=>id.slice(9));
  const checked=await checkedCustomers(env,ids);
  if(!checked.length)return json({checkedIds:[],statuses:[]});
  const data=await upstream(env,"/statuses",new URLSearchParams({mode:modeFor(env),ids:JSON.stringify(checked)}));
  if(!Array.isArray(data.statuses) || data.statuses.length>checked.length)throw unavailable();
  const seen=new Set<string>();
  const statuses=data.statuses.map((m:{customerId:string;reference:string;createdAt:string})=>{
    if(!m || !checked.includes(m.customerId) || seen.has(m.customerId) || typeof m.reference!=="string" ||
      !refPattern.test(m.reference) || !validTime(m.createdAt))throw unavailable();
    seen.add(m.customerId);
    return {customerId:"consumer:"+m.customerId,reference:m.reference,createdAt:Date.parse(m.createdAt)};
  });
  await requireCrmFeatures(env,"account.support","customers");
  if(epoch===null || await crmEnabledSince(env,"account.support","customers")!==epoch)return json({checkedIds:[],statuses:[]});
  const checkedIds=(await checkedCustomers(env,checked)).map(id=>"consumer:"+id);
  return json({checkedIds,statuses:statuses.filter((row:{customerId:string})=>checkedIds.includes(row.customerId))});
}
