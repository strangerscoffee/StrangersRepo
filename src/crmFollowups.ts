import { crmFeatureSQL, crmFeaturesEnabled, requireCrmFeatures, crmDisabled } from "./crmFeatures";
import { crmPendingWholesale } from "./crmAccountDirectory";
import { crmView, parseCrmCustomer } from "./crmScope";
import type { CrmMode, CrmSource } from "./crmTypes";
import { ApiError, invalid, json, readJson, type Env } from "./http";
import { ukDay } from "./insightsMath";
import { LIVE_ACCOUNTING_JOIN, PAYMENT_DUE_SQL, OUTSTANDING_BALANCE_SQL, INVOICE_REVIEW_SQL } from "./quickbooks/observations";
import { customerLocations } from "./wholesaleCustomers";
import { crmOrderEvents, type TriggerProfile } from "./crmTriggerRules";

const DAY = 86_400_000;
const FRESH_FOR = 30 * 60_000;
const FOLLOWUP_PAGE_SIZE = 40;
const followupTypes = {
  orders: ["missed_order", "standing_order", "second_order", "refill"],
  billing: ["invoice"],
  care: ["care_case"],
  access: [],
  support: [],
};
type FollowupPage = {offset:number;status:string|null;types:string[]|null};
export const CRM_FOLLOWUP_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS crm_followup_holds (id TEXT NOT NULL UNIQUE,source TEXT NOT NULL,mode TEXT NOT NULL,external_id TEXT NOT NULL,
    location_id TEXT NOT NULL DEFAULT '',type TEXT NOT NULL,note TEXT NOT NULL,until_day TEXT,at INTEGER NOT NULL,
    PRIMARY KEY(source,mode,external_id,location_id,type))`,
  `CREATE TABLE IF NOT EXISTS crm_contacts_log (id INTEGER PRIMARY KEY,source TEXT NOT NULL,mode TEXT NOT NULL,external_id TEXT NOT NULL,
    location_id TEXT NOT NULL DEFAULT '',type TEXT NOT NULL,note TEXT NOT NULL,actor_id TEXT NOT NULL,at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS crm_contacts_by_account ON crm_contacts_log(source,mode,external_id,at DESC)`,
];
const names: Record<string,string>={contact:"Conversation recorded",snooze:"Follow-up snoozed",close_season:"Seasonal closure",hold_care:"Customer care case",clear_hold:"Hold cleared",resolve_care:"Care case resolved"};
type Case = {id:string;name:string;source:CrmSource;mode:CrmMode;locationId:string|null;locationName?:string;reason:string;detail:string;blockedReason?:string;dueAt:number;type:string;status:"ready"|"held"|"upcoming"};
type Account={id:string;source:CrmSource;mode:CrmMode;name:string;last_sync_at:number;error:string|null;external_id:string};
type Target=ReturnType<typeof parseCrmCustomer>;

const activeHold = "(until_day IS NULL OR until_day>=?)";
const locationScope = "(location_id='' OR ?='' OR location_id=?)";
export async function crmContactHeld(env:Env, source:CrmSource,mode:CrmMode,externalId:string,locationId?:string|null) {
  const loc=locationId || "";
  const row=await env.DB.prepare(`SELECT EXISTS(SELECT 1 FROM crm_followup_holds WHERE source=? AND mode=? AND external_id=?
    AND ${locationScope} AND ${activeHold}) OR EXISTS(SELECT 1 FROM crm_contacts_log WHERE source=? AND mode=? AND external_id=?
    AND ${locationScope} AND type='contact' AND at>?) AS held`)
    .bind(source,mode,externalId,loc,loc,ukDay(Date.now()),source,mode,externalId,loc,loc,Date.now()-2*DAY).first<{held:number}>();
  return !!row?.held;
}

export async function paidCohort(env:Env) {
  const now=Date.now();
  const data=await env.DB.prepare(`WITH profiles AS (
    SELECT p.external_id,p.orders_json,p.order_count ${crmView(env)} WHERE s.id='consumer' AND s.mode='live' AND ${crmFeatureSQL("insights")}
  ), ranked AS (
    SELECT p.external_id,json_extract(o.value,'$.at') AS at,ROW_NUMBER() OVER (PARTITION BY p.external_id ORDER BY json_extract(o.value,'$.at'),json_extract(o.value,'$.reference')) AS rn
    FROM profiles p JOIN json_each(p.orders_json) o WHERE p.order_count=json_array_length(p.orders_json)
    AND p.order_count=(SELECT COUNT(DISTINCT json_extract(j.value,'$.reference')) FROM json_each(p.orders_json) j)
    AND json_extract(o.value,'$.test')=0 AND json_extract(o.value,'$.payment') IN ('paid','partially_refunded')
    AND lower(json_extract(o.value,'$.status')) NOT IN ('cancelled','refunded','pending','unpaid')
    AND json_extract(o.value,'$.netPaidPence')>0 AND json_extract(o.value,'$.at') BETWEEN 1 AND ?1
  ), pairs AS (SELECT external_id,MIN(at) AS first_at,MAX(CASE WHEN rn=2 THEN at END) AS second_at FROM ranked WHERE rn<=2 GROUP BY external_id)
    SELECT COUNT(*) FILTER (WHERE first_at<=?2) AS eligibleCount,
      COUNT(*) FILTER (WHERE first_at<=?2 AND second_at<=first_at+?3) AS secondOrderCount,
      COUNT(*) FILTER (WHERE first_at>?2) AS pendingCount,
      (SELECT COUNT(*) FROM profiles WHERE order_count<>json_array_length(orders_json)
        OR order_count<>(SELECT COUNT(DISTINCT json_extract(j.value,'$.reference')) FROM json_each(orders_json) j)) AS incompleteCount FROM pairs`)
    .bind(now,now-60*DAY,60*DAY).first<{eligibleCount:number;secondOrderCount:number;pendingCount:number;incompleteCount:number}>();
  const result=data || {eligibleCount:0,secondOrderCount:0,pendingCount:0,incompleteCount:0};
  return {...result,windowDays:60,rate:result.eligibleCount ? result.secondOrderCount/result.eligibleCount : null};
}

async function account(env:Env,target:Target) {
  await requireCrmFeatures(env,"sources."+target.source);
  const row=await env.DB.prepare(`SELECT p.external_id,p.name,p.source,s.mode,s.last_sync_at,s.error ${crmView(env)}
    WHERE p.source=? AND p.external_id=?`).bind(target.source,target.externalId).first<Account>();
  if (!row) throw new ApiError(404,"not_found","This customer is unavailable.");
  return row;
}

async function locationsFor(env:Env,target:Target): Promise<Array<{id:string;name:string}>> {
  if(target.source!=="wholesale") return [];
  const raw=await env.DB.prepare("SELECT data FROM wholesale_preview WHERE kind='customer' AND id=?").bind(target.externalId).first<string>("data");
  return raw ? customerLocations(JSON.parse(raw)).map(({id,name})=>({id,name})) : [];
}

type CandidateRow={external_id:string;name:string;source:CrmSource;mode:CrmMode;stale:number;locationId:string|null;locationName:string|null;type:string;
  detail:string;reason:string;dueAt:number;upcoming:number;held:number;contactBlock:string|null};

async function consumerOpportunities(env: Env, now: number, target: Target) {
  const row = await env.DB.prepare(`SELECT p.generation,p.external_id,p.order_count,p.last_order_at,p.orders_json ${crmView(env)}
    WHERE p.source='consumer' AND s.mode='live' AND lower(p.status)='active' AND p.external_id=?`)
    .bind(target.externalId).first<TriggerProfile & { external_id: string; generation: number }>();
  return row ? crmOrderEvents(row, now, "refill-review").map(event => ({
    id: row.external_id, generation: row.generation, occasion: event.occasion, eventKey: event.eventKey, due: event.occurredAt,
  })) : [];
}

export async function listCrmFollowups(env:Env,target?:Target,page?:FollowupPage):Promise<Case[]> {
  const flags = target ? ["followups", "sources." + target.source] : ["followups"];
  if (page?.types?.length === 0 || !await crmFeaturesEnabled(env, ...flags)) return [];
  const now=Date.now(), today=ukDay(now);
  const includeReorders = env.CRM_CONSUMER_LIVE === "1" && target?.source !== "wholesale" &&
    (!page?.types || page.types.some(type => type === "refill" || type === "second_order"));
  const coffee = includeReorders && target ? await consumerOpportunities(env, now, target) : [];
  const accounts=`SELECT p.external_id,p.name,s.id AS source,s.mode,p.generation,p.last_order_at,
    p.email,(s.error IS NOT NULL OR COALESCE(s.last_sync_at,0) NOT BETWEEN ?1 AND ?4) AS stale ${crmView(env)}
    WHERE lower(p.status)='active' AND ${crmFeatureSQL("followups")} AND (?2 IS NULL OR (p.source=?2 AND p.external_id=?3))`;
  const query=`WITH accounts AS (${accounts}), worders AS (
    SELECT a.external_id,COALESCE(json_extract(o.data,'$.locationId'),'primary') AS lid,json_extract(o.data,'$.locationSnapshot.name') AS lname,
      json_extract(o.data,'$.status') AS status,json_extract(o.data,'$.createdAt') AS at,json_extract(o.data,'$.standing.every') AS standing,
      json_extract(o.data,'$.dispatchDate') AS dispatchDay
    FROM accounts a JOIN wholesale_preview o ON o.kind='order' AND json_extract(o.data,'$.customerId')=a.external_id
    WHERE a.source='wholesale' AND json_extract(o.data,'$.preview')=0 AND json_extract(o.data,'$.deletedAt') IS NULL
      AND COALESCE(json_extract(o.data,'$.skipped'),0)=0 AND json_type(o.data,'$.createdAt')='integer'
      AND json_extract(o.data,'$.createdAt') BETWEEN 1 AND ?4
  ), recent AS (
    SELECT *,ROW_NUMBER() OVER (PARTITION BY external_id,lid ORDER BY at DESC) AS rn FROM worders WHERE status='Dispatched' AND standing IS NULL AND at<=?4
  ), timing AS (
    SELECT external_id,lid,MAX(CASE WHEN rn=1 THEN lname END) AS lname,MAX(at) AS last,
      CAST((MAX(at)-MIN(at))/(COUNT(*)-1) AS INTEGER) AS cadence
    FROM recent WHERE rn<=4 GROUP BY external_id,lid HAVING COUNT(*)>=3 AND cadence BETWEEN ${3*DAY} AND ${120*DAY}
  ), coffee(external_id,occasion,event_key,due) AS (
    SELECT a.external_id,json_extract(k.value,'$.occasion'),json_extract(k.value,'$.eventKey'),json_extract(k.value,'$.due')
    FROM json_each(?7) k JOIN accounts a ON a.source='consumer' AND a.mode='live' AND a.generation=json_extract(k.value,'$.generation')
      AND a.external_id=json_extract(k.value,'$.id')
    UNION ALL
    SELECT p.external_id,json_extract(p.reorder_review,'$.occasion'),json_extract(p.reorder_review,'$.eventKey'),
      json_extract(p.reorder_review,'$.dueAt')
    FROM crm_sources s JOIN crm_profiles p INDEXED BY crm_profiles_reorder_due
      ON p.source=s.id AND p.generation=s.active_generation
    WHERE ?12=1 AND s.id='consumer' AND s.mode='live' AND ${crmFeatureSQL("sources.consumer")}
      AND p.reorder_review IS NOT NULL AND lower(p.status)='active'
      AND json_extract(p.reorder_review,'$.dueAt') BETWEEN ?13 AND ?14
      AND json_extract(p.reorder_review,'$.expiresAt')>=?4
  ), cases_list(source,external_id,locationId,locationName,type,reason,detail,dueAt,upcoming) AS (
    SELECT 'wholesale',t.external_id,t.lid,t.lname,'missed_order','Usual reorder is due','Based on the recent fulfilled orders for this location.',t.last+t.cadence,0
    FROM timing t WHERE t.last+t.cadence<=?4 AND NOT EXISTS(SELECT 1 FROM worders w WHERE w.external_id=t.external_id AND w.lid=t.lid AND w.status IN ('New','Preparing','Ready'))
    UNION ALL SELECT 'wholesale',w.external_id,w.lid,w.lname,'standing_order',
      CASE WHEN w.dispatchDay<?5 THEN 'Standing order needs review' WHEN w.dispatchDay=?5 THEN 'Standing delivery due today' ELSE 'Standing delivery scheduled' END,w.dispatchDay,
      CAST(strftime('%s',w.dispatchDay) AS INTEGER)*1000,w.dispatchDay>?5 FROM worders w WHERE w.status IN ('New','Preparing','Ready')
      AND w.standing IN (1,2,4,'month') AND length(w.dispatchDay)=10 AND date(w.dispatchDay,'+0 days')=w.dispatchDay
    UNION ALL SELECT 'wholesale',i.customer_id,
      CASE WHEN COALESCE(json_array_length(i.data,'$.orderIds'),0)<=1 AND ord.id IS NOT NULL THEN COALESCE(json_extract(ord.data,'$.locationId'),'primary') END,
      CASE WHEN COALESCE(json_array_length(i.data,'$.orderIds'),0)<=1 THEN json_extract(ord.data,'$.locationSnapshot.name') END,
      'invoice','Invoice payment overdue',i.invoice_number||' · £'||printf('%.2f',(${OUTSTANDING_BALANCE_SQL})/100.0),
      CAST(strftime('%s',${PAYMENT_DUE_SQL}) AS INTEGER)*1000,0 FROM accounts a JOIN wholesale_invoices i ON a.source='wholesale' AND i.customer_id=a.external_id
      ${LIVE_ACCOUNTING_JOIN} LEFT JOIN wholesale_preview ord ON ord.kind='order' AND ord.id=i.order_id
      WHERE ${PAYMENT_DUE_SQL}<?5 AND date(${PAYMENT_DUE_SQL},'+0 days')=${PAYMENT_DUE_SQL}
        AND (ord.id IS NULL OR (json_extract(ord.data,'$.customerId')=i.customer_id
          AND json_extract(ord.data,'$.preview')=0 AND json_extract(ord.data,'$.deletedAt') IS NULL))
        AND (${OUTSTANDING_BALANCE_SQL})>0 AND NOT ${INVOICE_REVIEW_SQL}
    UNION ALL SELECT 'consumer',f.external_id,NULL,NULL,
      CASE f.occasion WHEN 'second-order' THEN 'second_order' ELSE 'refill' END,
      CASE f.occasion WHEN 'second-order' THEN 'Second order opportunity' ELSE 'Coffee refill opportunity' END,
      CASE f.occasion WHEN 'second-order' THEN 'Estimate based on the first delivered bag.' ELSE 'Estimate based on the delivered bag and recent purchases.' END,
      f.due,f.due>?4 FROM coffee f
    UNION ALL SELECT h.source,h.external_id,NULLIF(h.location_id,''),NULL,'care_case','Open care case',h.note,h.at,0
    FROM crm_followup_holds h JOIN accounts a ON a.source=h.source AND a.mode=h.mode AND a.external_id=h.external_id
    WHERE h.type='hold_care' AND (h.until_day IS NULL OR h.until_day>=?5)
  ), cases AS (SELECT c.*,CASE WHEN f.external_id IS NULL THEN NULL
    WHEN EXISTS(SELECT 1 FROM crm_delivery_outbox m WHERE m.source='consumer' AND m.external_id=f.external_id AND m.occasion=f.occasion
      AND m.state IN ('queued','sending','retry','paused','unknown','sent') AND (m.event_key=f.event_key OR (m.event_key IS NULL AND m.created_at>=a.last_order_at)))
      THEN 'An outreach for this purchase is already recorded.'
    WHEN NOT EXISTS(SELECT 1 FROM crm_delivery_contacts d JOIN crm_delivery_consent k ON k.source=d.source AND k.external_id=d.external_id
      AND k.channel=d.channel AND k.destination_hash=d.destination_hash AND k.occasion=f.occasion AND k.granted=1 AND k.recorded_at<=?4
      WHERE d.source='consumer' AND d.external_id=f.external_id AND d.verified_at<=?4
        AND (d.channel<>'email' OR (lower(trim(a.email))=d.destination AND NOT EXISTS(SELECT 1 FROM email_suppressions e WHERE e.email=d.destination AND e.active=1)))
        AND NOT EXISTS(SELECT 1 FROM crm_delivery_optouts x WHERE x.channel=d.channel AND x.destination_hash=d.destination_hash))
      THEN 'No verified contact with current permission for this reminder.' END AS contactBlock
    FROM cases_list c JOIN accounts a ON a.source=c.source AND a.external_id=c.external_id
    LEFT JOIN coffee f ON c.source='consumer' AND f.external_id=c.external_id AND c.type=replace(f.occasion,'-','_')
    WHERE ?8 IS NULL OR c.type IN (SELECT value FROM json_each(?8))
  ), candidates AS (SELECT a.source,a.mode,a.external_id,a.name,a.stale,c.*,
    CASE WHEN c.type='care_case' THEN 0 ELSE (
      c.contactBlock IS NOT NULL OR EXISTS(SELECT 1 FROM crm_followup_holds h WHERE h.source=a.source AND h.mode=a.mode AND h.external_id=a.external_id
        AND (h.location_id='' OR c.locationId IS NULL OR h.location_id=c.locationId) AND (h.until_day IS NULL OR h.until_day>=?5))
      OR EXISTS(SELECT 1 FROM crm_contacts_log h WHERE h.source=a.source AND h.mode=a.mode AND h.external_id=a.external_id AND h.type='contact' AND h.at>?6
        AND (h.location_id='' OR c.locationId IS NULL OR h.location_id=c.locationId))) END AS held
  FROM cases c JOIN accounts a ON a.source=c.source AND a.external_id=c.external_id)
  SELECT * FROM candidates
  WHERE ?9 IS NULL OR CASE WHEN stale OR held THEN 'held' WHEN upcoming THEN 'upcoming' ELSE 'ready' END=?9
  ORDER BY stale,held,upcoming,type='care_case' DESC,dueAt,name,source,external_id,locationId,type,detail LIMIT ?10 OFFSET ?11`;
  const {results}=await env.DB.prepare(query)
    .bind(now-FRESH_FOR,target?.source??null,target?.externalId??null,now,today,now-2*DAY,JSON.stringify(coffee),
      page?.types ? JSON.stringify(page.types) : null,page?.status??null,page ? FOLLOWUP_PAGE_SIZE+1 : 80,page?.offset??0,
      Number(includeReorders && !target),now-45*DAY,now+7*DAY).all<CandidateRow>();
  const cases:Case[]=results.map(r=>({id:r.source+":"+r.external_id,name:r.name,source:r.source,mode:r.mode,locationId:r.locationId,
    locationName:r.locationName??undefined,type:r.type,dueAt:r.dueAt,reason:r.reason,detail:r.detail,blockedReason:r.stale?"Waiting for a fresh source snapshot.":
      r.contactBlock || (r.held ? "An outreach hold or recent contact applies." : undefined),
    status:r.stale || r.held ? "held" : r.upcoming ? "upcoming" : "ready"}));
  return cases;
}

function activityRows(env:Env,target?:Target) {
  return env.DB.prepare(`WITH visible AS (SELECT p.source,s.mode,p.external_id,p.name ${crmView(env)})
    SELECT l.id,l.at,l.type,l.note,l.location_id AS locationId,v.name,v.source||':'||v.external_id AS customerId
    FROM crm_contacts_log l JOIN visible v ON v.source=l.source AND v.external_id=l.external_id AND v.mode=l.mode
    WHERE (?1 IS NULL OR (l.source=?1 AND l.external_id=?2)) ORDER BY l.at DESC,l.id DESC LIMIT 60`)
    .bind(target?.source??null,target?.externalId??null).all<{id:number;at:number;type:string;note:string;locationId:string|null;name:string;customerId:string}>()
    .then(r=>r.results.map(a=>({id:"note:"+a.id,at:a.at,title:names[a.type]||"Account updated",detail:[a.name,a.note].filter(Boolean).join(" · "),locationId:a.locationId||null,customerId:a.customerId})));
}

export async function handleCrmFollowups(req:Request,env:Env,route:string,actor:{id:string;name:string}) {
  const global=route==="activity";
  await requireCrmFeatures(env,global?"activity":"followups");
  if(global && req.method==="GET") {
    const [notes,changes]=await Promise.all([activityRows(env),env.DB.prepare("SELECT id,at,actor,text FROM audit_log WHERE kind='crm' ORDER BY at DESC,id DESC LIMIT 60")
      .all<{id:number;at:number;actor:string;text:string}>()]);
    return json({activity:[...notes,...changes.results.map(r=>({id:"audit:"+r.id,at:r.at,title:r.text,detail:r.actor}))].sort((a,b)=>b.at-a.at).slice(0,60)});
  }
  if (route==="followups" && req.method==="GET") {
    const params=new URL(req.url).searchParams;
    const rawPage=params.get("page");
    let page:FollowupPage|undefined;
    if(rawPage!==null) {
      const offset=Number(rawPage)*FOLLOWUP_PAGE_SIZE;
      const category=params.get("category"),status=params.get("status");
      if(!/^\d+$/.test(rawPage) || !Number.isSafeInteger(offset) ||
        (category!==null && !Object.hasOwn(followupTypes,category)) ||
        (status!==null && !["ready","held","upcoming"].includes(status))) throw invalid("Choose a valid follow-up view.");
      page={offset,status,types:category===null ? null : followupTypes[category as keyof typeof followupTypes]};
    }
    const includeApplications=!page || params.get("casesOnly")!=="1";
    const [rows, pending] = await Promise.all([listCrmFollowups(env,undefined,page),
      includeApplications ? crmFeaturesEnabled(env,"account.access").then(on => on ? crmPendingWholesale(env) : null) : null]);
    const followUps=page ? rows.slice(0,FOLLOWUP_PAGE_SIZE) : rows;
    return json({followUps, ...(includeApplications ? {applications:pending?.items || [],applicationCount:pending?.count || 0} : {}),
      ...(page ? {hasMore:rows.length>FOLLOWUP_PAGE_SIZE} : {})});
  }
  const match=/^customers\/([^/]+)\/followups$/.exec(route);
  if(!match) throw new ApiError(404,"not_found","Unknown CRM action.");
  const target=parseCrmCustomer(match[1]), owner=await account(env,target);
  const locations=await locationsFor(env,target);
  if(req.method==="GET") {
    const [followUps,activity,holds]=await Promise.all([listCrmFollowups(env,target),crmFeaturesEnabled(env,"activity").then(on=>on?activityRows(env,target):[]),
      env.DB.prepare(`SELECT id,type,NULLIF(location_id,'') AS locationId,note,until_day AS until FROM crm_followup_holds
        WHERE source=? AND mode=? AND external_id=? AND ${activeHold} ORDER BY at DESC`).bind(target.source,owner.mode,target.externalId,ukDay(Date.now())).all()]);
    return json({locations,followUps,activity,holds:holds.results});
  }
  if(req.method!=="POST") throw new ApiError(405,"method_not_allowed","Use the contact form to make this change.");
  const data=await readJson<{type?:string;locationId?:string;note?:string;holdId?:string;until?:string}>(req,4096);
  if(!data || Array.isArray(data) || Object.keys(data).some(k=>!["type","locationId","note","until","holdId"].includes(k)) ||
    typeof data.type!=="string" || !Object.hasOwn(names,data.type)) throw invalid("Choose a follow-up action.");
  const type=data.type,locationId=data.locationId??"",rawNote=data.note??"",until=data.until||null;
  const removesHold=type==="clear_hold" || type==="resolve_care";
  if(typeof locationId!=="string" || (!removesHold && locationId!=="" && !locations.some(l=>l.id===locationId))) {
    throw invalid("Choose a location for this account.");
  }
  if(typeof rawNote!=="string" || rawNote.length>600 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(rawNote)) throw invalid("Check the note.");
  const note=rawNote.trim(),now=Date.now();
  if((type==="contact" || type==="hold_care") && !note) throw invalid("Enter a brief note.");
  if(type==="close_season" && target.source!=="wholesale") throw invalid("Seasonal closures apply to a business.");
  if(until && (typeof until!=="string" || !/^\d{4}-\d{2}-\d{2}$/.test(until) ||
    !Number.isFinite(Date.parse(until)) || new Date(until).toISOString().slice(0,10)!==until || until<ukDay(now))) throw invalid("Choose a valid end date.");
  if((type==="snooze" || type==="close_season") && !until) throw invalid("Choose the final day to hold contact.");
  const fresh=type==="contact" || type==="resolve_care";
  if(fresh && (owner.error || !owner.last_sync_at || owner.last_sync_at<now-FRESH_FOR || owner.last_sync_at>now)) throw new ApiError(409,"stale_source","Refresh the source before acting on this record.");
  const gate=`${crmFeatureSQL("followups")} AND EXISTS(SELECT 1 ${crmView(env)}
    WHERE p.source=? AND s.mode=? AND p.external_id=? ${fresh ? "AND s.error IS NULL AND s.last_sync_at BETWEEN ? AND ?" : ""})`;
  const gateArgs=[target.source,owner.mode,target.externalId,...(fresh ? [now-FRESH_FOR,now] : [])];
  const scope=[target.source,owner.mode,target.externalId,locationId];
  const statements:D1PreparedStatement[]=[];
  if(removesHold) {
    if(typeof data.holdId!=="string") throw invalid("Choose an active hold.");
    statements.push(env.DB.prepare(`DELETE FROM crm_followup_holds WHERE source=? AND mode=? AND external_id=? AND location_id=? AND id=? AND
      ${type==="resolve_care"?"type='hold_care'":"type<>'hold_care'"} AND ${activeHold} AND ${gate}`).bind(...scope,data.holdId,ukDay(now),...gateArgs));
  } else if(type!=="contact"){
    statements.push(env.DB.prepare(`INSERT INTO crm_followup_holds (source,mode,external_id,location_id,id,type,note,until_day,at)
      SELECT ?,?,?,?,?,?,?,?,? WHERE ${gate} ON CONFLICT(source,mode,external_id,location_id,type) DO UPDATE
      SET id=excluded.id,note=excluded.note,until_day=excluded.until_day,at=excluded.at`).bind(...scope,crypto.randomUUID(),type,note,until,now,...gateArgs));
  }
  statements.push(env.DB.prepare(`INSERT INTO crm_contacts_log(source,mode,external_id,location_id,type,note,actor_id,at)
    SELECT ?,?,?,?,?,?,?,? WHERE ${gate} ${statements.length?"AND changes()>0":""}`).bind(...scope,type,note,actor.id,now,...gateArgs));
  const outcome=await env.DB.batch(statements);
  if(!outcome.at(-1)?.meta.changes) {
    if(!await crmFeaturesEnabled(env,"followups","sources."+target.source)) throw crmDisabled();
    throw new ApiError(409,"hold_changed","This hold changed. Reload the customer.");
  }
  return json({ok:true});
}
