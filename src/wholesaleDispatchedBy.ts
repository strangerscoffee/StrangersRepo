// Who dispatched a wholesale order (the owner's request, 16 Dec 2026). Orders dispatched from now keep the name in
// `dispatchedBy` (set by updateOrderStatus); for older ones it's read from the Activity line every status change
// already writes ("<name> marked wholesale order WS-… as Dispatched."). Staff and admins only, never customers.
import type { Env } from "./http";

/** The name updateOrderStatus is given when Royal Mail's first scan dispatches an order (src/wholesale/carrierDispatch.ts). */
export const CARRIER_SCAN_ACTOR = "Royal Mail tracking";
export const dispatcherLabel = (actor: string) => actor === CARRIER_SCAN_ACTOR ? "Royal Mail scan" : actor;

type Dispatchable = { id: string; status?: string; preview?: boolean; createdAt?: number; dispatchedBy?: string };

/** Fills in `dispatchedBy` from the Activity log for dispatched orders saved before it was recorded. One read, by date. */
export async function withDispatchedBy<T extends Dispatchable>(env: Env, orders: T[]): Promise<T[]> {
  const missing = orders.filter((o) => o.status === "Dispatched" && o.preview === false && !o.dispatchedBy);
  if (!missing.length) return orders;
  const since = Math.min(...missing.map((o) => Number(o.createdAt) || 0)) - 3_600_000;
  const rows = await env.DB.prepare(`SELECT actor,text FROM audit_log WHERE at>=? AND kind='wholesale_order_status'
    AND text LIKE '% as Dispatched%' ORDER BY at`).bind(since).all<{ actor: string | null; text: string }>().catch(() => null);
  const wanted = new Set(missing.map((o) => o.id)), found = new Map<string, string>();
  for (const row of rows?.results || []) {
    const id = /order (WS-[A-F0-9]{32}) as Dispatched\b/.exec(row.text)?.[1];
    if (id && wanted.has(id) && row.actor) found.set(id, dispatcherLabel(row.actor)); // the latest wins
  }
  return found.size ? orders.map((o) => found.has(o.id) && !o.dispatchedBy ? { ...o, dispatchedBy: found.get(o.id) } : o) : orders;
}
