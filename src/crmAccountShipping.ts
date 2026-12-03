import type { AccountScope } from "./crmAccountWorkspace";
import { crmFeatureSQL, requireCrmFeatures } from "./crmFeatures";
import { ApiError, invalid, json, readJson, type Env } from "./http";
import { audit } from "./audit";
import { customerLocations } from "./wholesaleCustomers";
import { object, version } from "./wholesaleStore";
import { readRoyalMailPolicy, loadRoyalMailConnections } from "./royalMailAppSettings";
import { isCustomerRoyalMailService, ROYAL_MAIL_CUSTOMER_SERVICES, serviceForCustomer } from "./royalMailServices";
import { currentRoyalMailConsignment } from "./royalMailShipmentOrder";
import { royalMailCustodyJoin, royalMailCustodyTime, ambiguousRoyalMailBooking, royalMailDeliveredFields,
  royalMailParcelEvidence, type RoyalMailDeliveryEvidence } from "./royalMailScanState";
import { royalMailTrackingNumber } from "./royalMail";
import { shippingFingerprint } from "./wholesaleRoyalMail";
import { packingBasis } from "./royalMailBoxContents";

const missing = () => new ApiError(404, "not_found", "This delivery is unavailable for the selected account and location.");
const changed = () => new ApiError(409, "conflict", "The account changed. Reload before saving this service.");
const orderPattern = /^WS-[A-F0-9]{32}$/;
const pageSize = 12;
// Older orders can carry either location field. A disagreement is visible for account-wide review only.
const location = "nullif(json_extract(o.data,'$.locationId'),'')";
const snapshotLocation = "nullif(json_extract(o.data,'$.locationSnapshot.id'),'')";
const branchSql = `CASE WHEN ${location}<>${snapshotLocation} THEN NULL ELSE coalesce(${snapshotLocation},${location},'primary') END`;
const scopedOrder = `o.kind='order' AND json_extract(o.data,'$.customerId')=? AND json_type(o.data,'$.preview')='false'
  AND json_extract(o.data,'$.deletedAt') IS NULL AND coalesce(json_extract(o.data,'$.skipped'),0)=0
  AND lower(trim(json_extract(o.data,'$.delivery'))) IN ('delivery','courier')
  AND (?='all' OR ${branchSql}=?)`;
const showText = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : null;

function selectedBranch(scope: AccountScope, branch: string | null) {
  if (!branch || branch === "all") return "all";
  if (!scope.business || !customerLocations(scope.business).some(location => location.id === branch)) throw missing();
  return branch;
}

async function service(env: Env, scope: AccountScope) {
  const policy = await readRoyalMailPolicy(env);
  const {booking, bookingConfigured} = await loadRoyalMailConnections(env,policy);
  const selected = scope.business!.royalMailService;
  return json({ revision: scope.business!.version, serviceCode: isCustomerRoyalMailService(selected) ? selected : "",
    defaultService: booking.serviceCode, effectiveService: serviceForCustomer(booking,scope.business).serviceCode,
    bookingEnabled: !!policy.enabled && bookingConfigured, choices: ROYAL_MAIL_CUSTOMER_SERVICES });
}

async function changeService(req: Request, env: Env, scope: AccountScope, actor: {name:string}, branch: string) {
  const body = object(await readJson(req,512));
  if (branch !== "all" || body.branch !== "all") throw invalid("Change the business service from the whole account.");
  if (body.serviceCode !== "" && !isCustomerRoyalMailService(body.serviceCode)) throw invalid("Choose a listed Royal Mail service.");
  const expected = version(body.revision);
  if (expected !== scope.business!.version) throw changed();
  const code = body.serviceCode;
  const write = await env.DB.prepare(`UPDATE wholesale_preview SET
    data=CASE WHEN ?='' THEN json_remove(data,'$.royalMailService') ELSE json_set(data,'$.royalMailService',?) END,
    version=version+1,updated_at=? WHERE kind='customer' AND id=? AND version=? AND ${crmFeatureSQL("account.shipping")}`)
    .bind(code,code,Date.now(),scope.externalId,expected).run();
  if (!write.meta.changes) throw changed();
  await audit(env,"crm_account_shipping",actor.name,"Changed the Royal Mail service for wholesale account "+scope.externalId+" to "+(code || "the default service")+".");
  return json({saved:true,revision:expected+1});
}

async function orders(env: Env, scope: AccountScope, branch: string, params: URLSearchParams) {
  const q = (params.get("q") || "").trim().toUpperCase();
  if (q && !/^[A-F0-9-]{1,35}$|^W(?:S(?:-[A-F0-9]{0,32})?)?$/.test(q)) throw invalid("Search using part of the wholesale order reference.");
  const after = params.get("after");
  const cursor = after && /^(\d{1,16}):(WS-[A-F0-9]{32})$/.exec(after);
  if (after !== null && (!cursor || !Number.isSafeInteger(Number(cursor[1])))) throw invalid("Reload the deliveries before loading more.");
  const {results} = await env.DB.prepare(`SELECT o.id,o.updated_at, json_extract(o.data,'$.createdAt') createdAt,
      json_extract(o.data,'$.status') status,${branchSql} branch,
      coalesce(json_array_length(plan.weights),1) boxes
    FROM wholesale_preview o LEFT JOIN wholesale_royal_mail_box_plans plan ON plan.order_id=o.id
    WHERE ${scopedOrder} ${q ? "AND instr(o.id,?)>0" : ""}
      ${cursor ? "AND (o.updated_at<? OR (o.updated_at=? AND o.id>?))" : ""}
    ORDER BY o.updated_at DESC,o.id LIMIT ?`)
    .bind(scope.externalId,branch,branch,...(q ? [q] : []),...(cursor ? [+cursor[1],+cursor[1],cursor[2]] : []),pageSize+1)
    .all<{id:string;updated_at:number;createdAt:number|null;status:string;branch:string;boxes:number}>();
  const page = results.slice(0,pageSize);
  const last = page.at(-1);
  return json({orders:page.map(({updated_at,...order}) => order), nextCursor:last && results.length>pageSize ? last.updated_at+":"+last.id : null});
}

interface Piece extends RoyalMailDeliveryEvidence {
  box:number; count:number; state:string|null; reviewed:number|null; provider_id:number|null; tracking_number:string|null;
  service_code:string|null; destination_address:string|null; destination_postcode:string|null;
  order_version:number|null; shipping_fingerprint:string|null; plan_fingerprint:string|null; basis:string|null;
  actual_weight:number|null; planned_weight:number|null; current_consignment:number; ambiguous:number;
  custody_at:number|null; custody_seen:number|null; custody_kind:string|null; last_result:string|null;
  failure_reason:string|null;
}

function parcel(piece: Piece, current: boolean, now: number) {
  const base = {box:piece.box,count:piece.count};
  if (!piece.state) return {...base,state:"unbooked"};
  if (!current || piece.reviewed || !piece.current_consignment || piece.ambiguous) return {...base,state:"review"};
  if (!piece.provider_id || !["created","labelled","dispatched"].includes(piece.state)) return {...base,state:piece.state};
  const destination = piece.destination_address || piece.destination_postcode ?
    {address:piece.destination_address,postcode:piece.destination_postcode} : null;
  const number = royalMailTrackingNumber(piece.tracking_number);
  const trackingNumber = number && number === piece.tracking_number ? number : null;
  const evidence = trackingNumber ? royalMailParcelEvidence(piece,now) : null;
  const custodyAt = trackingNumber && piece.custody_at && piece.custody_seen && piece.custody_seen <= now ? piece.custody_at : null;
  const lastScan = evidence ? {stage:evidence.stage,at:evidence.at,source:evidence.source} :
    custodyAt ? {stage:"received",at:custodyAt,source:piece.custody_kind === "public_tracking_page" ? "public" : "carrier"} : null;
  const checked = trackingNumber && piece.public_checked && piece.booking_start && piece.public_checked >= piece.booking_start &&
    piece.label_printed && piece.public_checked >= piece.label_printed && piece.public_checked <= now && piece.last_result ? piece.public_checked : null;
  return {...base,state:piece.state,trackingNumber,bookedService:piece.service_code,destination,lastScan,
    lastCheck: checked ? {at:checked,outcome:piece.last_result,
      reason:piece.last_result === "observed" ? null : piece.failure_reason} : null};
}

async function orderDetails(env: Env, scope: AccountScope, branch: string, id: string) {
  if (!orderPattern.test(id)) throw missing();
  const header = await env.DB.prepare(`SELECT o.data,o.version,${branchSql} branch FROM wholesale_preview o WHERE o.id=? AND ${scopedOrder}`)
    .bind(id,scope.externalId,branch,branch).first<{data:string;version:number;branch:string}>();
  if (!header) throw missing();
  const order = JSON.parse(header.data);
  const fingerprint = await shippingFingerprint(order);
  const basis = packingBasis(order);
  const {results} = await env.DB.prepare(`SELECT coalesce(box.key+1,1) box,coalesce(json_array_length(p.weights),1) count,
      s.state,s.review_required reviewed,s.provider_id,s.tracking_number,s.order_version,s.shipping_fingerprint,s.service_code,
      s.destination_address,s.destination_postcode,s.weight_grams actual_weight,box.value planned_weight,
      p.shipping_fingerprint plan_fingerprint,json_extract(p.contents,'$.basis') basis,
      ${currentRoyalMailConsignment} current_consignment,${ambiguousRoyalMailBooking("s")} ambiguous,
      e.event_at custody_at,e.observed_at custody_seen,e.event_kind custody_kind,
      c.last_result,c.unavailable_reason failure_reason,${royalMailDeliveredFields("s","c")}
    FROM wholesale_preview o LEFT JOIN wholesale_royal_mail_box_plans p ON p.order_id=o.id
    LEFT JOIN json_each(p.weights) box
    LEFT JOIN wholesale_royal_mail_shipments s ON s.order_id=CASE WHEN p.order_id IS NULL THEN o.id ELSE o.id||'-B'||(box.key+1) END
    LEFT JOIN wholesale_royal_mail_custody e ON ${royalMailCustodyJoin("s","e")} AND ${royalMailCustodyTime("s","e")}
    LEFT JOIN wholesale_royal_mail_public_tracking c ON ${royalMailCustodyJoin("s","c")}
    WHERE o.id=? AND o.version=? AND ${scopedOrder} ORDER BY box.key LIMIT 50`)
    .bind(id,header.version,scope.externalId,branch,branch).all<Piece>();
  if (!results.length) throw missing();
  const hasConflict = !!(order.locationId && order.locationSnapshot?.id && order.locationId!==order.locationSnapshot.id);
  const snapshot = !hasConflict && (order.locationSnapshot || order.customerSnapshot);
  const now = Date.now();
  const parcels = results.map(piece => {
    const sameOrder = piece.shipping_fingerprint ? piece.shipping_fingerprint === fingerprint : piece.order_version === header.version;
    const samePlan = piece.count === 1 || piece.planned_weight === piece.actual_weight && piece.plan_fingerprint === fingerprint && (!piece.basis || piece.basis === basis);
    const linkedNumber = globalThis.SCWholesalePreparation.numberFromRoyalMailLink(order.trackingUrl);
    const sameCarrier = order.trackingUrl ? piece.count === 1 && !!linkedNumber && linkedNumber === piece.tracking_number
      : order.status !== "Dispatched" || piece.count > 1;
    return parcel(piece,sameOrder && samePlan && sameCarrier && !hasConflict,now);
  });
  return json({id,branch:header.branch,status:order.status,orderDestination:snapshot ? {
    name:showText(snapshot.name),address:showText(snapshot.address),postcode:showText(snapshot.postcode)} : null, parcels});
}

export async function handleAccountShipping(req: Request, env: Env, scope: AccountScope, path: string, actor: {id:string;name:string}, _ctx?: ExecutionContext) {
  if (scope.source !== "wholesale" || scope.mode !== "live" || !scope.business || scope.business.id !== scope.externalId) throw missing();
  await requireCrmFeatures(env,"account.shipping");
  const params = new URL(req.url).searchParams;
  const branch = selectedBranch(scope,params.get("branch"));
  const part = path.replace(/^\//,"");
  if (part === "service" && req.method === "GET") return service(env,scope);
  if (part === "service" && req.method === "PUT") return changeService(req,env,scope,actor,branch);
  if (part === "orders" && req.method === "GET") return orders(env,scope,branch,params);
  if (part.startsWith("order/") && req.method === "GET") return orderDetails(env,scope,branch,part.slice(6));
  throw missing();
}
