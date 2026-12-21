// /api/staff-orders/email-orders/*: the staff orders page's Email orders tab (staff with wholesale orders access and
// admins) and its settings (admins only). Approving a draft is placing it through the existing "New order for a
// customer" (POST /api/staff-orders/orders with emailOrderId): markApproved links them afterwards.
import { staffWritePermission } from "../access";
import type { StaffSession, User } from "../auth";
import { audit } from "../audit";
import { ApiError, type Env, invalid, json, readJson } from "../http";
import { object } from "../wholesaleStore";
import { compareBags, type Draft } from "./match";
import { readAgain, readWaiting } from "./read";
import { addSender, customerContext, customersFor, draftOf, listSenders, parsed, productsFor, readRow, recentIgnored, removeSender, saveSettings, settings, usageToday, type Row } from "./store";

const ID = /^[a-f0-9-]{36}$/;
const day = (at: number) => new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "Europe/London" }).format(at);

/** During the trial: whether what staff entered by hand (an order for this business placed within a day before or
 *  3 days after the email) has the same bags as the draft. */
async function trialChecks(env: Env, rows: Row[]) {
  const result = new Map<string, { orderId: string; same: boolean; differences: string[]; createdAt: number } | null>();
  const wanted = rows.filter(r => r.customer_id && r.draft && r.state !== "gmail");
  if (!wanted.length) return result;
  const ids = [...new Set(wanted.map(r => r.customer_id!))];
  const from = Math.min(...wanted.map(r => r.received_at)) - 864e5, until = Math.max(...wanted.map(r => r.received_at)) + 3 * 864e5;
  const orders = await env.DB.prepare(`SELECT id, data FROM wholesale_preview WHERE kind='order' AND json_extract(data,'$.customerId') IN (SELECT value FROM json_each(?))
      AND json_extract(data,'$.preview')=0 AND json_extract(data,'$.deletedAt') IS NULL AND json_extract(data,'$.createdAt') BETWEEN ? AND ?`)
    .bind(JSON.stringify(ids), from, until).all<{ id: string; data: string }>();
  const placed = orders.results.map(o => ({ id: o.id, ...JSON.parse(o.data) }));
  const titles = new Map<string, string>((await productsFor(env, null)).map(p => [p.id, p.title]));
  for (const o of placed) for (const l of o.lines || []) if (!titles.has(l.productId)) titles.set(l.productId, l.title);
  for (const row of wanted) {
    const draft = draftOf(row)!;
    for (const l of draft.lines) if (!titles.has(l.productId)) titles.set(l.productId, l.productId);
    const theirs = placed.filter(o => o.customerId === row.customer_id && o.id !== row.order_id && o.createdAt >= row.received_at - 864e5 && o.createdAt <= row.received_at + 3 * 864e5 && o.status !== "Cancelled");
    const compared = theirs.map(o => ({ o, c: compareBags(draft.lines, o.lines || [], id => titles.get(id) || id) }))
      .sort((a, b) => Number(b.c.same) - Number(a.c.same) || a.c.differences.length - b.c.differences.length || Math.abs(a.o.createdAt - row.received_at) - Math.abs(b.o.createdAt - row.received_at));
    const best = compared[0];
    result.set(row.id, best ? { orderId: best.o.id, same: best.c.same, differences: best.c.differences.slice(0, 6), createdAt: best.o.createdAt } : null);
  }
  return result;
}

function view(row: Row, trial: Map<string, any>, full: boolean) {
  const draft = draftOf(row);
  return {
    id: row.id, version: row.version, receivedAt: row.received_at, from: row.from_addr, fromName: row.from_name, subject: row.subject,
    state: row.state, customerId: row.customer_id, candidates: parsed(row.candidates, []), verified: !!row.verified, attachments: row.attachments,
    bags: draft?.lines.reduce((n, l) => n + l.quantity, 0) || 0, summary: draft?.summary || "",
    problems: parsed<string[]>(row.problems, []), duplicates: parsed(row.duplicates, []), trial: !!row.trial,
    ...(trial.has(row.id) ? { entered: trial.get(row.id) } : {}),
    orderId: row.order_id, approvedBy: row.approved_by, approvedAt: row.approved_at,
    dismissedBy: row.dismissed_by, dismissedAt: row.dismissed_at, dismissedReason: row.dismissed_reason,
    ...(full ? { body: row.body, draft } : {}),
  };
}

export async function handleEmailOrders(req: Request, env: Env, route: string, user: User, session: StaffSession | undefined, diaryBase: string): Promise<Response> {
  const config = await settings(env);
  if (route === "email-orders" && req.method === "GET") {
    const done = new URL(req.url).searchParams.get("show") === "done";
    const rows = await env.DB.prepare(done
      ? "SELECT * FROM email_orders WHERE state IN ('approved','dismissed') ORDER BY COALESCE(approved_at,dismissed_at,received_at) DESC LIMIT 100"
      : `SELECT * FROM email_orders WHERE state IN ('reading','waiting','attention')${user.role === "admin" ? " OR (state='gmail' AND received_at>?)" : ""} ORDER BY received_at DESC LIMIT 100`)
      .bind(...(done || user.role !== "admin" ? [] : [Date.now() - 14 * 864e5])).all<Row>();
    const trial = await trialChecks(env, rows.results);
    return json({ emails: rows.results.map(r => r.state === "gmail" ? { id: r.id, state: r.state, receivedAt: r.received_at, subject: r.subject, body: r.body.slice(0, 3000) } : view(r, trial, false)),
      trial: config.trial, enabled: config.enabled, admin: user.role === "admin" });
  }
  if (route === "email-orders/settings") {
    if (user.role !== "admin") throw new ApiError(403, "permission_denied", "Only admins can change email order settings.");
    if (req.method === "GET") return json({ settings: config, usage: await usageToday(env), senders: await listSenders(env), ignored: await recentIgnored(env) });
    if (req.method === "PUT") {
      const permission = await staffWritePermission(req, env, user, "admin", session);
      await permission.check(env);
      const saved = await saveSettings(env, object(await readJson(req, 4096)), user.name);
      return json({ settings: saved, usage: await usageToday(env), senders: await listSenders(env), ignored: await recentIgnored(env) });
    }
  }
  if (route === "email-orders/senders" || route.startsWith("email-orders/senders/")) {
    if (user.role !== "admin") throw new ApiError(403, "permission_denied", "Only admins can approve email addresses.");
    const permission = await staffWritePermission(req, env, user, "admin", session);
    await permission.check(env);
    if (route === "email-orders/senders" && req.method === "POST") await addSender(env, object(await readJson(req, 2048)), user.name);
    else if (req.method === "DELETE") await removeSender(env, decodeURIComponent(route.slice("email-orders/senders/".length)), user.name);
    else throw new ApiError(405, "method_not_allowed", "Use POST to approve an address or DELETE to remove one.");
    return json({ senders: await listSenders(env), ignored: await recentIgnored(env) });
  }
  const one = /^email-orders\/([a-f0-9-]{36})(?:\/(dismiss|read-again|reopen))?$/.exec(route);
  if (!one) throw new ApiError(404, "not_found", "Not available on the Email orders tab.");
  const row = await readRow(env, one[1]);
  if (!row || (row.state === "gmail" && user.role !== "admin")) throw new ApiError(404, "not_found", "That email isn't on the list any more.");
  if (!one[2] && req.method === "GET") {
    const trial = await trialChecks(env, [row]);
    const products = row.draft || row.customer_id ? await productsFor(env, row.customer_id) : [];
    const draft = draftOf(row);
    const context = draft && row.customer_id ? await customerContext(env, row.customer_id) : null;
    const located = draft ? { ...draft, locationName: context?.locations.find(l => l.id === draft.locationId)?.name || "" } : null;
    const titles = Object.fromEntries(products.filter(p => draft?.lines.some(l => l.productId === p.id)).map(p => [p.id, { title: p.title, grinds: p.grinds, packs: p.packs, inStock: p.inStock }]));
    return json({ email: { ...view(row, trial, true), draft: located }, products: titles });
  }
  if (req.method !== "POST") throw new ApiError(405, "method_not_allowed", "Use POST.");
  const body = object(await readJson(req, 4096));
  if (body.ifVersion !== row.version) throw new ApiError(409, "conflict", "This email order changed on another device. It's been reloaded.");
  const permission = await staffWritePermission(req, env, user, "staff-orders", session);
  await permission.check(env);
  const at = Date.now();
  if (one[2] === "dismiss") {
    const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 300) : "";
    if (!reason) throw invalid("Say why: entered by hand, not an order, a duplicate, or something else.");
    const done = await env.DB.prepare("UPDATE email_orders SET state='dismissed', dismissed_by=?, dismissed_at=?, dismissed_reason=?, version=version+1, updated_at=? WHERE id=? AND version=? AND state IN ('reading','waiting','attention')")
      .bind(user.name, at, reason, at, row.id, row.version).run();
    if (!done.meta.changes) throw new ApiError(409, "conflict", "This email order changed on another device. It's been reloaded.");
    await audit(env, "email_order_dismissed", user.name, `${user.name} closed the email order from ${row.from_addr} (${day(row.received_at)}) without placing it: ${reason}`);
  } else if (one[2] === "reopen") {
    const done = await env.DB.prepare("UPDATE email_orders SET state=CASE WHEN draft IS NULL OR problems<>'[]' THEN 'attention' ELSE 'waiting' END, dismissed_by=NULL, dismissed_at=NULL, dismissed_reason=NULL, version=version+1, updated_at=? WHERE id=? AND version=? AND state='dismissed'")
      .bind(at, row.id, row.version).run();
    if (!done.meta.changes) throw new ApiError(409, "conflict", "This email order changed on another device. It's been reloaded.");
    await audit(env, "email_order_reopened", user.name, `${user.name} reopened the email order from ${row.from_addr} (${day(row.received_at)}).`);
  } else {
    // Read again, optionally for a business staff chose (an address shared by several businesses).
    let customerId: string | null = null;
    if (body.customerId !== undefined) {
      if (typeof body.customerId !== "string" || !ID.test(body.customerId)) throw invalid("Choose a business.");
      const allowed = (await customersFor(env, row.from_addr)).customerIds;
      const listed = parsed<{ id: string }[]>(row.candidates, []).map(c => c.id);
      if (!allowed.includes(body.customerId) && !listed.includes(body.customerId)) throw invalid("Choose one of the businesses this address orders for, or ask an admin to approve the address for another.");
      customerId = body.customerId;
    }
    if (!await readAgain(env, row, customerId, diaryBase)) throw new ApiError(409, "conflict", "This email order changed on another device. It's been reloaded.");
  }
  const updated = await readRow(env, row.id);
  return json({ email: view(updated!, await trialChecks(env, [updated!]), true) });
}

/** After "New order for a customer" places an order from a draft: records who approved it, once. Refused (before the
 *  order is placed) while the trial is on. */
export async function checkApproval(env: Env, emailOrderId: unknown) {
  if (emailOrderId === undefined) return null;
  if (typeof emailOrderId !== "string" || !ID.test(emailOrderId)) throw invalid("That email order isn't recognised.");
  const config = await settings(env);
  if (config.trial) throw new ApiError(409, "email_orders_trial", "Email orders are on trial: keep entering email orders by hand. An admin can end the trial in the Email orders settings.");
  const row = await readRow(env, emailOrderId);
  if (!row || row.state === "gmail") throw new ApiError(404, "not_found", "That email order isn't on the list any more.");
  return row;
}
export async function markApproved(env: Env, row: Row, order: { id: string; customerId: string | null; business?: string }, user: User) {
  const at = Date.now();
  const done = await env.DB.prepare(`UPDATE email_orders SET state='approved', order_id=?, approved_by=?, approved_by_id=?, approved_at=?, customer_id=COALESCE(customer_id,?), version=version+1, updated_at=?
      WHERE id=? AND (state IN ('waiting','attention','reading') OR (state='approved' AND order_id=?))`).bind(order.id, user.name, user.id, at, order.customerId, at, row.id, order.id).run();
  if (done.meta.changes && row.state !== "approved") await audit(env, "email_order_approved", user.name, `${user.name} placed ${order.id} for ${order.business || "a customer"} from the email order sent by ${row.from_addr} (${day(row.received_at)}).`);
}

export { readWaiting };
export type { Draft };
