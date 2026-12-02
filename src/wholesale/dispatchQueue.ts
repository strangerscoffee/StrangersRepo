import { isPostalDelivery } from "../../public/wholesale/shipping.js";
import { handoversForReview } from "./collectionHandover";
import "../../public/shared/wholesale-preparation.js";
import { type Env, invalid, json } from "../http";
import { loadRoyalMailConnections, readRoyalMailPolicy } from "../royalMailAppSettings";
import { HELD_FAILED_SHIPMENT, RETIRED_POSTAGE_TEST } from "../royalMailBookingState";
import { packingBasis, type PackingOrder } from "../royalMailBoxContents";
import { savedRoyalMailRecipient } from "../royalMailDestination";
import { shippingFingerprint } from "../wholesaleRoyalMail";
import { bookingConnection } from "../royalMailRecovery";
import { ambiguousRoyalMailBooking, royalMailCustodyJoin, royalMailDeliveredFields, type RoyalMailDeliveryEvidence } from "../royalMailScanState";
import { joinRoyalMailDispatchCustody, parcelScanStage, dispatchIssue, publicTrackingEnabled } from "./royalMailDispatchView";
import { currentRoyalMailConsignment } from "../royalMailShipmentOrder";
import { DISPATCH_QUEUE_BATCH, READY_DISPATCH_BATCH, READY_ORDER_SELECTION } from "./dispatchQueueCandidates";
import { labelEligibilityClock, labelEligibilityQuery } from "./staffLabelEligibility";

const labels = {
  pack: "Pack order", weigh: "Weigh parcel", print: "Print label", tracking: "Awaiting Royal Mail scan",
  attention: "Needs attention", checking: "Checking with Royal Mail",
};
type Stage = keyof typeof labels;
type Role = "staff" | "admin";
type Action = "shipping" | "order" | "account" | "settings";
type Next = { stage: Stage; action: Action; actionLabel: string; reason: string; manualDispatch?: true };
type Candidate = {
  id: string; version: number; status: string; tracking_url: string | null; last_dispatch_scan: number | null; sort_day: string; reference: string; destination: string; block_code: string | null;
  state: string | null; requested_at: number | null; provider_id: number | null; review_required: number | null; label_downloaded_at: number | null;
  held_failed: number | null; has_problem: number | null; retired_test: number;
  single_scan: string | null; box_stages: string | null; plan_fingerprint: string | null; packing_basis: string | null;
  consignment_stage: "archived" | "review" | "checking" | "pending_label" | "labelled" | null;
  recovery_due_at: number | null; order_version: number | null; shipping_fingerprint: string | null;
};

const holdReasons: Record<string, string> = {
  royal_mail_account_on_hold: "The customer account is on hold.",
  royal_mail_account_overdue: "An overdue payment needs review.",
  royal_mail_payment_required: "Payment for this order needs confirmation.",
};
const readSize = 100;

function readParams(url: URL) {
  const requested = url.searchParams.get("stage") ?? "all";
  const stage = requested === "handover" ? "tracking" : requested;
  if (stage !== "all" && stage !== "work" && !Object.hasOwn(labels, stage)) throw invalid("Choose a dispatch queue stage.");
  const rawLimit = url.searchParams.get("limit") ?? "40";
  const limit = Number(rawLimit);
  if (!/^\d+$/.test(rawLimit) || limit < 1 || limit > 100) throw invalid("Choose between 1 and 100 parcels.");
  const cursor = url.searchParams.get("cursor");
  let after: { day: string; id: string } | undefined;
  if (cursor !== null) {
    const match = /^(all|work|pack|weigh|print|tracking|handover|attention|checking):(\d{4}-\d{2}-\d{2}):(WS-[A-F0-9]{32})$/.exec(cursor);
    if (!match || (match[1] === "handover" ? "tracking" : match[1]) !== stage) throw invalid("Reload the dispatch queue before loading more parcels.");
    after = { day: match[2], id: match[3] };
  }
  return { stage, limit, after };
}

// Each parcel uses the same booking identity and scan evidence as its order detail view.
function parcelEvidence(alias: "s" | "box", publicEnabled: boolean) {
  const publicField = publicEnabled ? ", 'publicResult',pcheck.last_result,'entry',json(pcheck.entry)" : "";
  const publicJoin = publicEnabled ? `LEFT JOIN public_checks pcheck ON pcheck.shipment_id=${alias}.order_id` : "";
  return `(SELECT json_object('providerId',${alias}.provider_id,'trackingNumber',${alias}.tracking_number,
      'bookingConnection',${alias}.booking_connection,'labelDownloadedAt',${alias}.label_downloaded_at,
      'destination',json_array(lower(trim(${alias}.destination_address)),${alias}.destination_postcode),
      'receivedAt',custody.event_at,'ambiguous',${ambiguousRoyalMailBooking(alias)}${publicField})
    FROM (SELECT 1) ${joinRoyalMailDispatchCustody(alias,"custody")} ${publicJoin})`;
}

// Only active deliveries are read. One D1 statement gathers all local shipment and finance
// evidence for each slice. Whole orders, recipients and invoice metadata never leave the Worker.
function candidates(env: Env, batch: string, args: (string | number)[], clock: (string | number)[], publicEnabled: boolean) {
  return env.DB.prepare(`
    WITH batch AS MATERIALIZED (${batch}),
    ${publicEnabled ? `public_checks AS MATERIALIZED (
      SELECT s.order_id shipment_id,p.last_result,CASE WHEN (p.status IN ('delivered','exception') OR p.returned_at IS NOT NULL OR s.carrier_event_at IS NOT NULL) AND ${currentRoyalMailConsignment}
        THEN ${royalMailDeliveredFields("s","p",true)} END entry
      FROM batch b CROSS JOIN wholesale_royal_mail_shipments s ON s.order_id BETWEEN b.id AND b.id||'-BZ'
      LEFT JOIN wholesale_royal_mail_public_tracking p ON ${royalMailCustodyJoin("s","p")}
    ),` : ""}
    eligibility AS (
      ${labelEligibilityQuery("SELECT id,customer FROM batch WHERE json_extract(data,'$.status')='Ready'")}
    )
    SELECT b.id,b.version,b.sort_day,json_extract(b.data,'$.status') AS status,COALESCE(json_extract(b.data,'$.reference'),'') AS reference,e.block_code,
      json_extract(b.data,'$.trackingUrl') AS tracking_url,json_extract(b.data,'$.lastCarrierDispatchAt') AS last_dispatch_scan,
      json_object('business',json_extract(b.data,'$.business'),'customerId',b.customer,
        'locationId',json_extract(b.data,'$.locationId'),'delivery',json_extract(b.data,'$.delivery'),
        'pence',json_extract(b.data,'$.pence'),'deliveryPence',json_extract(b.data,'$.deliveryPence'),'totalPence',json_extract(b.data,'$.totalPence'),
        'grams',json_extract(b.data,'$.grams'),'locationSnapshot',json_extract(b.data,'$.locationSnapshot'),
        'customerSnapshot',json_extract(b.data,'$.customerSnapshot'),
        'lines',CASE WHEN json_extract(b.data,'$.status')='Ready' AND (p.order_id IS NOT NULL OR s.state IS NULL OR s.state='failed' OR (s.shipping_fingerprint IS NOT NULL AND s.order_version<>b.version))
          THEN json_extract(b.data,'$.lines') END) AS destination,
      s.state,s.requested_at,s.provider_id,s.review_required,s.label_downloaded_at,s.recovery_due_at,s.order_version,s.shipping_fingerprint,
      ${HELD_FAILED_SHIPMENT} AS held_failed, ${RETIRED_POSTAGE_TEST} AS retired_test,
      length(s.problem)>0 AS has_problem, p.shipping_fingerprint AS plan_fingerprint,json_extract(p.contents,'$.basis') AS packing_basis,
      CASE WHEN p.order_id IS NOT NULL THEN (
        SELECT CASE WHEN ${RETIRED_POSTAGE_TEST} THEN 'archived'
          WHEN review_required=1 OR recovery_due_at=0 OR ${HELD_FAILED_SHIPMENT} THEN 'review'
          WHEN state IN ('booking','review') THEN 'checking'
          WHEN state='created' THEN 'pending_label'
          WHEN state IN ('labelled','dispatched') AND provider_id>0 THEN 'labelled'
          WHEN state<>'failed' OR requested_at>0 THEN 'review' END
        FROM wholesale_royal_mail_shipments WHERE order_id=b.id||'-C'||json_array_length(p.weights) AND consignment_of IS NULL
      ) END AS consignment_stage,
      CASE WHEN s.provider_id>0 AND p.order_id IS NULL THEN ${parcelEvidence("s",publicEnabled)} END AS single_scan,
      CASE WHEN p.order_id IS NOT NULL THEN (
        SELECT json_group_array(json_object('stage',CASE
          WHEN box.review_required=1 OR box.recovery_due_at=0 OR ${HELD_FAILED_SHIPMENT} THEN 'attention'
          WHEN box.state IN ('booking','review') THEN 'checking'
          WHEN box.state IS NULL OR box.state='failed' AND box.requested_at=0 THEN 'weigh'
          WHEN box.provider_id>0 AND box.state IN ('labelled','dispatched')
            AND box.shipping_fingerprint=p.shipping_fingerprint AND box.weight_grams=position.value
            THEN 'label'
          ELSE 'attention' END,'number',position.key+1,'scan',json(CASE WHEN box.provider_id>0 THEN ${parcelEvidence("box",publicEnabled)} END)))
        FROM json_each(p.weights) position LEFT JOIN wholesale_royal_mail_shipments box
          ON box.order_id=b.id||'-B'||(position.key+1)
      ) END AS box_stages
    FROM batch b LEFT JOIN eligibility e ON e.order_id=b.id
    LEFT JOIN wholesale_royal_mail_shipments s ON s.order_id=b.id
    LEFT JOIN wholesale_royal_mail_box_plans p ON p.order_id=b.id
    ORDER BY b.sort_day,b.id`).bind(...args, ...clock).all<Candidate>();
}

type Destination = Parameters<typeof shippingFingerprint>[0] & PackingOrder;
type Booking = { enabled: boolean; configured: boolean; hasKey: boolean; account: string | null; publicEnabled: boolean; now: number };
type Piece = Parameters<typeof parcelScanStage>[0] & {destination: [string | null,string | null]; entry?: RoyalMailDeliveryEvidence | null};
type Box = {number: number; stage: "weigh" | "checking" | "attention" | "label"; scan: Piece | null};

function labelAction(row: Candidate, pieces: Piece[], booking: Booking, role: Role): Next {
  const stages = pieces.map(piece => parcelScanStage(piece, booking.account, booking.publicEnabled, booking.now));
  const total = stages.length;
  const received = stages.filter(stage => stage === "received").length;
  const unprinted = pieces.filter((piece, i) => !piece.labelDownloadedAt && stages[i] !== "received").length;
  const competingLink = row.tracking_url && (total > 1 || row.tracking_url !== globalThis.SCWholesalePreparation.royalMailTrackingUrl(pieces[0].trackingNumber));
  const mixedDestinations = new Set(pieces.map(piece => JSON.stringify(piece.destination))).size > 1;
  const priorScan = row.last_dispatch_scan || 0;
  const reopened = received === total && priorScan > 0 && pieces.every(piece => (piece.receivedAt || 0) <= priorScan);
  if (stages.includes("review") || competingLink || mixedDestinations || reopened) {
    return {stage:"attention",action:"shipping",actionLabel:role === "admin" ? "Review tracking" : "View details",
      reason:reopened ? "The order was reopened after dispatch. An admin can review its earlier scans." : pieces.some(piece => piece.ambiguous)
        ? "A Royal Mail reference is linked to more than one booking. Verify which label is on the parcel." : "The parcel’s booking or tracking details need review."};
  }
  // The order-specific review revalidates the physical labels and order revision before dispatch.
  const manual = row.status === "Ready" && received < total && pieces.every(piece =>
    piece.labelDownloadedAt && globalThis.SCWholesalePreparation.royalMailTrackingNumber(piece.trackingNumber))
    ? {manualDispatch:true as const} : {};
  const issues = pieces.map((piece,i) => piece.entry && piece.bookingConnection === booking.account &&
    (!priorScan || priorScan < (piece.entry.booking_start || 0))
    ? dispatchIssue(piece.entry, stages[i] === "received", booking.now)?.kind : null);
  for (const issue of ["returned","exception","delivery_review"] as const) {
    const boxes = issues.flatMap((value, i) => value === issue ? [i+1] : []);
    if (!boxes.length) continue;
    return { stage:"attention", action:"shipping", actionLabel:role === "admin" && issue === "delivery_review" ? "Review dispatch" : "View details",
      reason:globalThis.SCWholesalePreparation.royalMailReviewText(issue, boxes, total), ...(issue === "delivery_review" ? manual : {}) };
  }
  if (unprinted) {
    if (!booking.hasKey) return {stage:"attention",action:role === "admin" ? "settings" : "shipping",
      actionLabel:role === "admin" ? "Review settings" : "View details",reason:"The Click & Drop connection is unavailable."};
    return {stage:"print",action:"shipping",actionLabel:total === 1 ? "Open label" : "Open box labels",
      reason:total === 1 ? "The label is ready to download and print." : `${pieces.filter(piece => piece.labelDownloadedAt).length} of ${total} box labels downloaded.`};
  }
  if (stages.includes("unavailable") || stages.includes("overdue")) return {...manual,stage:"attention",action:"shipping",
    actionLabel:role === "admin" ? "Review tracking" : "View details",
    reason:(received ? `Royal Mail has confirmed ${received} of ${total} boxes. ` : "") +
      (stages.includes("unavailable") ? "Automatic tracking is unavailable. An admin can check the parcel and tracking connection." : "The first Royal Mail scan is overdue. Check the parcel’s tracking.")};
  return {...manual,stage:"tracking",action:"shipping",actionLabel:"View tracking",reason:received === total ?
    "Royal Mail has scanned every parcel. The order status is updating." : received ?
    `Royal Mail has scanned ${received} of ${total} boxes. Dispatch updates after every box is scanned.` :
    "Royal Mail’s first physical scan confirms dispatch automatically."};
}
async function nextAction(
  row: Candidate, order: Destination, role: Role, booking: Booking,
): Promise<Next> {
  const attention = (reason: string, adminAction: Action = "shipping", adminLabel = "Review shipment"): Next => ({
    stage: "attention", action: role === "admin" ? adminAction : "shipping",
    actionLabel: role === "admin" ? adminLabel : "View details", reason,
  });
  if (row.status === "New" || row.status === "Preparing") {
    return {stage:"pack", action:"order", actionLabel:row.status === "New" ? "Start packing" : "Continue packing",
      reason:row.status === "New" ? "Order received. Check the packing list and customer instructions." : "Finish checking the bags in the packing list."};
  }
  if (!row.provider_id && (row.state === "booking" || row.state === "review")) {
    if (row.recovery_due_at === 0) return attention("Royal Mail has not confirmed the booking. Admin needs to check the original reference.");
    return { stage: "checking", action: "shipping", actionLabel: "View request", reason: "Checking the original booking before another label can be requested." };
  }
  if (row.block_code) return attention(holdReasons[row.block_code] ?? "Payment eligibility needs review.", "account", "Review account");
  if (row.box_stages) {
    const boxes: Box[] = JSON.parse(row.box_stages);
    boxes.sort((left,right) => left.number - right.number);
    const stages = boxes.map(box => box.stage);
    const total = stages.length;
    if (total < 2 || row.packing_basis !== packingBasis(order) || await shippingFingerprint(order) !== row.plan_fingerprint) return attention("The order changed. Review its box weights and delivery details.");
    if (row.consignment_stage === "review") return attention("The consignment needs review before dispatch.", "shipping", "Review consignment");
    if (row.consignment_stage === "checking") return {stage:"checking",action:"shipping",actionLabel:"Check consignment",
      reason:"Royal Mail has an unconfirmed postage request for this consignment."};
    if (row.consignment_stage === "pending_label") return attention("Royal Mail booked the consignment. Complete or check its labels in Click & Drop.", "shipping", "Review consignment");
    if (row.consignment_stage === "labelled" && stages.some(stage => stage !== "label")) {
      return attention("The consignment is booked. Check that every box has its label and tracking number.", "shipping", "Review consignment");
    }
    if (stages.includes("attention")) return attention("A box needs review before dispatch.", "shipping", "Review boxes");
    if (stages.includes("checking")) return {stage:"checking",action:"shipping",actionLabel:"Check box booking",reason:"Royal Mail has an unconfirmed postage request for this order."};
    if (stages.includes("weigh")) {
      if (!booking.configured || !booking.enabled) return attention(booking.configured ? "New Royal Mail bookings are paused." : "Royal Mail booking setup is incomplete.", "settings", "Review settings");
      const booked = total - stages.filter(stage => stage === "weigh").length;
      return {stage:"weigh",action:"shipping",actionLabel:"Review boxes",reason:`${booked} of ${total} boxes have a confirmed booking.`};
    }
    const labelled = boxes.flatMap(box => box.scan ? [box.scan] : []);
    if (labelled.length !== total) return attention("A box is missing its booking details.");
    return labelAction(row, labelled, booking, role);
  }
  if (row.state && row.state !== "failed") {
    if (row.review_required || !row.provider_id) return attention("The original shipment needs verification in Click & Drop.");
    if (row.order_version !== row.version && (!row.shipping_fingerprint || await shippingFingerprint(order) !== row.shipping_fingerprint)) {
      return attention("The order changed after booking. Check the label against the current delivery details.");
    }
    if (row.state === "created" && row.has_problem) return attention("Royal Mail booked the order. Review the label problem in Click & Drop.", "shipping", "Review label");
    if (row.state !== "labelled" && row.state !== "dispatched") return attention("Royal Mail has the booking. Complete or check the label in Click & Drop.");
    if (!row.single_scan) return attention("The parcel is missing its booking details.");
    return labelAction(row, [JSON.parse(row.single_scan) as Piece], booking, role);
  }
  if (row.held_failed) {
    if (row.requested_at !== 0) {
      return { stage: "attention", action: "shipping", actionLabel: "Check label request", reason: "The original postage outcome is unconfirmed. Check or link the earlier booking." };
    }
    return attention("The order has evidence of an existing booking. Check its details before linking a label.", "shipping", "Review booking");
  }
  if (row.state === "failed" && row.requested_at) return attention("Royal Mail declined this booking. Review the parcel details before retrying.");
  if (!savedRoyalMailRecipient(order)) return attention("The saved delivery address needs review.", "shipping", "Review address");
  if (!Number.isSafeInteger(order.grams)) return attention("The order needs a parcel weight review before postage can be booked.");
  if (globalThis.SCWholesalePreparation.tooHeavyForOneParcel(order)) {
    return attention("The estimated packed weight exceeds 30 kg. Split the order and weigh each sealed box.", "shipping", "Plan boxes");
  }
  if (!booking.configured || !booking.enabled) return attention(booking.configured ? "New Royal Mail bookings are paused." : "Royal Mail booking setup is incomplete.", "settings", "Review settings");
  return { stage: "weigh", action: "shipping", actionLabel: "Review parcel", reason: row.state === "failed" ? "The last booking failed. Review the parcel before trying again." : "Confirm the sealed parcel weight and destination." };
}

async function bookingContext(env: Env): Promise<Booking> {
  const policy = await readRoyalMailPolicy(env);
  const connections = await loadRoyalMailConnections(env, policy);
  const account = connections.booking.key ? await bookingConnection(connections.booking.key) : null;
  return { account, publicEnabled: !!account && publicTrackingEnabled(env), now: Date.now(), configured: connections.bookingConfigured, enabled: policy.enabled === 1, hasKey: !!connections.booking.key };
}

type VisibleOrder = { id: string; version: number; delivery: string; status: string };
type WorkStep = { version: number; stage: Stage; stageLabel: string; action: Action | "handover"; actionLabel: string; reason: string };
export type WorkSteps = Map<string, WorkStep>;

export function matchAttention(steps: WorkSteps) {
  return {
    sql: "(id,version) IN (SELECT key,value FROM json_each(?))",
    value: JSON.stringify(Object.fromEntries([...steps].map(([id,step]) => [id,step.version]))),
  };
}

async function workSteps(env: Env, role: Role, visible?: VisibleOrder[]): Promise<WorkSteps> {
  const result: WorkSteps = new Map();
  const versions = visible && new Map(visible.filter(o => o.status === "Ready" && isPostalDelivery(o.delivery)).map(o => [o.id,o.version]));
  if (versions && !versions.size) return result;
  const booking = await bookingContext(env), clock = labelEligibilityClock();
  let after = "";
  for (;;) {
    const page = versions
      ? await candidates(env, READY_ORDER_SELECTION, [JSON.stringify([...versions.keys()])], clock, booking.publicEnabled)
      : await candidates(env, READY_DISPATCH_BATCH, [after,readSize], clock, booking.publicEnabled);
    for (const row of page.results) {
      if ((versions && versions.get(row.id) !== row.version) || (row.retired_test && !row.box_stages) || row.consignment_stage === "archived") continue;
      const next = await nextAction(row, JSON.parse(row.destination), role, booking);
      if (versions || next.stage === "checking" || next.stage === "attention") {
        result.set(row.id, {version:row.version,stage:next.stage,stageLabel:labels[next.stage],action:next.action,actionLabel:next.actionLabel,reason:next.reason});
      }
    }
    if (versions || page.results.length < readSize) break;
    const last = page.results[page.results.length-1];
    after = last.sort_day + ":" + last.id;
  }
  return result;
}

// Reads are projected through the same carrier decision as the booking workspace. No carrier request is made.
export function visibleWorkSteps(env: Env, role: Role, orders: VisibleOrder[]) {
  return workSteps(env,role,orders);
}
export async function attentionWorkSteps(env: Env, role: Role): Promise<WorkSteps> {
  const [steps, reports] = await Promise.all([workSteps(env,role),role === "admin" ? handoversForReview(env) : []]);
  for (const {id,version} of reports) {
    if (!steps.has(id)) steps.set(id,{version,stage:"attention",stageLabel:"Handover recorded",action:"handover",actionLabel:"Review handover",reason:"Staff recorded a physical collection for admin review."});
  }
  return steps;
}

export async function dispatchQueue(req: Request, env: Env, role: Role) {
  if (req.method !== "GET") {
    return json({ code: "method_not_allowed", message: "Use GET to read the dispatch queue." }, 405, { Allow: "GET" });
  }
  const { stage, limit, after } = readParams(new URL(req.url));
  const booking = await bookingContext(env);
  const clock = labelEligibilityClock();
  const counts: Record<Stage, number> = { pack: 0, weigh: 0, print: 0, tracking: 0, attention: 0, checking: 0 };
  const orders = [];
  let sliceEnd = "";
  let pageEnd: string | null = null;
  let hasMore = false;
  // Counts apply to the entire live queue, including stages filtered out on this page.
  // Hold only one bounded slice and the requested visible page in memory.
  for (;;) {
    const { results } = await candidates(env, DISPATCH_QUEUE_BATCH, [sliceEnd, readSize], clock, booking.publicEnabled);
    for (const row of results) {
      if (row.retired_test && !row.box_stages || row.consignment_stage === "archived") continue;
      const order: Destination = JSON.parse(row.destination);
      const next = await nextAction(row, order, role, booking);
      counts[next.stage]++;
      if (stage === "work") {
        if (!["pack","weigh","print"].includes(next.stage)) continue;
      } else if (stage !== "all" && next.stage !== stage) continue;
      if (after && (row.sort_day < after.day || row.sort_day === after.day && row.id <= after.id)) continue;
      if (orders.length >= limit) {
        hasMore = true;
        continue;
      }
      orders.push({
        id: row.id, version: row.version, business: order.business, reference: row.reference,
        dispatchDate: row.sort_day === "9999-12-31" ? "" : row.sort_day, ...next, stageLabel: labels[next.stage],
        ...(role === "admin" ? { customerId: order.customerId } : {}),
      });
      pageEnd = `${stage}:${row.sort_day}:${row.id}`;
    }
    if (results.length < readSize) break;
    const last = results[results.length - 1];
    sliceEnd = last.sort_day + ":" + last.id;
  }
  // Cached frontends validate their original filter keys before drawing any rows.
  const compatibleCounts = { ...counts, handover: counts.tracking };
  return json({ orders, counts: compatibleCounts, nextCursor: hasMore ? pageEnd : null });
}
