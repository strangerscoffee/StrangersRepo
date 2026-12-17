// Customer tabs: a running tally of a customer's orders, cleared (settled) once it reaches 6 kg of coffee, or earlier.
// An order goes on its customer's open tab by hand (staff with wholesale orders access, or Admin), or automatically
// when the customer is set to "Put orders on a tab" in Admin. Orders on a tab are still packed and dispatched as
// normal: the tab only adds them up. Clearing records who cleared it, when, and the orders, kg, bags (and £, shown to
// admins only), then the customer starts a fresh tab. Stored in the order JSON (`tab`, `tabClearedId`) and as
// rows in migration 22's `wholesale_tabs`. Cancelled and removed orders don't count.
import { ApiError, type Env, invalid } from "./http";
import type { StaffWritePermission } from "./access";
import { object, version, get, decode, type Row, type Versioned } from "./wholesaleStore";
import { MINIMUM_ORDER_GRAMS } from "../public/wholesale/limits.js";
import { audit } from "./audit";
import { paymentTermsFor, type Customer } from "./wholesaleAccounts";

/** The usual point to clear a tab: the wholesale minimum, 6 kg. */
export const TAB_GRAMS = MINIMUM_ORDER_GRAMS;
type AnyOrder = Record<string, any> & Versioned;
export interface TabClear { customerId: string; business: string; clearedAt: number; clearedBy: string; orderIds: string[]; grams: number; packs: number; pence: number; early: boolean;
  /** A part clear: the orders left on the open tab at the time (still active then). */
  keptIds?: string[] }

const OPEN_TAB = "kind='order' AND json_extract(data,'$.preview')=0 AND json_extract(data,'$.deletedAt') IS NULL AND json_extract(data,'$.tab') IS NOT NULL AND json_extract(data,'$.tabClearedId') IS NULL";
const counts = (o: AnyOrder) => o.status !== "Cancelled";

const PACK_GRAMS: Record<string, number> = { quarter: 250, half: 500, kilo: 1000 };
const PACK_SIZE: Record<string, string> = { quarter: "250 g", half: "500 g", kilo: "1 kg" };
/** One order's bags, without prices: coffee, bag size, grind, decaf and how many. */
const orderLines = (o: AnyOrder) => (Array.isArray(o.lines) ? o.lines : []).filter((l: any) => l && Number(l.quantity) > 0).map((l: any) => ({
  title: String(l.title || l.productId || "Coffee"), size: PACK_SIZE[l.pack] || String(l.packLabel || l.pack || ""), grind: String(l.grindLabel || "Beans"), decaf: !!l.decaf,
  bags: Number(l.quantity), grams: (PACK_GRAMS[l.pack] || 0) * Number(l.quantity),
}));
/** What's on a tab, itemised: the counted orders' bags added up by coffee, size, grind and decaf. */
export function tabItems(orders: AnyOrder[]) {
  const by = new Map<string, ReturnType<typeof orderLines>[number]>();
  for (const o of orders.filter(counts)) for (const l of orderLines(o)) {
    const key = [l.title, l.size, l.grind, l.decaf].join("|"), had = by.get(key);
    if (had) { had.bags += l.bags; had.grams += l.grams; } else by.set(key, { ...l });
  }
  return [...by.values()].sort((a, b) => a.title.localeCompare(b.title) || b.grams / Math.max(1, b.bags) - a.grams / Math.max(1, a.bags) || a.grind.localeCompare(b.grind));
}
const orderLocation = (order: AnyOrder) => typeof order.locationSnapshot?.name === "string" ? order.locationSnapshot.name : "";
const tabLocations = (orders: AnyOrder[]) => [...new Set(orders.map(orderLocation).filter(Boolean))];

function tabOrder(o: AnyOrder, admin: boolean) {
  return { id: o.id, version: o.version, date: o.date, createdAt: o.createdAt, status: o.status, reference: o.reference || "", packs: o.packs, grams: o.grams, ...(admin ? { pence: o.pence, location: orderLocation(o), dispatchedAt: o.dispatchedAt || null } : {}), addedAt: o.tab?.at, addedBy: o.tab?.auto ? "Automatically" : o.tab?.by || "", counts: counts(o), lines: orderLines(o) };
}
function summarise(orders: AnyOrder[], admin: boolean) {
  const counted = orders.filter(counts);
  const grams = counted.reduce((t, o) => t + (o.grams || 0), 0), packs = counted.reduce((t, o) => t + (o.packs || 0), 0), pence = counted.reduce((t, o) => t + (o.pence || 0), 0);
  return { grams, packs, ...(admin ? { pence, locations: tabLocations(orders) } : {}), ready: grams >= TAB_GRAMS, toGo: Math.max(0, TAB_GRAMS - grams), items: tabItems(orders), orders: orders.sort((a, b) => a.createdAt - b.createdAt).map((o) => tabOrder(o, admin)) };
}

/** Every customer's open tab (oldest order first), biggest first, plus recently cleared tabs. */
export async function listTabs(env: Env, { admin = false } = {}) {
  const rows = await env.DB.prepare(`SELECT id,data,version,updated_at FROM wholesale_preview WHERE ${OPEN_TAB} LIMIT 2000`).all<Row>();
  const by = new Map<string, AnyOrder[]>();
  for (const row of rows.results) { const o = decode<Record<string, any>>(row) as AnyOrder; if (!o.customerId) continue; (by.get(o.customerId) || by.set(o.customerId, []).get(o.customerId)!).push(o); }
  const customers = await env.DB.prepare("SELECT id,data FROM wholesale_preview WHERE kind='customer'").all<{ id: string; data: string }>();
  const names = new Map<string, { business: string; autoTab: boolean; terms?: string; recipient?: string }>();
  for (const c of customers.results) {
    try {
      const d = JSON.parse(c.data) as Customer;
      names.set(c.id, { business: d.business, autoTab: !!d.autoTab,
        ...(admin ? { terms: paymentTermsFor(d).label, recipient: d.accountsEmail || d.email || "" } : {}) });
    } catch {}
  }
  const billing = (id: string) => admin ? { terms: names.get(id)?.terms, recipient: names.get(id)?.recipient } : {};
  const open = [...by.entries()].map(([customerId, orders]) => ({ customerId, business: names.get(customerId)?.business || orders[0].business, autoTab: !!names.get(customerId)?.autoTab, ...billing(customerId), ...summarise(orders, admin) }))
    .sort((a, b) => Number(b.ready) - Number(a.ready) || b.grams - a.grams || a.business.localeCompare(b.business));
  const autoOnly = [...names.entries()].filter(([id, c]) => c.autoTab && !by.has(id)).map(([customerId, c]) => ({ customerId, business: c.business, autoTab: true, ...billing(customerId), ...summarise([], admin) }));
  const cleared = await env.DB.prepare(admin ? `SELECT t.id,t.data,i.seq AS invoiceId,i.invoice_number AS invoiceNumber
    FROM wholesale_tabs t LEFT JOIN wholesale_invoices i ON i.order_id='TAB-'||t.id AND i.customer_id=t.customer_id
    ORDER BY t.cleared_at DESC LIMIT 50` : "SELECT id,data FROM wholesale_tabs ORDER BY cleared_at DESC LIMIT 50")
    .all<{ id: string; data: string; invoiceId?: number | null; invoiceNumber?: string | null }>();
  // A cleared tab keeps its orders (each marked with the clear's id), so what was on it can still be itemised.
  const clearedOrders = new Map<string, AnyOrder[]>();
  if (cleared.results.length) {
    const ids = cleared.results.map((r) => r.id);
    const rows2 = await env.DB.prepare(`SELECT id,data,version,updated_at FROM wholesale_preview WHERE kind='order' AND json_extract(data,'$.tabClearedId') IN (${ids.map(() => "?").join(",")})`).bind(...ids).all<Row>();
    for (const row of rows2.results) { const o = decode<Record<string, any>>(row) as AnyOrder; (clearedOrders.get(o.tabClearedId) || clearedOrders.set(o.tabClearedId, []).get(o.tabClearedId)!).push(o); }
  }
  // Orders kept on the tab by a part clear: where they are now (still on the open tab, or cleared since).
  const keptIds = [...new Set(cleared.results.flatMap((r) => { try { return (JSON.parse(r.data) as TabClear).keptIds || []; } catch { return []; } }))];
  const keptOrders = new Map<string, AnyOrder>();
  for (let i = 0; i < keptIds.length; i += 90) {
    const part = keptIds.slice(i, i + 90);
    const found = await env.DB.prepare(`SELECT id,data,version,updated_at FROM wholesale_preview WHERE kind='order' AND id IN (${part.map(() => "?").join(",")})`).bind(...part).all<Row>();
    for (const row of found.results) keptOrders.set(row.id, decode<Record<string, any>>(row) as AnyOrder);
  }
  const clearedLine = (o: AnyOrder) => ({ id: o.id, createdAt: o.createdAt, date: o.date, reference: o.reference || "", status: o.status, packs: o.packs, grams: o.grams, counts: counts(o), lines: orderLines(o) });
  // Each open tab says when it was last cleared, so what's left on it after a part clear is clear.
  const lastClear = new Map<string, { id: string; clearedAt: number; clearedBy: string; grams: number; orders: number; partial: boolean }>();
  for (const r of cleared.results) { try { const c = JSON.parse(r.data) as TabClear; if (!lastClear.has(c.customerId)) lastClear.set(c.customerId, { id: r.id, clearedAt: c.clearedAt, clearedBy: c.clearedBy, grams: c.grams, orders: c.orderIds.length, partial: !!c.keptIds?.length }); } catch {} }
  for (const t of open) (t as Record<string, unknown>).lastCleared = lastClear.get(t.customerId) ?? null;
  return {
    threshold: TAB_GRAMS, open: [...open, ...autoOnly.sort((a, b) => a.business.localeCompare(b.business))],
    cleared: cleared.results.map((row) => {
      const { pence, ...rest } = JSON.parse(row.data) as TabClear;
      const orders = (clearedOrders.get(row.id) || []).filter((o) => rest.orderIds.includes(o.id) && !o.deletedAt).sort((a, b) => a.createdAt - b.createdAt);
      const kept = (rest.keptIds || []).map((id) => keptOrders.get(id)).filter((o): o is AnyOrder => !!o && !o.deletedAt).sort((a, b) => a.createdAt - b.createdAt);
      return { id: row.id, ...rest, ...(admin ? { pence, locations: tabLocations(orders), invoiceId:row.invoiceId, invoiceNumber:row.invoiceNumber } : {}), items: tabItems(orders), orders: orders.map(clearedLine),
        // What a part clear left active, and where each of those orders is now.
        kept: kept.map((o) => ({ ...clearedLine(o), now: o.tabClearedId ? "cleared" : o.tab ? "on-tab" : "off-tab", clearedId: o.tabClearedId || null })) };
    }),
  };
}

/** Puts an order on (or takes it off) its customer's open tab. Version-checked; a cleared tab's orders stay put. */
export async function setOnTab(env: Env, id: string, value: unknown, actor: string, permission: StaffWritePermission): Promise<AnyOrder> {
  const body = object(value);
  if (typeof body.onTab !== "boolean") throw invalid("Choose whether the order is on the tab.");
  const order = await get<Record<string, any>>(env, "order", id);
  if (!order || order.deletedAt != null || order.preview !== false) throw new ApiError(404, "not_found", "Order not found.");
  if (!order.customerId) throw invalid("Only orders linked to a customer can go on a tab.");
  if (order.tabClearedId) throw new ApiError(409, "tab_cleared", "This order's tab has already been cleared.");
  if (!!order.tab === body.onTab) {
    await permission.check(env);
    return order;
  }
  const conflict = () => new ApiError(409, "conflict", "This record changed on another device. Reload it before saving.");
  if (version(body.ifVersion) !== order.version) throw conflict();
  const at = Date.now();
  const update = body.onTab ? "json_set(data,'$.tab',json(?))" : "json_remove(data,'$.tab')";
  const args = body.onTab ? [JSON.stringify({ at, by: actor })] : [];
  const saved = await env.DB.prepare(`UPDATE wholesale_preview SET data=${update},version=version+1,updated_at=?
    WHERE kind='order' AND id=? AND version=?${permission.sql}
    RETURNING id,data,version,updated_at`)
    .bind(...args, at, id, order.version, ...permission.args).first<Row>();
  if (!saved) {
    await permission.check(env);
    throw conflict();
  }
  await audit(env, "wholesale_tab", actor, `${actor} ${body.onTab ? "put" : "took"} wholesale order ${id} ${body.onTab ? "on" : "off"} ${order.business || "the customer"}'s tab.`);
  return decode<Record<string, any>>(saved);
}

/** Clears a customer's open tab, or part of it. `seen` is every order on the tab as the person saw it and `orderIds` the
 *  ones they chose to clear; the rest stay on the open tab. If the tab has changed since (an order added, taken off or
 *  cleared elsewhere) nothing is cleared, so nothing is cleared or left behind unseen. Without `seen` (older pages)
 *  `orderIds` must be the whole tab. Each order is version-checked in one batch; the clear is recorded. */
export async function clearTab(env: Env, customerId: string, value: unknown, actor: string, permission: StaffWritePermission, { admin = false } = {}) {
  const body = object(value);
  const ids = (v: unknown) => Array.isArray(v) && v.length > 0 && v.length <= 500 && v.every((x) => typeof x === "string");
  if (!ids(body.orderIds)) throw invalid("Send the orders on the tab.");
  if (body.seen !== undefined && !ids(body.seen)) throw invalid("Send the orders on the tab as you saw them.");
  const rows = await env.DB.prepare(`SELECT id,data,version,updated_at FROM wholesale_preview WHERE ${OPEN_TAB} AND json_extract(data,'$.customerId')=?`).bind(customerId).all<Row>();
  const onTab = rows.results.map((row) => decode<Record<string, any>>(row) as AnyOrder);
  const seen = new Set((body.seen ?? body.orderIds) as string[]), chosen = new Set(body.orderIds as string[]);
  if (!onTab.length) throw new ApiError(404, "not_found", "This customer has nothing on their tab.");
  const changed = () => new ApiError(409, "conflict", "The tab changed on another device. Reload it before clearing.");
  if (onTab.length !== seen.size || onTab.some((o) => !seen.has(o.id)) || [...chosen].some((id) => !seen.has(id))) throw changed();
  if (body.seenVersions !== undefined) {
    const reviewed = object(body.seenVersions);
    if (onTab.some(o => reviewed[o.id] !== o.version)) throw changed();
  }
  const orders = onTab.filter((o) => chosen.has(o.id)), kept = onTab.filter((o) => !chosen.has(o.id));
  const counted = orders.filter(counts);
  const customer = await get<Record<string, any>>(env, "customer", customerId);
  const tabId = crypto.randomUUID(), at = Date.now();
  const record: TabClear = { customerId, business: customer?.business || orders[0].business || "Customer", clearedAt: at, clearedBy: actor, orderIds: orders.map((o) => o.id), grams: counted.reduce((t, o) => t + (o.grams || 0), 0), packs: counted.reduce((t, o) => t + (o.packs || 0), 0), pence: counted.reduce((t, o) => t + (o.pence || 0), 0), early: false, ...(kept.length ? { keptIds: kept.map((o) => o.id) } : {}) };
  record.early = record.grams < TAB_GRAMS;
  const tab = `${OPEN_TAB} AND json_extract(data,'$.customerId')=?`;
  const reviewed = Object.fromEntries(onTab.map(o => [o.id, o.version]));
  // Claim only the full reviewed snapshot, including orders that stay on the tab. The record and selected order updates
  // share one transaction, so a stale snapshot cannot partially clear orders or restore an older copy over a newer edit.
  const [claim] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO wholesale_tabs (id,customer_id,cleared_at,data)
      SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM wholesale_preview WHERE ${tab})=?
      AND (SELECT COUNT(*) FROM wholesale_preview JOIN json_each(?) r ON r.key=wholesale_preview.id AND r.value=wholesale_preview.version WHERE ${tab})=?${permission.sql}`)
      .bind(tabId, customerId, at, JSON.stringify(record), customerId, onTab.length, JSON.stringify(reviewed), customerId, onTab.length, ...permission.args),
    env.DB.prepare(`UPDATE wholesale_preview SET data=json_set(data,'$.tabClearedId',?),version=version+1,updated_at=?
      WHERE ${tab} AND id IN (SELECT value FROM json_each(?)) AND EXISTS(SELECT 1 FROM wholesale_tabs WHERE id=?)`)
      .bind(tabId, at, customerId, JSON.stringify(record.orderIds), tabId),
  ]);
  if (!claim.meta.changes) {
    await permission.check(env);
    throw changed();
  }
  await audit(env, "wholesale_tab_cleared", actor, `${actor} cleared ${kept.length ? "part of " : ""}${record.business}'s tab: ${orders.length} ${orders.length === 1 ? "order" : "orders"}, ${(record.grams / 1000).toFixed(2)} kg${record.early ? " (before 6 kg)" : ""}${kept.length ? `; ${kept.length} ${kept.length === 1 ? "order stays" : "orders stay"} on the tab` : ""}.`);
  const { pence, ...visible } = record;
  return { id: tabId, ...visible, ...(admin ? { pence } : {}) };
}

/** A new customer order goes on the tab straight away when the customer is set to use one. */
export const autoTabFor = (customer: { autoTab?: boolean } | null | undefined) => customer?.autoTab ? { tab: { at: Date.now(), by: "Automatically", auto: true } } : {};
