import { isPostalDelivery } from "../../public/wholesale/shipping.js";
import { audit } from "../audit";
import type { User } from "../auth";
import { recordError } from "../errors";
import { ApiError, type Env, invalid, json, readJson } from "../http";
import { royalMailTrackingNumber } from "../royalMail";
import { shippingAccessGuard } from "../royalMailBoxes";
import { ambiguousRoyalMailBooking } from "../royalMailScanState";
import { resolveWholesaleHandover } from "../wholesaleRoyalMail";
import { decode, get, object, type Row } from "../wholesaleStore";
import { DISPATCH_QUEUE_KEY, LEGACY_DISPATCH_QUEUE_ORDERS } from "./dispatchQueueCandidates";

type Order = Parameters<typeof resolveWholesaleHandover>[1];
type Shipment = Awaited<ReturnType<typeof resolveWholesaleHandover>>;
type Selection = { id: string; version: number; token: string };
type Witness = { at: number; by: string; staffId: string };
type SavedOrder = Omit<Order, "id" | "version" | "updatedAt"> & {
  manualDispatch?: { collectionToken?: string; collectionVersion?: number };
};
export type CollectionDispatch = { shipment: Shipment; selection: Selection; request?: Witness };
type RequestRow = { booking_evidence: string; booking_token: string; requested_at: number; staff_name: string; staff_id: string };
type Candidate = Row & Partial<RequestRow> & { queue_key: string };
type Result = { id: string; ok: boolean; message?: string };

const ORDER_ID = /^WS-[A-F0-9]{32}$/;
const CURSOR = /^\d{4}-\d{2}-\d{2}:WS-[A-F0-9]{32}$/;
const TOKEN = /^[a-f0-9]{64}$/;
// Keep room under the Worker D1 request limit for dispatch emails, invoicing and standing orders.
const PAGE_SIZE = 6;
const MAX_CONFIRMATIONS = 3;
const CHANGED = "The order or its labels changed. Reload and check every parcel again.";
const UNREADY = "A current, downloaded Royal Mail label is needed for every parcel.";
const bookingChanged = () => new ApiError(409, "collection_handover_changed", CHANGED);
const bookingUnready = () => new ApiError(409, "collection_handover_unready", UNREADY);

// These fields identify the physical label, including older bookings without a saved account scope.
// Checks from the carrier and repeat downloads can update their timestamps without changing the label.
const identityFields = ["operation", "order_version", "provider_id", "tracking_number", "booking_connection",
  "booking_account_scope", "shipping_fingerprint", "weight_grams", "consignment_of", "package_weights", "package_numbers",
  "destination_address", "destination_postcode"] as const;
type Booking = Record<(typeof identityFields)[number], string | number | null> & {
  order_id: string; plan_revision: string | null; consignment_of: string | null;
};
const validLabel = `s.state IN ('labelled','dispatched') AND s.provider_id>0 AND s.review_required=0
  AND s.label_downloaded_at>0 AND s.tracking_number IS NOT NULL`;

function unchangedLabels(evidence: string) {
  return `NOT EXISTS (
    SELECT 1 FROM json_each(${evidence}) e LEFT JOIN wholesale_royal_mail_shipments s
    ON s.order_id=json_extract(e.value,'$.order_id')
    WHERE s.order_id IS NULL OR (${validLabel}) IS NOT TRUE
      OR ${identityFields.map(field => `s.${field} IS NOT json_extract(e.value,'$.${field}')`).join(" OR ")}
      OR ${ambiguousRoyalMailBooking("s")}
  )`;
}

// Keep the historical witness visible while its physical labels and parcel plan are unchanged.
// Individual reads/confirmations also resolve current shipping details and check a freshly versioned token.
const currentRequest = `(SELECT revision FROM wholesale_royal_mail_box_plans WHERE order_id=h.order_id) IS h.plan_revision
  AND ${unchangedLabels("h.booking_evidence")}`;

const pendingHandovers = `FROM wholesale_collection_handovers h
    CROSS JOIN wholesale_preview o ON o.kind='order' AND o.id=h.order_id
    WHERE json_extract(o.data,'$.status')='Ready' AND json_extract(o.data,'$.deletedAt') IS NULL
    AND json_extract(o.data,'$.preview')=0 AND coalesce(json_extract(o.data,'$.skipped'),0)=0
    AND coalesce(json_extract(o.data,'$.customerId'),'')<>''
    AND lower(trim(json_extract(o.data,'$.delivery'))) IN ('delivery','courier')
    AND ${currentRequest}`;

export async function countStaffHandovers(env: Env): Promise<number> {
  return await env.DB.prepare(`SELECT count(*) AS pending ${pendingHandovers}`).first<number>("pending") ?? 0;
}

export async function handoversForReview(env: Env) {
  return (await env.DB.prepare(`SELECT o.id,o.version ${pendingHandovers}`).all<{id:string;version:number}>()).results;
}

function eligibleOrder(order: Order | null): order is Order {
  return !!order && order.deletedAt == null && order.preview === false && !order.skipped &&
    order.status === "Ready" && !!order.customerId && isPostalDelivery(order.delivery);
}

async function resolveCollection(env: Env, order: Order) {
  // Keep the existing shipment, shipment destination and all-box checks, without writing consignment
  // mirror rows while serving GET. The normal booking and reconciliation paths maintain those rows.
  const resolved = await resolveWholesaleHandover(env, order, order.trackingUrl || "", false, false, false, true, false);
  const piecesExpected = resolved.deliveryParcels?.map(parcel => ({
    id: order.id + "-B" + parcel.number, tracking: parcel.trackingNumber,
  })) ?? [{ id: order.id, tracking: globalThis.SCWholesalePreparation.numberFromRoyalMailLink(resolved.trackingUrl) }];
  const expected = piecesExpected.map(({ id, tracking }) => {
    if (!tracking || royalMailTrackingNumber(tracking) !== tracking) throw bookingUnready();
    return { id, tracking };
  });

  const { results } = await env.DB.prepare(`SELECT s.order_id,${identityFields.map(field => "s." + field).join(",")},
    (SELECT revision FROM wholesale_royal_mail_box_plans WHERE order_id=?) AS plan_revision
    FROM wholesale_royal_mail_shipments s WHERE s.order_id BETWEEN ? AND ? AND ${validLabel}
    AND NOT ${ambiguousRoyalMailBooking("s")}${resolved.guard.sql} ORDER BY s.order_id`)
    .bind(order.id, order.id, order.id + "-D", ...resolved.guard.args).all<Booking>();
  const byId = new Map(results.map(row => [row.order_id, row]));
  const pieces = expected.map(parcel => byId.get(parcel.id));
  if (pieces.some((booking, index) => booking?.tracking_number !== expected[index].tracking)) throw bookingUnready();
  const physical = pieces as Booking[];
  const consignment = physical[0].consignment_of;
  if (consignment) {
    const parent = byId.get(consignment);
    if (!parent) throw bookingUnready();
    physical.push(parent);
  }
  const planRevision = physical[0].plan_revision;
  const evidence = JSON.stringify(physical);
  const payload = JSON.stringify([order.id, order.version, resolved.guard.args, physical]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload)));
  const token = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  const shipment: Shipment = {
    ...resolved,
    guard: {
      sql: resolved.guard.sql + ` AND (SELECT revision FROM wholesale_royal_mail_box_plans WHERE order_id=?) IS ?
        AND ${unchangedLabels("?")}`,
      args: [...resolved.guard.args, order.id, planRevision, evidence],
    },
  };
  return { shipment, token, planRevision, evidence, parcels: expected.map(parcel => ({ number: parcel.tracking })) };
}

function readCursor(url: URL) {
  const cursor = url.searchParams.get("cursor") ?? "";
  if (cursor && !CURSOR.test(cursor)) throw invalid("Reload the handover list before loading more orders.");
  return cursor;
}

async function orderHandover(env: Env, id: string, admin: boolean) {
  const order = await get<SavedOrder>(env, "order", id);
  if (!order || order.deletedAt != null || order.preview !== false) throw new ApiError(404, "not_found", "Order not found.");
  if (!eligibleOrder(order)) throw bookingUnready();
  const { token, evidence, parcels } = await resolveCollection(env, order);
  const witness = await env.DB.prepare(`SELECT requested_at,staff_name FROM wholesale_collection_handovers
    WHERE order_id=? AND booking_evidence=?`).bind(id, evidence)
    .first<Pick<RequestRow, "requested_at" | "staff_name">>();
  const request = witness && { at: witness.requested_at, by: admin ? witness.staff_name : "Staff" };
  return json({ action: admin ? "dispatch" : "report",
    order: { id, customer: order.business, version: order.version, token, parcels, ...(request ? { request } : {}) } });
}

async function listHandovers(req: Request, env: Env, admin: boolean) {
  const url = new URL(req.url);
  const cursor = readCursor(url);
  const requested = admin && url.searchParams.get("requested") === "1";
  const { results } = await env.DB.prepare(`WITH candidate_orders AS MATERIALIZED (
    SELECT id,data,version,updated_at,${DISPATCH_QUEUE_KEY} AS queue_key
    FROM wholesale_preview AS source INDEXED BY wholesale_dispatch_queue_orders
    WHERE ${LEGACY_DISPATCH_QUEUE_ORDERS} AND ${DISPATCH_QUEUE_KEY}>?
    ${requested ? `AND EXISTS (SELECT 1 FROM wholesale_collection_handovers h WHERE h.order_id=source.id
      AND ${currentRequest})` : ""}
    AND EXISTS (SELECT 1 FROM wholesale_royal_mail_shipments s WHERE s.order_id IN (source.id,source.id||'-B1') AND ${validLabel})
    ORDER BY ${DISPATCH_QUEUE_KEY} LIMIT ?
  ) SELECT o.*,h.booking_evidence,h.requested_at,h.staff_name FROM candidate_orders o
    LEFT JOIN wholesale_collection_handovers h ON h.order_id=o.id
    ORDER BY o.queue_key`).bind(cursor, PAGE_SIZE + 1).all<Candidate>();
  const page = results.slice(0, PAGE_SIZE);
  const orders = [];
  for (const row of page) {
    const order = decode<Omit<Order, "id" | "version" | "updatedAt">>(row);
    if (!eligibleOrder(order)) continue;
    try {
      const { token, evidence, parcels } = await resolveCollection(env, order);
      const request = row.booking_evidence === evidence && row.requested_at != null
        ? { at: row.requested_at, by: admin ? row.staff_name ?? "Staff" : "Staff" }
        : undefined;
      if (!requested || request) orders.push({ id: order.id, customer: order.business, version: order.version, token, parcels, request });
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error;
    }
  }
  return json({ orders, ...(results.length > PAGE_SIZE ? { nextCursor: page[page.length - 1].queue_key } : {}) });
}

function readSelections(body: Record<string, unknown>): Selection[] {
  const selected = body.orders;
  if (body.confirmed !== true || !Array.isArray(selected) || !selected.length || selected.length > MAX_CONFIRMATIONS) {
    throw invalid(`Select up to ${MAX_CONFIRMATIONS} orders and confirm that every parcel was handed over.`);
  }
  const orders = selected.map(value => {
    const { id, version, token } = object(value);
    if (typeof id !== "string" || !ORDER_ID.test(id) || !Number.isSafeInteger(version) || version < 1 ||
        typeof token !== "string" || !TOKEN.test(token)) throw invalid("Reload and review the selected parcels before confirming handover.");
    return { id, version, token };
  });
  if (new Set(orders.map(order => order.id)).size !== orders.length) throw invalid("Select each order once.");
  return orders;
}

async function saveStaffRequest(env: Env, user: User, selection: Selection, booking: Awaited<ReturnType<typeof resolveCollection>>) {
  const permission = shippingAccessGuard(user, true);
  const { id, version, token } = selection;
  const { guard } = booking.shipment;
  const reviewed = `o.kind='order' AND o.id=? AND o.version=? AND json_extract(o.data,'$.status')='Ready'
      AND json_extract(o.data,'$.deletedAt') IS NULL${guard.sql}${permission.sql}`;
  const reviewedArgs = [id, version, ...guard.args, ...permission.args];
  const saved = await env.DB.prepare(`INSERT INTO wholesale_collection_handovers
    (order_id,order_version,booking_token,booking_evidence,plan_revision,staff_id,staff_name,requested_at)
    SELECT o.id,o.version,?,?,?,?,?,? FROM wholesale_preview o
    WHERE ${reviewed}
    ON CONFLICT(order_id) DO UPDATE SET order_version=excluded.order_version,booking_token=excluded.booking_token,
      booking_evidence=excluded.booking_evidence,plan_revision=excluded.plan_revision,staff_id=excluded.staff_id,
      staff_name=excluded.staff_name,requested_at=excluded.requested_at
    WHERE wholesale_collection_handovers.booking_evidence<>excluded.booking_evidence
    RETURNING order_id`).bind(token, booking.evidence, booking.planRevision, user.id, user.name, Date.now(), ...reviewedArgs).first();
  if (saved) {
    await audit(env, "wholesale_collection_handover_requested", user.name,
      `${user.name} reported all ${booking.parcels.length} Royal Mail parcel(s) handed over for order ${id}.`);
    return;
  }
  // A new token after an internal note edit does not describe a new handover.
  // Reuse the original witness only if this review still passes the same write fences.
  const alreadyRequested = await env.DB.prepare(`SELECT 1 FROM wholesale_collection_handovers h
    JOIN wholesale_preview o ON o.id=h.order_id
    WHERE ${reviewed} AND h.booking_evidence=?`).bind(...reviewedArgs, booking.evidence).first();
  if (!alreadyRequested) throw bookingChanged();
}

/** Admin applies the existing versioned dispatch mutation, including its durable email and invoice paths. */
export async function handleCollectionHandovers(req: Request, env: Env, user: User,
  applyDispatch?: (handover: CollectionDispatch) => Promise<unknown>, orderId?: string) {
  const admin = !!applyDispatch;
  if (req.method === "GET") return orderId ? orderHandover(env, orderId, admin) : listHandovers(req, env, admin);
  if (req.method !== "POST") return json({ code: "method_not_allowed", message: "Use GET or POST for collection handover." },
    405, { Allow: admin || orderId ? "GET, POST" : "GET, HEAD, POST" });
  const selections = readSelections(object(await readJson(req, 8192)));
  if (orderId && (selections.length !== 1 || selections[0].id !== orderId)) throw invalid("Confirm only the parcels for this order.");
  const results: Result[] = [];
  for (const selection of selections) {
    const { id, version, token } = selection;
    const readOrder = () => get<SavedOrder>(env, "order", id);
    const alreadyConfirmed = (order: Awaited<ReturnType<typeof readOrder>>) => admin && order?.status === "Dispatched" &&
      order.manualDispatch?.collectionToken === token && order.manualDispatch.collectionVersion === version;
    let applying = false;
    try {
      const order = await readOrder();
      if (alreadyConfirmed(order)) {
        results.push({ id, ok: true });
        continue;
      }
      if (order?.status === "Dispatched") throw new ApiError(409, "collection_already_dispatched", "This order has already been dispatched.");
      if (!eligibleOrder(order) || order.version !== version) throw bookingChanged();
      const booking = await resolveCollection(env, order);
      if (booking.token !== token) throw bookingChanged();
      if (!applyDispatch) {
        await saveStaffRequest(env, user, selection, booking);
      } else {
        const witness = await env.DB.prepare(`SELECT requested_at,staff_name,staff_id FROM wholesale_collection_handovers
          WHERE order_id=? AND booking_evidence=?`).bind(id, booking.evidence).first<Pick<RequestRow, "requested_at" | "staff_name" | "staff_id">>();
        const permission = shippingAccessGuard(user, false);
        booking.shipment.guard.sql += permission.sql;
        booking.shipment.guard.args.push(...permission.args);
        applying = true;
        await applyDispatch({
          shipment: booking.shipment, selection,
          request: witness ? { at: witness.requested_at, by: witness.staff_name, staffId: witness.staff_id } : undefined,
        });
      }
      results.push({ id, ok: true });
    } catch (error) {
      // The durable order write may precede an error from invoice or standing-order follow-up.
      const committed = applying && alreadyConfirmed(await readOrder().catch(() => null));
      if (committed) {
        await recordError(env, { source: "server", app: "admin", page: "collection handover",
          message: `Collection handover follow-up failed for dispatched order ${id}.`, detail: String((error as Error)?.stack || error) });
        results.push({ id, ok: true });
        continue;
      }
      if (error instanceof ApiError) {
        results.push({ id, ok: false, message: error.status === 409 && error.code === "royal_mail_handover_review" ? UNREADY : error.message });
        continue;
      }
      await recordError(env, { source: "server", app: admin ? "admin" : "staff-orders", page: "collection handover",
        message: `Collection handover could not complete for order ${id}.`, detail: String((error as Error)?.stack || error) });
      results.push({ id, ok: false, message: "The result could not be verified. Refresh the list before retrying." });
    }
  }
  return json({ results });
}
