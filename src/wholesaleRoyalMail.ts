import { audit } from "./audit";
import { requestPublicTrackingCheck } from "./wholesale/publicTrackingMonitor";
import { publicTrackingEnabled, readRoyalMailDispatchView } from "./wholesale/royalMailDispatchView";
import { packingBasis, packingView } from "./royalMailBoxContents";
import { bookingPlanGuard, boxPlanConflict, changeRoyalMailBoxPlan, checkBoxReview, consignmentBox, parcelValue, readRoyalMailBoxPlan, royalMailBoxes, shippingAccessGuard, type RoyalMailBoxPlan } from "./royalMailBoxes";
import { BILLING_REVISION_GUARD, prepareRoyalMailBooking } from "./royalMailBookingDetails";
import { isPostalDelivery } from "../public/wholesale/shipping.js";
import { ApiError, type Env, invalid, json, readJson, SQL_NOW_MS } from "./http";
import { checkRoyalMailParcelService, createRoyalMailOrder, fetchRoyalMailLabel, findRoyalMailOrder, findRoyalMailOrderById, RoyalMailError, royalMailTrackingNumber } from "./royalMail";
import { loadRoyalMailConnections, readRoyalMailPolicy } from "./royalMailAppSettings";
import { isCustomerRoyalMailService, ROYAL_MAIL_CUSTOMER_SERVICES, serviceForCustomer } from "./royalMailServices";
import { boxBookingModeGuard, consignmentReference, consignmentService, readRoyalMailBoxBooking, settingsForBoxBooking, syncConsignment, syncConsignmentStatement } from "./royalMailConsignment";
import type { Customer } from "./wholesaleAccounts";
import { bookedParcel, bookingAccountScope, bookingConnection, bookingRecovery, checkUnconfirmedBooking, REFERENCE_REFUSAL, REFRESH_INTERVAL } from "./royalMailRecovery";
import { requireStaffOrders } from "./staffOrdersAccess";
import { replaceable, replacementRows, replaceRoyalMailLabels, tellAdminsLabelReplaced } from "./royalMailReplace";
import { canLinkRoyalMailOrder, linkRoyalMailOrder } from "./royalMailLinkOrder";
import { staffLabelEligibility, staffLabelEligibilityGuard } from "./wholesale/staffLabelEligibility";
import type { User } from "./auth";
import { canRequestRoyalMailPostage, DECLINED_POSTAGE, HELD_FAILED_SHIPMENT, HELD_ROYAL_MAIL_OPERATION, RETIRED_POSTAGE_TEST } from "./royalMailBookingState";
import { get, object, version, type Versioned } from "./wholesaleStore";
import { royalMailAddressBook, royalMailPostcode, royalMailRecipientDraft, savedRoyalMailRecipient } from "./royalMailDestination";
export { savedRoyalMailRecipient } from "./royalMailDestination";
import type { CustomerLocation } from "./wholesaleCustomers";

interface Order {
  preview?: boolean;
  dispatchSource?: string;
  lastCarrierDispatchAt?: number;
  dispatchedAt?: number;
  trackingUrl?: string;
  customerId?: string | null;
  deletedAt?: number;
  skipped?: unknown;
  status: string;
  delivery: string;
  business: string;
  createdAt: number;
  grams: number;
  pence: number;
  deliveryPence?: number;
  totalPence?: number;
  locationId?: string;
  locationSnapshot?: CustomerLocation;
  customerSnapshot?: Pick<CustomerLocation, "address" | "postcode" | "contact"> & { email?: string };
  lines?: Array<{ productId: string; title?: string; pack: string; packLabel?: string; grind?: string; grindLabel?: string; price?:number; quantity: number; grams: number }>;
}

interface Shipment {
  retired_test: number;
  state: "booking" | "review" | "created" | "labelled" | "dispatched" | "failed";
  operation: string;
  candidate_provider_id: number | null;
  booking_connection: string | null;
  booking_account_scope: string | null;
  order_version: number;
  provider_id: number | null;
  tracking_number: string | null;
  carrier_status: string | null;
  carrier_event_at: string | null;
  label_downloaded_at: number | null;
  weight_grams: number;
  updated_at: number;
  shipping_fingerprint: string | null;
  review_required: number;
  problem: string | null;
  request_problem: string | null;
  requested_at: number | null;
  checked_at: number | null;
  recovery_due_at: number | null;
  recovery_attempts: number;
  destination_address: string | null;
  destination_postcode: string | null;
  /** A box's row copied from its consignment's booking (src/royalMailConsignment.ts). */
  consignment_of?: string | null;
  package_weights?: string | null;
  package_numbers?: string | null;
}

type ShippingOrder = Order & Versioned;
export type ShippingGuard = { sql: string; args: (string | number | null)[] };
interface HandoverResult {
  trackingUrl: string;
  guard: ShippingGuard;
  staffRoyalMail?: boolean;
  custodyAt?: number;
  legacyFingerprint?: string;
  destination?: { address: string; postcode: string };
  deliveryParcels?: Array<{ number: number; count: number; trackingNumber: string | null; trackingUrl: string | null }>;
}
const BOOKING_ALLOWED = "EXISTS (SELECT 1 FROM wholesale_royal_mail_settings WHERE id = 1 AND enabled = 1 AND version = ?)";
const CUSTOMER_SERVICE_CODES = ROYAL_MAIL_CUSTOMER_SERVICES.map(service => service.code);
const CUSTOMER_SERVICE_GUARD = ` AND (SELECT CASE WHEN json_extract(data,'$.royalMailService') IN (${CUSTOMER_SERVICE_CODES.map(() => "?").join(",")})
  THEN json_extract(data,'$.royalMailService') END FROM wholesale_preview WHERE kind='customer' AND id=?) IS ?`;
export const ROYAL_MAIL_ORDER_ROUTE = /^orders\/(WS-[A-F0-9]{32})\/shipping(?:\/(label|refresh|refresh-tracking|verify|location|preflight|service-check|reference-check|link-order|replace|boxes(?:\/(?:[1-9][0-9]?|all)(?:\/(?:book|refresh|refresh-tracking|label|verify|link-order|preflight|service-check))?)?))?$/;

function checkedPackedWeight(value: unknown, coffeeGrams: number) {
  if (typeof value !== "number" || !Number.isInteger(value) || !Number.isSafeInteger(coffeeGrams) || value < Math.max(1, coffeeGrams) || value > 30_000) {
    throw invalid("Enter the packed weight in grams. It must cover all the coffee and be at most 30 kg for one parcel.");
  }
  return value;
}

function checkBookingPolicy(current: { enabled: number; version: number }, reviewedVersion = current.version) {
  if (!current.enabled) {
    throw new ApiError(409, "royal_mail_booking_paused", "New Royal Mail bookings are off. An admin can turn them on in Admin → Settings → Royal Mail.");
  }
  if (current.version !== reviewedVersion) {
    throw new ApiError(409, "royal_mail_booking_policy_changed", "Royal Mail setup changed. Review the parcel and request the label again.");
  }
}

const savedAddressWarning = "The saved delivery address needs review. Ask an admin to check the destination.";

function eligibleOrder(order: Order | null): order is Order {
  return !!order && order.deletedAt == null && order.preview === false && !!order.customerId && isPostalDelivery(order.delivery);
}

function canUseShipment(order: Order) {
  return eligibleOrder(order) && !order.skipped && ["Ready", "Dispatched"].includes(order.status);
}

function labelReady(row: Shipment) {
  return row.state === "labelled" || row.state === "dispatched";
}

function consignmentLabelReady(row: Shipment, boxCount: number) {
  if (!labelReady(row) || !row.package_numbers) return false;
  try {
    const numbers: unknown = JSON.parse(row.package_numbers);
    return Array.isArray(numbers) && numbers.length === boxCount && numbers[0] === row.tracking_number &&
      numbers.every(number => typeof number === "string" && royalMailTrackingNumber(number) === number) &&
      new Set(numbers).size === boxCount;
  } catch { return false; }
}

export async function shippingFingerprint(order: Pick<Order, "locationSnapshot" | "customerSnapshot" | "business" | "customerId" | "locationId" | "delivery" | "lines" | "grams">) {
  const location = order.locationSnapshot;
  const customer = order.customerSnapshot;
  const contents = (order.lines ?? []).map(line => JSON.stringify([line.productId, line.pack, line.grind, line.quantity, line.grams])).sort();
  const details = JSON.stringify([order.customerId, order.locationId, order.business, order.delivery,
    location?.address ?? customer?.address, location?.postcode ?? customer?.postcode,
    location?.contact ?? customer?.contact, order.grams, contents]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(details));
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

export async function royalMailOrderChanged(row: Pick<Shipment, "shipping_fingerprint" | "order_version">, order: ShippingOrder) {
  if (!canUseShipment(order)) return true;
  return row.shipping_fingerprint ? await shippingFingerprint(order) !== row.shipping_fingerprint : row.order_version !== order.version;
}

const trackingCheckTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
});

function trackingRequestMessage(result: Awaited<ReturnType<typeof requestPublicTrackingCheck>>) {
  if (typeof result === "string") return {
    scheduled: "Parcel tracking is scheduled for the next eligible check.",
    unavailable: "Automatic parcel tracking is unavailable.",
    ineligible: "This booking has no parcel eligible for a tracking check.",
  }[result];
  const messages = [];
  if (result.queued) messages.push(result.queued === 1 ? "1 parcel is queued for a check." : `${result.queued} parcels are queued for checks.`);
  if (result.checking) messages.push(result.checking === 1 ? "A tracking check is already in progress." : `${result.checking} tracking checks are already in progress.`);
  if (result.delay) {
    const { count, reason, retryAt } = result.delay;
    const time = trackingCheckTime.format(Math.ceil(retryAt / 60_000) * 60_000);
    const reasonMessage = {
      "recent-check": count === 1 ? "This parcel was checked recently." : "These parcels were checked recently.",
      "failed-check": count === 1 ? "The last tracking check could not read this parcel." : "The last tracking checks could not read these parcels.",
      "carrier-pause": "Royal Mail has temporarily restricted tracking checks.",
      "browser-pause": "The tracking browser is temporarily unavailable.",
      "tracking-pause": "Automatic tracking is paused after lookup problems.",
      waiting: count === 1 ? "A parcel check is waiting." : "Some parcel checks are waiting.",
    }[reason];
    const timing = reason.endsWith("-pause") ? "Checks can resume from" :
      reason === "failed-check" && count === 1 ? "It can retry from" : "The next check can run from";
    messages.push(`${reasonMessage} ${timing} ${time}.`);
  }
  return messages.join(" ");
}

const { royalMailTrackingUrl: trackingLink, numberFromRoyalMailLink, isRoyalMailTrackingHost } = globalThis.SCWholesalePreparation;

function referenceLookupFailure(row: Shipment | null) {
  if (row?.state !== "failed") return null;
  if (!canRequestRoyalMailPostage(row)) return "unconfirmed";
  return row.requested_at === 0 && row.problem?.startsWith(REFERENCE_REFUSAL) ? "before_postage" : null;
}

async function shipmentView(row: Shipment | null, order: ShippingOrder, fingerprint?: string, activeConnection?: string) {
  if (!row) return null;
  const changed = fingerprint && row.shipping_fingerprint ? !canUseShipment(order) || row.shipping_fingerprint !== fingerprint : await royalMailOrderChanged(row, order);
  const reviewRequired = !!row.review_required;
  return {
    state: row.state,
    orderId: row.provider_id,
    trackingNumber: row.tracking_number,
    trackingUrl: !changed && !reviewRequired && labelReady(row) ? trackingLink(row.tracking_number) : null,
    carrierStatus: row.carrier_status,
    carrierEventAt: row.carrier_event_at,
    weightGrams: row.weight_grams,
    updatedAt: row.updated_at,
    labelDownloadedAt: row.label_downloaded_at,
    requestedAt: row.requested_at || null,
    // Older failures have the carrier message but no durable outbound-request marker.
    referenceLookupFailure: referenceLookupFailure(row),
    checkedAt: row.checked_at,
    recovery: row.retired_test === 1 ? null : bookingRecovery(row),
    ...(row.retired_test === 1 ? { retiredTest: true } : {}),
    ...(activeConnection && canLinkRoyalMailOrder(row) && row.booking_connection && row.booking_connection !== activeConnection &&
      (row.requested_at !== 0 || !canRequestRoyalMailPostage(row)) ? { replacementConnectionRequired: true } : {}),
    orderChanged: changed,
    reviewRequired,
    destination: row.requested_at && row.destination_address && row.destination_postcode
      ? { address: row.destination_address, postcode: row.destination_postcode } : null,
    requestProblem: row.request_problem,
    problem: row.problem?.startsWith(DECLINED_POSTAGE) ? row.problem.slice(DECLINED_POSTAGE.length) : row.problem,
  };
}

async function getShipment(env: Env, id: string) {
  return env.DB.prepare(`SELECT state, operation, order_version, provider_id, candidate_provider_id, booking_connection, booking_account_scope, tracking_number, carrier_status, carrier_event_at,
    label_downloaded_at, weight_grams, updated_at, shipping_fingerprint, review_required, problem, request_problem, requested_at, checked_at,
    recovery_due_at, recovery_attempts, destination_address, destination_postcode, consignment_of, package_weights, package_numbers,
    ${RETIRED_POSTAGE_TEST} AS retired_test
    FROM wholesale_royal_mail_shipments WHERE order_id = ?`).bind(id).first<Shipment>();
}

async function boxShipments(env: Env, orderId: string) {
  const {results} = await env.DB.prepare(`SELECT *, ${RETIRED_POSTAGE_TEST} AS retired_test FROM wholesale_royal_mail_shipments WHERE order_id GLOB ?`)
    .bind(orderId + "-B*").all<Shipment & {order_id:string}>();
  return new Map(results.map(row => [row.order_id, row]));
}

export function awaitingRoyalMailScan() {
  return new ApiError(409, "royal_mail_awaiting_scan", "Dispatch completes when Royal Mail scans every parcel in the order.");
}

function handoverReview() {
  return new ApiError(409, "royal_mail_handover_review", "Review the Royal Mail shipment before dispatching. If you used a different courier, enter its tracking link.");
}

function isRoyalMailLink(link: string) {
  try { return isRoyalMailTrackingHost(new URL(link).hostname); }
  catch { return false; }
}

export async function requireStaffLabelEligibility(env: Env, order: ShippingOrder) {
  const eligibility = await staffLabelEligibility(env, order);
  if (!eligibility.eligible) throw new ApiError(409, eligibility.code, eligibility.message);
}

/** Resolve the local label at handover and guard the order and email writes against racing shipment changes. */
// `manual`: an admin confirming by hand that a Royal Mail parcel has gone (Admin → "Mark dispatched without a scan",
// the owner's request, 30 Nov 2026) when tracking scans can't confirm it. Every booking check still applies; only the
// wait for Royal Mail's first scan is skipped.
export async function resolveWholesaleHandover(env: Env, order: ShippingOrder, link: string, staff = false, fromQueue = false, carrierScan = false, manual = false, syncBoxes = true): Promise<HandoverResult> {
  const plan = await readRoyalMailBoxPlan(env, order.id);
  if (plan) return resolveBoxHandover(env, order, plan, staff || fromQueue, link, carrierScan, manual, syncBoxes);
  const row = await getShipment(env, order.id);
  const royalMailLink = isRoyalMailLink(link);
  if (fromQueue && (!row?.label_downloaded_at || !row.provider_id || (link && !royalMailLink))) throw handoverReview();
  const staffRoyalMail = fromQueue || staff && (royalMailLink || (!link && !!row && row.state !== "failed"));
  if (staffRoyalMail) await requireStaffLabelEligibility(env, order);
  const combine = (shipment: ShippingGuard): ShippingGuard => {
    const guard = bookingPlanGuard(order.id, null);
    const eligibility = staffRoyalMail ? staffLabelEligibilityGuard(order) : {sql:"",args:[]};
    return { sql: shipment.sql + guard.sql + eligibility.sql, args: [...shipment.args, ...guard.args, ...eligibility.args] };
  };
  const exclude = (condition: string): ShippingGuard => ({
    sql: ` AND NOT EXISTS (SELECT 1 FROM wholesale_royal_mail_shipments WHERE order_id = ? AND ${condition})`,
    args: [order.id],
  });
  if (link && !royalMailLink) {
    if (row?.state === "booking") throw handoverReview();
    return { trackingUrl: link, guard: combine(exclude("state = 'booking'")) };
  }
  if (referenceLookupFailure(row) === "unconfirmed") throw handoverReview();
  if (!row || row.state === "failed") {
    return { trackingUrl: trackingLink(numberFromRoyalMailLink(link)) || link, guard: combine(exclude(`(state <> 'failed' OR ${HELD_FAILED_SHIPMENT})`)), staffRoyalMail };
  }
  if (!row.provider_id || !labelReady(row) || row.review_required || await royalMailOrderChanged(row, order)) throw handoverReview();
  const canonical = trackingLink(row.tracking_number);
  // Version-only labels need a stable shipping fingerprint before manual dispatch advances the order revision.
  const manualFingerprint = manual ? row.shipping_fingerprint ?? await shippingFingerprint(order) : undefined;
  if (link && (!canonical || numberFromRoyalMailLink(link) !== row.tracking_number)) throw handoverReview();
  const guard: ShippingGuard = {
    sql: ` AND EXISTS (SELECT 1 FROM wholesale_royal_mail_shipments WHERE order_id = ? AND operation = ?
      AND provider_id = ? AND tracking_number IS ? AND review_required = 0 AND state IN ('labelled','dispatched')
      AND weight_grams=? AND destination_address IS ? AND destination_postcode IS ?
      ${manualFingerprint ? "AND (shipping_fingerprint=? OR (shipping_fingerprint IS NULL AND order_version=?))" : ""}
      ${fromQueue ? "AND label_downloaded_at IS NOT NULL" : ""})`,
    args: [order.id, row.operation, row.provider_id, row.tracking_number, row.weight_grams, row.destination_address, row.destination_postcode,
      ...(manualFingerprint ? [manualFingerprint, order.version] : [])],
  };
  if (!carrierScan && !manual && royalMailTrackingNumber(row.tracking_number)) throw awaitingRoyalMailScan();
  const destination = row.requested_at && row.destination_address && row.destination_postcode
    ? { address: row.destination_address, postcode: row.destination_postcode } : undefined;
  return { trackingUrl: canonical || "", guard: combine(guard), destination, staffRoyalMail,
    legacyFingerprint: row.shipping_fingerprint === null ? manualFingerprint : undefined };
}

async function resolveBoxHandover(env: Env, order: ShippingOrder, plan: RoyalMailBoxPlan, staffRoyalMail: boolean, link: string, carrierScan: boolean, manual: boolean, syncBoxes: boolean) {
  if (!canUseShipment(order)) throw handoverReview();
  const amended = plan.fingerprint !== await shippingFingerprint(order) || plan.packed?.basis !== packingBasis(order);
  if (amended && !staffRoyalMail && link && !isRoyalMailLink(link)) {
    // An explicitly recorded shipment by another courier supersedes the amended plan.
    // Keep the obsolete Royal Mail bookings for audit and only send the actual link.
    const guard = {
      sql: ` AND EXISTS (SELECT 1 FROM wholesale_royal_mail_box_plans WHERE order_id=? AND revision=?)
        AND NOT EXISTS (SELECT 1 FROM wholesale_royal_mail_shipments WHERE order_id GLOB ? AND state='booking')`,
      args: [order.id, plan.revision, order.id + "-[BC]*"],
    };
    const clear = await env.DB.prepare("SELECT 1 WHERE 1" + guard.sql).bind(...guard.args).first();
    if (!clear) throw handoverReview();
    return { trackingUrl:link, guard, staffRoyalMail:false };
  }
  if (amended || link) throw handoverReview();
  if (staffRoyalMail) await requireStaffLabelEligibility(env, order);
  if (syncBoxes) await syncConsignment(env, order.id);
  const shipments = await boxShipments(env, order.id);
  const boxes = royalMailBoxes(order.id, plan);
  const evidence = boxes.map(box => {
    const row = shipments.get(box.reference);
    if (!row || !row.provider_id || !labelReady(row) || (!carrierScan && !row.label_downloaded_at) || row.review_required ||
        row.shipping_fingerprint !== plan.fingerprint || row.weight_grams !== box.weightGrams) throw handoverReview();
    return { reference: box.reference, operation: row.operation, provider: row.provider_id, tracking: row.tracking_number, weight: box.weightGrams,
      consignment: row.consignment_of ?? null };
  });
  // Boxes booked one at a time each have their own Click & Drop order; a consignment's boxes all share one.
  const consignment = evidence[0].consignment;
  const oneConsignment = !!consignment && evidence.every(item => item.consignment === consignment && item.provider === evidence[0].provider);
  if (!oneConsignment && (evidence.some(item => item.consignment) || new Set(evidence.map(item => item.provider)).size !== boxes.length)) throw handoverReview();
  const first = shipments.get(boxes[0].reference)!;
  const numbers = evidence.flatMap(item => item.tracking ? [item.tracking] : []);
  if (new Set(numbers).size !== numbers.length) throw handoverReview();
  let bookingGuard: ShippingGuard = boxBookingModeGuard(order.id, oneConsignment);
  if (oneConsignment) {
    const parent = await getShipment(env,consignment);
    const packageNumbers = JSON.stringify(numbers);
    const packageWeights = JSON.stringify(plan.weights);
    if (consignment !== consignmentReference(order.id,boxes.length) || !parent || !labelReady(parent) ||
        parent.review_required || !carrierScan && !parent.label_downloaded_at || parent.provider_id !== first.provider_id ||
        parent.shipping_fingerprint !== plan.fingerprint || parent.package_weights !== packageWeights ||
        parent.package_numbers !== packageNumbers || numbers.length !== boxes.length ||
        evidence.some(item => item.operation !== parent.operation)) throw handoverReview();
    bookingGuard = {
      sql: bookingGuard.sql + ` AND EXISTS (SELECT 1 FROM wholesale_royal_mail_shipments
        WHERE order_id=? AND operation=? AND provider_id=? AND package_numbers=? AND package_weights=?
        AND shipping_fingerprint=? AND lower(trim(destination_address)) IS lower(trim(?)) AND destination_postcode IS ?
        AND review_required=0 AND state IN ('labelled','dispatched')${carrierScan ? "" : " AND label_downloaded_at IS NOT NULL"})`,
      args: [...bookingGuard.args, consignment,parent.operation,parent.provider_id,packageNumbers,packageWeights,
        plan.fingerprint,first.destination_address,first.destination_postcode],
    };
  }
  if (!carrierScan && !manual && numbers.some(number => royalMailTrackingNumber(number))) throw awaitingRoyalMailScan();
  const destination = first.destination_address && first.destination_postcode
    ? {address:first.destination_address, postcode:first.destination_postcode} : undefined;
  const eligibility = staffRoyalMail ? staffLabelEligibilityGuard(order) : {sql:"",args:[]};
  const guard: ShippingGuard = {
    sql: ` AND EXISTS (SELECT 1 FROM wholesale_royal_mail_box_plans WHERE order_id=? AND revision=?)
      AND NOT EXISTS (SELECT 1 FROM json_each(?) e LEFT JOIN wholesale_royal_mail_shipments s
        ON s.order_id=json_extract(e.value,'$.reference') WHERE s.order_id IS NULL OR s.operation<>json_extract(e.value,'$.operation')
        OR s.provider_id IS NOT json_extract(e.value,'$.provider') OR s.tracking_number IS NOT json_extract(e.value,'$.tracking')
        OR s.consignment_of IS NOT json_extract(e.value,'$.consignment') OR s.weight_grams IS NOT json_extract(e.value,'$.weight')
        OR s.state NOT IN ('labelled','dispatched') OR s.review_required<>0 ${carrierScan ? "" : "OR s.label_downloaded_at IS NULL"}
        OR s.shipping_fingerprint IS NOT ? OR lower(trim(s.destination_address)) IS NOT lower(trim(?)) OR s.destination_postcode IS NOT ?)` + bookingGuard.sql + eligibility.sql,
    args: [order.id, plan.revision, JSON.stringify(evidence), plan.fingerprint, first.destination_address, first.destination_postcode, ...bookingGuard.args, ...eligibility.args],
  };
  const deliveryParcels = boxes.map((box,i) => ({ number:box.number, count:box.count, trackingNumber:evidence[i].tracking,
    trackingUrl:trackingLink(evidence[i].tracking) }));
  return { trackingUrl:"", deliveryParcels, destination, guard, staffRoyalMail };
}

/** Only use an existing link when the current Click & Drop account confirms both identifiers. */
async function findLinkedShipment(env: Env, key: string, id: string, shipment: Shipment) {
  if (!shipment.provider_id) throw handoverReview();
  let carrier;
  try {
    carrier = await findRoyalMailOrderById(key, shipment.provider_id, id, fetch, bookedParcel(shipment));
  } catch (error) {
    if (!(error instanceof RoyalMailError) || error.code !== "royal_mail_order_mismatch") throw error;
  }
  if (carrier && carrier.bookingEvidence?.parcel !== "mismatched") return carrier;
  await env.DB.prepare(`UPDATE wholesale_royal_mail_shipments SET review_required = 1, updated_at = ?
    WHERE order_id = ? AND operation = ? AND provider_id = ?`).bind(Date.now(), id, shipment.operation, shipment.provider_id).run();
  return null;
}

async function recordCarrier(env: Env, id: string, operation: string,
  carrier: Awaited<ReturnType<typeof createRoyalMailOrder>>, requireReview = false, replaceTracking = false, accountScope: string | null = null) {
  const packages = carrier.packageNumbers ? JSON.stringify(carrier.packageNumbers) : null;
  // Compare all box numbers in the same write that updates the carrier record.
  const result = await env.DB.prepare(`UPDATE wholesale_royal_mail_shipments SET state = CASE
    WHEN state = 'dispatched' OR (state = 'labelled' AND ? = 'created') THEN state ELSE ? END, provider_id = ?, candidate_provider_id = NULL,
    label_downloaded_at = CASE WHEN ? IS NOT NULL AND tracking_number IS NOT ? THEN NULL ELSE label_downloaded_at END,
    carrier_status = CASE WHEN ? IS NOT NULL AND tracking_number IS NOT ? THEN NULL ELSE carrier_status END,
    carrier_event_at = CASE WHEN ? IS NOT NULL AND tracking_number IS NOT ? THEN NULL ELSE carrier_event_at END,
    review_required = MAX(review_required, ?, CASE WHEN ?=0 AND package_numbers IS NOT NULL AND ? IS NOT NULL
      AND package_numbers IS NOT ? THEN 1 ELSE 0 END),
    problem = CASE WHEN ? = 'created' AND state NOT IN ('labelled','dispatched')
      THEN COALESCE(?, CASE WHEN state = 'created' THEN problem END) END, recovery_due_at = NULL,
    booking_account_scope = COALESCE(?,booking_account_scope), tracking_number = COALESCE(?,tracking_number),
    package_numbers = CASE WHEN ? IS NOT NULL AND (package_numbers IS NULL OR ? = 1) THEN ? ELSE package_numbers END,
    updated_at = ? WHERE order_id = ? AND operation = ?
    AND (provider_id IS NULL OR provider_id = ?)
    AND (tracking_number IS NULL OR tracking_number = ? OR ? = 1)
    AND (provider_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM wholesale_royal_mail_shipments other
      WHERE other.order_id<>? AND (other.provider_id=? OR other.candidate_provider_id=?)
      AND (other.booking_connection IS NULL OR other.booking_connection=wholesale_royal_mail_shipments.booking_connection)))`)
    .bind(carrier.providerState, carrier.providerState, carrier.orderId,
      carrier.trackingNumber, carrier.trackingNumber,
      carrier.trackingNumber, carrier.trackingNumber, carrier.trackingNumber, carrier.trackingNumber,
      Number(requireReview), Number(replaceTracking), packages, packages, carrier.providerState, carrier.labelProblem ?? null, accountScope, carrier.trackingNumber,
      packages, Number(replaceTracking), packages, Date.now(), id, operation, carrier.orderId,
      carrier.trackingNumber, Number(replaceTracking), id, carrier.orderId, carrier.orderId).run();
  if (result.meta.changes) return true;
  await env.DB.prepare(`UPDATE wholesale_royal_mail_shipments SET review_required = 1, updated_at = ?
    WHERE order_id = ? AND operation = ? AND
    (provider_id <> ? OR (tracking_number IS NOT NULL AND tracking_number IS NOT ?))`)
    .bind(Date.now(), id, operation, carrier.orderId, carrier.trackingNumber).run();
  return false;
}

export async function handleWholesaleRoyalMail(req: Request, env: Env, orderId: string, action: string | undefined, actor: User, entry: "admin" | "staff" = "admin"): Promise<Response> {
  const staff = entry === "staff";
  const trackingOnly = req.method === "GET" && !action && new URL(req.url).searchParams.get("trackingOnly") === "1";
  const checkStaffAccess = async () => {
    if (staff) await requireStaffOrders(env, actor);
  };
  const checkEligibility = async (current: ShippingOrder) => {
    if (staff) await requireStaffLabelEligibility(env, current);
  };
  const checkStaffLabel = async (current: ShippingOrder) => {
    await checkStaffAccess();
    await checkEligibility(current);
  };
  await checkStaffAccess();
  const plan = await readRoyalMailBoxPlan(env, orderId);
  const pieceRoute = action?.startsWith("boxes/") ? action.split("/") : null;
  // boxes/all: every box in the plan as one Parcelforce consignment (src/royalMailConsignment.ts).
  const allBoxes = pieceRoute?.[1] === "all";
  if (allBoxes && pieceRoute![2] === "service-check") throw new ApiError(404,"not_found","Check the service for each box before booking the consignment.");
  const box = pieceRoute && plan ? (allBoxes ? consignmentBox(orderId, plan) : royalMailBoxes(orderId,plan)[Number(pieceRoute[1])-1] ?? null) : null;
  if (pieceRoute && !box) throw new ApiError(404,"not_found","This box is no longer in the order's packing plan.");
  if (pieceRoute) {
    if (!pieceRoute[2] && req.method !== "GET" || pieceRoute[2] === "book" && req.method !== "POST") {
      throw new ApiError(405, "method_not_allowed", "Open the box or explicitly request its postage.");
    }
    action = pieceRoute[2] === "book" ? undefined : pieceRoute[2];
  }
  const id = box?.reference ?? orderId;
  const planGuard = bookingPlanGuard(orderId,box);
  if (action === "verify" && (staff || actor.role !== "admin")) {
    throw new ApiError(403, "permission_denied", "Verify Royal Mail shipments from the Admin wholesale dashboard.");
  }
  if (action === "service-check" && (staff || actor.role !== "admin")) {
    throw new ApiError(403, "permission_denied", "Check the configured parcel service from Admin.");
  }
  if (action === "reference-check" && (staff || actor.role !== "admin")) {
    throw new ApiError(403, "permission_denied", "Check a refused order reference from Admin.");
  }
  if (action === "link-order" && (staff || actor.role !== "admin")) {
    throw new ApiError(403, "permission_denied", "Link existing Click & Drop orders from Admin.");
  }
  const order = await get<Order>(env, "order", orderId);
  if (!eligibleOrder(order)) {
    throw new ApiError(404, "not_found", "Royal Mail shipping is available on wholesale delivery orders.");
  }
  if (action === "location") {
    if (staff || actor.role !== "admin") throw new ApiError(403, "permission_denied", "Only Admin can change a saved delivery location.");
    return royalMailAddressBook(req, env, order, actor.name);
  }
  if (plan && !box && action !== "boxes" && action !== "refresh-tracking" && action !== "replace" && req.method !== "GET") throw boxPlanConflict();
  const planChanged = !!plan && (plan.fingerprint !== await shippingFingerprint(order) || plan.packed?.basis !== packingBasis(order));
  if (box && planChanged && action !== "refresh" && (action || req.method !== "GET")) throw boxPlanConflict();
  const policy = await readRoyalMailPolicy(env);
  // A new plan follows the business service. Keep an existing booking's mode and service for its remaining boxes.
  const forOrder = async (loaded: Awaited<ReturnType<typeof loadRoyalMailConnections>>, current: ShippingOrder, multiBox: boolean) => {
    const customer = current.customerId ? await get<Customer>(env, "customer", current.customerId) : null;
    const override = customer?.royalMailService;
    const configured = serviceForCustomer(loaded.booking, customer);
    const boxBooking = multiBox ? await readRoyalMailBoxBooking(env, orderId, configured.serviceCode) : null;
    return { ...loaded, booking: settingsForBoxBooking(configured, boxBooking), boxBooking,
      customerService: isCustomerRoyalMailService(override) ? override : null };
  };
  const globalConnections = await loadRoyalMailConnections(env, policy);
  const connections = await forOrder(globalConnections, order, !!plan);
  const { booking: settings } = connections;
  const customerServiceArgs = [...CUSTOMER_SERVICE_CODES, order.customerId ?? null, connections.customerService];
  const checkCustomerService = async () => {
    if (!await env.DB.prepare("SELECT 1 WHERE 1" + CUSTOMER_SERVICE_GUARD).bind(...customerServiceArgs).first()) {
      throw new ApiError(409, "royal_mail_booking_policy_changed", "The business's Royal Mail service changed. Review the parcel and request the label again.");
    }
  };
  if (action === "replace") {
    // Replace label (src/royalMailReplace.ts): cancel every label on the order in Click & Drop so new ones can be made.
    if (pieceRoute) throw new ApiError(404, "not_found", "Replace the order's labels from the order, not one box.");
    if (req.method !== "POST") throw new ApiError(405, "method_not_allowed", "Confirm the replacement from the order.");
    await checkEligibility(order);
    const fingerprint = await shippingFingerprint(order);
    const rows = await replacementRows(env, orderId);
    let changed = planChanged;
    for (const row of rows) {
      if (!row.provider_id || changed) continue;
      changed = row.shipping_fingerprint ? row.shipping_fingerprint !== fingerprint : await royalMailOrderChanged(row, order);
    }
    // A packed order's bags can't change while its boxes are booked, so staff may replace those to change them.
    const result = await replaceRoyalMailLabels(req, env, { order, actor, staff, key: settings.key ?? null, changed: changed || !!plan });
    if (result.cancelled.length) await tellAdminsLabelReplaced(env, req, actor, order, result);
    return json(result.replaced ? result : { ...result, code: "royal_mail_replace_refused",
      message: (result.problem || "Click & Drop didn't cancel the label.") + (result.cancelled.length ? " Some labels were cancelled; reopen the order." : "") }, result.replaced ? 200 : 409);
  }
  if (action === "boxes" && req.method === "PUT") {
    if ((!staff && actor.role !== "admin") || !canUseShipment(order) || order.status !== "Ready") throw boxPlanConflict();
    await checkEligibility(order);
    const body = object(await readJson(req, 64 * 1024));
    const eligibility = staff ? staffLabelEligibilityGuard(order) : {sql:"",args:[]};
    await changeRoyalMailBoxPlan(env, order, await shippingFingerprint(order), body, eligibility, actor, staff);
  }
  if (action === "reference-check") {
    if (req.method !== "POST") throw new ApiError(405, "method_not_allowed", "Submit the reference check from the order.");
    const body = object(await readJson(req, 1024));
    const changed = () => new ApiError(409, "conflict", "The order or Royal Mail setup changed. Reopen the shipment to check its current status.");
    if (version(body.ifVersion) !== order.version || version(body.bookingVersion) !== policy.version) throw changed();
    const previous = await getShipment(env, id);
    const failure = referenceLookupFailure(previous);
    if (!failure || !previous) throw changed();
    // Older Admin tabs can ask about a failed preflight. A definitive local zero
    // answers that question without starting a carrier check alongside a new request.
    if (previous.provider_id !== null) {
      return json({ outcome: "found", message: "Strangers already has a Royal Mail order number for this parcel. Refresh the shipment to verify its status." });
    }
    if (failure === "before_postage") {
      return json({ outcome: "not_sent", message: "Strangers recorded no postage request for this order. Review the parcel before requesting its label." });
    }
    if (!settings.key) throw new ApiError(503, "royal_mail_not_configured", "Configure the Click & Drop key first.");
    if (previous.booking_connection && previous.booking_connection !== await bookingConnection(settings.key)) {
      return json({ outcome: "inconclusive", message: "The Click & Drop connection changed. Verify the original booking in Click & Drop before linking it using the replacement connection." });
    }
    let outcome: "found" | "missing" | "inconclusive", message: string;
    try {
      const match = await findRoyalMailOrder(settings.key, id);
      outcome = match ? "found" : "missing";
      message = match ? "Click & Drop found an existing booking. Compare its destination and parcel before using its label."

        : "Click & Drop found no booking for this reference. The earlier postage request is unconfirmed. Check it in Click & Drop before requesting another label.";
    } catch (error) {
      outcome = "inconclusive";
      message = error instanceof RoyalMailError ? error.message : "The reference check could not be completed. Check the order in Click & Drop.";
    }
    const [latestOrder, latestShipment, latestPolicy] = await Promise.all([
      get<Order>(env, "order", orderId), getShipment(env, id), readRoyalMailPolicy(env),
    ]);
    if (!eligibleOrder(latestOrder) || latestOrder.version !== order.version || latestPolicy.version !== policy.version ||
        latestShipment?.operation !== previous.operation || referenceLookupFailure(latestShipment) !== failure) throw changed();
    return json({ outcome, message });
  }
  if (action === "service-check") {
    if (req.method !== "POST") throw new ApiError(405, "method_not_allowed", "Send the parcel details for the service check.");
    if (!settings.key || !settings.serviceCode) throw new ApiError(503, "royal_mail_not_configured", "Configure the Click & Drop key and service first.");
    const body = object(await readJson(req, 2048));
    const ifVersion = version(body.ifVersion), bookingVersion = version(body.bookingVersion);
    const changed = () => new ApiError(409, "conflict", "The order or Royal Mail settings changed. Reopen the parcel and check again.");
    if (ifVersion !== order.version || bookingVersion !== policy.version) throw changed();
    const result = await checkRoyalMailParcelService(settings.key, { serviceCode: settings.serviceCode,
      serviceRegisterCode: settings.serviceRegisterCode, shippingAccountName: settings.shippingAccountName },
      royalMailPostcode(body.postcode), checkedPackedWeight(body.weightGrams, box?.weightGrams ?? order.grams));
    const [latest, current] = await Promise.all([get<Order>(env, "order", orderId), readRoyalMailPolicy(env)]);
    if (!latest || latest.version !== ifVersion || current.version !== bookingVersion) throw changed();
    await checkCustomerService();
    return json(result);
  }
  const getView = async (status = 200, trackingWarning?: string) => {
    if (plan && !trackingOnly) await syncConsignment(env, orderId);
    const [latest, shipment, latestPolicy, latestPlan] = await Promise.all([
      get<Order>(env, "order", orderId), getShipment(env, id), readRoyalMailPolicy(env), readRoyalMailBoxPlan(env,orderId),
    ]);
    if (!eligibleOrder(latest)) throw new ApiError(404, "not_found", "This order is no longer available.");
    const current = await forOrder(latestPolicy.version === policy.version ? globalConnections : await loadRoyalMailConnections(env, latestPolicy), latest, !!latestPlan);
    const eligibility = staff ? await staffLabelEligibility(env, latest) : null;
    const activeConnection = !staff && actor.role === "admin" && current.booking.key ? await bookingConnection(current.booking.key) : undefined;
    const recipient = savedRoyalMailRecipient(latest);
    const latestFingerprint = latestPlan ? await shippingFingerprint(latest) : undefined;
    const view = await shipmentView(shipment, latest, latestFingerprint, activeConnection);
    const allowed = latest.status === "Ready" && !latest.skipped && (staff ? eligibility?.eligible === true : actor.role === "admin");
    const canBook = allowed && !!current.bookingConfigured && latestPolicy.enabled === 1 && (!staff || !!recipient);
    const planChanged = !!latestPlan && (latestPlan.fingerprint !== latestFingerprint || latestPlan.packed?.basis !== packingBasis(latest));
    const boxRows = latestPlan ? await boxShipments(env,orderId) : new Map<string,Shipment>();
    const consignmentMode = current.boxBooking?.consignment ?? false;
    const independentReady = !consignmentMode && !current.boxBooking?.hasConsignment;
    const consignmentReady = consignmentMode && !current.boxBooking?.hasIndependent;
    const whole = latestPlan ? consignmentBox(orderId, latestPlan) : null;
    const consignmentRow = whole ? await getShipment(env, whole.reference) : null;
    const linkAllowed = !staff && actor.role === "admin" && !!current.booking.key && canUseShipment(latest) && !planChanged;
    const canLinkShipment = (row: Shipment | null, orderChanged?: boolean) =>
      linkAllowed && (!row || orderChanged === false && !row.consignment_of && canLinkRoyalMailOrder(row));
    const boxes = await Promise.all((latestPlan ? royalMailBoxes(orderId,latestPlan) : []).map(async piece => {
      const row = boxRows.get(piece.reference) ?? null;
      const item = await shipmentView(row,latest,latestFingerprint,activeConnection);
      if (item && row && (row.weight_grams !== piece.weightGrams || row.shipping_fingerprint !== latestPlan?.fingerprint)) {
        item.orderChanged = true;
        item.trackingUrl = null;
      }
      if (staff && item && (item.orderChanged || item.reviewRequired || !eligibility?.eligible)) { item.trackingNumber=null; item.trackingUrl=null; }
      return { number:piece.number, count:piece.count, weightGrams:piece.weightGrams, contents:piece.contents,
        ...(!staff ? { goodsPence:piece.goodsPence } : {}), reference:piece.reference, shipment:item,
        canCreate:canBook && !planChanged && independentReady && canRequestRoyalMailPostage(row),
        canLinkOrder:!current.boxBooking?.hasConsignment && canLinkShipment(row,item?.orderChanged),
        ...(row?.consignment_of ? { inConsignment: true } : {}),
        // A consignment's labels come as one download from the consignment, never box by box.
        labelUsable:!!(row?.provider_id && labelReady(row) && !row.review_required && !item?.orderChanged && !planChanged &&
          current.booking.key && (!staff || eligibility?.eligible)),
        canDownloadLabel:!row?.consignment_of && !!(row?.provider_id && labelReady(row) && !row.review_required && !item?.orderChanged && !planChanged &&
          current.booking.key && (!staff || eligibility?.eligible)) };
    }));
    const boxesReadyForHandover = boxes.filter(piece => piece.labelUsable && piece.shipment?.labelDownloadedAt).length;
    const canDispatchWithOtherCourier = !!latestPlan && !staff && actor.role === "admin" && latest.status === "Ready" &&
      !latest.skipped && planChanged && ![...boxRows.values()].some(row => row.state === "booking");
    const scanPieces = latestPlan ? boxes.map(piece => ({
      id: piece.reference, number: piece.number, shipment: boxRows.get(piece.reference) ?? null,
      changed: planChanged || !!(piece.shipment?.orderChanged || piece.shipment?.reviewRequired),
    })) : [{id: orderId, number: 1, shipment, changed: !!(view?.orderChanged || view?.reviewRequired)}];
    const scanDispatch = await readRoyalMailDispatchView(env, latest, scanPieces, current,
      latest.preview === false && !latest.skipped && (!staff || eligibility?.eligible === true));
    const summary = { scanDispatch, trackingEnabled: !!current.booking.key && publicTrackingEnabled(env), multiBox:!!latestPlan, boxCount:boxes.length, boxesReadyForHandover, planChanged, canDispatchWithOtherCourier,
      readyForHandover: boxes.length > 0 && boxesReadyForHandover === boxes.length};
    let consignment = null;
    if (whole && (consignmentMode || consignmentRow)) {
      const view = await shipmentView(consignmentRow, latest, latestFingerprint, activeConnection);
      if (view && consignmentRow && (consignmentRow.weight_grams !== whole.weightGrams || consignmentRow.shipping_fingerprint !== latestPlan?.fingerprint ||
          consignmentRow.package_weights !== JSON.stringify(whole.weights))) { view.orderChanged = true; view.trackingUrl = null; }
      if (staff && view && (view.orderChanged || view.reviewRequired || !eligibility?.eligible)) { view.trackingNumber = null; view.trackingUrl = null; }
      consignment = { reference: whole.reference, boxCount: whole.count, weightGrams: whole.weightGrams, shipment: view,
        canCreate: canBook && consignmentReady && !planChanged && canRequestRoyalMailPostage(consignmentRow),
        canLinkOrder: !current.boxBooking?.hasIndependent && canLinkShipment(consignmentRow,view?.orderChanged),
        canDownloadLabel: !!(consignmentRow?.provider_id && consignmentLabelReady(consignmentRow,whole.count) && !consignmentRow.review_required && !view?.orderChanged &&
          !planChanged && current.booking.key && (!staff || eligibility?.eligible)) };
    }
    // Replace label: every booked label still unscanned and not mid-request; staff only once the order changed (or it's in boxes).
    const anyChanged = planChanged || !!view?.orderChanged || boxes.some(piece => piece.shipment?.orderChanged) || !!consignment?.shipment?.orderChanged;
    const canReplaceLabel = ["New", "Preparing", "Ready"].includes(latest.status ?? "") && !latest.skipped && !!current.booking.key &&
      (staff ? eligibility?.eligible === true && (anyChanged || !!latestPlan) : actor.role === "admin") && replaceable(await replacementRows(env, orderId));
    if (action === "boxes") {
      return json({ ...summary, canReplaceLabel, ...packingView(latest,staff), boxes, consignment, planVersion:latestPlan?.revision ?? null,
        bookAsConsignment: current.boxBooking?.consignment ?? consignmentService(current.booking.serviceCode),
        canChangePlan:allowed && canRequestRoyalMailPostage(shipment) && [...boxRows.values()].every(canRequestRoyalMailPostage) &&
          canRequestRoyalMailPostage(consignmentRow) && !current.boxBooking?.hasConsignment && !current.boxBooking?.hasIndependent,
        orderVersion:latest.version,bookingVersion:latestPolicy.version,bookingService:current.booking.serviceCode },status);
    }
    const canLink = (!latestPlan || !!box && (box.weights ? !current.boxBooking?.hasIndependent : !current.boxBooking?.hasConsignment)) &&
      canLinkShipment(shipment,view?.orderChanged);
    if (staff && view && (view.reviewRequired || view.orderChanged || (!eligibility?.eligible && latest.status === "Ready"))) {
      view.trackingNumber = null;
      view.trackingUrl = null;
    }
    return json({ ...summary, canReplaceLabel, enabled: !!current.booking.key,
      bookingEnabled: latestPolicy.enabled === 1,
      bookingConfigured: current.bookingConfigured,
      canCreate: canBook && (!latestPlan || !!box && !planChanged && (box.weights ? consignmentReady : independentReady)) &&
        canRequestRoyalMailPostage(shipment),
      orderVersion: latest.version, shipment: view,
      ...(canLink ? { canLinkOrder: true, linkOperation: shipment?.operation ?? "new" } : {}),
      recipient, bookingService: current.booking.serviceCode, bookingVersion: latestPolicy.version,
      ...(!staff && !recipient ? { recipientDraft: royalMailRecipientDraft(latest) } : {}),
      ...(staff ? {
        eligibility,
        ...(!recipient ? { recipientWarning: savedAddressWarning } : {}),
        canDownloadLabel: !!current.booking.key && !!shipment?.provider_id && (box?.weights ? consignmentLabelReady(shipment,box.count) : labelReady(shipment)) &&
          (!box || !planChanged && box.weightGrams === shipment.weight_grams) && !view?.orderChanged && !view?.reviewRequired && eligibility?.eligible === true,
      } : {}),
      ...(trackingWarning ? { trackingWarning } : {}),
    }, status);
  };
  if (action === "boxes") {
    if (req.method !== "GET" && req.method !== "PUT") throw new ApiError(405,"method_not_allowed","Open or save this box plan.");
    return getView();
  }
  if (!action && req.method === "GET") return getView();
  if (req.method !== (action === "label" ? "GET" : "POST")) {
    throw new ApiError(405, "method_not_allowed", "This shipping action is unavailable.");
  }
  if (action === "refresh-tracking") {
    if (planChanged) throw boxPlanConflict();
    if (staff && order.status === "Ready") await checkStaffLabel(order);
    const result = await requestPublicTrackingCheck(env, id);
    return getView(200, trackingRequestMessage(result));
  }
  if (!settings.key) throw new ApiError(503, "royal_mail_not_configured", "Configure a valid Royal Mail Click & Drop key.");

  if ((!action || action === "preflight") && !staff && actor.role !== "admin") throw new ApiError(403, "permission_denied", "An admin must create Royal Mail shipments.");
  const existing = await getShipment(env, id);
  if (existing?.consignment_of) {
    throw new ApiError(409, "royal_mail_consignment", "This box is part of a consignment. Check, download and verify its labels from the consignment.");
  }
  if (action === "link-order" && box && (box.weights ? connections.boxBooking?.hasIndependent : connections.boxBooking?.hasConsignment)) {
    throw new ApiError(409, "royal_mail_consignment", "Use the booking already recorded for these boxes.");
  }
  if (box && existing && (existing.weight_grams !== box.weightGrams || existing.shipping_fingerprint !== plan!.fingerprint ||
      box.weights && existing.package_weights !== JSON.stringify(box.weights)) &&
      ["link-order","label","verify"].includes(action ?? "")) throw boxPlanConflict();
  if (action === "link-order") {
    if (!canUseShipment(order) || existing && (!canLinkRoyalMailOrder(existing) || await royalMailOrderChanged(existing, order))) {
      throw new ApiError(409, "royal_mail_link_unavailable", "This shipment cannot be linked. Reopen the order to see its current status.");
    }
    const savedRecipient = savedRoyalMailRecipient(order);
    if (box && !existing && !savedRecipient) throw invalid("Check the saved destination before linking postage for this box.");
    await linkRoyalMailOrder(req, env, id, order.version, policy.version, existing, settings.key, settings.shippingAccountName, actor,
      existing ? undefined : { fingerprint: await shippingFingerprint(order), createdAt: order.createdAt,
        destination: savedRecipient ? [savedRecipient.line1,savedRecipient.line2,savedRecipient.city,savedRecipient.county].filter(Boolean).join(", ") : undefined,
        postcode: savedRecipient?.postcode },orderId,box);
    return getView();
  }
  if (action === "refresh" && existing && !existing.provider_id && referenceLookupFailure(existing) === "unconfirmed") {
    await checkStaffAccess();
    const warning = await checkUnconfirmedBooking(env, id, existing.operation, settings.key, false);
    return getView(200, warning);
  }
  const writeShipment = async (statement: D1PreparedStatement) => allBoxes
    ? (await env.DB.batch([statement, syncConsignmentStatement(env, orderId)]))[0]
    : statement.run();

  if (action === "label") {
    const previewValues = new URL(req.url).searchParams.getAll("preview");
    const preview = previewValues.length > 0;
    if (preview && (staff || actor.role !== "admin")) throw new ApiError(403, "permission_denied", "Preview shipping labels from Admin.");
    if (preview && (previewValues.length !== 1 || previewValues[0] !== "1")) throw invalid("Choose a valid label preview.");
    if (!existing?.provider_id || !(box?.weights ? consignmentLabelReady(existing,box.count) : labelReady(existing))) {
      throw new ApiError(409, "label_pending", "Complete the label in Click & Drop, then check the shipment before downloading it.");
    }
    const review = () => new ApiError(409, "label_needs_review", "Check the label in Click & Drop before using it for this order.");
    if (existing.review_required || await royalMailOrderChanged(existing, order)) throw review();
    const markReview = async () => {
      await writeShipment(env.DB.prepare(`UPDATE wholesale_royal_mail_shipments SET review_required=1,updated_at=?
        WHERE order_id=? AND operation=? AND provider_id=? AND booking_connection IS ? AND tracking_number IS ? AND package_numbers IS ?`)
        .bind(Date.now(),id,existing.operation,existing.provider_id,existing.booking_connection,existing.tracking_number,existing.package_numbers ?? null));
    };
    if (allBoxes && existing.booking_connection !== await bookingConnection(settings.key)) {
      await markReview();
      throw review();
    }
    if (staff) await checkStaffLabel(order);
    let pdf: Uint8Array;
    try {
      // Verify the pinned identifier in the active account before requesting private label bytes.
      const carrier = await findLinkedShipment(env, settings.key, id, existing);
      if (!carrier) {
        if (allBoxes) await markReview();
        throw review();
      }
      if (existing.tracking_number && carrier.trackingNumber !== existing.tracking_number ||
          allBoxes && (!carrier.packageNumbers || JSON.stringify(carrier.packageNumbers) !== existing.package_numbers)) {
        await markReview();
        throw review();
      }
      if (staff) await checkStaffLabel(order);
      pdf = await fetchRoyalMailLabel(settings.key, existing.provider_id);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(503, "label_unavailable", "The label is not available. Check its status in Royal Mail Click & Drop.");
    }
    const [latest, shipment] = await Promise.all([get<Order>(env, "order", orderId), getShipment(env, id)]);
    if (!latest || !shipment || shipment.operation !== existing.operation || shipment.provider_id !== existing.provider_id ||
        shipment.booking_connection !== existing.booking_connection || shipment.tracking_number !== existing.tracking_number ||
        shipment.package_numbers !== existing.package_numbers || shipment.package_weights !== existing.package_weights ||
        !labelReady(shipment) || shipment.review_required || await royalMailOrderChanged(shipment, latest)) {
      throw review();
    }
    if (staff) await checkStaffLabel(latest);
    const eligible = staff ? staffLabelEligibilityGuard(latest) : { sql: "", args: [] };
    const access = shippingAccessGuard(actor, staff);
    const guard = `WHERE order_id=? AND operation=? AND provider_id=? AND booking_connection IS ? AND tracking_number IS ?
        AND package_numbers IS ? AND package_weights IS ? AND review_required=0
        AND state IN ('labelled','dispatched') AND EXISTS (
          SELECT 1 FROM wholesale_preview WHERE kind='order' AND id=? AND version=?)
        AND EXISTS (SELECT 1 FROM wholesale_royal_mail_settings WHERE id=1 AND version=?)${eligible.sql}${access.sql}${planGuard.sql}`;
    const args = [id, shipment.operation, shipment.provider_id, shipment.booking_connection, shipment.tracking_number,
      shipment.package_numbers ?? null, shipment.package_weights ?? null, orderId, latest.version, policy.version, ...eligible.args, ...access.args, ...planGuard.args];
    // Opening the preview must not advance the parcel to Awaiting handover. Check the
    // same release conditions in its last database read as a download does in its write.
    const valid = preview
      ? await env.DB.prepare(`SELECT 1 FROM wholesale_royal_mail_shipments ${guard}`).bind(...args).first()
      : (await writeShipment(env.DB.prepare(`UPDATE wholesale_royal_mail_shipments SET label_downloaded_at=COALESCE(label_downloaded_at,?) ${guard}`)
          .bind(Date.now(), ...args))).meta.changes;
    if (!valid) {
      if (staff) await checkStaffLabel(latest);
      throw review();
    }
    return new Response(pdf, { headers: { "content-type": "application/pdf", "cache-control": "no-store",
      "content-disposition": `${preview ? "inline" : "attachment"}; filename="Royal-Mail-${id}.pdf"` } });
  }
  if (action === "verify") {
    const body = object(await readJson(req, allBoxes ? 4096 : 1024));
    if (box && body.planVersion !== box.planVersion) throw boxPlanConflict();
    if (version(body.ifVersion) !== order.version) throw new ApiError(409, "conflict", "Review the latest order before verifying the shipment.");
    if (box?.weights) {
      if (version(body.bookingVersion) !== policy.version) throw new ApiError(409, "conflict", "Royal Mail settings changed. Review the latest consignment.");
      const numbers = Array.isArray(body.trackingNumbers) ? body.trackingNumbers.map(royalMailTrackingNumber) : [];
      if (body.confirmed !== true || numbers.length !== box.count || numbers.some(number => !number) ||
          new Set(numbers).size !== numbers.length) throw invalid("Confirm the consignment details and enter a different tracking number for each box.");
      if (!existing?.review_required || !existing.provider_id || await royalMailOrderChanged(existing, order)) throw handoverReview();
      const connection = await bookingConnection(settings.key);
      const changedConnection = existing.booking_connection !== connection;
      const packages = JSON.stringify(numbers);
      if (changedConnection && existing.package_numbers !== packages) throw new ApiError(409, "royal_mail_connection_changed",
        "The Click & Drop connection changed. Confirm the previously saved tracking numbers for every box before verifying this consignment.");
      let carrier;
      try { carrier = await findRoyalMailOrderById(settings.key, existing.provider_id, id, fetch, bookedParcel(existing)); }
      catch (error) {
        if (error instanceof RoyalMailError && error.code === "royal_mail_order_mismatch") throw handoverReview();
        throw new ApiError(503, "royal_mail_unavailable", "Royal Mail could not verify the consignment. Try again shortly.");
      }
      if (!carrier?.packageNumbers || carrier.bookingEvidence?.parcel === "mismatched" || JSON.stringify(carrier.packageNumbers) !== packages ||
          carrier.providerState === "created" && (!labelReady(existing) || existing.package_numbers !== packages)) throw handoverReview();
      const changedBoxes = existing.package_numbers !== packages || existing.tracking_number !== carrier.trackingNumber;
      const reset = changedBoxes || changedConnection;
      const checkedAt = Date.now();
      // Retire previous custody evidence and require a fresh download if any box identity changed.
      const verified = await writeShipment(env.DB.prepare(`UPDATE wholesale_royal_mail_shipments SET
        review_required=0, checked_at=?, updated_at=?, state=?, tracking_number=?, package_numbers=?,
        operation=?, booking_connection=?, booking_account_scope=?,
        label_downloaded_at=CASE WHEN ? THEN NULL ELSE label_downloaded_at END,
        carrier_status=CASE WHEN ? THEN NULL ELSE carrier_status END, carrier_event_at=CASE WHEN ? THEN NULL ELSE carrier_event_at END,
        refresh_after=NULL, problem=NULL
        WHERE order_id=? AND operation=? AND provider_id=? AND tracking_number IS ? AND booking_connection IS ?
          AND package_numbers IS ? AND package_weights IS ? AND review_required=1
          AND EXISTS (SELECT 1 FROM wholesale_preview WHERE kind='order' AND id=? AND version=?)
          AND EXISTS (SELECT 1 FROM wholesale_royal_mail_settings WHERE id=1 AND version=?)
          AND EXISTS (SELECT 1 FROM users WHERE id=? AND role='admin' AND active=1 AND must_change=0)${planGuard.sql}`)
        .bind(checkedAt,checkedAt,carrier.providerState === "created" || existing.state === "dispatched" ? existing.state : carrier.providerState,
          carrier.trackingNumber,packages,reset ? crypto.randomUUID() : existing.operation,connection,changedConnection ? null : existing.booking_account_scope,
          Number(reset),Number(reset),Number(reset),id,existing.operation,existing.provider_id,existing.tracking_number,existing.booking_connection,
          existing.package_numbers ?? null,existing.package_weights ?? null,orderId,order.version,policy.version,actor.id,...planGuard.args));
      if (!verified.meta.changes) throw handoverReview();
      await audit(env, "wholesale_royal_mail", actor.name, `Royal Mail consignment verified for ${id}.`);
      return getView();
    }
    const number = royalMailTrackingNumber(body.trackingNumber);
    if (body.confirmed !== true || !number) throw invalid("Confirm the label details and enter its Royal Mail tracking number.");
    if (!existing?.review_required || !existing.provider_id || await royalMailOrderChanged(existing, order)) throw handoverReview();
    let carrier: Awaited<ReturnType<typeof findLinkedShipment>>;
    try { carrier = await findLinkedShipment(env, settings.key, id, existing); }
    catch { throw new ApiError(503, "royal_mail_unavailable", "Royal Mail could not verify the shipment. Try again shortly."); }
    if (!carrier || carrier.trackingNumber !== number ||
        carrier.providerState === "created" && (!labelReady(existing) || number !== existing.tracking_number)) throw handoverReview();
    if (!await recordCarrier(env, id, existing.operation, carrier, false, true)) throw handoverReview();
    const checkedAt = Date.now();
    const verified = await env.DB.prepare(`UPDATE wholesale_royal_mail_shipments SET review_required = 0, checked_at = ?, updated_at = ?
      WHERE order_id = ? AND operation = ? AND provider_id = ? AND tracking_number = ? AND review_required = 1
      AND EXISTS (SELECT 1 FROM wholesale_preview WHERE kind = 'order' AND id = ? AND version = ?)${planGuard.sql}`)
      .bind(checkedAt, checkedAt, id, existing.operation, existing.provider_id, number, orderId, order.version, ...planGuard.args).run();
    if (!verified.meta.changes) throw handoverReview();
    await audit(env, "wholesale_royal_mail", actor.name, `Royal Mail shipment verified for ${id}.`);
    return getView();
  }
  if (action === "refresh") {
    if (!existing || existing.retired_test === 1 || existing.state === "failed" && !existing.provider_id) return getView();
    if (!existing.provider_id && (existing.state === "booking" || existing.state === "review")) {
      await checkStaffAccess();
      const warning = await checkUnconfirmedBooking(env, id, existing.operation, settings.key, false);
      return getView(200, warning);
    }
    if (allBoxes && existing.provider_id && existing.booking_connection !== await bookingConnection(settings.key)) {
      await env.DB.prepare(`UPDATE wholesale_royal_mail_shipments SET review_required=1, updated_at=?
        WHERE order_id=? AND operation=? AND provider_id=? AND booking_connection IS ?
        AND EXISTS (SELECT 1 FROM wholesale_royal_mail_settings WHERE id=1 AND version=?)`)
        .bind(Date.now(), id, existing.operation, existing.provider_id, existing.booking_connection, policy.version).run();
      return getView(200, "The Click & Drop connection changed. Verify this consignment in Admin before using its labels.");
    }
    const now = Date.now();
    const claimed = await env.DB.prepare(`UPDATE wholesale_royal_mail_shipments SET refresh_after = ?
      WHERE order_id = ? AND operation = ? AND provider_id IS NOT NULL AND COALESCE(refresh_after, 0) <= ?`)
      .bind(now + REFRESH_INTERVAL, id, existing.operation, now).run();
    if (!claimed.meta.changes) return getView();
    await checkStaffAccess();
    try {
      const carrier = await findLinkedShipment(env, settings.key, id, existing);
      const checkedAt = Date.now();
      await env.DB.prepare("UPDATE wholesale_royal_mail_shipments SET checked_at = ? WHERE order_id = ? AND operation = ?")
        .bind(checkedAt, id, existing.operation).run();
      if (carrier) {
        if (!await recordCarrier(env, id, existing.operation, carrier, existing.requested_at === 0 || existing.state === "failed")) {
          return getView(200, "Royal Mail returned different shipment details. Check the label in Click & Drop.");
        }
      } else {
        return getView(200, "Royal Mail could not confirm the saved shipment. Check the original order in Click & Drop.");
      }
      if (allBoxes) await syncConsignment(env, orderId);
      return getView();
    } catch {
      throw new ApiError(503, "royal_mail_unavailable", "Royal Mail did not return an update. Try again shortly.");
    }
  }

  if (existing && !canRequestRoyalMailPostage(existing)) {
    if (action === "preflight") throw new ApiError(409, "royal_mail_already_requested", "Postage has already been requested. Reopen the shipment for its latest status.");
    return getView(existing.provider_id ? 200 : 202);
  }
  const { key, serviceCode, serviceRegisterCode, shippingAccountName } = settings;
  if (!serviceCode) throw new ApiError(503, "royal_mail_not_configured", "Configure the Royal Mail Click & Drop service before creating postage.");
  const boxMode = connections.boxBooking;
  const boxModeChanged = () => new ApiError(409, "royal_mail_booking_policy_changed",
    "The box booking mode or service changed. Reopen the boxes and review the existing postage.");
  const bookingModeGuard = box ? boxBookingModeGuard(orderId, !!box.weights, serviceCode) : { sql: "", args: [] };
  const checkBoxBookingMode = async () => {
    if (box && !await env.DB.prepare("SELECT 1 WHERE 1" + bookingModeGuard.sql).bind(...bookingModeGuard.args).first()) throw boxModeChanged();
  };
  if (box && boxMode && (!!box.weights !== boxMode.consignment || (box.weights ? boxMode.hasIndependent : boxMode.hasConsignment))) {
    throw boxModeChanged();
  }
  checkBookingPolicy(policy);
  if (order.status !== "Ready" || order.skipped) throw new ApiError(409, "order_not_ready", "Pack the order and mark it Ready before creating postage.");

  const body = object(await readJson(req, 4096));
  if (version(body.ifVersion) !== order.version) throw new ApiError(409, "conflict", "Review the latest order before creating postage.");
  checkBoxReview(box, body);
  if (staff) {
    if (Object.keys(body).some(key => !["ifVersion", "bookingVersion", "bookingService", "weightGrams", "billingRevision", ...(box ? ["planVersion"] : [])].includes(key))) {
      throw invalid("Use the saved address and configured Royal Mail service.");
    }
  }
  // Older Admin tabs predate the service preview. New reviews pin the displayed service and settings version.
  if (staff || box || body.bookingVersion !== undefined || body.bookingService !== undefined) {
    checkBookingPolicy(policy, version(body.bookingVersion));
    if (body.bookingService !== serviceCode) {
      throw new ApiError(409, "royal_mail_booking_policy_changed", "Royal Mail setup changed. Review the parcel and request the label again.");
    }
  }
  if (staff) await checkEligibility(order);
  const shipping = order.deliveryPence ?? 0, total = order.totalPence ?? order.pence + shipping;
  const subtotalPence = box && !box.weights ? box.goodsPence : order.pence, shippingPence = parcelValue(shipping, box);
  const taxPence = parcelValue(total - order.pence - shipping, box);
  const prepared = await prepareRoyalMailBooking(env, order, { serviceCode, serviceRegisterCode, shippingAccountName },
    { subtotalPence, shippingPence, taxPence, totalPence: subtotalPence + shippingPence + taxPence },
    id, body, box ? 1 : order.grams, staff, box?.weights);
  const { recipient: address, parcel: { weightInGrams: weight } } = prepared.input;
  const destination = [address.addressLine1, address.addressLine2, address.city, address.county].filter(Boolean).join(", ");
  const siblingGuard = box ? {
    sql: ` AND NOT EXISTS (SELECT 1 FROM wholesale_royal_mail_shipments WHERE order_id GLOB ? AND order_id<>?
      AND ${HELD_ROYAL_MAIL_OPERATION}
      AND (lower(trim(destination_address)) IS NOT lower(trim(?)) OR destination_postcode IS NOT ?))`,
    args: [orderId + "-B*", id, destination, address.postcode],
  } : { sql: "", args: [] };
  const sameDestination = () => env.DB.prepare("SELECT 1 WHERE 1" + siblingGuard.sql).bind(...siblingGuard.args).first();
  const differingDestination = "Use the same delivery address as the other booked boxes on this order.";
  if (action === "preflight") {
    await checkBoxBookingMode();
    if (box && prepared.review.ready && !await sameDestination()) {
      prepared.review.ready = false;
      prepared.review.issues.push({ field: "recipient.line1", message: differingDestination });
    }
    await checkCustomerService();
    return json(prepared.review);
  }
  if (!prepared.review.ready) {
    const issue = prepared.review.issues[0];
    if (staff && issue.field.startsWith("recipient.")) throw new ApiError(409, "royal_mail_address_review", savedAddressWarning);
    throw new ApiError(400, "invalid_argument", issue.message, { issues: prepared.review.issues });
  }
  const eligibilityGuard = staff ? staffLabelEligibilityGuard(order) : { sql: "", args: [] };
  const accessGuard = shippingAccessGuard(actor,staff);
  const operation = crypto.randomUUID();
  const fingerprint = await shippingFingerprint(order);
  const connection = await bookingConnection(key);
  const originalAttempt = existing ? {
    sql: "operation=? AND state='failed' AND requested_at IS ? AND problem IS ? AND booking_connection IS ?",
    args: [existing.operation, existing.requested_at, existing.problem, existing.booking_connection],
  } : { sql: "0", args: [] };
  const reserved = await env.DB.prepare(`INSERT INTO wholesale_royal_mail_shipments
      (order_id, state, operation, order_version, shipping_fingerprint, weight_grams, updated_at, requested_at,
      destination_address, destination_postcode, booking_connection, label_order_created_at, package_weights, service_code)
    SELECT ?, 'booking', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ? WHERE EXISTS (
      SELECT 1 FROM wholesale_preview WHERE kind='order' AND id=? AND version=? AND json_extract(data,'$.status')='Ready'
    ) AND ${BOOKING_ALLOWED}${CUSTOMER_SERVICE_GUARD}${eligibilityGuard.sql}${accessGuard.sql}${planGuard.sql}${bookingModeGuard.sql}${siblingGuard.sql}
      ${existing ? "AND EXISTS (SELECT 1 FROM wholesale_royal_mail_shipments WHERE order_id=? AND operation=?)" : ""}
    ON CONFLICT(order_id) DO UPDATE SET state=excluded.state, operation=excluded.operation,
      order_version=excluded.order_version, shipping_fingerprint=excluded.shipping_fingerprint,
      weight_grams=excluded.weight_grams, updated_at=excluded.updated_at, requested_at=0, checked_at=NULL, refresh_after=NULL, problem=NULL, request_problem=NULL,
      recovery_attempts=0, recovery_due_at=NULL, label_downloaded_at=NULL, candidate_provider_id=NULL, booking_connection=excluded.booking_connection, booking_account_scope=NULL,
      service_code=excluded.service_code, label_order_created_at=excluded.label_order_created_at,
      destination_address=excluded.destination_address, destination_postcode=excluded.destination_postcode,
      package_weights=excluded.package_weights, package_numbers=NULL
    WHERE ${originalAttempt.sql} AND NOT ${HELD_FAILED_SHIPMENT}
      AND COALESCE(wholesale_royal_mail_shipments.refresh_after,0) <= ${SQL_NOW_MS}
      RETURNING operation`)
    .bind(id, operation, order.version, fingerprint, weight, Date.now(),
      destination, address.postcode, connection, order.createdAt || null, box?.weights ? JSON.stringify(box.weights) : null, serviceCode,
      orderId, order.version, policy.version, ...customerServiceArgs, ...eligibilityGuard.args, ...accessGuard.args, ...planGuard.args, ...bookingModeGuard.args, ...siblingGuard.args,
      ...(existing ? [id, existing.operation] : []), ...originalAttempt.args).first();
  if (!reserved) {
    await checkStaffAccess();
    checkBookingPolicy(await readRoyalMailPolicy(env), policy.version);
    await checkCustomerService();
    await checkEligibility(order);
    await checkBoxBookingMode();
    if (box && !await sameDestination()) throw new ApiError(409, "royal_mail_box_destination", differingDestination);
    if (await getShipment(env, id)) return getView(202);
    throw new ApiError(409, "conflict", "The order changed. Review it before creating postage.");
  }

  let outcome: "reserved" | "requested" | "known" = "reserved";
  let acceptedOrderId: number | null = null;
  try {
    // All callers share one reservation. Commit the send marker only while this
    // operation still owns the eligible parcel and service.
    const at = Date.now();
    const sending = await env.DB.prepare(`UPDATE wholesale_royal_mail_shipments SET requested_at=?, updated_at=?, service_code=?
      WHERE order_id=? AND operation=? AND state='booking' AND requested_at=0
      AND provider_id IS NULL AND candidate_provider_id IS NULL AND review_required=0 AND tracking_number IS NULL AND label_downloaded_at IS NULL
      AND carrier_status IS NULL AND carrier_event_at IS NULL AND booking_account_scope IS NULL
      AND EXISTS (SELECT 1 FROM wholesale_preview WHERE kind='order' AND id=? AND version=?)
      AND ${BOOKING_ALLOWED}${CUSTOMER_SERVICE_GUARD}${eligibilityGuard.sql}${accessGuard.sql}${planGuard.sql}${bookingModeGuard.sql}${BILLING_REVISION_GUARD}`)
      .bind(at, at, serviceCode, id, operation, orderId, order.version, policy.version, ...customerServiceArgs,
        ...eligibilityGuard.args, ...accessGuard.args, ...planGuard.args, ...bookingModeGuard.args, order.customerId, prepared.billingRevision).run();
    if (!sending.meta.changes) {
      await checkStaffAccess();
      checkBookingPolicy(await readRoyalMailPolicy(env), policy.version);
      await checkCustomerService();
      await checkEligibility(order);
      await checkBoxBookingMode();
      if (!await env.DB.prepare("SELECT 1 WHERE 1" + BILLING_REVISION_GUARD).bind(order.customerId, prepared.billingRevision).first()) {
        throw new ApiError(409, "royal_mail_billing_changed", "The confirmed billing address changed. Review the booking again.");
      }
      throw new ApiError(409, "conflict", "The order or booking changed. Review it before creating postage.");
    }
    outcome = "requested";
    const carrier = await createRoyalMailOrder(key, prepared.input);
    outcome = "known";
    acceptedOrderId = carrier.orderId;
    const latest = await get<Order>(env, "order", orderId);
    const latestChanged = !latest || !canUseShipment(latest) || await shippingFingerprint(latest) !== fingerprint;
    // Only a confirmed create with an explicitly named account proves which account owns this shipment.
    const accountScope = shippingAccountName ? await bookingAccountScope(key, shippingAccountName) : null;
    const saved = await recordCarrier(env, id, operation, carrier, latestChanged, false, accountScope);
    if (!saved) throw new Error("The recorded shipment changed while saving the confirmed booking.");
  } catch (error) {
    const carrierError = error instanceof RoyalMailError ? error : null;
    const noSend = outcome === "reserved" || outcome === "requested" && carrierError &&
      ["royal_mail_invalid_shipment", "royal_mail_configuration"].includes(carrierError.code);
    const declined = outcome === "requested" && carrierError && !carrierError.uncertain &&
      ["royal_mail_rejected", "royal_mail_auth", "royal_mail_denied"].includes(carrierError.code);
    const state = noSend || declined ? "failed" : "review";
    const message = error instanceof RoyalMailError || error instanceof ApiError ? error.message : "The postage request could not be confirmed.";
    const candidate = acceptedOrderId ?? (outcome === "requested" && carrierError?.uncertain ? carrierError.candidateId ?? null : null);
    // Retain only adapter-authored diagnostics. An upstream body can contain the customer's address or credentials.
    const status = carrierError?.status;
    const requestProblem = state !== "review" ? null : outcome === "known"
      ? "Click & Drop returned an order number. The dashboard could not finish saving its booking details."
      : carrierError ? carrierError.message + (status && !carrierError.message.includes("HTTP " + status) ? " (HTTP " + status + ")" : "")
      : "The dashboard did not receive a usable confirmation for the postage request.";
    await env.DB.prepare(`UPDATE wholesale_royal_mail_shipments SET state=?, problem=?, request_problem=?, updated_at=?,
      requested_at=CASE WHEN ? THEN 0 ELSE requested_at END, candidate_provider_id=COALESCE(candidate_provider_id,?)
      WHERE order_id=? AND operation=? AND state='booking' AND provider_id IS NULL
      AND (? IS NULL OR (requested_at>0 AND booking_connection=?))`)
      .bind(state, declined ? DECLINED_POSTAGE + message : state === "failed" ? message : null, requestProblem, Date.now(), Number(!!noSend),
        candidate, id, operation, candidate, connection).run();
    if (error instanceof ApiError) throw error;
    return getView(state === "review" ? 202 : 200);
  }
  await audit(env, "wholesale_royal_mail", actor.name, `Royal Mail shipment recorded for ${id}.`);
  return getView(201);
}
