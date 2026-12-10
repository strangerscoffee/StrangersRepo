// Replies from the bike courier (the owner's request, 9 Dec 2026). The company number is connected to the WhatsApp
// Cloud API, so it can't be read in the WhatsApp app: Meta sends incoming messages to this webhook instead. Each reply
// from the opted-in courier number is stored once (keyed by WhatsApp's message ID, as Meta retries), matched to the
// order it answers, shown on the staff orders page and Admin → Bike courier, and announced in the orders Slack channel
// and to the Order alerts email addresses. Messages from any other number are not stored.
//
// GET is Meta's one-off check that the address is ours (hub.verify_token, worked out from the app secret).
// POST bodies are signed by Meta with the app secret (X-Hub-Signature-256) and checked before anything is read.
import { LOCAL_BIKE_DELIVERY } from "../../public/wholesale/shipping.js";
import { audit } from "../audit";
import { ApiError, readBytes, type Env } from "../http";
import { bikeReplyNumber, markWebhookVerified, webhookVerifyToken, WEBHOOK_PATH } from "./connection";

export { WEBHOOK_PATH };
export interface CourierReply {
  messageId: string; orderId: string | null; matched: "" | "reply" | "only"; business: string | null; text: string; sentAt: number;
}
type Notify = (reply: CourierReply) => Promise<void>;

const MESSAGE_ID = /^[A-Za-z0-9._=:+/-]{1,200}$/;
// How long after a Ready message a reply without a quoted message can still be matched to that order.
const MATCH_WINDOW = 24 * 3600_000;

function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function signed(secret: string, body: Uint8Array, header: string | null) {
  const hex = /^sha256=([0-9a-f]{64})$/i.exec(header || "")?.[1];
  if (!hex) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signature = Uint8Array.from(hex.match(/../g)!, byte => parseInt(byte, 16));
  return crypto.subtle.verify("HMAC", key, signature, body);
}

/** Plain words for any kind of WhatsApp message; never media links or contact cards. */
export function replyText(message: any): string {
  const kinds: Record<string, string> = {
    image: "Sent a photo", video: "Sent a video", audio: "Sent a voice message", document: "Sent a document",
    sticker: "Sent a sticker", location: "Sent a location", contacts: "Sent a contact",
  };
  let text = "";
  if (message.type === "text") text = message.text?.body;
  else if (message.type === "button") text = message.button?.text;
  else if (message.type === "interactive") text = message.interactive?.button_reply?.title ?? message.interactive?.list_reply?.title;
  else if (message.type === "reaction") text = message.reaction?.emoji ? "Reacted " + message.reaction.emoji : "Removed a reaction";
  else text = kinds[message.type] || "Sent a message";
  if (["image", "video", "document"].includes(message.type) && typeof message[message.type]?.caption === "string") {
    text += ": " + message[message.type].caption;
  }
  const cleaned = String(text ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").replace(/\n{3,}/g, "\n\n").trim();
  return (cleaned || "Sent a message").slice(0, 1000);
}

/** The order a reply is about: the Ready message it quotes, else the only bike order told about in the last day that's
 *  still waiting for collection. Two or more waiting and nothing quoted: left unmatched rather than guessed. */
async function matchOrder(env: Env, message: any, courier: string, sentAt: number) {
  const quoted = typeof message.context?.id === "string" && MESSAGE_ID.test(message.context.id) ? message.context.id : "";
  if (quoted) {
    const row = await env.DB.prepare("SELECT order_id FROM bike_courier_notifications WHERE provider_id=? LIMIT 1").bind(quoted).first<{ order_id: string }>();
    if (row) return { orderId: row.order_id, matched: "reply" as const };
  }
  const { results } = await env.DB.prepare(`SELECT n.order_id FROM bike_courier_notifications n
    JOIN wholesale_preview o ON o.kind='order' AND o.id=n.order_id
    WHERE n.kind='ready' AND n.state='accepted' AND n.recipient=? AND n.updated_at BETWEEN ? AND ?
      AND json_extract(o.data,'$.status')='Ready' AND json_extract(o.data,'$.delivery')=? LIMIT 2`)
    .bind(courier, sentAt - MATCH_WINDOW, sentAt + 300_000, LOCAL_BIKE_DELIVERY).all<{ order_id: string }>();
  return results.length === 1 ? { orderId: results[0].order_id, matched: "only" as const } : { orderId: null, matched: "" as const };
}

export async function handleWhatsAppWebhook(req: Request, env: Env, ctx: ExecutionContext | undefined, ready: () => Promise<void>, notify: Notify): Promise<Response> {
  if (env.ADMIN_HOST && new URL(req.url).hostname.toLowerCase() !== env.ADMIN_HOST.toLowerCase()) throw new ApiError(404, "not_found", "Not found.");
  const secret = env.WHATSAPP_APP_SECRET, phone = env.WHATSAPP_PHONE_NUMBER_ID;
  if (!secret || !phone) throw new ApiError(503, "webhook_off", "WhatsApp replies are not configured.");
  if (req.method === "GET") {
    const query = new URL(req.url).searchParams, challenge = query.get("hub.challenge") || "", expected = await webhookVerifyToken(env);
    if (query.get("hub.mode") !== "subscribe" || !expected || !same(query.get("hub.verify_token") || "", expected) || !/^[A-Za-z0-9_-]{1,128}$/.test(challenge)) {
      return new Response("Forbidden", { status: 403, headers: { "cache-control": "no-store" } });
    }
    await ready();
    await markWebhookVerified(env);
    return new Response(challenge, { headers: { "content-type": "text/plain", "cache-control": "no-store" } });
  }
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  const raw = await readBytes(req, 262144, "Webhook payload is too large.");
  if (!await signed(secret, raw, req.headers.get("x-hub-signature-256"))) throw new ApiError(401, "webhook_invalid", "Invalid webhook signature.");
  let payload: any;
  try { payload = JSON.parse(new TextDecoder().decode(raw)); } catch { throw new ApiError(400, "webhook_invalid", "Invalid webhook payload."); }
  if (payload?.object !== "whatsapp_business_account" || !Array.isArray(payload.entry)) return new Response(null, { status: 200 });
  await ready();
  const courier = await bikeReplyNumber(env);
  const fresh: CourierReply[] = [];
  // Messages Meta delivered that weren't stored, counted by reason (no content), so Admin → Activity shows why.
  const ignored: string[] = [];
  for (const entry of payload.entry.slice(0, 20)) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes.slice(0, 20) : []) {
      const value = change?.value;
      if (change?.field !== "messages" || !Array.isArray(value?.messages)) continue;
      if (value?.metadata?.phone_number_id !== phone) { ignored.push(`${value.messages.length} sent to another WhatsApp number`); continue; }
      for (const message of value.messages.slice(0, 50)) {
        if (!courier) { ignored.push("a message, but no opted-in courier number is set"); continue; }
        if (typeof message?.from !== "string" || message.from !== courier.replace(/^\+/, "")) {
          const from = typeof message?.from === "string" && /^\d{6,}$/.test(message.from) ? "a number ending " + message.from.slice(-3) : "a sender WhatsApp didn't give a number for";
          ignored.push(`a message from ${from}, not the courier's number (ending ${courier.slice(-3)})`);
          continue;
        }
        if (typeof message.id !== "string" || !MESSAGE_ID.test(message.id)) continue;
        const stamp = Number(message.timestamp) * 1000, now = Date.now();
        const sentAt = Number.isFinite(stamp) && stamp > 0 && stamp <= now + 300_000 ? stamp : now;
        const { orderId, matched } = await matchOrder(env, message, courier, sentAt);
        const text = replyText(message);
        const saved = await env.DB.prepare(`INSERT INTO bike_courier_replies(message_id,order_id,matched,text,sent_at,received_at)
          VALUES(?,?,?,?,?,?) ON CONFLICT(message_id) DO NOTHING RETURNING message_id`)
          .bind(message.id, orderId, matched, text, sentAt, now).first();
        if (!saved) continue;
        const business = orderId ? (await env.DB.prepare("SELECT json_extract(data,'$.business') AS business FROM wholesale_preview WHERE kind='order' AND id=?")
          .bind(orderId).first<{ business: string | null }>())?.business ?? null : null;
        fresh.push({ messageId: message.id, orderId, matched, business, text, sentAt });
      }
    }
  }
  if (ignored.length) {
    await audit(env, "bike_courier_reply_ignored", null, `WhatsApp passed on ${ignored.slice(0, 5).join("; ")}. Not stored.`).catch(() => {});
  }
  if (fresh.length) {
    const run = (async () => {
      for (const reply of fresh) {
        try { await notify(reply); }
        catch (error) {
          await audit(env, "bike_courier_reply_failed", null, `Couldn't announce a bike courier reply${reply.orderId ? " about " + reply.orderId : ""}: ${String((error as Error)?.message || error).slice(0, 160)}`).catch(() => {});
        }
      }
    })();
    if (ctx) ctx.waitUntil(run); else await run;
  }
  // Meta retries anything but a 200, so a reply already stored is answered the same way.
  return new Response(null, { status: 200 });
}

/** The latest replies about each of these orders (bike orders only are asked about), for the staff orders list. */
export async function bikeCourierRepliesFor(env: Env, orderIds: string[]) {
  const replies = new Map<string, { text: string; sentAt: number; matched: string }[]>();
  if (!orderIds.length) return replies;
  const { results } = await env.DB.prepare(`SELECT order_id,text,sent_at AS sentAt,matched FROM bike_courier_replies
    WHERE order_id IN (SELECT value FROM json_each(?)) ORDER BY sent_at DESC`).bind(JSON.stringify(orderIds.slice(0, 100)))
    .all<{ order_id: string; text: string; sentAt: number; matched: string }>();
  for (const { order_id, ...reply } of results) {
    const list = replies.get(order_id) ?? [];
    if (list.length < 5) list.push(reply);
    replies.set(order_id, list);
  }
  return replies;
}

/** The latest replies about one order, for the staff orders page. */
export async function bikeCourierReplies(env: Env, orderId: string) {
  const { results } = await env.DB.prepare(`SELECT text,sent_at AS sentAt,matched FROM bike_courier_replies
    WHERE order_id=? ORDER BY sent_at DESC LIMIT 5`).bind(orderId).all<{ text: string; sentAt: number; matched: string }>();
  return results;
}
