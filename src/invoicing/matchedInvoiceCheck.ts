// Invoices raised by hand in QuickBooks and paired with orders (Admin → Invoicing → Match with QuickBooks) on the
// business's Billing tab, with a Check QuickBooks button (the owner's request, 7 Dec 2026). Pairs made before 30 Nov
// never recorded which QuickBooks customer the invoice belonged to, so their balance stayed unconfirmed and staff saw
// "An invoice balance is unconfirmed". Check reads the invoice now and shows its QuickBooks customer; an admin confirms
// that customer is this business, which pins the pairing to it and links the business to that QuickBooks customer for
// future automatic invoices (the owner's decision, 7 Dec 2026). Nothing is changed in QuickBooks: it only reads.
import { audit } from "../audit";
import { ApiError, type Env, invalid } from "../http";
import { connection, ProviderError, resourceReader, type Connection } from "../quickbooks/connection";
import { mapping } from "../quickbooks/mappings";
import { observeMatched } from "../quickbooks/matchedObservations";
import { settings } from "../quickbooks/settings";
import { londonToday } from "../rota/util";

const ORDER_ID = /^WS-[A-F0-9]{32}$/;
const REMOTE_ID = /^\d{1,20}$/;
type Actor = { id: string; name: string };
type Paired = { order_id: string; customer_id: string; realm_id: string; remote_id: string; remote_customer_id: string; doc_number: string; txn_date: string; total_pence: number };

const LIST = `SELECT x.order_id AS orderId,x.doc_number AS number,x.txn_date AS date,x.total_pence AS totalPence,
    x.remote_customer_id<>'' AS confirmed,x.remote_id GLOB 'none:*' AS placeholder,
    COALESCE(json_extract(o.data,'$.locationId'),'primary') AS branch,
    m.status,m.outstanding_pence AS outstandingPence,m.due_date AS dueDate,m.ownership_issue AS issue,m.observed_at AS checkedAt
  FROM wholesale_invoiced_elsewhere x
  LEFT JOIN quickbooks_matched_observations m ON m.environment=x.environment AND m.realm_id=x.realm_id AND m.remote_id=x.remote_id
  LEFT JOIN wholesale_preview o ON o.kind='order' AND o.id=x.order_id
  WHERE x.environment='production' AND x.customer_id=?`;

/** What the Billing tab shows of one paired invoice. */
function view(row: any, today = londonToday()) {
  const issue = row.placeholder ? "placeholder" : row.status == null ? "unread" : row.issue || (row.status === "review" ? "unclear" : "");
  const status = issue ? "unconfirmed" : row.status;
  return {
    orderId: row.orderId, number: row.number, date: row.date, totalPence: row.totalPence, branch: row.branch,
    status, issue, outstandingPence: issue ? null : row.outstandingPence ?? null, dueDate: issue ? null : row.dueDate || null,
    overdue: !issue && ["unpaid", "part-paid"].includes(row.status) && !!row.dueDate && row.dueDate < today,
    checkedAt: row.checkedAt || null, canCheck: !row.placeholder,
  };
}

export async function pairedInvoices(env: Env, customerId: string) {
  const { results } = await env.DB.prepare(LIST + " ORDER BY x.txn_date DESC,x.order_id LIMIT 50").bind(customerId).all();
  return results.map((row) => view(row));
}

async function liveCompany(env: Env) {
  const state = await settings(env);
  if (state.active_environment !== "production") throw new ApiError(409, "quickbooks_live_required", "Switch QuickBooks to Live to check its invoices.");
  const company = await connection(env, "production");
  if (company?.status !== "connected") throw new ApiError(409, "quickbooks_reconnect", "Connect QuickBooks Live to check its invoices.");
  return company;
}

async function paired(env: Env, customerId: string, orderId: string, company: Connection) {
  if (!ORDER_ID.test(orderId)) throw invalid("Choose an invoice from the list.");
  const row = await env.DB.prepare("SELECT * FROM wholesale_invoiced_elsewhere WHERE environment='production' AND order_id=? AND customer_id=?")
    .bind(orderId, customerId).first<Paired>();
  if (!row) throw new ApiError(404, "not_found", "That invoice is no longer paired with this business. Reload the page.");
  if (!REMOTE_ID.test(row.remote_id)) throw new ApiError(409, "quickbooks_no_invoice", "This order was marked as not needing an invoice, so there's no QuickBooks balance to check.");
  if (row.realm_id !== company.realm_id) throw new ApiError(409, "quickbooks_company_changed", "This invoice was paired in a different QuickBooks company from the one connected now.");
  return row;
}

/** Reads the invoice now and records its balance through the same rules as the background refresh. */
async function readAndObserve(req: Request, env: Env, company: Connection, row: Paired) {
  const { read, check } = await resourceReader(req, env, company, "production");
  const startedAt = Date.now();
  let remote: any = null;
  try { remote = (await read("/invoice/" + row.remote_id + "?minorversion=75"))?.Invoice ?? null; }
  catch (error) { if (!(error instanceof ProviderError && error.providerStatus === 404)) throw error; }
  await check();
  await observeMatched(env, company, row.remote_id, remote, startedAt);
  const ref = remote && String(remote.Id) === row.remote_id && REMOTE_ID.test(String(remote.CustomerRef?.value ?? "")) ? String(remote.CustomerRef.value) : "";
  return { remote, ref, name: ref ? String(remote.CustomerRef?.name || "").slice(0, 200) : "" };
}

async function ownerState(env: Env, company: Connection, customerId: string, row: Paired, ref: string) {
  const links = (await mapping(env, "production", company.realm_id)).data.customerLinks;
  const linkedTo = links[customerId] || "";
  const otherId = Object.entries(links).find(([local, remote]) => remote === ref && local !== customerId)?.[0];
  const other = otherId ? await env.DB.prepare("SELECT json_extract(data,'$.business') AS name FROM wholesale_preview WHERE kind='customer' AND id=?").bind(otherId).first<string>("name") : null;
  let problem = "";
  if (!ref) problem = "QuickBooks no longer has this invoice, or it has no customer. Check it in QuickBooks, then take the pairing back in Invoicing if it's wrong.";
  else if (row.remote_customer_id && row.remote_customer_id !== ref) problem = "QuickBooks now shows this invoice under a different customer from the one confirmed. Check it in QuickBooks.";
  else if (linkedTo && linkedTo !== ref) problem = "This business is linked to a different QuickBooks customer. If this invoice is theirs, it was raised under the wrong customer in QuickBooks.";
  else if (otherId) problem = `That QuickBooks customer is already linked to ${other || "another business"}. If this invoice is theirs, take this pairing back in Invoicing.`;
  return { linkedTo, problem, canConfirm: !problem && !row.remote_customer_id };
}

export async function checkPairedInvoice(req: Request, env: Env, customerId: string, orderId: string) {
  const company = await liveCompany(env);
  const row = await paired(env, customerId, orderId, company);
  const { ref, name } = await readAndObserve(req, env, company, row);
  const state = await ownerState(env, company, customerId, row, ref);
  const fresh = await env.DB.prepare(LIST + " AND x.order_id=?").bind(customerId, orderId).first();
  return { invoice: fresh ? view(fresh) : null, quickbooksCustomer: ref ? { id: ref, name } : null, ...state, linkNew: state.canConfirm && !state.linkedTo };
}

export async function confirmPairedOwner(req: Request, env: Env, customerId: string, orderId: string, body: Record<string, unknown>, actor: Actor) {
  const wanted = typeof body.quickbooksCustomer === "string" && REMOTE_ID.test(body.quickbooksCustomer) ? body.quickbooksCustomer : "";
  if (!wanted) throw invalid("Check QuickBooks first, then confirm the customer it shows.");
  const company = await liveCompany(env);
  const row = await paired(env, customerId, orderId, company);
  const { ref, name } = await readAndObserve(req, env, company, row);
  if (ref !== wanted) throw new ApiError(409, "quickbooks_match_changed", "The invoice's QuickBooks customer has changed. Check QuickBooks again.");
  const state = await ownerState(env, company, customerId, row, ref);
  if (!state.canConfirm) throw new ApiError(409, "quickbooks_match_changed", state.problem || "This invoice is already confirmed.");
  const key = "$.customerLinks." + JSON.stringify(customerId);
  const connected = `EXISTS(SELECT 1 FROM quickbooks_connections WHERE environment='production' AND realm_id=? AND generation=? AND version=? AND status='connected')`;
  const statements = [
    env.DB.prepare(`UPDATE wholesale_invoiced_elsewhere SET remote_customer_id=?
      WHERE environment='production' AND order_id=? AND customer_id=? AND remote_id=? AND remote_customer_id='' AND ${connected}
        AND NOT EXISTS(SELECT 1 FROM quickbooks_environment_mappings m, json_each(m.data,'$.customerLinks') j
          WHERE m.environment='production' AND m.realm_id=? AND ((j.key=? AND j.value<>?) OR (j.key<>? AND j.value=?)))`)
      .bind(ref, orderId, customerId, row.remote_id, company.realm_id, company.generation, company.version, company.realm_id, customerId, ref, customerId, ref),
  ];
  if (!state.linkedTo) statements.push(env.DB.prepare(`UPDATE quickbooks_environment_mappings SET data=json_set(data,?,?),version=version+1,updated_at=?
      WHERE environment='production' AND realm_id=? AND json_extract(data,?) IS NULL
        AND NOT EXISTS(SELECT 1 FROM json_each(quickbooks_environment_mappings.data,'$.customerLinks') WHERE value=? AND key<>?)
        AND EXISTS(SELECT 1 FROM wholesale_invoiced_elsewhere WHERE order_id=? AND remote_customer_id=?)`)
    .bind(key, ref, Date.now(), company.realm_id, key, ref, customerId, orderId, ref));
  const [pinned] = await env.DB.batch(statements);
  if (!pinned.meta.changes) throw new ApiError(409, "quickbooks_match_changed", "The pairing or the QuickBooks links changed. Check QuickBooks again.");
  // Read again now that the pairing is pinned, so the balance is used straight away.
  await readAndObserve(req, env, company, { ...row, remote_customer_id: ref });
  const linked = !state.linkedTo && (await mapping(env, "production", company.realm_id)).data.customerLinks[customerId] === ref;
  const business = await env.DB.prepare("SELECT json_extract(data,'$.business') AS name FROM wholesale_preview WHERE kind='customer' AND id=?").bind(customerId).first<string>("name");
  await audit(env, "wholesale_invoiced_elsewhere", actor.name, `Confirmed QuickBooks customer ${name || "#" + ref} is ${business || customerId}`
    + ` for QuickBooks invoice ${row.doc_number} (order ${orderId})` + (linked ? "; linked for future invoices." : ".") + " Nothing was changed in QuickBooks.");
  const fresh = await env.DB.prepare(LIST + " AND x.order_id=?").bind(customerId, orderId).first();
  return { saved: true, linked, invoice: fresh ? view(fresh) : null };
}
