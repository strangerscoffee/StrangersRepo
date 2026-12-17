import { LOCAL_BIKE_DELIVERY } from "../../public/wholesale/shipping.js";
import { bikeOptedRecipient, bikeSender, courierHours } from "../bikeCourier/connection";
import { json, type Env } from "../http";
import { bikeSendLabel, bikeSendTime } from "./bikeCourierHours";

type Kind = "ready" | "dispatched";
type DeliveryState = "pending" | "sending" | "accepted" | "unknown" | "failed" | "cancelled";
type Place = { name?: string; address?: string; postcode?: string };
interface BikeOrder {
  delivery: string; status: string; preview?: boolean; skipped?: unknown; business: string;
  lines: { quantity: number; title: string; packLabel: string }[];
  customerSnapshot?: Place; locationSnapshot?: Place;
  bikeParcel?: { weightGrams: number; boxes: number };
}

function parameter(value: string, limit: number) {
  const cleaned = value.replace(/\s+/g, " ").trim();
  return cleaned.length > limit ? cleaned.slice(0, limit - 1) + "…" : cleaned;
}

const heldUntil = (at: number) => "Held until the courier's hours; eligible to send " + bikeSendLabel(at) + ".";
const noRecipient = "No opted-in courier was configured. No WhatsApp was sent; arrange collection directly.";
const pausedBeforeSend = "Pickup postponed for a closure before sending.";
const pausedPickup = "The pickup was postponed after a WhatsApp attempt. Check the courier conversation and arrange the new pickup directly.";
const changedParcel = "Parcel details changed after a WhatsApp attempt. Check the courier conversation and confirm the correct details directly.";

/** In the order write's transaction, withdraw unsent work and retain the evidence of earlier attempts. */
export function pauseBikePickup(env: Env, id: string, version: number, until: string, at: number) {
  return env.DB.prepare(`UPDATE bike_courier_notifications SET
    state=CASE WHEN state='pending' THEN CASE WHEN attempts>0 THEN 'failed' ELSE 'cancelled' END ELSE state END,
    detail=CASE WHEN attempts>0 OR state IN ('sending','accepted','unknown','failed') THEN ? ELSE ? END,
    updated_at=CASE WHEN state='sending' THEN updated_at ELSE ? END
    WHERE order_id=? AND kind='ready' AND changes()=1
      AND EXISTS (SELECT 1 FROM wholesale_preview WHERE kind='order' AND id=? AND version=?
        AND updated_at=? AND json_extract(data,'$.bikeCourierPausedUntil')=?)`)
    .bind(pausedPickup, pausedBeforeSend, at, id, id, version, at, until);
}

/** Insert immediately after the order write in its D1 batch. Only Ready tells the courier anything
 * (the owner's decision, 2 Dec 2026): he knows when he's collected the parcel,
 * so marking it Dispatched sends him nothing. */
export async function bikeCourierEvent(env: Env, id: string, version: number, previous: string, order: BikeOrder) {
  const { bikeParcel: parcel } = order;
  if (order.delivery !== LOCAL_BIKE_DELIVERY || previous === order.status || order.preview !== false ||
      order.skipped || !parcel || order.status !== "Ready") return null;
  const recipient = await bikeOptedRecipient(env);
  const place = order.locationSnapshot || order.customerSnapshot || {};
  // Reserve space for the postcode and street even when a site has a long name or address.
  const name = place.name && place.name !== order.business ? parameter(place.name, 45) : "";
  const postcode = parameter(place.postcode || "", 24);
  const street = parameter(place.address || "", 250 - name.length - postcode.length - 4);
  const address = [name, street, postcode].filter(Boolean).join(", ");
  const contents = order.lines.map(line => `${line.quantity} × ${line.title} (${line.packLabel})`).join(", ");
  const params = [id, parameter(order.business, 100), address, parameter(contents, 260),
    `${parcel.weightGrams / 1000} kg`, String(parcel.boxes)];
  const now = Date.now();
  // Outside the courier's hours (as set in Admin) the message waits until they next start (bikeCourierHours.ts).
  const sendAt = bikeSendTime(now, await courierHours(env));
  const detail = sendAt > now ? heldUntil(sendAt) : "";
  return env.DB.prepare(`WITH chosen(number) AS (
    SELECT coalesce((SELECT courier_number FROM bike_courier_connection WHERE id=1 AND opted_in=1 AND courier_number=?),'')
  )
    INSERT INTO bike_courier_notifications(order_id,kind,recipient,parameters,state,next_at,created_at,updated_at,detail)
    SELECT ?,?,number,?,CASE WHEN number='' THEN 'cancelled' ELSE 'pending' END,?,?,?,
      CASE WHEN number='' THEN ? ELSE ? END
    FROM chosen WHERE EXISTS (SELECT 1 FROM wholesale_preview WHERE kind='order' AND id=? AND version=?
      AND json_extract(data,'$.deletedAt') IS NULL AND changes()=1)
    ON CONFLICT(order_id,kind) DO UPDATE SET
      recipient=CASE WHEN state IN ('pending','cancelled') THEN excluded.recipient ELSE recipient END,
      parameters=CASE WHEN state IN ('pending','cancelled') THEN excluded.parameters ELSE parameters END,
      state=CASE WHEN state IN ('pending','cancelled') THEN excluded.state ELSE state END,
      detail=CASE WHEN detail=? THEN detail WHEN state IN ('pending','cancelled') THEN excluded.detail ELSE ? END,
      next_at=CASE WHEN state IN ('pending','cancelled') THEN excluded.next_at ELSE next_at END,
      updated_at=CASE WHEN state='sending' THEN updated_at ELSE excluded.updated_at END
    WHERE bike_courier_notifications.state IN ('pending','cancelled')
      OR bike_courier_notifications.parameters<>excluded.parameters`)
    .bind(recipient || "", id, "ready", JSON.stringify(params), sendAt, now, now, noRecipient, detail, id, version, pausedPickup, changedParcel);
}

interface Job {
  order_id: string; kind: Kind; recipient: string; parameters: string; attempts: number;
}
const currentOrder = `EXISTS (SELECT 1 FROM wholesale_preview o WHERE o.kind='order'
  AND o.id=bike_courier_notifications.order_id AND json_extract(o.data,'$.preview')=0
  AND json_extract(o.data,'$.delivery')='Local bike delivery' AND json_extract(o.data,'$.skipped') IS NULL
  AND json_extract(o.data,'$.deletedAt') IS NULL AND json_extract(o.data,'$.bikeCourierPausedUntil') IS NULL
  AND json_extract(o.data,'$.status') =
    CASE bike_courier_notifications.kind WHEN 'ready' THEN 'Ready' ELSE 'Dispatched' END)`;
const noEarlierSend = `(kind='ready' OR NOT EXISTS (SELECT 1 FROM bike_courier_notifications earlier
  WHERE earlier.order_id=bike_courier_notifications.order_id AND earlier.kind='ready' AND earlier.state='sending'))`;

interface Outcome {
  state: DeliveryState; detail: string; id?: string; delay?: number;
}
const uncertain: Outcome = {state:"unknown",detail:"WhatsApp acceptance could not be confirmed. Check the courier conversation."};

async function send(job: Job, sender: NonNullable<Awaited<ReturnType<typeof bikeSender>>>, fetcher: typeof fetch, template?: string): Promise<Outcome> {
  let response: Response;
  try {
    const url = new URL(`https://graph.facebook.com/${sender.graphVersion}/${sender.phoneId}/messages`);
    url.searchParams.set("appsecret_proof", sender.appSecretProof);
    response = await fetcher(url, {
      method:"POST", redirect:"manual", signal:AbortSignal.timeout(10000),
      headers:{"content-type":"application/json", authorization:"Bearer " + sender.token},
      body:JSON.stringify({messaging_product:"whatsapp", to:sender.courierNumber.replace(/^\+/, ""), type:"template",
        template:{name:template ?? (job.kind === "ready" ? sender.readyTemplate : sender.dispatchTemplate),
          language:{code:sender.language}, components:[{type:"body",parameters:(JSON.parse(job.parameters) as string[])
            .map(text => ({type:"text",text}))}]}}),
    });
  } catch { return uncertain; }
  if (response.ok) {
    const body = await response.json<{messages?: {id?: string}[]}>().catch(() => null);
    const id = body?.messages?.[0]?.id;
    return typeof id === "string" && id ? {state:"accepted",detail:"Accepted by WhatsApp.",id} : uncertain;
  }
  if (response.status < 400 || response.status === 408 || response.status >= 500) return uncertain;
  const body = await response.json<{error?: {code?: number}}>().catch(() => null);
  const code = body?.error?.code;
  if (response.status === 401 || code === 190) {
    return {state:"pending",detail:"Meta rejected the sender credentials. Reconnect WhatsApp.",delay:30 * 60_000};
  }
  if (response.status === 429 || [4, 613, 80007, 130429, 131056].includes(Number(code))) {
    if (job.attempts >= 8) return {state:"failed",detail:"WhatsApp repeatedly rate-limited this message."};
    const retry = response.headers.get("retry-after");
    const requested = retry && /^\d+$/.test(retry) ? Number(retry) * 1000 : retry ? Date.parse(retry) - Date.now() : 0;
    return {state:"pending",detail:"WhatsApp rate limit. Retry scheduled.",delay:Math.max(60_000 * 2 ** (job.attempts - 1), Number.isFinite(requested) ? requested : 0)};
  }
  return {state:"failed",detail:`WhatsApp rejected the message (HTTP ${response.status}${Number.isInteger(code) ? ", code " + code : ""}).`};
}

/** A terminated worker may already have sent its claimed message. Such claims need review, never an automatic replay. */
export async function drainBikeCourier(env: Env, orderId?: string, fetcher: typeof fetch = fetch) {
  const now = Date.now(), week = await courierHours(env);
  await env.DB.prepare(`UPDATE bike_courier_notifications SET state='unknown',claim=NULL,detail=CASE WHEN detail IN (?,?) THEN detail ELSE ? END,updated_at=?
    WHERE state='sending' AND updated_at<?`).bind(changedParcel, pausedPickup, uncertain.detail, now, now - 300_000).run();
  // Dispatched messages are no longer sent; any still waiting from before are cancelled, never sent.
  await env.DB.prepare(`UPDATE bike_courier_notifications SET state='cancelled',detail=?,updated_at=?
    WHERE kind='dispatched' AND state='pending'`).bind("Dispatch messages are no longer sent to the courier.", now).run();
  const scoped = orderId ? " AND order_id=?" : "";
  const args = orderId ? [orderId] : [];
  const jobs = await env.DB.prepare(`SELECT order_id,kind FROM bike_courier_notifications
    WHERE state='pending' AND next_at<=?${scoped} AND ${noEarlierSend} ORDER BY next_at,created_at,kind DESC LIMIT 8`)
    .bind(now,...args).all<Pick<Job,"order_id"|"kind">>();
  for (const {order_id,kind} of jobs.results) {
    const sender = await bikeSender(env).catch(() => null);
    const recipient = sender?.courierNumber ?? await bikeOptedRecipient(env);
    const claim = crypto.randomUUID();
    const at = Date.now();
    const matches = `state='pending' AND order_id=? AND kind=? AND next_at<=?`;
    await env.DB.prepare(`UPDATE bike_courier_notifications SET state='cancelled',updated_at=?,detail=?
      WHERE ${matches} AND (recipient!=? OR NOT ${currentOrder})`)
      .bind(at, "Order or courier settings changed before sending.", order_id, kind, at, recipient || "").run();
    if (!sender) {
      if (recipient) await env.DB.prepare(`UPDATE bike_courier_notifications SET detail=?,updated_at=?,next_at=?
        WHERE ${matches} AND recipient=?`)
        .bind("Waiting for the WhatsApp connection and approved templates.",at,bikeSendTime(at + 300_000, week),order_id,kind,at,recipient).run();
      continue;
    }
    const job = await env.DB.prepare(`UPDATE bike_courier_notifications SET state='sending',claim=?,attempts=attempts+1,updated_at=?
      WHERE ${matches} AND recipient=? AND ${currentOrder} AND ${noEarlierSend}
        AND EXISTS (SELECT 1 FROM bike_courier_connection WHERE id=1 AND opted_in=1
          AND templates_verified=1 AND courier_number=bike_courier_notifications.recipient)
      RETURNING order_id,kind,recipient,parameters,attempts`)
      .bind(claim,at,order_id,kind,at,sender.courierNumber).first<Job>();
    if (!job) continue;
    // If the hold beat the provider call, release this claim. An earlier attempt still needs review.
    const stillCurrent = await env.DB.prepare(`SELECT 1 FROM bike_courier_notifications
      WHERE order_id=? AND kind=? AND claim=? AND state='sending' AND detail IS NOT ? AND ${currentOrder}`)
      .bind(order_id,kind,claim,pausedPickup).first();
    if (!stillCurrent) {
      await env.DB.prepare(`UPDATE bike_courier_notifications SET
        state=CASE WHEN detail=? AND attempts>1 THEN 'failed' ELSE 'cancelled' END,claim=NULL,attempts=attempts-1,
        detail=CASE WHEN detail=? THEN CASE WHEN attempts>1 THEN detail ELSE ? END ELSE ? END,updated_at=?
        WHERE order_id=? AND kind=? AND state='sending' AND claim=?`)
        .bind(pausedPickup,pausedPickup,pausedBeforeSend,"Order changed before sending.",Date.now(),order_id,kind,claim).run();
      continue;
    }
    // An overdue pickup or a slow batch can cross closing time after it was queued.
    const beforeSend = Date.now(), sendAt = bikeSendTime(beforeSend, week);
    if (sendAt > beforeSend) {
      await env.DB.prepare(`UPDATE bike_courier_notifications SET state=CASE WHEN detail IN (?,?) THEN 'failed' ELSE 'pending' END,
        claim=NULL,attempts=attempts-1,detail=CASE WHEN detail IN (?,?) THEN detail ELSE ? END,updated_at=?,next_at=?
        WHERE order_id=? AND kind=? AND state='sending' AND claim=?`)
        .bind(changedParcel,pausedPickup,changedParcel,pausedPickup,heldUntil(sendAt),beforeSend,sendAt,order_id,kind,claim).run();
      continue;
    }
    const result = await send(job,sender,fetcher);
    const finished = Date.now();
    await env.DB.prepare(`UPDATE bike_courier_notifications SET state=CASE WHEN detail IN (?,?) AND ?='pending' THEN 'failed' ELSE ? END,claim=NULL,detail=CASE WHEN detail IN (?,?) THEN detail ELSE ? END,updated_at=?,next_at=?,provider_id=?
      WHERE order_id=? AND kind=? AND state='sending' AND claim=?`)
      .bind(changedParcel,pausedPickup,result.state,result.state,changedParcel,pausedPickup,result.detail,finished,result.delay ? bikeSendTime(finished + result.delay, week) : finished,result.id || null,order_id,kind,claim).run();
  }
  // Cancellations for orders switched to Royal Mail after the courier was told (withdrawBikePickup).
  await drainCancellations(env, week, fetcher);
}

/** Switching a bike order to Royal Mail (the owner's request, 10 Dec 2026), in the same batch as the order write
 *  (guarded by the saved version): a Ready message not yet sent is simply cancelled; one that was sent, or might have
 *  been, gets a cancellation message queued for the same courier, sent within his hours by drainBikeCourier. */
export function withdrawBikePickup(env: Env, id: string, version: number, at: number, business: string) {
  const saved = `EXISTS (SELECT 1 FROM wholesale_preview WHERE kind='order' AND id=? AND version=? AND updated_at=?)`;
  return [
    env.DB.prepare(`INSERT INTO bike_courier_cancellations(order_id,recipient,parameters,state,next_at,created_at,updated_at,detail)
      SELECT order_id,recipient,?,'pending',?,?,?,'' FROM bike_courier_notifications
      WHERE order_id=? AND kind='ready' AND recipient<>'' AND state IN ('sending','accepted','unknown') AND ${saved}`)
      .bind(JSON.stringify([id, parameter(business, 100)]), at, at, at, id, id, version, at),
    env.DB.prepare(`UPDATE bike_courier_notifications SET
      detail=CASE WHEN state IN ('sending','accepted','unknown') THEN ? ELSE ? END,
      state='cancelled',claim=NULL,updated_at=? WHERE order_id=? AND kind='ready' AND state<>'cancelled' AND ${saved}`)
      .bind("Switched to Royal Mail after the courier was told; a cancellation message was queued.", "Switched to Royal Mail before sending.", at, id, id, version, at),
  ];
}
/** Switching back to the bike courier before a cancellation went: don't send it. */
export function keepBikePickup(env: Env, id: string, version: number, at: number) {
  return env.DB.prepare(`UPDATE bike_courier_cancellations SET state='cancelled',detail=?,updated_at=? WHERE order_id=? AND state='pending'
    AND EXISTS (SELECT 1 FROM wholesale_preview WHERE kind='order' AND id=? AND version=? AND updated_at=?)`)
    .bind("Switched back to the bike courier before the cancellation was sent.", at, id, id, version, at);
}

const waitingForCancel = "Waiting for the cancellation template to be approved and verified in Admin → Settings → Bike courier.";
async function drainCancellations(env: Env, week: Awaited<ReturnType<typeof courierHours>>, fetcher: typeof fetch) {
  const now = Date.now();
  const { results } = await env.DB.prepare("SELECT id FROM bike_courier_cancellations WHERE state='pending' AND next_at<=? ORDER BY next_at LIMIT 10")
    .bind(now).all<{ id: number }>();
  if (!results.length) return;
  const sender = await bikeSender(env).catch(() => null);
  for (const { id } of results) {
    const at = Date.now(), sendAt = bikeSendTime(at, week);
    if (sendAt > at) {
      await env.DB.prepare("UPDATE bike_courier_cancellations SET next_at=?,detail=?,updated_at=? WHERE id=? AND state='pending'").bind(sendAt, heldUntil(sendAt), at, id).run();
      continue;
    }
    if (!sender?.cancelReady) {
      await env.DB.prepare("UPDATE bike_courier_cancellations SET next_at=?,detail=?,updated_at=? WHERE id=? AND state='pending'")
        .bind(bikeSendTime(at + 30 * 60_000, week), waitingForCancel, at, id).run();
      continue;
    }
    const claim = crypto.randomUUID();
    const job = await env.DB.prepare(`UPDATE bike_courier_cancellations SET state='sending',claim=?,attempts=attempts+1,updated_at=?
      WHERE id=? AND state='pending' RETURNING order_id,'ready' AS kind,recipient,parameters,attempts`).bind(claim, at, id).first<Job>();
    if (!job) continue;
    if (job.recipient !== sender.courierNumber) {
      await env.DB.prepare("UPDATE bike_courier_cancellations SET state='failed',claim=NULL,detail=?,updated_at=? WHERE id=? AND claim=?")
        .bind("The courier number changed after he was told about this order. Tell the previous courier yourself.", Date.now(), id, claim).run();
      continue;
    }
    const result = await send(job, sender, fetcher, sender.cancelTemplate);
    const finished = Date.now();
    await env.DB.prepare(`UPDATE bike_courier_cancellations SET state=?,claim=NULL,detail=?,updated_at=?,next_at=?,provider_id=? WHERE id=? AND claim=?`)
      .bind(result.state, result.detail, finished, result.delay ? bikeSendTime(finished + result.delay, week) : finished, result.id || null, id, claim).run();
  }
}

export type BikeCourierNotice = "accepted" | "waiting" | "review" | "not-sent" | "withdrawn";
export async function bikeCourierOrderNotice(env: Env, order: {id: string; delivery: string; status: string}): Promise<BikeCourierNotice | undefined> {
  if (order.delivery !== LOCAL_BIKE_DELIVERY || order.status === "Dispatched") return;
  // The Staff Orders projection carries only the outcome; no phone, message parameters or provider IDs.
  const row = await env.DB.prepare(`SELECT state,detail IN (?,?) AS changed FROM bike_courier_notifications
    WHERE order_id=? AND kind='ready'`).bind(changedParcel, pausedPickup, order.id).first<{state: DeliveryState; changed: number}>();
  // A previous message can still prompt a pickup even after staff cancel or
  // reopen the order. Warn without automatically sending an update or retry.
  if (order.status !== "Ready") {
    return row?.changed || ["accepted", "sending", "unknown"].includes(row?.state || "") ? "withdrawn" : undefined;
  }
  if (row?.changed || row?.state === "unknown") return "review";
  if (row?.state === "accepted") return "accepted";
  if (row?.state === "pending" || row?.state === "sending") return "waiting";
  return "not-sent";
}

export async function listBikeCourierNotifications(env: Env) {
  const { results } = await env.DB.prepare(`SELECT order_id AS orderId,kind,state AS status,attempts,
    created_at AS createdAt,updated_at AS updatedAt,detail FROM bike_courier_notifications
    ORDER BY updated_at DESC,kind LIMIT 30`).all();
  return json({notifications:results});
}
