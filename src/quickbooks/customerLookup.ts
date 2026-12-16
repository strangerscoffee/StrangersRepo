// Finding a wholesale business in QuickBooks when it's added or edited in Admin (the owner's request, 16 Dec 2026), so
// its first automatic invoice goes on the QuickBooks customer it already has instead of a near-miss duplicate.
// Admins only, QuickBooks Live only. Reading QuickBooks changes nothing there; linking only saves the link here.
import { audit } from "../audit";
import { ApiError, type Env, invalid } from "../http";
import { get } from "../wholesaleStore";
import { connection, ProviderError, resourceReader } from "./connection";
import { mapping } from "./mappings";
import { settings } from "./settings";

const REMOTE_ID = /^\d{1,32}$/;
const quote = (value: string) => "'" + value.replace(/\\/g, "\\\\").replace(/'/g, "\\'") + "'";

async function liveCompany(env: Env) {
  const state = await settings(env);
  if (state.active_environment !== "production") throw new ApiError(409, "quickbooks_live_required", "Switch QuickBooks to Live to look up its customers.");
  const company = await connection(env, "production");
  if (company?.status !== "connected") throw new ApiError(409, "quickbooks_reconnect", "Connect QuickBooks Live to look up its customers.");
  return company;
}

const businessName = (env: Env, id: string) => env.DB.prepare("SELECT json_extract(data,'$.business') AS name FROM wholesale_preview WHERE kind='customer' AND id=?").bind(id).first<string>("name");

function view(row: any, linked: Map<string, string>, names: Map<string, string>, self: string) {
  const address = row.BillAddr || {};
  const other = linked.get(String(row.Id));
  return {
    id: String(row.Id), name: String(row.DisplayName || "").slice(0, 200), company: String(row.CompanyName || "").slice(0, 200),
    email: String(row.PrimaryEmailAddr?.Address || "").slice(0, 200), postcode: String(address.PostalCode || "").slice(0, 30),
    town: String(address.City || "").slice(0, 100), active: row.Active !== false, gbp: !row.CurrencyRef?.value || row.CurrencyRef.value === "GBP",
    ...(other && other !== self ? { linkedTo: names.get(other) || "another business" } : {}),
  };
}

/** Up to 10 QuickBooks customers whose name contains the words typed, with any business they're already linked to. */
export async function searchQuickBooksCustomers(req: Request, env: Env, q: string, self = "") {
  const term = q.replace(/[%_]/g, " ").replace(/\s+/g, " ").trim();
  if (term.length < 2) throw invalid("Type at least 2 letters of the business name.");
  if (term.length > 100) throw invalid("Search with up to 100 characters.");
  const company = await liveCompany(env);
  const { read, check } = await resourceReader(req, env, company, "production");
  const data = await read("/query?minorversion=75&query=" + encodeURIComponent(
    `SELECT * FROM Customer WHERE DisplayName LIKE ${quote("%" + term + "%")} ORDERBY DisplayName MAXRESULTS 10`));
  await check();
  const rows = (Array.isArray(data?.QueryResponse?.Customer) ? data.QueryResponse.Customer : []).filter((row: any) => REMOTE_ID.test(String(row?.Id || "")));
  const links = (await mapping(env, "production", company.realm_id)).data.customerLinks;
  const linked = new Map(Object.entries(links).map(([local, remote]) => [remote, local]));
  const names = new Map<string, string>();
  for (const row of rows) { const local = linked.get(String(row.Id)); if (local && !names.has(local)) names.set(local, (await businessName(env, local)) || ""); }
  return { customers: rows.map((row: any) => view(row, linked, names, self)), linkedId: self ? links[self] || "" : "" };
}

/** Links a wholesale business to a QuickBooks customer: saves its QuickBooks name and, once Mappings are set up, the link itself. */
export async function linkQuickBooksCustomer(req: Request, env: Env, customerId: string, body: Record<string, unknown>, actor: string) {
  const wanted = typeof body.quickbooksCustomer === "string" && REMOTE_ID.test(body.quickbooksCustomer) ? body.quickbooksCustomer : "";
  if (!wanted) throw invalid("Choose a QuickBooks customer from the list.");
  const customer = await get<{ business: string; quickbooksName?: string }>(env, "customer", customerId);
  if (!customer) throw new ApiError(404, "not_found", "That business was not found. Reload the page.");
  const company = await liveCompany(env);
  const { read, check } = await resourceReader(req, env, company, "production");
  let remote: any = null;
  try { remote = (await read("/customer/" + wanted + "?minorversion=75"))?.Customer ?? null; }
  catch (error) { if (!(error instanceof ProviderError && error.providerStatus === 404)) throw error; }
  await check();
  if (!remote || String(remote.Id) !== wanted) throw new ApiError(409, "quickbooks_customer", "QuickBooks no longer has that customer. Search again.");
  if (remote.Active === false) throw new ApiError(409, "quickbooks_customer", "That QuickBooks customer is inactive. Make it active in QuickBooks, or choose another.");
  if (remote.CurrencyRef?.value && remote.CurrencyRef.value !== "GBP") throw new ApiError(409, "quickbooks_customer", "That QuickBooks customer doesn't use pounds. Choose another.");
  const name = String(remote.DisplayName || "").slice(0, 200);
  const saved = await mapping(env, "production", company.realm_id);
  const current = saved.data.customerLinks[customerId] || "";
  if (current && current !== wanted) throw new ApiError(409, "quickbooks_linked", "This business is already linked to a different QuickBooks customer. Change it in QuickBooks → Mappings.");
  const other = Object.entries(saved.data.customerLinks).find(([local, ref]) => ref === wanted && local !== customerId)?.[0];
  if (other) throw new ApiError(409, "quickbooks_linked", `That QuickBooks customer is already linked to ${(await businessName(env, other)) || "another business"}.`);
  const key = "$.customerLinks." + JSON.stringify(customerId), now = Date.now();
  const linking = !!saved.version && !current;
  const statements = [];
  // The link goes first, and the name is saved only if the link stuck, so a refused link saves nothing.
  if (linking) statements.push(env.DB.prepare(`UPDATE quickbooks_environment_mappings SET data=json_set(data,?,?),version=version+1,updated_at=?
    WHERE environment='production' AND realm_id=? AND version=? AND json_extract(data,?) IS NULL
      AND NOT EXISTS(SELECT 1 FROM json_each(quickbooks_environment_mappings.data,'$.customerLinks') WHERE value=? AND key<>?)`)
    .bind(key, wanted, now, company.realm_id, saved.version, key, wanted, customerId));
  statements.push(env.DB.prepare(`UPDATE wholesale_preview SET data=json_set(data,'$.quickbooksName',?),version=version+1,updated_at=?
    WHERE kind='customer' AND id=? AND (?=0 OR EXISTS(SELECT 1 FROM quickbooks_environment_mappings WHERE environment='production' AND realm_id=? AND json_extract(data,?)=?))`)
    .bind(name, now, customerId, linking ? 1 : 0, company.realm_id, key, wanted));
  const results = await env.DB.batch(statements);
  const link = linking ? results[0] : null, named = results[results.length - 1];
  if (link && !link.meta.changes) throw new ApiError(409, "quickbooks_linked", "The QuickBooks links changed while this was saving. Search again.");
  if (!named.meta.changes) throw new ApiError(404, "not_found", "That business was not found. Reload the page.");
  const linked = linking || current === wanted;
  await audit(env, "wholesale_quickbooks_customer", actor, `${actor} matched ${customer.business} to QuickBooks customer ${name} (#${wanted})`
    + (linked ? "." : "; it will be linked by name when its first invoice is sent.") + " Nothing was changed in QuickBooks.");
  return { linked, quickbooksName: name, quickbooksCustomer: { id: wanted, name } };
}
