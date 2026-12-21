// Email orders (stage one, the owner's request of 21 Dec 2026): mail to sales@strangerscoffee.com is forwarded by
// Gmail to an address on a subdomain that Cloudflare Email Routing hands to this Worker (src/emailOrders/receive.ts).
// Mail from anyone who isn't an existing wholesale customer (their order or accounts email, or an address an admin
// approved) is ignored before any AI reads it: only the sender and subject are kept, for 14 days, so an admin can
// approve a new address. Workers AI reads the rest (src/emailOrders/read.ts), within a daily limit kept under the free
// allowance, and the draft waits on the staff orders page's Email orders tab. Nothing is ordered until a person places
// it through "New order for a customer"; who did, and when, is kept with the email.
import { audit } from "../audit";
import { ApiError, type Env, invalid } from "../http";
import { wholesaleCustomer } from "../wholesaleAccounts";
import { catalogue, packsOf } from "../wholesaleCatalogue";
import { catalogueFor } from "../wholesaleWhiteLabel";
import { customerLocations } from "../wholesaleCustomers";
import type { Draft, PastOrder, Product } from "./match";

export const OPEN_STATES = ["reading", "waiting", "attention"] as const;
export type State = typeof OPEN_STATES[number] | "approved" | "dismissed" | "gmail";
export interface Settings { enabled: boolean; trial: boolean; address: string; dailyNeurons: number; trialStartedAt: number | null }
export const DEFAULT_NEURONS = 8000; // of Workers AI's free 10,000 a day
const DEFAULTS: Settings = { enabled: false, trial: true, address: "", dailyNeurons: DEFAULT_NEURONS, trialStartedAt: null };

export async function migrateEmailOrders(env: Env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS email_orders (
      id TEXT PRIMARY KEY, received_at INTEGER NOT NULL, message_id TEXT NOT NULL DEFAULT '',
      from_addr TEXT NOT NULL, from_name TEXT NOT NULL DEFAULT '', subject TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '',
      attachments INTEGER NOT NULL DEFAULT 0, verified INTEGER NOT NULL DEFAULT 0,
      customer_id TEXT, candidates TEXT NOT NULL DEFAULT '[]',
      state TEXT NOT NULL, draft TEXT, problems TEXT NOT NULL DEFAULT '[]', duplicates TEXT NOT NULL DEFAULT '[]',
      ai TEXT, attempts INTEGER NOT NULL DEFAULT 0, trial INTEGER NOT NULL DEFAULT 0,
      order_id TEXT, approved_by TEXT, approved_by_id TEXT, approved_at INTEGER,
      dismissed_by TEXT, dismissed_at INTEGER, dismissed_reason TEXT,
      version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL)`),
    env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS email_orders_message ON email_orders(message_id) WHERE message_id<>''"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS email_orders_state ON email_orders(state, received_at)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS email_orders_customer ON email_orders(customer_id, received_at)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS email_order_ignored (id INTEGER PRIMARY KEY AUTOINCREMENT, received_at INTEGER NOT NULL, from_addr TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '')"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS email_order_ignored_at ON email_order_ignored(received_at)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS email_order_senders (email TEXT PRIMARY KEY, customer_id TEXT NOT NULL, added_by TEXT NOT NULL, added_at INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS email_order_settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL, version INTEGER NOT NULL, updated_at INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS email_order_ai_usage (day TEXT PRIMARY KEY, neurons REAL NOT NULL DEFAULT 0, calls INTEGER NOT NULL DEFAULT 0)"),
  ]);
}

export async function settings(env: Env): Promise<Settings & { version: number }> {
  const row = await env.DB.prepare("SELECT data, version FROM email_order_settings WHERE id = 1").first<{ data: string; version: number }>();
  let saved: Partial<Settings> = {};
  try { saved = row ? JSON.parse(row.data) : {}; } catch {}
  return { ...DEFAULTS, ...saved, version: row?.version || 0 };
}

export async function saveSettings(env: Env, body: Record<string, any>, actor: string) {
  const current = await settings(env);
  if (!Number.isSafeInteger(body.ifVersion) || body.ifVersion !== current.version) throw new ApiError(409, "conflict", "Email order settings changed on another device. They've been reloaded: check them and save again.");
  for (const k of ["enabled", "trial"]) if (typeof body[k] !== "boolean") throw invalid("Choose whether email orders and the trial are on.");
  const address = typeof body.address === "string" ? body.address.trim().toLowerCase() : "";
  if (address && !/^[a-z0-9._+-]{1,64}@[a-z0-9.-]{3,190}$/.test(address)) throw invalid("Check the receiving address, such as orders@in.staffstrangerscoffee.com.");
  const dailyNeurons = Number(body.dailyNeurons);
  if (!Number.isInteger(dailyNeurons) || dailyNeurons < 0 || dailyNeurons > 9500) throw invalid("Set the daily AI limit from 0 to 9,500 (the free allowance is 10,000 a day).");
  const next: Settings = { enabled: body.enabled, trial: body.trial, address, dailyNeurons, trialStartedAt: body.trial ? current.trialStartedAt || Date.now() : null };
  const at = Date.now(), data = JSON.stringify(next);
  const done = current.version === 0
    ? await env.DB.prepare("INSERT INTO email_order_settings(id,data,version,updated_at) SELECT 1,?,1,? WHERE NOT EXISTS (SELECT 1 FROM email_order_settings)").bind(data, at).run()
    : await env.DB.prepare("UPDATE email_order_settings SET data=?, version=version+1, updated_at=? WHERE id=1 AND version=?").bind(data, at, current.version).run();
  if (!done.meta.changes) throw new ApiError(409, "conflict", "Email order settings changed on another device. They've been reloaded: check them and save again.");
  const words = [next.enabled ? "on" : "off", next.trial ? "trial on" : "trial off", `AI limit ${dailyNeurons}`, address ? `receiving at ${address}` : "any receiving address"];
  await audit(env, "email_orders_settings", actor, `${actor} changed email orders: ${words.join(", ")}.`);
  return settings(env);
}

// ---- Who may send orders -------------------------------------------------------------------------------------

export interface Sender { customerIds: string[]; approved: boolean }
/** The businesses an address belongs to: their order email, accounts email, or an address an admin approved. */
export async function customersFor(env: Env, address: string): Promise<Sender> {
  if (!address) return { customerIds: [], approved: false };
  const [own, approved] = await env.DB.batch<{ id: string }>([
    env.DB.prepare(`SELECT id FROM wholesale_preview WHERE kind='customer' AND (lower(trim(json_extract(data,'$.email')))=? OR lower(trim(json_extract(data,'$.accountsEmail')))=?) ORDER BY id LIMIT 10`).bind(address, address),
    env.DB.prepare("SELECT customer_id AS id FROM email_order_senders WHERE email=?").bind(address),
  ]);
  const ids = [...new Set([...approved.results, ...own.results].map(r => r.id))];
  return { customerIds: ids, approved: approved.results.length > 0 };
}

export async function listSenders(env: Env) {
  const rows = await env.DB.prepare(`SELECT s.email, s.customer_id, s.added_by, s.added_at, json_extract(c.data,'$.business') AS business
    FROM email_order_senders s LEFT JOIN wholesale_preview c ON c.kind='customer' AND c.id=s.customer_id ORDER BY s.email`).all<{ email: string; customer_id: string; added_by: string; added_at: number; business: string | null }>();
  return rows.results.map(r => ({ email: r.email, customerId: r.customer_id, business: r.business || "Business no longer listed", addedBy: r.added_by, addedAt: r.added_at }));
}

export async function addSender(env: Env, body: Record<string, any>, actor: string) {
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!/^[^\s@<>]{1,64}@[a-z0-9.-]{3,190}$/.test(email)) throw invalid("Enter the email address to approve.");
  const customer = typeof body.customerId === "string" && /^[a-f0-9-]{36}$/.test(body.customerId) ? await wholesaleCustomer(env, body.customerId) : null;
  if (!customer) throw invalid("Choose the business this address orders for.");
  await env.DB.prepare("INSERT INTO email_order_senders(email,customer_id,added_by,added_at) VALUES (?,?,?,?) ON CONFLICT(email) DO UPDATE SET customer_id=excluded.customer_id, added_by=excluded.added_by, added_at=excluded.added_at")
    .bind(email, customer.id, actor, Date.now()).run();
  await audit(env, "email_orders_sender", actor, `${actor} approved ${email} to send email orders for ${customer.business}.`);
}

export async function removeSender(env: Env, email: string, actor: string) {
  const done = await env.DB.prepare("DELETE FROM email_order_senders WHERE email=?").bind(email.toLowerCase()).run();
  if (!done.meta.changes) throw new ApiError(404, "not_found", "That address isn't on the approved list.");
  await audit(env, "email_orders_sender", actor, `${actor} removed ${email} from the approved email order senders.`);
}

export async function recentIgnored(env: Env) {
  const rows = await env.DB.prepare("SELECT from_addr, subject, received_at, reason FROM email_order_ignored WHERE received_at>? ORDER BY received_at DESC LIMIT 60")
    .bind(Date.now() - 14 * 864e5).all<{ from_addr: string; subject: string; received_at: number; reason: string }>();
  return rows.results.map(r => ({ from: r.from_addr, subject: r.subject, receivedAt: r.received_at, reason: r.reason }));
}

// ---- The daily AI allowance ----------------------------------------------------------------------------------

const utcDay = (at = Date.now()) => new Date(at).toISOString().slice(0, 10);
export async function usageToday(env: Env) {
  const row = await env.DB.prepare("SELECT neurons, calls FROM email_order_ai_usage WHERE day=?").bind(utcDay()).first<{ neurons: number; calls: number }>();
  return { day: utcDay(), neurons: Math.round(row?.neurons || 0), calls: row?.calls || 0 };
}
/** Sets aside `estimate` neurons of today's limit (Workers AI's day starts at 00:00 UTC), or false if it won't fit. */
export async function reserve(env: Env, estimate: number, limit: number) {
  const day = utcDay();
  await env.DB.prepare("INSERT OR IGNORE INTO email_order_ai_usage(day,neurons,calls) VALUES (?,0,0)").bind(day).run();
  const done = await env.DB.prepare("UPDATE email_order_ai_usage SET neurons=neurons+?, calls=calls+1 WHERE day=? AND neurons+?<=?").bind(estimate, day, estimate, limit).run();
  return done.meta.changes ? day : null;
}
export async function settle(env: Env, day: string, estimate: number, actual: number) {
  await env.DB.prepare("UPDATE email_order_ai_usage SET neurons=MAX(0,neurons+?) WHERE day=?").bind(actual - estimate, day).run();
}

// ---- What a customer can order, and what they ordered before ---------------------------------------------------

export async function productsFor(env: Env, customerId: string | null): Promise<Product[]> {
  return catalogueFor((await catalogue(env)).filter(p => p.active), customerId).map((p: any) => ({
    id: p.id, title: p.title, yours: !!p.yours, inStock: !!p.inStock, packs: packsOf(p),
    grinds: p.grindOptions.filter((g: any) => g.enabled).map((g: any) => ({ id: g.id, label: g.label, hint: g.hint || "" })),
  }));
}

export async function pastOrders(env: Env, customerId: string, limit = 8): Promise<PastOrder[]> {
  const rows = await env.DB.prepare(`SELECT id, data FROM wholesale_preview WHERE kind='order' AND json_extract(data,'$.customerId')=?
      AND json_extract(data,'$.preview')=0 AND json_extract(data,'$.deletedAt') IS NULL
    ORDER BY json_extract(data,'$.createdAt') DESC LIMIT ?`).bind(customerId, limit).all<{ id: string; data: string }>();
  return rows.results.map(r => {
    const o = JSON.parse(r.data);
    return { id: r.id, createdAt: o.createdAt, delivery: o.delivery, locationId: o.locationId, status: o.status, source: o.takenFor?.source || "",
      lines: (o.lines || []).map((l: any) => ({ productId: l.productId, pack: l.pack, grind: l.grind, quantity: l.quantity, title: l.title })) };
  });
}

export async function customerContext(env: Env, customerId: string) {
  const customer = await wholesaleCustomer(env, customerId);
  if (!customer) return null;
  return { customer, locations: customerLocations(customer).map(l => ({ id: l.id, name: l.name, address: l.address, postcode: l.postcode })) };
}

// ---- Rows ----------------------------------------------------------------------------------------------------

export interface Row {
  id: string; received_at: number; message_id: string; from_addr: string; from_name: string; subject: string; body: string;
  attachments: number; verified: number; customer_id: string | null; candidates: string; state: State; draft: string | null;
  problems: string; duplicates: string; ai: string | null; attempts: number; trial: number; order_id: string | null;
  approved_by: string | null; approved_by_id: string | null; approved_at: number | null;
  dismissed_by: string | null; dismissed_at: number | null; dismissed_reason: string | null; version: number; updated_at: number;
}
export const readRow = (env: Env, id: string) => env.DB.prepare("SELECT * FROM email_orders WHERE id=?").bind(id).first<Row>();
export const parsed = <T>(text: string | null, fallback: T): T => { try { return text ? JSON.parse(text) : fallback; } catch { return fallback; } };
export const draftOf = (row: Row) => parsed<Draft | null>(row.draft, null);
