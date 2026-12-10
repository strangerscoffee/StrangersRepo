import { newId, type User } from "../auth";
import { ApiError, invalid, json, readJson, type Env } from "../http";
import { digest, keyBytes, seal, unseal } from "../quickbooks/crypto";
import { audit } from "../audit";
import { bikeSendLabel, bikeSendTime, checkHours, hoursSummary, readHours } from "../wholesale/bikeCourierHours";

const ROOT = "/api/admin/wholesale/bike-courier";
const GRAPH_VERSION = "v27.0";
const GRAPH = "https://graph.facebook.com/" + GRAPH_VERSION;
const ID = /^[1-9][0-9]{0,31}$/;

interface Row {
  version:number; courier_number:string; opted_in:number; ready_template:string; dispatch_template:string; language:string;
  templates_verified:number; token_data:string|null; token_context:string|null; generation:string|null; sender:string; expires_at:number;
  webhook_verified_at?:number; subscribed_at?:number; hours?:string|null; cancel_template?:string; cancel_verified?:number;
}
type MetaFetch = (input: string, init?: RequestInit) => Promise<Response>;
const conflict = () => new ApiError(409, "bike_courier_changed", "Courier settings changed. Reload and try again.");
/** Why a connection failed, for Admin's activity log (the owner's setup, 8 Dec 2026): a fixed step name plus Meta's own
 *  error code and type when it gave one. Never tokens, secrets, codes or URLs. */
const unavailable = (reason = "") => Object.assign(new ApiError(503, "bike_courier_provider", "Meta could not verify the WhatsApp connection. Check the app and sender settings, then try again."), { reason });
const metaReason = (step: string, error?: { code?: unknown; error_subcode?: unknown; type?: unknown; message?: unknown } | null, status?: number) =>
  [step, status ? `HTTP ${status}` : "", error?.code != null ? `code ${String(error.code).slice(0, 12)}` : "",
    error?.error_subcode != null ? `subcode ${String(error.error_subcode).slice(0, 12)}` : "",
    typeof error?.type === "string" ? error.type.replace(/[^\w ]/g, "").slice(0, 40) : "",
    typeof error?.message === "string" ? error.message.replace(/[A-Za-z0-9_-]{24,}/g, "…").replace(/https?:\S+/g, "…").slice(0, 160) : ""]
    .filter(Boolean).join(", ");

/** The courier's collection hours as saved in Admin, else the usual ones. */
export async function courierHours(env: Env) {
  const row = await env.DB.prepare("SELECT hours FROM bike_courier_connection WHERE id=1").first<{hours:string|null}>().catch(() => null);
  return readHours(row?.hours);
}

async function readRow(env: Env) {
  const row = await env.DB.prepare("SELECT * FROM bike_courier_connection WHERE id=1").first<Row>();
  if (!row) throw new ApiError(503, "bike_courier_setup", "Bike courier settings are unavailable.");
  return row;
}

function config(env: Env) {
  const appId = env.WHATSAPP_APP_ID, secret = env.WHATSAPP_APP_SECRET, loginId = env.WHATSAPP_LOGIN_CONFIG_ID;
  const account = env.WHATSAPP_BUSINESS_ACCOUNT_ID, phone = env.WHATSAPP_PHONE_NUMBER_ID, key = env.WHATSAPP_TOKEN_KEY;
  if (!appId || !secret || !loginId || !account || !phone || !key || ![appId,loginId,account,phone].every(id => ID.test(id))) return null;
  try { keyBytes(key); } catch { return null; }
  return { appId, secret, loginId, account, phone, key, context:[appId,account,phone].join(":") };
}
type Config = NonNullable<ReturnType<typeof config>>;

async function proof(secret: string, token: string) {
  const utf8 = new TextEncoder();
  const key = await crypto.subtle.importKey("raw",utf8.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const signed = new Uint8Array(await crypto.subtle.sign("HMAC",key,utf8.encode(token)));
  return [...signed].map(byte=>byte.toString(16).padStart(2,"0")).join("");
}

/** The verify token Meta's webhook setup asks for: worked out from the app secret, so there's nothing extra to store,
 *  and safe to show admins (it can't be turned back into the secret). */
export async function webhookVerifyToken(env: Env) {
  const secret = env.WHATSAPP_APP_SECRET;
  return secret ? "sc-" + (await proof(secret, "strangers bike courier replies v1")).slice(0, 40) : null;
}
export const WEBHOOK_PATH = "/api/whatsapp/webhook";

function connected(row: Row, c: Config|null) {
  return !!c && !!row.token_data && !!row.generation && row.token_context === c.context && (!row.expires_at || row.expires_at > Date.now());
}

function optedIn(row: Row) {
  return !!row.opted_in && /^\+[1-9]\d{6,14}$/.test(row.courier_number);
}

function ready(row: Row, c: Config|null) {
  return connected(row,c) && !!row.templates_verified && optedIn(row);
}

export async function bikeOptedRecipient(env: Env) {
  const row = await readRow(env);
  return optedIn(row) ? row.courier_number : null;
}

// Rechecked when enqueuing and immediately before delivery. The outbox gets only the configured recipient.
export async function bikeRecipient(env: Env) {
  const row = await readRow(env);
  return ready(row,config(env)) ? row.courier_number : null;
}

export async function bikeSender(env: Env) {
  const row = await readRow(env), c = config(env);
  if (!c || !ready(row,c)) return null;
  const token = await unseal<string>(row.token_data!,c.key,c.context,row.generation!,"bike-courier");
  return { token, appSecretProof:await proof(c.secret,token), phoneId:c.phone, courierNumber:row.courier_number, readyTemplate:row.ready_template,
    dispatchTemplate:row.dispatch_template, language:row.language, graphVersion:GRAPH_VERSION,
    cancelTemplate:row.cancel_template || "strangers_bike_cancelled", cancelReady:!!row.cancel_verified };
}

function callbackUrl(req: Request, env: Env) {
  return new URL(ROOT + "/callback", env.ADMIN_HOST ? "https://" + env.ADMIN_HOST : req.url).href;
}

async function present(row: Row, req: Request, env: Env) {
  const c = config(env), active = connected(row,c);
  return { configured:!!c, connected:active, ready:ready(row,c), sender:active ? row.sender : "", expiresAt:row.expires_at,
    courierNumber:row.courier_number, optedIn:!!row.opted_in, readyTemplate:row.ready_template, dispatchTemplate:row.dispatch_template,
    language:row.language, templatesVerified:active && !!row.templates_verified, version:row.version, redirectUri:callbackUrl(req,env),
    hours:readHours(row.hours), hoursSummary:hoursSummary(readHours(row.hours)),
    cancelTemplate:row.cancel_template || "strangers_bike_cancelled", cancelVerified:active && !!row.cancel_verified,
    // Courier replies (the owner's request, 9 Dec 2026): what Meta's webhook setup needs, and how far it's got.
    replies:{ webhookUrl:new URL(WEBHOOK_PATH, env.ADMIN_HOST ? "https://" + env.ADMIN_HOST : req.url).href,
      verifyToken:await webhookVerifyToken(env), verifiedAt:row.webhook_verified_at || 0, subscribedAt:row.subscribed_at || 0,
      lastReplyAt:(await env.DB.prepare("SELECT max(received_at) AS at FROM bike_courier_replies").first<{at:number|null}>())?.at || 0 } };
}

/** Admin: the courier's latest replies, newest first, with the order each one was about (when it could tell). */
async function replies(env: Env) {
  const { results } = await env.DB.prepare(`SELECT r.order_id AS orderId,r.matched,r.text,r.sent_at AS sentAt,
    json_extract(o.data,'$.business') AS business FROM bike_courier_replies r
    LEFT JOIN wholesale_preview o ON o.kind='order' AND o.id=r.order_id ORDER BY r.sent_at DESC,r.received_at DESC LIMIT 30`).all();
  return json({replies:results});
}

/** A test of the Ready message (the owner's request, 10 Dec 2026): the real template, filled with words that say it's a
 *  test, sent to the opted-in courier now, whatever his hours. At most one a minute. Nothing is queued or retried. */
export const TEST_PARAMETERS = ["TEST", "Test message from Strangers Coffee", "Nothing to collect: this is only a test", "Nothing", "0 kg", "0"];
async function sendTest(env: Env, row: Row, c: Config, user: User, read: MetaFetch) {
  if (!ready(row,c)) throw invalid("Connect WhatsApp, set an opted-in courier number and verify the template first.");
  const recent = await env.DB.prepare("SELECT 1 FROM audit_log WHERE kind='bike_courier_test' AND at>? LIMIT 1").bind(Date.now() - 60_000).first();
  if (recent) throw new ApiError(429,"bike_courier_test_wait","A test message was sent less than a minute ago. Try again in a minute.");
  const token = await unseal<string>(row.token_data!,c.key,c.context,row.generation!,"bike-courier");
  const url = new URL(GRAPH + "/" + c.phone + "/messages");
  url.searchParams.set("appsecret_proof",await proof(c.secret,token));
  const result = await graph(read,url,{method:"POST",headers:{authorization:"Bearer " + token,"content-type":"application/json"},
    body:JSON.stringify({messaging_product:"whatsapp",to:row.courier_number.replace(/^\+/,""),type:"template",
      template:{name:row.ready_template,language:{code:row.language},components:[{type:"body",parameters:TEST_PARAMETERS.map(text=>({type:"text",text}))}]}})},
    "Sending the test message");
  if (typeof result?.messages?.[0]?.id !== "string") throw unavailable("Sending the test message: WhatsApp didn't confirm it");
  await audit(env,"bike_courier_test",user.name,`Sent a test WhatsApp to the bike courier (number ending ${row.courier_number.slice(-3)}).`);
}

/** Asks Meta to send this WhatsApp account's incoming messages to the app's webhook. */
async function subscribe(env: Env, row: Row, c: Config, user: User, read: MetaFetch) {
  if (!connected(row,c)) throw invalid("Connect WhatsApp Business before turning on replies.");
  const token = await unseal<string>(row.token_data!,c.key,c.context,row.generation!,"bike-courier");
  const url = new URL(GRAPH + "/" + c.account + "/subscribed_apps");
  url.searchParams.set("appsecret_proof",await proof(c.secret,token));
  const result = await graph(read,url,{method:"POST",headers:{authorization:"Bearer " + token}},"Subscribing the app to the WhatsApp account");
  if (result?.success !== true) throw unavailable("Subscribing the app to the WhatsApp account: Meta didn't confirm");
  const saved = await env.DB.prepare("UPDATE bike_courier_connection SET subscribed_at=?,version=version+1 WHERE id=1 AND version=?").bind(Date.now(),row.version).run();
  if (!saved.meta.changes) throw conflict();
  await audit(env,"bike_courier_replies",user.name,"Turned on WhatsApp replies from the bike courier.");
}

function finish(req: Request, env: Env, error?: "cancelled" | "failed" | "expired") {
  const url = new URL(env.ADMIN_HOST ? "/" : "/admin",callbackUrl(req,env));
  if (error) url.searchParams.set("bike_connection",error);
  url.hash = "wholesale/bike-courier";
  return new Response(null,{status:303,headers:{location:url.href,"cache-control":"no-store","referrer-policy":"no-referrer"}});
}

function sessionKey(req: Request) {
  const session = (req.headers.get("cookie") || "").split(";").map(s=>s.trim()).find(s=>s.startsWith("sfbb_session="));
  if (!session) throw new ApiError(401, "unauthenticated", "Sign in again before connecting WhatsApp.");
  return digest(session);
}

async function graph(read: MetaFetch, url: URL, init: RequestInit = {}, step = "Meta request") {
  let response: Response;
  try { response = await read(url.href,{...init,cache:"no-store",redirect:"manual",signal:AbortSignal.timeout(10000)}); }
  catch { throw unavailable(metaReason(step + ": no reply")); }
  if (!response.ok) {
    const value = await response.json<{error?:{code?:number}}>().catch(()=>null);
    if (response.status < 400 || response.status === 408 || response.status >= 500) throw unavailable(metaReason(step, value?.error, response.status));
    if (value?.error?.code===190) throw Object.assign(new ApiError(409,"bike_courier_reconnect","Meta no longer accepts this connection. Reconnect WhatsApp Business."), { reason: metaReason(step, value.error, response.status) });
    throw unavailable(metaReason(step, value?.error, response.status));
  }
  try { return await response.json<any>(); } catch { throw unavailable(metaReason(step + ": unreadable reply")); }
}

async function accessToken(c: Config, code: string, redirectUri: string, read: MetaFetch) {
  // Meta's server-side code exchange uses GET. Neither the URL nor the provider response leaves this Worker.
  const endpoint = new URL(GRAPH + "/oauth/access_token");
  endpoint.search = new URLSearchParams({client_id:c.appId,client_secret:c.secret,code,redirect_uri:redirectUri}).toString();
  const exchange = await graph(read,endpoint,{},"Code exchange");
  if (typeof exchange.access_token !== "string" || !exchange.access_token || exchange.access_token.length > 8192) throw unavailable("Code exchange: no access token");
  return checkToken(c,exchange.access_token as string,Number(exchange.expires_in),read);
}

/** Checks a token (from the sign-in, or a system user's key pasted in Admin) belongs to this app with both WhatsApp
 *  permissions for this account, and works out when it stops working (0 = never). */
async function checkToken(c: Config, token: string, expiresIn: number, read: MetaFetch) {
  const check = new URL(GRAPH + "/debug_token");
  check.searchParams.set("input_token",token);
  const info = (await graph(read,check,{headers:{authorization:"Bearer " + c.appId + "|" + c.secret}},"Token check")).data;
  if (!info?.is_valid || info.app_id !== c.appId || !Array.isArray(info.scopes) ||
      !["whatsapp_business_messaging","whatsapp_business_management"].every(scope=>info.scopes.includes(scope)))
    throw unavailable(`Token check: ${!info?.is_valid ? "not valid" : info.app_id !== c.appId ? "another app" : "missing WhatsApp permissions (" + (Array.isArray(info.scopes) ? info.scopes.join(" ").slice(0, 120) : "none") + ")"}`);
  // Meta may grant management and messaging to different business assets even when both scopes are present.
  if (Array.isArray(info.granular_scopes) && info.granular_scopes.some((grant:{scope:string;target_ids?:string[]})=>
    ["whatsapp_business_messaging","whatsapp_business_management"].includes(grant.scope) && Array.isArray(grant.target_ids) &&
    grant.target_ids.length>0 && !grant.target_ids.includes(c.account))) throw unavailable("Token check: permissions granted for a different WhatsApp account than WHATSAPP_BUSINESS_ACCOUNT_ID");
  const expirations = [Number(info.expires_at)*1000,Number(info.data_access_expires_at)*1000];
  if (expiresIn>0) expirations.push(Date.now()+expiresIn*1000);
  const limits = expirations.filter(x => Number.isFinite(x) && x > 0), expires = limits.length ? Math.min(...limits) : 0;
  if (expires && expires <= Date.now()) throw unavailable("Token check: already expired");
  return { token,expires };
}

async function senderName(c: Config, token: string, read: MetaFetch) {
  const url = new URL(GRAPH + "/" + c.account + "/phone_numbers");
  url.searchParams.set("fields","id,display_phone_number");
  url.searchParams.set("limit","100");
  url.searchParams.set("appsecret_proof",await proof(c.secret,token));
  // Rebuild each page on our fixed Graph origin. Never follow a provider-supplied next URL with credentials.
  const cursors = new Set<string>();
  for (;;) {
    const page = await graph(read,url,{headers:{authorization:"Bearer " + token}},"Reading the WhatsApp account's numbers");
    const sender = Array.isArray(page.data) && page.data.find((number:{id:string})=>number.id===c.phone);
    if (sender && typeof sender.display_phone_number === "string" && sender.display_phone_number.length) return sender.display_phone_number.slice(0,60);
    const next = page.paging?.cursors?.after;
    if (!page.paging?.next || typeof next !== "string" || cursors.has(next) || cursors.size >= 20) break;
    cursors.add(next);
    url.searchParams.set("after",next);
  }
  throw unavailable("Reading the WhatsApp account's numbers: WHATSAPP_PHONE_NUMBER_ID isn't one of them");
}

async function callback(req: Request, env: Env, user: User, read: MetaFetch) {
  const query = new URL(req.url).searchParams, state = query.get("state");
  const c = config(env);
  if (!c || !state || !/^[0-9a-f]{64}$/.test(state)) return finish(req,env,"expired");
  const claim = await env.DB.prepare(`UPDATE bike_courier_connection SET state_hash=NULL,state_admin=NULL,session_hash=NULL,state_expires=NULL,state_context=NULL
    WHERE id=1 AND state_hash=? AND state_admin=? AND session_hash=? AND state_expires>? AND state_context=? RETURNING version`)
    .bind(await digest(state),user.id,await sessionKey(req),Date.now(),c.context).first<{version:number}>();
  if (!claim) return finish(req,env,"expired");
  if (query.has("error")) return finish(req,env,query.get("error")==="access_denied"?"cancelled":"failed");
  const code = query.get("code");
  if (!code || code.length>8192) return finish(req,env,"failed");
  try {
    const {token,expires} = await accessToken(c,code,callbackUrl(req,env),read);
    const sender = await senderName(c,token,read), generation = newId(16);
    const encrypted = await seal(token,c.key,c.context,generation,"bike-courier");
    const saved = await env.DB.prepare(`UPDATE bike_courier_connection SET token_data=?,token_context=?,generation=?,sender=?,expires_at=?,
      templates_verified=0,version=version+1 WHERE id=1 AND version=? AND state_hash IS NULL`)
      .bind(encrypted,c.context,generation,sender,expires,claim.version).run();
    if (!saved.meta.changes) return finish(req,env,"expired");
  } catch (error) {
    await audit(env,"bike_courier_connect_failed",user.name,`WhatsApp didn't connect. ${(error as {reason?:string})?.reason || "Unexpected error"}.`);
    return finish(req,env,"failed");
  }
  return finish(req,env);
}

function validTemplate(template: any, name: string, language: string, parameters = "1,2,3,4,5,6") {
  if (template?.name !== name || template.language !== language || template.category !== "UTILITY" ||
      template.status !== "APPROVED" || template.parameter_format === "NAMED" || !Array.isArray(template.components)) return false;
  for (const part of template.components) {
    if (part.type === "HEADER" && (part.format !== "TEXT" || String(part.text).includes("{{"))) return false;
    if (part.type === "BUTTONS" && part.buttons?.some((b:{type:string;url?:string})=>
        !["QUICK_REPLY","PHONE_NUMBER","URL"].includes(b.type) || b.url?.includes("{{"))) return false;
    if (!["BODY","HEADER","FOOTER","BUTTONS"].includes(part.type)) return false;
  }
  const text = template.components.find((part:{type:string})=>part.type==="BODY")?.text;
  if (typeof text !== "string") return false;
  const placeholders = [...text.matchAll(/\{\{([^{}]+)\}\}/g)].map(match=>match[1]);
  return [...new Set(placeholders)].sort().join(",") === parameters;
}

async function verify(env: Env, row: Row, c: Config, read: MetaFetch) {
  if (!connected(row,c)) throw invalid("Connect WhatsApp Business before verifying templates.");
  const token = await unseal<string>(row.token_data!,c.key,c.context,row.generation!,"bike-courier");
  const appProof = await proof(c.secret,token);
  // The Ready for collection template (six fields) must be approved; the cancellation template (order and business,
  // the owner's request of 10 Dec 2026) is checked too, and cancellations wait until it is.
  const cancelName = row.cancel_template || "strangers_bike_cancelled";
  const results = await Promise.all([[row.ready_template,"1,2,3,4,5,6"],[cancelName,"1,2"]].map(async ([name,parameters])=>{
    const url = new URL(GRAPH + "/" + c.account + "/message_templates");
    url.search = new URLSearchParams({name,language:row.language,status:"APPROVED",category:"UTILITY",appsecret_proof:appProof,
      fields:"name,language,status,category,parameter_format,components",limit:"100"}).toString();
    const data = await graph(read,url,{headers:{authorization:"Bearer " + token}});
    return Array.isArray(data.data) && data.data.some((t:unknown)=>validTemplate(t,name,row.language,parameters));
  }));
  const [approved, cancelApproved] = results;
  const saved = await env.DB.prepare("UPDATE bike_courier_connection SET templates_verified=?,cancel_verified=?,version=version+1 WHERE id=1 AND version=?")
    .bind(approved?1:0,cancelApproved?1:0,row.version).run();
  if (!saved.meta.changes) throw conflict();
  if (!approved) throw invalid("The Ready for collection template must be an approved utility template in the selected language with six numbered body parameters.");
}

/** Admin → Bike courier → Collection hours (the owner's request, 10 Dec 2026): when collection messages may go.
 *  Messages already held for the old hours are moved to the new ones. */
async function saveHours(req: Request, env: Env, user: User, row: Row) {
  const body = await readJson(req,2048);
  if (!body || typeof body!=="object" || Array.isArray(body) || !Number.isInteger(body.version)) throw invalid("A settings version is required.");
  if (body.version !== row.version) throw conflict();
  const week = checkHours(body.hours);
  if (!week) throw invalid("Give each collection day a start before its finish, and keep at least one day.");
  const now = Date.now(), sendAt = bikeSendTime(now, week);
  const held = sendAt > now ? "Held until the courier's hours; eligible to send " + bikeSendLabel(sendAt) + "." : "";
  const results = await env.DB.batch([
    env.DB.prepare("UPDATE bike_courier_connection SET version=version+1,hours=? WHERE id=1 AND version=?").bind(JSON.stringify(week),row.version),
    env.DB.prepare(`UPDATE bike_courier_notifications SET next_at=?,detail=?,updated_at=? WHERE state='pending' AND detail LIKE 'Held until the courier''s hours%'
      AND changes()=1`).bind(sendAt,held,now),
  ]);
  if (!results[0].meta.changes) throw conflict();
  await audit(env,"bike_courier_hours",user.name,`Changed the bike courier's collection hours to ${hoursSummary(week)}.`);
}

async function settings(req: Request, env: Env, user: User, row: Row) {
  const body = await readJson(req,4096);
  if (!body || typeof body!=="object" || Array.isArray(body) || !Number.isInteger(body.version)) throw invalid("A settings version is required.");
  if (body.version !== row.version) throw conflict();
  if (typeof body.courierNumber!=="string" || typeof body.optedIn!=="boolean") throw invalid("Supply a courier number and its opt-in status.");
  const number = body.courierNumber.replace(/[ ()-]/g,"");
  if ((number || body.optedIn) && !/^\+[1-9]\d{6,14}$/.test(number)) throw invalid("Use a mobile number with its international calling code.");
  // The dispatch template is no longer used: a save that leaves it out keeps the stored name.
  const {readyTemplate,language} = body;
  const dispatchTemplate = body.dispatchTemplate === undefined ? row.dispatch_template : body.dispatchTemplate;
  if (![readyTemplate,dispatchTemplate].every(name=>typeof name==="string" && /^[a-z0-9_]{1,128}$/.test(name)) ||
      typeof language!=="string" || !/^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(language))
    throw invalid("Choose a template name and a Meta language code.");
  const cancelTemplate = body.cancelTemplate === undefined ? row.cancel_template || "strangers_bike_cancelled" : body.cancelTemplate;
  if (typeof cancelTemplate!=="string" || !/^[a-z0-9_]{1,128}$/.test(cancelTemplate)) throw invalid("Choose a cancellation template name.");
  const renewed = number !== row.courier_number || body.optedIn !== !!row.opted_in;
  const keepTemplates = row.ready_template===readyTemplate && row.language===language;
  const saved = await env.DB.prepare(`UPDATE bike_courier_connection SET version=version+1,courier_number=?,opted_in=?,
    consent_at=CASE WHEN ? THEN ? ELSE consent_at END, consent_by=CASE WHEN ? THEN ? ELSE consent_by END,
    ready_template=?,dispatch_template=?,language=?,templates_verified=?,cancel_template=?,cancel_verified=? WHERE id=1 AND version=?`)
    .bind(number,Number(body.optedIn),Number(renewed),body.optedIn?Date.now():null,Number(renewed),body.optedIn?user.id:null,
      readyTemplate,dispatchTemplate,language,keepTemplates?row.templates_verified:0,cancelTemplate,
      cancelTemplate===row.cancel_template && row.language===language ? row.cancel_verified ?? 0 : 0,row.version).run();
  if (!saved.meta.changes) throw conflict();
}

export async function handleBikeConnection(req: Request, env: Env, route: string, user: User, read: MetaFetch = fetch): Promise<Response> {
  if (user.role !== "admin") throw new ApiError(403,"permission_denied","Only admins can manage the bike courier.");
  const c = config(env);
  if (route==="callback" && req.method==="GET") return callback(req,env,user,read);
  const row = await readRow(env);
  if (route==="" && req.method==="GET") return json(await present(row,req,env));
  if (route==="replies" && req.method==="GET") return replies(env);
  if (route==="settings" && req.method==="PUT") await settings(req,env,user,row);
  else if (route==="hours" && req.method==="PUT") await saveHours(req,env,user,row);
  else if (route==="connect" && req.method==="POST") {
    if (!c) throw invalid("Configure the Meta app, sender and token encryption key before connecting.");
    const state = newId(32);
    await env.DB.prepare(`UPDATE bike_courier_connection SET state_hash=?,state_admin=?,session_hash=?,state_expires=?,state_context=?,
      version=version+1 WHERE id=1`).bind(await digest(state),user.id,await sessionKey(req),Date.now()+10*60000,c.context).run();
    const url = new URL("https://www.facebook.com/" + GRAPH_VERSION + "/dialog/oauth");
    url.search = new URLSearchParams({client_id:c.appId,config_id:c.loginId,response_type:"code",redirect_uri:callbackUrl(req,env),state}).toString();
    return json({url:url.href});
  } else if (route==="token" && req.method==="POST") {
    // A system user's key, made in Meta Business settings with the WhatsApp account assigned (the owner's choice,
    // 8 Dec 2026): the sign-in can't reach a WhatsApp account in the app's own business. Checked like the sign-in's
    // token, stored encrypted, never returned.
    if (!c) throw invalid("Configure the Meta app, sender and token encryption key before connecting.");
    const body = await readJson(req,16384) as { token?: unknown; ifVersion?: unknown };
    const token = typeof body.token === "string" ? body.token.trim() : "";
    if (!/^[A-Za-z0-9_-]{20,8192}$/.test(token)) throw invalid("Paste the whole access token Meta gave you for the system user.");
    if (body.ifVersion !== row.version) throw conflict();
    let checked: { token: string; expires: number }, sender: string;
    try { checked = await checkToken(c,token,0,read); sender = await senderName(c,token,read); }
    catch (error) {
      await audit(env,"bike_courier_connect_failed",user.name,`WhatsApp didn't connect with a system user key. ${(error as {reason?:string})?.reason || "Unexpected error"}.`);
      throw error;
    }
    const generation = newId(16), encrypted = await seal(checked.token,c.key,c.context,generation,"bike-courier");
    const saved = await env.DB.prepare(`UPDATE bike_courier_connection SET token_data=?,token_context=?,generation=?,sender=?,expires_at=?,
      templates_verified=0,state_hash=NULL,session_hash=NULL,state_admin=NULL,state_expires=NULL,state_context=NULL,version=version+1
      WHERE id=1 AND version=?`).bind(encrypted,c.context,generation,sender,checked.expires,row.version).run();
    if (!saved.meta.changes) throw conflict();
    await audit(env,"bike_courier_connected",user.name,`Connected WhatsApp (${sender}) with a system user key.`);
  } else if (route==="verify" && req.method==="POST") {
    if (!c) throw invalid("Configure the WhatsApp app and sender first.");
    try { await verify(env,row,c,read); }
    catch (error) {
      if (error instanceof ApiError && error.code==="bike_courier_reconnect") {
        await env.DB.prepare("UPDATE bike_courier_connection SET token_data=NULL,templates_verified=0,version=version+1 WHERE id=1 AND version=?")
          .bind(row.version).run();
      }
      throw error;
    }
  } else if (route==="test" && req.method==="POST") {
    if (!c) throw invalid("Configure the WhatsApp app and sender first.");
    try { await sendTest(env,row,c,user,read); }
    catch (error) {
      if ((error as {reason?:string})?.reason) await audit(env,"bike_courier_test_failed",user.name,`The test WhatsApp wasn't sent. ${(error as {reason:string}).reason}.`);
      throw error;
    }
  } else if (route==="subscribe" && req.method==="POST") {
    if (!c) throw invalid("Configure the WhatsApp app and sender first.");
    try { await subscribe(env,row,c,user,read); }
    catch (error) {
      if ((error as {reason?:string})?.reason) await audit(env,"bike_courier_connect_failed",user.name,`WhatsApp replies weren't turned on. ${(error as {reason:string}).reason}.`);
      throw error;
    }
  } else if (route==="disconnect" && req.method==="POST") {
    const saved = await env.DB.prepare(`UPDATE bike_courier_connection SET token_data=NULL,token_context=NULL,generation=NULL,expires_at=0,sender='',
      templates_verified=0,state_hash=NULL,session_hash=NULL,state_admin=NULL,state_expires=NULL,state_context=NULL,version=version+1 WHERE id=1 AND version=?`).bind(row.version).run();
    if (!saved.meta.changes) throw conflict();
  } else throw new ApiError(404,"not_found","Bike courier action not found.");
  return json(await present(await readRow(env),req,env));
}

/** For the webhook: the courier number replies are accepted from, and records that Meta checked the webhook. */
export async function bikeReplyNumber(env: Env) {
  const row = await readRow(env);
  return optedIn(row) ? row.courier_number : null;
}
export async function markWebhookVerified(env: Env) {
  await env.DB.prepare("UPDATE bike_courier_connection SET webhook_verified_at=? WHERE id=1").bind(Date.now()).run();
}
