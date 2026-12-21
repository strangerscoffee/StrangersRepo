import { orderOperation } from "./orderCommand";
import { withDispatchedBy } from "./wholesaleDispatchedBy";
import { startAutoInvoice } from "./autoInvoice";
// The staff orders page (diary host) for accounts an admin has given wholesale orders access. Separate from Admin's
// order payload: no money, invoice documents or employee attribution. Granted staff may read and edit an order's
// status, internal note and tracking link (the same version-checked update as Admin), print orders and bag totals,
// and read customers' contact and delivery details (never payment terms, internal customer notes, the minimum-order
// exemption or login details).
import type {StaffSession,User} from "./auth";
import {ApiError,type Env,invalid,json,readJson} from "./http";
import {customerOrdersUrl,handleOrderCollection,ordersToPrint,takeOrderFor,TAKEN_SOURCES,tellCustomerStandingChange,updateOrderStatus,updatePackingLine,switchOrderCourier} from "./wholesale";
import {deliveryMethodFilter,dispatchFilter,orderSort,packingTotals} from "./wholesalePacking";
import {wholesaleCustomer,type Customer} from "./wholesaleAccounts";
import {catalogue,packsOf} from "./wholesaleCatalogue";
import {catalogueFor} from "./wholesaleWhiteLabel";
import {customerLocations} from "./wholesaleCustomers";
import {get,object} from "./wholesaleStore";
import {audit} from "./audit";
import {clearTab,listTabs,setOnTab} from "./wholesaleTabs";
import {amendLines,skipRun} from "./wholesaleStanding";
import {staffWritePermission} from "./access";
import {requireStaffOrders} from "./staffOrdersAccess";
import {dispatchQueue,attentionWorkSteps,matchAttention,visibleWorkSteps} from "./wholesale/dispatchQueue";
import {handleCollectionHandovers} from "./wholesale/collectionHandover";
import {orderTrackingNumbers} from "./wholesale/orderTracking";
import {bikeCourierOrderNotice,type BikeCourierNotice} from "./wholesale/bikeCourierOutbox";
import {bikeCourierReplies,bikeCourierRepliesFor} from "./bikeCourier/replies";
import {staffQueueCheck} from "./staffOrdersRevision";
import {isPostalDelivery,LOCAL_BIKE_DELIVERY} from "../public/wholesale/shipping.js";
import {wholesaleDeliveryProgress} from "./wholesale/customerParcels";
import {handleWholesaleRoyalMail,ROYAL_MAIL_ORDER_ROUTE} from "./wholesaleRoyalMail";
import {LIVE_ACCOUNTING_JOIN,UNCONFIRMED_BALANCE_SQL,PAYMENT_DUE_SQL,OUTSTANDING_BALANCE_SQL} from "./quickbooks/observations";
import {londonToday} from "./rota/util";
import {checkApproval,handleEmailOrders,markApproved} from "./emailOrders/routes";
import type {Row as EmailRow} from "./emailOrders/store";

type PaymentFlags = { overdue: boolean; review: boolean };
async function paymentFlags(env: Env, customerIds: string[]) {
  const ids = [...new Set(customerIds)];
  const result = new Map<string, PaymentFlags>();
  if (!ids.length) return result;
  // A single bound array covers a whole queue page within D1's parameter limit.
  const customerSet = JSON.stringify(ids), day = londonToday();
  const groups = await env.DB.batch<{ customer_id: string; overdue: number; review: number }>([
    env.DB.prepare(`SELECT i.customer_id,
      MAX(CASE WHEN ${PAYMENT_DUE_SQL}<? AND ${OUTSTANDING_BALANCE_SQL}>0 THEN 1 ELSE 0 END) AS overdue,
      MAX(CASE WHEN ${UNCONFIRMED_BALANCE_SQL} THEN 1 ELSE 0 END) AS review
      FROM wholesale_invoices i ${LIVE_ACCOUNTING_JOIN}
      WHERE i.customer_id IN (SELECT value FROM json_each(?)) GROUP BY i.customer_id`).bind(day, customerSet),
    // QuickBooks invoices matched to orders by hand, with their last read balance (src/quickbooks/matchedObservations.ts).
    env.DB.prepare(`SELECT x.customer_id,
      MAX(CASE WHEN m.status IN ('unpaid','part-paid') AND m.outstanding_pence>0 AND m.due_date<? THEN 1 ELSE 0 END) AS overdue,
      MAX(CASE WHEN m.status IS NULL OR m.status NOT IN ('paid','settled','voided','unpaid','part-paid') THEN 1 ELSE 0 END) AS review
      FROM wholesale_invoiced_elsewhere x LEFT JOIN quickbooks_connections c
        ON c.environment=x.environment AND c.realm_id=x.realm_id AND c.status='connected'
      LEFT JOIN quickbooks_matched_observations m
        ON m.environment=c.environment AND m.realm_id=c.realm_id AND m.remote_id=x.remote_id
        AND x.remote_customer_id<>'' AND m.observed_customer_id=x.remote_customer_id AND m.ownership_issue=''
      WHERE x.environment='production' AND x.customer_id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM quickbooks_exports own WHERE own.environment=x.environment AND own.realm_id=x.realm_id
          AND own.remote_id=x.remote_id AND own.state='linked')
      GROUP BY x.customer_id`).bind(day, customerSet),
  ]);
  for (const group of groups) for (const row of group.results) {
    const had = result.get(row.customer_id);
    result.set(row.customer_id, { overdue: !!had?.overdue || !!row.overdue, review: !!had?.review || !!row.review });
  }
  return result;
}

const REAL_ORDER = "kind='order' AND json_extract(data,'$.preview')=0 AND json_extract(data,'$.deletedAt') IS NULL";
// Return only what the queue renders. Selection, packing and printing use the full staff projection.
const QUEUE_DATA = `json_object(
  'business',json_extract(data,'$.business'), 'status',json_extract(data,'$.status'),
  'delivery',json_extract(data,'$.delivery'), 'createdAt',json_extract(data,'$.createdAt'),
  'locationName',COALESCE(NULLIF(json_extract(data,'$.locationSnapshot.name'),''),'Main location'),
  'dispatchDate',COALESCE(json_extract(data,'$.dispatchDate'),''),
  'standingEvery',COALESCE(json_extract(data,'$.standing.every'),0),
  'onTab',COALESCE(json_extract(data,'$.tab') NOT IN ('',0),0) AND COALESCE(json_extract(data,'$.tabClearedId') IN ('',0),1),
  'packs',json_extract(data,'$.packs'), 'grams',json_extract(data,'$.grams'),
  'note',COALESCE(json_extract(data,'$.note'),''), 'hasCustomerNote',COALESCE(json_extract(data,'$.customerNote') != '',0),
  'customerId',json_extract(data,'$.customerId')
)`;

async function readStaffOrder(env: Env, id: string) {
  const row = await env.DB.prepare(`SELECT data,version FROM wholesale_preview WHERE ${REAL_ORDER} AND id=?`)
    .bind(id).first<{ data: string; version: number }>();
  return row && { ...JSON.parse(row.data), id, version: row.version };
}
/** What the staff orders page sees of an order: fulfilment details, never prices, invoices or who placed it. */
function staffView(o:any,account?:PaymentFlags,deliveryProgress?:{ delivered: number; total: number },bikeCourierNotice?:BikeCourierNotice,bikeCourierReplies?:{text:string;sentAt:number;matched:string}[]){
  const trackingNumbers = orderTrackingNumbers(o);
  return {
    ...(trackingNumbers.length ? { trackingNumbers } : {}),
    id:o.id,version:o.version,deliveryProgress,...(bikeCourierNotice ? {bikeCourierNotice} : {}),...(bikeCourierReplies?.length ? {bikeCourierReplies} : {}),...(o.bikeParcel ? {bikeParcel:o.bikeParcel} : {}),bikeCourierPausedUntil:o.bikeCourierPausedUntil||"",business:o.business,reference:o.reference,status:o.status,delivery:o.delivery,createdAt:o.createdAt,
    locationName:o.locationSnapshot?.name||'Main location',
    address:o.locationSnapshot?.address??o.customerSnapshot?.address??'',postcode:o.locationSnapshot?.postcode??o.customerSnapshot?.postcode??'',
    deliveryNotes:o.locationSnapshot?.deliveryNotes??o.deliveryNotes??'',customerNote:o.customerNote||'',note:o.note||'',takenSource:o.takenFor?.source||'',trackingUrl:o.trackingUrl||'',dispatchDate:o.dispatchDate||'',standingEvery:o.standing?.every||0,onTab:!!o.tab&&!o.tabClearedId,customerId:o.customerId||null,packs:o.packs,grams:o.grams,
    lines:o.lines.map((l:any)=>({productId:l.productId,title:l.title,pack:l.pack,packLabel:l.packLabel,grind:l.grind,grindLabel:l.grindLabel,grindHint:l.grindHint,decaf:l.decaf,quantity:l.quantity,grams:l.grams,...(l.recipe?{recipe:l.recipe}:{})})),
    account:account||{overdue:false,review:false},...(Array.isArray(o.packedLines)?{packedLines:o.packedLines}:{}),
    // Changes to the bags and skipped deliveries: whether the customer did it themselves, never which staff member.
    changed:o.amendedAt?{at:o.amendedAt,byCustomer:!!o.amendedByCustomer,thisDeliveryOnly:!!o.repeatLines}:null,
    skipped:o.skipped?{at:o.skipped.at,byCustomer:!!o.skipped.customer}:null,
    // Who dispatched it and when (the owner's decision, 16 Dec 2026: staff see this one name).
    ...(o.status==='Dispatched'&&o.dispatchedBy?{dispatchedBy:o.dispatchedBy,dispatchedAt:o.dispatchedAt||null}:{}),
  };
}
/** A customer's contact and delivery details, read-only for staff with orders access. */
function staffCustomer(c: Customer & {id:string; version:number}){
  return {id:c.id,version:c.version,business:c.business,...(c.localBikeDelivery ? {localBikeDelivery:true} : {}),contact:c.contact||'',email:c.email||'',accountsEmail:c.accountsEmail||'',phone:c.phone||'',status:c.status==='On hold'?'On hold':'Active',
    locations:customerLocations(c).map(l=>({id:l.id,name:l.name,contact:l.contact,phone:l.phone,address:l.address,postcode:l.postcode,deliveryNotes:l.deliveryNotes})),
    defaultLocationId:c.defaultLocationId||'primary'};
}
async function customers(req:Request,env:Env){
  const q=(new URL(req.url).searchParams.get('q')||'').trim();
  if(q.length>120)throw invalid("Search can be up to 120 characters.");
  const where=["kind='customer'"],values:string[]=[];
  if(q){const pattern='%'+q.replace(/[\\%_]/g,'\\$&')+'%';where.push("(json_extract(data,'$.business') LIKE ? ESCAPE '\\' OR json_extract(data,'$.contact') LIKE ? ESCAPE '\\' OR json_extract(data,'$.postcode') LIKE ? ESCAPE '\\')");values.push(pattern,pattern,pattern)}
  const rows=await env.DB.prepare(`SELECT id,data,version FROM wholesale_preview WHERE ${where.join(' AND ')} ORDER BY json_extract(data,'$.business') COLLATE NOCASE,id LIMIT 501`).bind(...values).all<{id:string;data:string;version:number}>();
  return {customers:rows.results.slice(0,500).map(row=>staffCustomer({...JSON.parse(row.data),id:row.id,version:row.version})),more:rows.results.length>500};
}
/** Only these order-entry operations are shared with Admin. Callers enforce the permissions of their own surface. */
export async function handleOrderEntry(req: Request, env: Env, route: string, user: User,
  links: {preview?: string; diary?: string}, ctx?: ExecutionContext, session?: StaffSession): Promise<Response | null> {
  const closeAttempt=/^attempts\/(WS-[A-F0-9]{32})\/close$/.exec(route);
  if(closeAttempt&&req.method==="POST"){
    const body=object(await readJson(req,2048));
    if(typeof body.customerId!=="string"||!/^[a-f0-9-]{36}$/.test(body.customerId))throw invalid("Choose the original customer.");
    const at=Date.now(),id=closeAttempt[1];
    // Competes atomically with the original INSERT. Never cancels an existing
    // order: a saved order wins and is recovered; otherwise a tombstone prevents
    // any delayed original request from arriving after the user starts again.
    const marker={preview:false,customerId:body.customerId,createdBy:user.id,createdName:user.name,takenFor:{source:"Other",at},unplacedAttempt:true,requestKey:"closed-attempt:"+user.id,status:"Cancelled",deletedAt:at,deletedBy:user.name,createdAt:at,date:londonToday(),lines:[],pence:0,grams:0,packs:0};
    const permission = await staffWritePermission(req, env, user, "staff-orders", session);
    const inserted = await env.DB.prepare(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
      SELECT 'order',?,?,1,? WHERE 1=1${permission.sql} ON CONFLICT(kind,id) DO NOTHING`)
      .bind(id, JSON.stringify(marker), at, ...permission.args).run();
    if (!inserted.meta.changes) await permission.check(env);
    const order=await get<Record<string,any>>(env,"order",id);
    if(!order||order.createdBy!==user.id||!order.takenFor||order.preview!==false)throw new ApiError(404,"not_found","This request belongs to another account.");
    await requireStaffOrders(env,user);
    if(order.deletedAt==null)return json({closed:false,order:staffView(order)});
    if(inserted.meta.changes)await audit(env,"staff_order_attempt_closed",user.name,`${user.name} closed unplaced wholesale request ${id}. No customer order was cancelled.`);
    return json({closed:true});
  }
  const receipt=/^orders\/(WS-[A-F0-9]{32})\/receipt$/.exec(route);
  if(receipt&&req.method==="GET"){
    const order=await get<Record<string,any>>(env,"order",receipt[1]);
    if(!order||order.createdBy!==user.id||!order.takenFor||order.preview!==false)throw new ApiError(404,"not_found","No submitted order found for this account.");
    if(order.deletedAt!=null)throw new ApiError(410,"order_deleted","This order or request is closed. Acknowledge the outcome before starting another order.");
    await requireStaffOrders(env,user);
    return json({order:staffView(order)});
  }
  // Taking an order for a customer (by email, phone or at the door): the same checks as the ordering site, at
  // today's catalogue prices, which this page never shows.
  if(route==="orders"&&req.method==="POST"){
    // From an email order (the Email orders tab): checked first, linked once placed.
    let fromEmail:EmailRow|null=null;
    const placed=await takeOrderFor(req,env,user,{admin:"",diary:new URL(links.diary||"/",req.url).href,preview:links.preview},ctx,async submitted=>{
      fromEmail=await checkApproval(env,submitted.emailOrderId);
      if(!fromEmail)return;
      const id=typeof submitted.requestId==="string"?"WS-"+submitted.requestId.replaceAll("-","").toUpperCase():"";
      if(fromEmail.state==="approved"&&fromEmail.order_id!==id)throw new ApiError(409,"email_order_placed",`This email order was already placed as ${fromEmail.order_id} by ${fromEmail.approved_by}.`);
      if(fromEmail.state==="dismissed")throw new ApiError(409,"email_order_closed",`${fromEmail.dismissed_by} closed this email order (${fromEmail.dismissed_reason}). Reopen it first.`);
    });
    await requireStaffOrders(env,user);
    if(fromEmail)await markApproved(env,fromEmail,{id:placed.order.id,customerId:placed.order.customerId,business:placed.order.business},user);
    return json({order:staffView(placed.order),created:placed.created},placed.created?201:200);
  }
  if (req.method !== "GET") return null;
  // What a customer can order: their own coffees first, then the range; sizes and grinds, no prices.
  if(route==="catalogue"){
    const id=new URL(req.url).searchParams.get('customer')||'';
    const customer=/^[a-f0-9-]{36}$/.test(id)?await wholesaleCustomer(env,id):null;
    if(!customer)throw new ApiError(404,"not_found","Choose a customer from the list.");
    const products=catalogueFor((await catalogue(env)).filter(p=>p.active),customer.id).map((p:any)=>({id:p.id,title:p.title,yours:!!p.yours,inStock:!!p.inStock,decaf:(p.categories||[]).includes("decaf"),packs:packsOf(p),
      grinds:p.grindOptions.filter((g:any)=>g.enabled).map((g:any)=>({id:g.id,label:g.label,hint:g.hint||""}))}));
    await requireStaffOrders(env,user);
    return json({products,sources:TAKEN_SOURCES,autoTab:!!customer.autoTab,customer:staffCustomer(customer)});
  }
  if(route==="customers"){const result=await customers(req,env);await requireStaffOrders(env,user);return json(result);}
  return null;
}

export async function handleStaffOrders(req:Request,env:Env,route:string,user:User,links:{preview?:string;diary?:string}={},ctx?:ExecutionContext,session?:StaffSession):Promise<Response>{
  const validation = route === "orders" && req.method === "GET" ? await staffQueueCheck(req, env, user, session) : null;
  if (validation?.unchanged) return validation.reuse();
  if (!validation) await requireStaffOrders(env,user);
  const entry = await handleOrderEntry(req, env, route, user, links, ctx, session);
  if (entry) return entry;
  if(route==="email-orders"||route.startsWith("email-orders/")){
    const response=await handleEmailOrders(req,env,route,user,session,new URL(links.diary||"/",req.url).href);
    await requireStaffOrders(env,user);
    return response;
  }
  if(route==="handover"){
    if(req.method==="HEAD")return new Response(null,{status:204,headers:{"cache-control":"no-store"}});
    const response=await handleCollectionHandovers(req,env,user);
    await requireStaffOrders(env,user);
    return response;
  }
  const orderHandover=/^orders\/(WS-[A-F0-9]{32})\/handover$/.exec(route);
  if(orderHandover){
    const response=await handleOrderCollection(req,env,user,links,ctx,orderHandover[1],session);
    await requireStaffOrders(env,user);
    return response;
  }
  if(route==="dispatch-queue"){
    const response=await dispatchQueue(req,env,"staff");
    await requireStaffOrders(env,user);
    return response;
  }
  const shipping=ROYAL_MAIL_ORDER_ROUTE.exec(route);
  if(shipping){
    const response=await handleWholesaleRoyalMail(req,env,shipping[1],shipping[2],user,"staff");
    await requireStaffOrders(env,user);
    return response;
  }
  const orderMatch=/^orders\/((?:PREVIEW|WS)-[A-F0-9]{32})$/.exec(route);
  if(orderMatch){
    if (req.method === "GET") {
      const stored = orderMatch[1].startsWith("WS-") ? await readStaffOrder(env, orderMatch[1]) : null;
      if (!stored) throw new ApiError(404, "not_found", "Order not found.");
      const [order] = await withDispatchedBy(env, [stored]);
      const [flags, progress, courierNotice, courierReplies] = await Promise.all([
        paymentFlags(env, order.customerId ? [order.customerId] : []), wholesaleDeliveryProgress(env, [order]), bikeCourierOrderNotice(env, order),
        order.delivery === LOCAL_BIKE_DELIVERY ? bikeCourierReplies(env, order.id) : [],
      ]);
      await requireStaffOrders(env, user);
      return json({ order: staffView(order, flags.get(order.customerId), progress.get(order.id), courierNotice, courierReplies) });
    }
    if(req.method!=="PATCH")return json({code:"method_not_allowed",message:"Use GET to read or PATCH to change an order."},405,{Allow:"GET, PATCH"});
    const body=object(await readJson(req,8192));
    const permission = await staffWritePermission(req, env, user, "staff-orders", session);
    const updated=await updateOrderStatus(env,orderMatch[1],{ifVersion:body.ifVersion,status:body.status,note:body.note,trackingUrl:body.trackingUrl,requirePacked:body.requirePacked,bikeParcel:body.bikeParcel,queueHandover:body.queueHandover},user.name,{operation:await orderOperation(req,user.id,body),customerOnly:true,staffHandover:true,notify:{ctx,ordersUrl:customerOrdersUrl(env,links,req)},permission});
    const courierNotice=await bikeCourierOrderNotice(env,updated);
    const courierReplies=updated.delivery===LOCAL_BIKE_DELIVERY?await bikeCourierReplies(env,updated.id):[];
    await permission.check(env);
    return json({order:staffView(updated,undefined,undefined,courierNotice,courierReplies)});
  }
  const packingOrder=/^orders\/(WS-[A-F0-9]{32})\/packing$/.exec(route);
  if(packingOrder&&req.method==="PATCH"){
    const permission = await staffWritePermission(req, env, user, "staff-orders", session);
    const order=await updatePackingLine(env,packingOrder[1],object(await readJson(req,2048)),permission);
    const flags=await paymentFlags(env,order.customerId?[order.customerId]:[]);
    await permission.check(env);
    return json({order:staffView(order,order.customerId?flags.get(order.customerId):undefined)});
  }
  if(route==="packing-totals"&&req.method==="GET"){
    const totals=await packingTotals(env,new URL(req.url).searchParams);
    await requireStaffOrders(env,user);
    return json(totals);
  }
  // Changing the bags on an order (and, on a standing order, for this delivery only or from now on) and skipping a
  // standing delivery: the same rules as Admin. Bags only here; the server prices them.
  const change=/^orders\/(WS-[A-F0-9]{32})\/(lines|skip)$/.exec(route);
  if(change&&((change[2]==="lines"&&req.method==="PUT")||(change[2]==="skip"&&req.method==="POST"))){
    const body=await readJson(req,32*1024),id=change[1];
    const saved=change[2]==="lines"?await amendLines(env,id,body,user.name):await skipRun(env,id,body,user.name,{},ctx);
    await requireStaffOrders(env,user);
    await tellCustomerStandingChange(env,ctx,saved,change[2] as "lines"|"skip",body,customerOrdersUrl(env,links,req),new URL(links.diary||"/",req.url).href,user.name);
    return json({order:staffView(saved,undefined,undefined,await bikeCourierOrderNotice(env,{id:saved.id,delivery:saved.delivery,status:saved.status}))});
  }
  // Royal Mail or the bike courier for one order (the owner's request, 10 Dec 2026): switchOrderCourier.
  const courierOrder=/^orders\/(WS-[A-F0-9]{32})\/courier$/.exec(route);
  if(courierOrder&&req.method==="PUT"){
    const permission=await staffWritePermission(req,env,user,"staff-orders",session);
    const {order,cancellation}=await switchOrderCourier(env,courierOrder[1],await readJson(req,4096),user.name,{permission,ctx});
    await permission.check(env);
    const [courierNotice,courierReplies]=await Promise.all([bikeCourierOrderNotice(env,order),order.delivery===LOCAL_BIKE_DELIVERY?bikeCourierReplies(env,order.id):[]]);
    return json({order:staffView(order,undefined,undefined,courierNotice,courierReplies),cancellation});
  }
  // Customer tabs: kg and bags only here (no money); the same checks as Admin.
  const tabOrder=/^orders\/(WS-[A-F0-9]{32})\/tab$/.exec(route),tabClear=/^tabs\/([a-f0-9-]{36})\/clear$/.exec(route);
  if (tabOrder && req.method === "PUT") {
    const permission = await staffWritePermission(req, env, user, "staff-orders", session);
    const saved = await setOnTab(env, tabOrder[1], await readJson(req, 4096), user.name, permission);
    await permission.check(env);
    return json({ order: staffView(saved) });
  }
  if (tabClear && req.method === "POST") {
    const permission = await staffWritePermission(req, env, user, "staff-orders", session);
    const cleared = await clearTab(env, tabClear[1], await readJson(req, 64 * 1024), user.name, permission);
    await startAutoInvoice(env, "tab:" + cleared.id, ctx);
    await permission.check(env);
    return json({ cleared });
  }
  if(route==="tabs"&&req.method==="GET"){const tabs=await listTabs(env);await requireStaffOrders(env,user);return json(tabs);}
  if(req.method!=="GET")return json({code:"method_not_allowed",message:"Only order status and notes can be changed here."},405,{Allow:"GET"});
  if(route==="print"){
    const orders=(await ordersToPrint(env,new URL(req.url).searchParams,{customerOnly:true})).map(o=>staffView(o));
    await requireStaffOrders(env,user);
    return json({orders,printedAt:Date.now()});
  }
  if(route!=="orders")throw new ApiError(404,"not_found","Not available on the staff orders dashboard.");
  const query=new URL(req.url).searchParams,q=(query.get('q')||'').trim(),status=query.get('status')||'open';
  if(q.length>120)throw invalid("Search can be up to 120 characters.");
  if(!['open','all','prepare','attention','history','New','Preparing','Ready','Dispatched','Cancelled'].includes(status))throw invalid("Choose a listed order status.");
  const queue = query.get('view') === 'queue';
  const detail = queue ? query.get('detail') : null;
  if (detail && detail !== 'first' && !/^WS-[A-F0-9]{32}$/.test(detail)) throw invalid("Choose an order for the packing desk.");
  const where = [REAL_ORDER], values: (number | string)[] = [];
  const statuses = status === 'open' ? ['New', 'Preparing', 'Ready'] : status === 'prepare' ? ['New', 'Preparing'] : status === 'all' ? [] : status === 'history' ? ['Dispatched','Cancelled'] : status === 'attention' ? ['Ready'] : [status];
  const statusFilter = ' IN (' + statuses.map(() => '?').join(',') + ')';
  if (statuses.length) {
    where.push("json_extract(data,'$.status')" + statusFilter);
    values.push(...statuses);
  }
  if(q){const pattern='%'+q.replace(/[\\%_]/g,'\\$&')+'%';where.push("(id LIKE ? ESCAPE '\\' OR json_extract(data,'$.business') LIKE ? ESCAPE '\\' OR json_extract(data,'$.locationSnapshot.name') LIKE ? ESCAPE '\\' OR json_extract(data,'$.reference') LIKE ? ESCAPE '\\')");values.push(pattern,pattern,pattern,pattern)}
  const method = deliveryMethodFilter(query);
  const attention = status === 'attention' ? await attentionWorkSteps(env,'staff') : undefined;
  if (attention) {
    const match = matchAttention(attention);
    where.push(match.sql);
    values.push(match.value);
  }
  const scope=dispatchFilter(query);
  const base=where.join(' AND ')+scope.sql+method;
  values.push(...scope.args);
  // Dispatched orders are always newest dispatched first, on every screen.
  if(status==='Dispatched'&&!(query.get('sort')||'').startsWith('ordered'))query.set('sort','dispatched');
  const sort=orderSort(query);
  // The default open queues are already counted by the reporting triggers, across all cursor pages.
  const count = queue && !q && !scope.sql && !method && !attention && statuses.length && statuses.every(value => ['New', 'Preparing', 'Ready'].includes(value))
    ? env.DB.prepare('SELECT COALESCE(SUM(orders),0) AS n FROM reporting_order_totals WHERE status' + statusFilter).bind(...statuses)
    : env.DB.prepare(`SELECT COUNT(*) AS n FROM wholesale_preview WHERE ${base}`).bind(...values);
  // One D1 transaction keeps the list and the badge on the same snapshot.
  const [rows, totals] = await env.DB.batch([
    env.DB.prepare(`SELECT id,version,${queue ? QUEUE_DATA : 'data'} AS payload,${sort.key} AS sort_key
      FROM wholesale_preview WHERE ${base}${sort.after} ORDER BY sort_key ${sort.direction},id LIMIT 101`)
      .bind(...values, ...sort.values),
    count,
  ]);
  const page = rows.results as { id: string; version: number; payload: string; sort_key: string | number }[];
  const parsed = page.slice(0, 100).map(row => ({ ...row, order: JSON.parse(row.payload) }));
  // Older dispatched orders take who dispatched them from the Activity log (not in the queue's summary rows).
  const named = queue ? null : await withDispatchedBy(env, parsed.map(row => ({ ...row.order, id: row.id })));
  const records = named ? parsed.map((row, i) => ({ ...row, order: named[i] })) : parsed;
  const selected = detail && records.length ? records.find(row => row.id === detail) || records[0] : null;
  const [flags, full, progress, steps, courierReplies] = await Promise.all([
    paymentFlags(env, records.map(row => row.order.customerId).filter(id => typeof id === 'string' && id)),
    selected ? readStaffOrder(env, selected.id).then(o => o ? withDispatchedBy(env, [o]).then(([one]) => one) : o) : null,
    wholesaleDeliveryProgress(env, records.map(({ id, version, order }) => ({ id, version, status: order.status }))),
    attention ?? (queue && query.get('fulfilment')==='1' ? visibleWorkSteps(env,'staff',records.map(({id,version,order})=>({id,version,status:order.status,delivery:order.delivery}))) : null),
    // The courier's WhatsApp replies on bike orders shown in full here (the owner's request, 9 Dec 2026).
    bikeCourierRepliesFor(env, [...records.filter(row => !queue && row.order.delivery === LOCAL_BIKE_DELIVERY).map(row => row.id),
      ...(selected?.order.delivery === LOCAL_BIKE_DELIVERY ? [selected.id] : [])]),
  ]);
  const orders = records.map(({ id, version, order }) => {
    const account = flags.get(order.customerId);
    const deliveryProgress = progress.get(id);
    if (!queue) return staffView({ ...order, id, version }, account, deliveryProgress, undefined, courierReplies.get(id));
    const { customerId, onTab, hasCustomerNote, ...summary } = order;
    const step = steps?.get(id);
    return { id, version, ...summary, ...(step?.version===version ? {dispatchStep:step} : {}),
      deliveryProgress, onTab: !!onTab, hasCustomerNote: !!hasCustomerNote, account: account || { overdue: false, review: false } };
  });
  const last = records.at(-1);
  const result = { orders, count: (totals.results[0] as { n: number } | undefined)?.n ?? 0, nextCursor: page.length > 100 && last ? `${last.sort_key}:${last.id}` : null,
    ...(detail ? { detail: full && full.version === selected?.version ? staffView(full, flags.get(full.customerId), progress.get(full.id), undefined, courierReplies.get(full.id)) : null } : {}) };
  if (validation) {
    // Time alone can change postage eligibility, the attention list and
    // carrier evidence. Re-evaluate these pages even with a matching DB clock.
    const timed = attention || records.some(({order}) => order.status === 'Dispatched' ||
      (steps && order.status === 'Ready' && isPostalDelivery(order.delivery)));
    return validation.respond(result, timed ? result : undefined);
  }
  await requireStaffOrders(env, user);
  return json(result);
}
