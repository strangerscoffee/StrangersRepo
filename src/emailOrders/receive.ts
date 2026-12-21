// The Worker's email handler: Cloudflare Email Routing sends mail for the receiving address (forwarded by Gmail from
// sales@strangerscoffee.com) here. See src/emailOrders/store.ts for the whole workflow and README-deploy.md for setup.
import PostalMime from "postal-mime";
import { audit } from "../audit";
import { type Env } from "../http";
import { addressOf, htmlText, senderVerified } from "./match";
import { customersFor, settings } from "./store";
import { readEmail } from "./read";
import { wholesaleCustomer } from "../wholesaleAccounts";

const MAX_RAW = 4 * 1024 * 1024, MAX_BODY = 30000;
const GMAIL_CONFIRMATION = "forwarding-noreply@google.com";

export interface IncomingEmail { from: string; to: string; raw: ReadableStream<Uint8Array> | ArrayBuffer | string; rawSize: number }

async function ignore(env: Env, from: string, subject: string, reason: string) {
  await env.DB.prepare("INSERT INTO email_order_ignored(received_at,from_addr,subject,reason) VALUES (?,?,?,?)").bind(Date.now(), from.slice(0, 200), subject.slice(0, 200), reason).run();
}

/** Never rejects the message: Gmail would keep retrying and email the sales inbox about it. */
export async function receiveEmail(message: IncomingEmail, env: Env, ctx: ExecutionContext | undefined, diaryBase: string) {
  const config = await settings(env);
  const to = message.to.toLowerCase();
  if (config.address && to !== config.address) { await ignore(env, "(not shown)", "", `Sent to ${to.slice(0, 80)}, not the receiving address`); return; }
  if (message.rawSize > MAX_RAW) { await ignore(env, message.from.toLowerCase(), "", "Too large to read (over 4 MB)"); return; }
  const email = await PostalMime.parse(message.raw as any);
  const from = addressOf(email.from?.address || "") || addressOf(message.from);
  const subject = (email.subject || "").replace(/\s+/g, " ").trim().slice(0, 300);
  const text = (email.text?.trim() ? email.text : email.html ? htmlText(email.html) : "").slice(0, MAX_BODY);
  const messageId = (email.messageId || "").slice(0, 300);
  const at = Date.now(), id = crypto.randomUUID();
  const insert = (state: string, customerId: string | null, candidates: { id: string; business: string }[], verified: boolean) =>
    env.DB.prepare(`INSERT INTO email_orders(id,received_at,message_id,from_addr,from_name,subject,body,attachments,verified,customer_id,candidates,state,trial,version,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?) ON CONFLICT DO NOTHING`)
      .bind(id, at, messageId, from, (email.from?.name || "").slice(0, 120), subject, text, (email.attachments || []).length, verified ? 1 : 0,
        customerId, JSON.stringify(candidates), state, config.trial ? 1 : 0, at).run();

  // Gmail's "confirm forwarding" message, sent when the receiving address is added in Gmail: kept for admins (its
  // code and link), never read by AI.
  if (from === GMAIL_CONFIRMATION) {
    await insert("gmail", null, [], true);
    await audit(env, "email_orders_gmail", null, "Gmail sent its forwarding confirmation to the email orders address. Admins can see the code on the Email orders tab.");
    return;
  }
  if (!config.enabled) { await ignore(env, from, subject, "Email orders are switched off"); return; }
  if (!from) { await ignore(env, "(no sender)", subject, "No sender address"); return; }
  const sender = await customersFor(env, from);
  if (!sender.customerIds.length) { await ignore(env, from, subject, "Not an existing customer's address"); return; }
  const candidates = (await Promise.all(sender.customerIds.map(id => wholesaleCustomer(env, id))))
    .filter((c): c is NonNullable<typeof c> => !!c).map(c => ({ id: c.id, business: c.business }));
  const customerId = candidates.length === 1 ? candidates[0].id : null;
  const done = await insert("reading", customerId, candidates, senderVerified((email.headers || []).map(h => ({ key: String(h.key || ""), value: String(h.value || "") })), from));
  if (!done.meta.changes) return; // the same message again (Gmail retried, or it was forwarded twice)
  const work = readEmail(env, id, diaryBase).catch(error => console.error("Email order reading", String(error)));
  if (ctx) ctx.waitUntil(work); else await work;
}
