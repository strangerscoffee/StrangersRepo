import { ApiError, type Env, invalid, json } from "../http";
import { loadRoyalMailConnections, readRoyalMailPolicy } from "../royalMailAppSettings";
import { packingBasis } from "../royalMailBoxContents";
import { bookingConnection } from "../royalMailRecovery";
import { royalMailCustodyJoin, royalMailDeliveredFields, royalMailParcelEvidence, type RoyalMailDeliveryEvidence } from "../royalMailScanState";
import { currentRoyalMailConsignment, shipmentOrderJoin } from "../royalMailShipmentOrder";
import { royalMailOrderChanged } from "../wholesaleRoyalMail";
import { eligibleRoyalMailParcel, monitoredRoyalMailOrders, publicTrackingNumberSql } from "./deliveryAttention";
import { publicTrackingSchedule, readPublicTrackingPause } from "./publicTrackingSchedule";
import { publicTrackingEnabled } from "./royalMailDispatchView";
import { trackingCheckFailureSource } from "./trackingCheckHistory";

const windowMs = 90 * 86_400_000;
const orderId = /^WS-[A-F0-9]{32}$/;
const physicalId = /^WS-[A-F0-9]{32}(?:-B(?:[1-9]|[1-4][0-9]|50))?$/;
const identityChanged = () => new ApiError(409, "conflict", "This parcel booking changed. Reload the parcel list.");
const eligible = `${eligibleRoyalMailParcel} AND ${publicTrackingNumberSql} AND ${currentRoyalMailConsignment}
  AND s.booking_connection=? AND s.label_downloaded_at BETWEEN ? AND ?
  AND EXISTS (SELECT 1 FROM wholesale_royal_mail_settings WHERE id=1 AND version=?)`;
function selection(index = "") {
  return `SELECT s.order_id shipment_id,s.operation,s.provider_id,s.tracking_number,s.label_downloaded_at,
  s.shipping_fingerprint,s.order_version,o.id order_id,o.version,o.data order_data,
  json_array_length(p.weights) box_count,json_extract(p.contents,'$.basis') packing_basis,
  c.last_result,c.unavailable_reason,${trackingCheckFailureSource("c")} failure_source,c.next_at,c.return_delivered_at,
  CASE WHEN c.lease IS NOT NULL THEN c.lease_until END lease_until,${royalMailDeliveredFields("s","c")}
  FROM wholesale_royal_mail_shipments s ${index} ${shipmentOrderJoin}
  LEFT JOIN wholesale_royal_mail_public_tracking c ON ${royalMailCustodyJoin("s","c")}
  WHERE ${eligible}`;
}

interface Row extends RoyalMailDeliveryEvidence {
  shipment_id:string; operation:string; provider_id:number; tracking_number:string; label_downloaded_at:number;
  shipping_fingerprint:string|null; order_version:number; order_id:string; version:number; order_data:string;
  box_count:number|null; packing_basis:string|null; last_result:string|null; unavailable_reason:string|null; failure_source:string|null;
  next_at:number|null; return_delivered_at:number|null; lease_until:number|null;
}
interface Context { account:string; version:number; now:number; }
const bounds = (ctx: Context) => [ctx.account,ctx.now-windowMs,ctx.now,ctx.version] as const;
interface MonitorState { enabled:boolean; pauseUntil:number|null; pauseReason:string|null; }
const disabledMonitor: MonitorState = {enabled:false,pauseUntil:null,pauseReason:null};

async function monitorState(env:Env,now:number): Promise<MonitorState> {
  if (!publicTrackingEnabled(env)) return disabledMonitor;
  const pause = await readPublicTrackingPause(env,now);
  return {enabled:true,pauseUntil:pause?.until ?? null,pauseReason:pause?.reason ?? null};
}

function checkSchedule(row:Row,monitor:MonitorState,interval:number,awaitingFirstCheck:boolean) {
  if (!monitor.enabled || row.public_status === "delivered" || row.return_delivered_at !== null)
    return {nextCheckAt:null,firstCheckAt:null};
  const limit = row.label_downloaded_at + windowMs;
  const heldUntil = Math.max(row.lease_until ?? 0, monitor.pauseUntil ?? 0);
  const next = row.next_at ? Math.max(row.next_at,heldUntil) : null;
  // A new label can enter the worker queue before a check record exists.
  const first = awaitingFirstCheck ? Math.ceil(Math.max(row.label_downloaded_at,next ?? heldUntil) / interval) * interval : null;
  return {
    nextCheckAt:next !== null && next <= limit ? next : null,
    firstCheckAt:first !== null && first <= limit ? first : null,
  };
}

async function digest(parts:(string|number)[]) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts)));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2,"0")).join("");
}
async function validated(row:Row,ctx: Context) {
  const order = {...JSON.parse(row.order_data),version:row.version};
  if (await royalMailOrderChanged(row,order) || (row.packing_basis && row.packing_basis !== packingBasis(order))) return null;
  const bookingToken = await digest([ctx.account,row.shipment_id,row.operation,row.provider_id,row.tracking_number,order.customerId]);
  const labelAt = row.label_downloaded_at;
  const checked = row.public_checked;
  const observed = row.public_observed;
  const checkedAt = checked !== null && checked >= labelAt && checked <= ctx.now && row.last_result ? checked : null;
  const observedAt = checkedAt !== null && observed !== null && observed >= labelAt && observed <= checkedAt && row.public_status ? observed : null;
  const evidence = royalMailParcelEvidence(row,ctx.now);
  const returnedAt = evidence?.stage === "returned" && evidence.at <= ctx.now && (evidence.source === "booking" || observedAt !== null) ? evidence.at : null;
  const failedCheck = checkedAt !== null && row.last_result !== "observed";
  return {bookingToken,shipmentId:row.shipment_id,orderId:row.order_id,customerName:order.business || order.customerSnapshot?.business || "",
    trackingNumber:row.tracking_number,boxNumber:row.box_count ? Number(row.shipment_id.slice(37)) : null,boxCount:row.box_count ?? 1,
    labelledAt:labelAt,checkedAt,observedAt,status:observedAt !== null ? row.public_status : null,returnedAt,
    lastResult:checkedAt === null ? null : row.last_result,
    failureReason:failedCheck ? row.unavailable_reason ?? row.failure_source : null,
    failureSource:failedCheck ? row.failure_source : null};
}

function pageSize(params:URLSearchParams,defaultValue:number) {
  const value = params.get("limit") ?? String(defaultValue);
  if (!/^[1-9]\d?$/.test(value) || Number(value)>50) throw invalid("Choose between 1 and 50 results.");
  return Number(value);
}
function timestamp(text:string) {
  const n = Number(text);
  if (!/^\d{1,16}$/.test(text) || !Number.isSafeInteger(n) || n<=0) throw invalid("Reload the list before loading more.");
  return n;
}
async function history(req:URLSearchParams,env:Env,ctx:Context,shipment:string) {
  const token = req.get("bookingToken");
  if (!physicalId.test(shipment) || !token || !/^[a-f0-9]{64}$/.test(token) || req.has("q")) throw invalid("Choose a parcel from the tracking list.");
  const limit = pageSize(req,15), cursor = req.get("cursor");
  const match = cursor === null ? null : /^(\d{1,16}):([a-f0-9]{64})$/.exec(cursor);
  if (cursor !== null && (!match || match[2] !== token)) throw invalid("Reopen the parcel before loading more checks.");
  const before = match ? timestamp(match[1]) : ctx.now+1;
  const row = await env.DB.prepare(selection() + " AND s.order_id=?").bind(...bounds(ctx),shipment).first<Row>();
  if (!row || (await validated(row,ctx))?.bookingToken !== token) throw identityChanged();
  // Recheck the order revision, active account, and all booking keys inside the history read.
  const {results} = await env.DB.prepare(`SELECT h.checked_at checkedAt,h.last_result lastResult,
      CASE WHEN h.last_result='observed' THEN h.status END status,h.failure_reason failureReason,
      ${trackingCheckFailureSource("h")} failureSource,
      CASE WHEN h.last_result='observed' THEN h.returned_at END returnedAt,h.customer_name customerName
    FROM ${monitoredRoyalMailOrders} JOIN wholesale_royal_mail_tracking_checks_history h ON ${royalMailCustodyJoin("s","h")}
    WHERE ${eligible} AND s.order_id=? AND s.operation=? AND s.tracking_number=? AND s.provider_id=?
      AND o.version=? AND s.shipping_fingerprint IS ? AND s.order_version=?
      AND (h.customer_id=json_extract(o.data,'$.customerId') OR (h.customer_id IS NULL AND h.customer_name IS NULL))
      AND h.checked_at>=s.label_downloaded_at AND h.checked_at<=? AND h.checked_at<?
    ORDER BY h.checked_at DESC LIMIT ?`)
    .bind(...bounds(ctx),shipment,row.operation,row.tracking_number,row.provider_id,row.version,row.shipping_fingerprint,row.order_version,
      ctx.now,before,limit+1).all<{checkedAt:number}>();
  const checks = results.slice(0,limit);
  return json({checks,nextCursor:results.length>limit ? checks[checks.length-1].checkedAt + ":" + token : null});
}

export async function listTrackedParcels(req:Request,env:Env,now=Date.now()) {
  if (req.method !== "GET") return json({code:"method_not_allowed",message:"Use GET to read parcel checks."},405,{Allow:"GET"});
  const params = new URL(req.url).searchParams;
  const policy = await readRoyalMailPolicy(env);
  const {booking} = await loadRoyalMailConnections(env,policy);
  if (!booking.key) {
    if (params.has("shipmentId")) throw identityChanged();
    return json({parcels:[],nextCursor:null,connected:false,monitor:disabledMonitor});
  }
  const ctx = {account:await bookingConnection(booking.key),version:policy.version,now};
  if (params.has("shipmentId")) return history(params,env,ctx,params.get("shipmentId") || "");
  const limit = pageSize(params,30);
  const rawSearch = (params.get("q") ?? "").trim().toUpperCase();
  const orderSearch = orderId.test(rawSearch);
  const search = !rawSearch || orderSearch ? rawSearch : globalThis.SCWholesalePreparation.royalMailTrackingNumber(rawSearch);
  if (search === null) throw invalid("Enter the complete order number or tracking reference.");
  const scope = (await digest(["list",ctx.account,search])).slice(0,20);
  const cursor = params.get("cursor"), match = cursor === null ? null : /^(\d{1,16}):([^:]+):([a-f0-9]{20})$/.exec(cursor);
  if (cursor !== null && (!match || !physicalId.test(match[2]) || match[3] !== scope)) throw invalid("Reload the parcel list before loading more.");
  const monitor = await monitorState(env,now);
  const {interval} = publicTrackingSchedule(env);
  const searchSql = orderSearch ? " AND substr(s.order_id,1,35)=?" : search ? " AND s.tracking_number=?" : "";
  const searchArgs = search ? [search] : [];
  const result = (nextCursor:string|null) => json({connected:true,parcels,nextCursor,monitor,scope});
  type Parcel = NonNullable<Awaited<ReturnType<typeof validated>>>;
  const parcels: (Parcel & ReturnType<typeof checkSchedule>)[] = [];
  const withSchedule = (parcel:Parcel,row:Row) =>
    ({...parcel,...checkSchedule(row,monitor,interval,parcel.checkedAt === null)});
  const refreshIds = params.getAll("refreshShipmentId");
  if (refreshIds.length) {
    if (cursor !== null || refreshIds.length > 50 || refreshIds.some(id => !physicalId.test(id)))
      throw invalid("Refresh up to 50 parcels from the tracking list.");
    const {results} = await env.DB.prepare(selection() + searchSql + ` AND s.order_id IN (${refreshIds.map(() => "?").join(",")})`)
      .bind(...bounds(ctx),...searchArgs,...refreshIds).all<Row>();
    for (const row of results) {
      const parcel = await validated(row,ctx);
      if (parcel) parcels.push(withSchedule(parcel,row));
    }
    return result(null);
  }
  let after = match ? {at:timestamp(match[1]),id:match[2]} : null;
  // On D1 the date sort can otherwise win over an exact tracking / order lookup.
  const source = selection("INDEXED BY " + (orderSearch ? "wholesale_royal_mail_scan_parent" : search ?
    "wholesale_royal_mail_tracking_number" : "wholesale_royal_mail_tracked_parcels"));
  const batchSize = Math.max(limit+1,24);
  const pageCursor = () => after && after.at + ":" + after.id + ":" + scope;
  // Bound each request even if many old fingerprints no longer match the customer's active order.
  for (let batch=0; batch<4; batch++) {
    const sql = source + searchSql + (after ? " AND (s.label_downloaded_at,s.order_id)<(?,?)" : "") +
      " ORDER BY s.label_downloaded_at DESC,s.order_id DESC LIMIT ?";
    const {results} = await env.DB.prepare(sql).bind(...bounds(ctx),...searchArgs,...(after ? [after.at,after.id] : []),batchSize).all<Row>();
    for (const row of results) {
      const parcel = await validated(row,ctx);
      if (parcel && parcels.length === limit) return result(pageCursor());
      after = {at:row.label_downloaded_at,id:row.shipment_id};
      if (parcel) parcels.push(withSchedule(parcel,row));
    }
    if (results.length < batchSize) return result(null);
  }
  return result(pageCursor());
}
