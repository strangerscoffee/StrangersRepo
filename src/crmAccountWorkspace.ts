import { bikeCourierOrderNotice } from "./wholesale/bikeCourierOutbox";
import { LIVE_ACCOUNTING_JOIN, OUTSTANDING_BALANCE_SQL, UNCONFIRMED_BALANCE_SQL, PAYMENT_DUE_SQL } from "./quickbooks/observations";
import { ApiError, invalid, json, readJson, type Env } from "./http";
import { crmView, parseCrmCustomer } from "./crmScope";
import { crmDirectoryProfile } from "./crmAccountDirectory";
import { crmDisabled, crmFeatureSQL, getCrmFeatures, requireCrmFeatures } from "./crmFeatures";
import { audit } from "./audit";
import { isDay } from "./rota/util";
import { ukDay } from "./insightsMath";
import { wholesaleCustomer, PAYMENT_TERMS, paymentTermsFor, type CustomerRecord } from "./wholesaleAccounts";
import { customerLocations, editedCustomerLocations } from "./wholesaleCustomers";
import { catalogue, packsOf } from "./wholesaleCatalogue";
import { canOrder, isCustomCoffee } from "./wholesaleWhiteLabel";
import { agreedCatalogue, type PriceAgreement } from "./wholesaleAgreements";
import { get, object, text, version, save, recordAdminEmails } from "./wholesaleStore";
import { nextDispatchDay, amendLines, skipRun, postponeStanding, pauseWithdrawsBikePickup } from "./wholesaleStanding";
import { accountDetails } from "./invoicing/accounts";
import { appLinks } from "./hosts";
import { MAX_QUANTITY } from "../public/wholesale/limits.js";
import type { CrmOrder } from "./crmTypes";

const missing = () => new ApiError(404, "not_found", "This account record is unavailable.");
const stale = () => new ApiError(409, "conflict", "This record changed. Reload it before saving.");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const stages = ["Enquiry", "Sample sent", "Tasting", "Pricing agreed", "First order"];
const roles = ["Purchasing", "Delivery", "Billing", "Manager"];
const recordFeature:Record<string,string>={task:"tasks",contact:"people",onboarding:"onboarding",equipment:"service",training:"service",preferences:"preferences"};
const actionFeature:Record<string,string>={price:"prices",billing:"billing",address:"billing",standing:"standing"};
const kinds = ["task", "contact", "onboarding", "equipment", "training", "preferences"];
function day(value: unknown, required = false) {
  if (!value && !required) return "";
  if (!isDay(value)) throw invalid("Choose a valid date.");
  return value;
}
function select(value: unknown, options: string[], label: string) {
  if (typeof value !== "string" || !options.includes(value)) throw invalid("Choose a listed " + label + ".");
  return value;
}
function mail(value: unknown) {
  const email=text(value ?? "", "email address", 240);
  if(email&&!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))throw invalid("Enter a valid email address.");
  return email;
}
type RecordRow = {id:string;branch:string;kind:string;title:string;owner:string;due:string;complete:number;detail:string;extra:string;revision:number};
const viewRow = (r:RecordRow) => ({...r,complete:!!r.complete,extra:JSON.parse(r.extra)});
type Actor={id:string;name:string};
export type AccountScope={source:"consumer"|"wholesale";externalId:string;mode:string;orders:CrmOrder[];business:CustomerRecord|null};
async function scopeFor(env:Env,encoded:string):Promise<AccountScope>{
  const {source,externalId}=parseCrmCustomer(encoded);
  await requireCrmFeatures(env,"customers","sources."+source);
  const row=await crmDirectoryProfile(env,source,externalId);
  if(!row)throw missing();
  const business=source==="wholesale"?await wholesaleCustomer(env,externalId):null;
  if(source==="wholesale"&&!business)throw missing();
  return {source,externalId,mode:row.mode,orders:JSON.parse(row.orders_json),business};
}
const scoped = (a:AccountScope) => [a.source,a.mode,a.externalId];
function branches(a:AccountScope){return a.business?customerLocations(a.business).map(b=>b.id):[];}
function branchId(a:AccountScope,value:unknown,allowAll=true){
  if(value==="all"&&allowAll)return "all";
  if(typeof value!=="string"||!branches(a).includes(value))throw invalid("Select a location belonging to this account.");
  return value;
}
const recordCols="id,branch,kind,title,owner,due,complete,detail,extra,revision";

async function records(env:Env,a:AccountScope) {
  const r=await env.DB.prepare(`SELECT ${recordCols} FROM crm_account_records WHERE source=? AND mode=? AND customer=? ORDER BY complete,due='',due,title,id`)
    .bind(...scoped(a)).all<RecordRow>();
  return r.results.map(viewRow);
}
async function writeRecord(env:Env,a:AccountScope,id:string,value:unknown,actor:Actor) {
  const b=object(value),kind=select(b.kind,kinds,"record type");
  await requireCrmFeatures(env,"account."+recordFeature[kind]);
  if(kind==="preferences"?(a.source!=="consumer"||id!=="preferences"):!uuid.test(id))throw invalid("Invalid account record.");
  if(a.source==="consumer"&&!["task","preferences"].includes(kind))throw invalid("Choose a consumer account record.");
  const branch=branchId(a,b.branch),v=version(b.revision);
  const title=kind==="preferences"?"Coffee preferences":text(b.title,"name",120,true),owner=text(b.owner??"","owner",100);
  const detail=text(b.detail??"","notes",1400),due=day(b.due),extra:Record<string,unknown>={};
  if(typeof b.complete!=="boolean")throw invalid("Choose a completion status.");
  let complete=b.complete;
  if(["task","training","onboarding"].includes(kind)&&!complete&&(!owner||!due))throw invalid("Enter an owner and a due date for the next action.");
  if(kind==="contact"){
    extra.role=select(b.role,roles,"role");extra.email=mail(b.email);
    const ids=b.locations;if(!Array.isArray(ids)||!ids.length||ids.length>20)throw invalid("Choose at least one branch or the whole account.");
    extra.locations=Array.from(new Set(ids.map(x=>branchId(a,x))));if((extra.locations as string[]).includes("all"))extra.locations=["all"];
  }else if(kind==="equipment"){
    branchId(a,branch,false);extra.serial=text(b.serial??"","serial or asset number",100);extra.lastService=day(b.lastService);
    if(due&&(!owner||(extra.lastService&&due<=String(extra.lastService))))throw invalid("Choose a service owner and a next date after the last service.");
  }else if(kind==="training"){branchId(a,branch,false);extra.trainee=text(b.trainee,"trainee",120,true);}
  else if(kind==="onboarding"){extra.stage=select(b.stage,stages,"onboarding stage");extra.sample=text(b.sample??"","sample coffee",120);extra.feedback=text(b.feedback??"","feedback",600);
    if(extra.stage==="First order"){
      const confirmed=await env.DB.prepare(`SELECT 1 FROM wholesale_preview WHERE kind='order'
        AND json_extract(data,'$.customerId')=? AND json_extract(data,'$.preview')=0
        AND json_extract(data,'$.deletedAt') IS NULL AND json_extract(data,'$.status') IN ('New','Preparing','Ready','Dispatched')
        AND (?='all' OR COALESCE(json_extract(data,'$.locationId'),'primary')=?) LIMIT 1`).bind(a.externalId,branch,branch).first();
      if(!confirmed)throw invalid("A customer order must be recorded for this location before selecting First order.");
    }
    if(extra.stage==="First order")complete=true;
  }else if(kind==="preferences"){extra.coffee=text(b.coffee??"","favourite coffee",120);extra.grind=select(b.grind,["Unspecified","Whole bean","Espresso","Filter","Cafetière"],"grind");extra.bag=select(b.bag,["Unspecified","250 g","500 g","1 kg"],"bag size");}
  const vals=[branch,kind,title,owner,due,complete?1:0,detail,JSON.stringify(extra),Date.now()];
  const gate=`${crmFeatureSQL("account."+recordFeature[kind],"sources."+a.source)} AND EXISTS (
    SELECT 1 ${crmView(env)} WHERE p.source=? AND s.mode=? AND p.external_id=?)`;
  const args=scoped(a);
  const result=v
    ? await env.DB.prepare(`UPDATE crm_account_records SET branch=?,kind=?,title=?,owner=?,due=?,complete=?,detail=?,extra=?,changed_at=?,revision=revision+1
        WHERE source=? AND mode=? AND customer=? AND id=? AND kind=? AND revision=? AND ${gate}`)
        .bind(...vals,...args,id,kind,v,...args).run()
    : await env.DB.prepare(`INSERT OR IGNORE INTO crm_account_records(branch,kind,title,owner,due,complete,detail,extra,changed_at,source,mode,customer,id,revision)
        SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,1 WHERE ${gate}
        AND (SELECT COUNT(*) FROM crm_account_records WHERE source=? AND mode=? AND customer=?)<500`)
        .bind(...vals,...args,id,...args,...args).run();
  if(!result.meta.changes)throw stale();
  await audit(env,"crm_account_record",actor.name,`Updated ${kind} for ${a.source} account ${a.externalId}.`);
  return json({saved:true,revision:v+1});
}
async function wholesaleFacts(env:Env,b:CustomerRecord,enabled:Set<string>){
  const [catalog,open,invoices,billing]=await Promise.all([enabled.has("prices") ? catalogue(env,true) : [],
    enabled.has("standing") ? env.DB.prepare(`SELECT id,version,data FROM wholesale_preview WHERE kind='order' AND json_extract(data,'$.customerId')=? AND json_extract(data,'$.standing.every') IN (1,2,4,'month') AND json_extract(data,'$.preview')=0 AND json_extract(data,'$.deletedAt') IS NULL AND json_extract(data,'$.status') IN ('New','Preparing','Ready') ORDER BY json_extract(data,'$.dispatchDate'),id LIMIT 100`).bind(b.id).all<{id:string;version:number;data:string}>() : {results:[]},
    enabled.has("billing") ? env.DB.prepare(`SELECT i.seq,i.invoice_number,${PAYMENT_DUE_SQL} due_date,json_extract(i.data,'$.totals.grossPence') gross,
      CASE WHEN ${UNCONFIRMED_BALANCE_SQL} THEN NULL ELSE ${OUTSTANDING_BALANCE_SQL} END outstanding,
      (SELECT group_concat(DISTINCT COALESCE(json_extract(ord.data,'$.locationId'),'primary')) FROM wholesale_invoice_coverage cover
       JOIN wholesale_preview ord ON ord.kind='order' AND ord.id=cover.order_id
         AND json_extract(ord.data,'$.customerId')=i.customer_id AND json_extract(ord.data,'$.preview')=0
       WHERE cover.invoice_id=i.seq) branches
      FROM wholesale_invoices i ${LIVE_ACCOUNTING_JOIN} WHERE i.customer_id=? ORDER BY i.seq DESC LIMIT 25`).bind(b.id).all() : {results:[]},
    enabled.has("billing")&&!b.noInvoice&&!b.hidePrices ? accountDetails(env,b.id) : null
  ]);
  const quickbooksInvoices=enabled.has("billing")?await (await import("./invoicing/matchedInvoiceCheck")).pairedInvoices(env,b.id):[];
  const coffees=agreedCatalogue(catalog,b.priceAgreements).filter(p=>p.active&&canOrder(p,b.id))
    .sort((a,b)=>Number(isCustomCoffee(b))-Number(isCustomCoffee(a)));
  const allLocations=customerLocations(b);
  const locations=enabled.has("billing")?allLocations:allLocations.map(({id,name})=>({id,name}));
  return {locations,defaultLocation:b.defaultLocationId||"primary",maxBags:MAX_QUANTITY,version:b.version,...(enabled.has("billing")?{terms:paymentTermsFor(b),termsOptions:PAYMENT_TERMS,noInvoice:!!b.noInvoice,hidePrices:!!b.hidePrices,billing,billingEmail:b.accountsEmail||b.email,accountsEmail:b.accountsEmail||""}:{}),
    coffees:coffees.map(p=>({id:p.id,name:p.title||p.name,packs:packsOf(p),prices:p.prices,privateLabel:isCustomCoffee(p)})),
    prices:enabled.has("prices")?b.priceAgreements||[]:[],invoices:invoices.results,quickbooksInvoices,standing:open.results.filter(o=>isDay(JSON.parse(o.data).dispatchDate)).map(o=>{
      const v=JSON.parse(o.data);return {id:o.id,version:o.version,branch:v.locationId||"primary",date:v.dispatchDate,every:v.standing.every,status:v.status,
        next:nextDispatchDay(v.dispatchDate,v.standing.every),lines:v.lines.map((l:any)=>({productId:l.productId,title:l.title,pack:l.pack,grind:l.grind,quantity:l.quantity}))};})};
}
async function changeTermsOrPrice(env:Env,a:AccountScope,action:string,body:Record<string,any>,actor:Actor){
  const c=a.business;if(!c)throw missing();const expected=version(body.revision);if(expected!==c.version)throw stale();
  if(action==="address"){
    const id=branchId(a,body.branch,false), locations=customerLocations(c).map(l=>l.id===id?{...l,address:text(body.address,"delivery address",500,true),postcode:text(body.postcode,"postcode",20,true),deliveryNotes:text(body.notes??"","delivery instructions",1000)}:l);
    const {id:customerId,version:_v,updatedAt:_t,...old}=c;
    await save(env,"customer",customerId,editedCustomerLocations(old,{locations,...(body.makeDefault===true?{defaultLocationId:id}:{})}),expected);
    await audit(env,"crm_account_address",actor.name,"Updated a delivery location for wholesale account "+customerId+".");
    return json({saved:true});
  }
  let query:D1PreparedStatement;
  if(action==="price"){
    const coffee=(await catalogue(env,true)).find(p=>p.id===body.productId&&p.active&&canOrder(p,c.id));
    if(!coffee||!packsOf(coffee).includes(body.pack))throw invalid("Choose a bag from this customer's coffee range.");
    const from=day(body.from,true);
    if(from<ukDay(Date.now())||!Number.isSafeInteger(body.pence)||body.pence<1||body.pence>1000000)throw invalid("Choose today or a future date and a price between £0.01 and £10,000.");
    const rows=(c.priceAgreements||[]).filter(x=>!(x.productId===coffee.id&&x.pack===body.pack&&x.from===from));
    const entry:PriceAgreement={productId:coffee.id,pack:body.pack,pence:body.pence,from};
    if(rows.length>=1200)throw invalid("This account has reached its price agreement limit.");
    rows.push(entry);
    query=env.DB.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.priceAgreements',json(?)),version=version+1,updated_at=? WHERE kind='customer' AND id=? AND version=?").bind(JSON.stringify(rows),Date.now(),c.id,expected);
  }else{
    const terms=select(body.terms,PAYMENT_TERMS.map(t=>t.id),"payment term"), email=mail(text(body.email,"accounts email",150)), note=text(body.note??"","payment instructions",500);
    if(terms==="custom"&&!note||typeof body.noInvoice!=="boolean")throw invalid("Check the payment terms and invoice policy.");
    query=env.DB.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.paymentTerms',?,'$.paymentNote',?,'$.accountsEmail',?,'$.noInvoice',json(?)),version=version+1,updated_at=? WHERE kind='customer' AND id=? AND version=?").bind(terms,note,email,JSON.stringify(body.noInvoice),Date.now(),c.id,expected);
  }
  const proof=action==="billing" && mail(body.email)!==c.accountsEmail ? recordAdminEmails(env,c.id,[body.email]) : [];
  const saved=proof.length ? (await env.DB.batch([query,...proof]))[0] : await query.run();
  if(!saved.meta.changes)throw stale();
  await audit(env,"crm_account_commerce",actor.name,`Updated ${action} for wholesale account ${c.id}.`);
  return json({saved:true});
}
async function standing(req:Request,env:Env,a:AccountScope,b:Record<string,any>,actor:Actor,ctx?:ExecutionContext){
  const c=a.business;if(!c||typeof b.order!=="string"||!/^WS-[A-F0-9]{32}$/.test(b.order))throw missing();
  const row=await get<Record<string,any>>(env,"order",b.order);
  if(!row||row.customerId!==c.id||(row.locationId||"primary")!==branchId(a,b.branch,false)||!row.standing||row.preview!==false||row.deletedAt||!["New","Preparing","Ready"].includes(row.status))throw missing();
  if(row.version!==version(b.revision))throw stale();
  const action=select(b.action,["skip","once","pause"],"exception");
  const resume=action==="pause"?day(b.resume,true):"";
  if(action==="pause"&&resume<=row.dispatchDate)throw invalid("Choose a reopening date after the scheduled delivery.");
  const upcoming=action==="once"?row.dispatchDate:nextDispatchDay(row.dispatchDate,row.standing.every,action==="pause"?[resume,ukDay(Date.now())].sort().at(-1):undefined);
  let quantities:number[]=[];
  if(action==="once"){
    if(!Array.isArray(b.quantities)||b.quantities.length!==row.lines.length||b.quantities.some((n:unknown)=>!Number.isSafeInteger(n)||Number(n)<1||Number(n)>MAX_QUANTITY))throw invalid(`Enter a whole bag quantity between 1 and ${MAX_QUANTITY} for each line.`);
    quantities=b.quantities;
  }
  if(b.confirm!==true)return json({next:upcoming,...(action==="pause"&&pauseWithdrawsBikePickup(row)?{bikePickupPaused:true}:{})});
  if(b.next!==upcoming)throw stale();
  if(action==="pause"){
    const saved=await postponeStanding(env,row.id,row.version,upcoming,actor.name);
    if(saved.bikeCourierPausedUntil && await bikeCourierOrderNotice(env,{id:saved.id,delivery:saved.delivery,status:saved.status})==="withdrawn"){
      return json({saved:true,next:upcoming,warning:"Check WhatsApp: the courier may already have been told to collect. Arrange the new pickup directly."});
    }
  }else{
    const body=action==="skip"?{ifVersion:row.version}:{ifVersion:row.version,scope:"once",lines:row.lines.map((l:any,i:number)=>({productId:l.productId,pack:l.pack,grind:l.grind,quantity:quantities[i]}))};
    const saved=action==="skip"?await skipRun(env,row.id,body,actor.name,{},ctx):await amendLines(env,row.id,body,actor.name);
    const {tellCustomerStandingChange,customerOrdersUrl}=await import("./wholesale");
    const links=appLinks(new URL(req.url),env.ROTA_HOST,env.ADMIN_HOST,env.PREVIEW_HOST,env.LEGACY_PREVIEW_HOST);
    await tellCustomerStandingChange(env,ctx,saved,action==="skip"?"skip":"lines",body,customerOrdersUrl(env,links,req),new URL(links.diary||"/",req.url).href,actor.name);
    if(action==="skip"&&!saved.nextRunId) return json({saved:true,warning:"Dispatch skipped. The next run needs review in Wholesale orders."});
  }
  return json({saved:true,next:upcoming});
}
export async function handleAccountWorkspace(req:Request,env:Env,encoded:string,action:string,id:string,actor:Actor,ctx?:ExecutionContext){
  const a=await scopeFor(env,encoded);
  if (action === "ledger" || action === "shipping" || action === "coffee") {
    if (!a.business) throw missing();
    if (action === "coffee") {
      const { handleAccountCoffee } = await import("./crmAccountCoffee");
      return handleAccountCoffee(req, env, a, id, actor, ctx);
    }
    if (action === "shipping") {
      await requireCrmFeatures(env, "account.shipping");
      const { handleAccountShipping } = await import("./crmAccountShipping");
      return handleAccountShipping(req, env, a, id, actor, ctx);
    }
    await requireCrmFeatures(env, "account.ledger");
    const { handleAccountBilling } = await import("./crmAccountBilling");
    return handleAccountBilling(req, env, a, id, actor, ctx);
  }
  if (action === "quickbooks") {
    // Invoices paired with orders by hand in QuickBooks (src/invoicing/matchedInvoiceCheck.ts).
    if (!a.business || req.method !== "POST") throw missing();
    await requireCrmFeatures(env, "account.billing");
    const body = object(await readJson(req, 2048));
    const order = typeof body.order === "string" ? body.order : "";
    const { checkPairedInvoice, confirmPairedOwner } = await import("./invoicing/matchedInvoiceCheck");
    if (id === "check") return json(await checkPairedInvoice(req, env, a.business.id, order));
    if (id === "confirm") return json(await confirmPairedOwner(req, env, a.business.id, order, body, actor));
    throw missing();
  }
  if (action === "support") {
    if (a.source !== "consumer") throw missing();
    await requireCrmFeatures(env, "account.support");
    const { handleAccountSupport } = await import("./crmAccountSupport");
    return handleAccountSupport(req, env, a, id ? "support/" + id : "support", actor, ctx);
  }
  if (id && action !== "records") throw missing();
  if(!action&&req.method==="GET"){
    const {features}=await getCrmFeatures(env);
    const enabled=new Set(features.filter(f=>f.id.startsWith("account.")&&f.effective).map(f=>f.id.slice(8))
      .filter(key=>a.business?!["preferences","support"].includes(key):["tasks","preferences","support"].includes(key)));
    if(!enabled.size)throw crmDisabled();
    const [items,wholesale]=await Promise.all([records(env,a),a.business?wholesaleFacts(env,a.business,enabled):null]);
    const last=a.mode==="live"?a.orders.filter(o=>!o.test&&o.deliveredAt).sort((x,y)=>y.deliveredAt!-x.deliveredAt!)[0]:undefined;
    return json({features:[...enabled],records:items.filter(r=>enabled.has(recordFeature[r.kind])),wholesale,lastFulfilled:enabled.has("preferences")&&last?{reference:last.reference,at:last.deliveredAt,coffee:last.coffee}:null});
  }
  if(action==="records"&&req.method==="PUT")return writeRecord(env,a,id,await readJson(req,10000),actor);
  if(actionFeature[action])await requireCrmFeatures(env,"account."+actionFeature[action]);
  if(["price","billing","address"].includes(action)&&req.method==="PUT")return changeTermsOrPrice(env,a,action,object(await readJson(req,2048)),actor);
  if(action==="standing"&&req.method==="POST")return standing(req,env,a,object(await readJson(req,8192)),actor,ctx);
  throw missing();
}
