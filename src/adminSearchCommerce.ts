import type { SearchHit, SearchScope, SearchSource } from "./adminSearch";
import { allSearchWordsSql, searchWords } from "./adminSearchQuery";
import { crmFeatureSQL } from "./crmFeatures";
import { crmExternalId } from "./crmRetail";
import { crmView } from "./crmScope";
import type { Env } from "./http";
import { currentRoyalMailConsignment, matchesShippingPlan, shipmentOrderJoin, WHOLESALE_SHIPMENT_REFERENCE } from "./royalMailShipmentOrder";
import { validLocationId } from "./wholesaleCustomers";
import { eligibleRoyalMailParcel, publicTrackingNumberSql } from "./wholesale/deliveryAttention";
import { wholesaleOrderTotalSql } from "./wholesale/orderAmounts";

const limit = 6;
const exactWholesale = /^WS-[A-F0-9]{32}$/;
const exactShop = /^SC-[A-F0-9]{8}$/;
const exactShipment = new RegExp(`^${WHOLESALE_SHIPMENT_REFERENCE}$`);
function commerceReference(query: string): string {
  const upper = query.toUpperCase();
  const pasted = upper.trim().replace(/^[#"'“‘(\[]+|["'”’)\]]+$/g,"").trim();
  const match = /^(WS|SC)[\s-]*([A-F0-9]+(?:[\s-]+[A-F0-9]+)*)$/.exec(pasted);
  if (!match) return upper;
  const [, prefix, digits] = match;
  const compact = digits.replace(/[\s-]/g,"");
  return (prefix === "WS" ? compact.length >= 4 && compact.length <= 32 : compact.length === 8)
    ? prefix + "-" + compact : upper;
}

const trackingReference = (value: string) => /^[A-F]{21}$/.test(value) || (
  /^(?=[A-Z0-9]*[0-9])[A-Z0-9]+$/.test(value) && [9,11,13,14,16,21].includes(value.length));
const realWholesale = "json_type(o.data,'$.preview')='false' AND json_extract(o.data,'$.deletedAt') IS NULL";
const wholesaleRoute = (id: string) => "#wholesale/orders?order=" + encodeURIComponent(id);
const shopRoute = (id: string) => "#consumer/orders?order=" + encodeURIComponent(id);
const label = (s: string | null | undefined) => typeof s === "string" ? s.trim().slice(0, 240) : "";
function scoreMatch(field: string, query: string): number {
  const lower = field.toLowerCase();
  if (lower === query) return 85;
  if (lower.startsWith(query)) return 72;
  return lower.includes(query) ? 59 : 55;
}
const phoneSeparators = [" ", "-", ".", "(", ")", "\u00a0", "\u202f", "\t", "\r", "\n"];

function phoneVariants(query: string): string | null {
  const compact = [...query].filter(character => !phoneSeparators.includes(character)).join("");
  const uk = /^(?:\+44|0044)0?([1-9]\d{8,9})$/.exec(compact)?.[1] ?? /^0([1-9]\d{8,9})$/.exec(compact)?.[1];
  if (!uk) return /^\+?\d{10,15}$/.test(compact) ? JSON.stringify([compact]) : null;
  return JSON.stringify(["0" + uk, "+44" + uk, "0044" + uk, "+440" + uk, "00440" + uk]);
}

function phoneMatchSql(field: string, variants: string): string {
  const compact = phoneSeparators.reduce((sql, character) => `replace(${sql},char(${character.charCodeAt(0)}),'')`,field);
  return `(typeof(${field})='text' AND ${compact} IN (SELECT value FROM json_each(${variants})))`;
}

const amount = (pence: number | null, hidden: boolean) =>
  !hidden && pence !== null && Number.isSafeInteger(pence) && pence >= 0 ? { amountPence: pence } : {};

interface CustomerMatch {
  source: "wholesale" | "consumer";
  id: string;
  name: string;
  status: string;
  matched: string;
  reason: "Business name" | "Customer name" | "Customer ID" | "Email" | "Location" | "Trading name" | "QuickBooks name" | "Confirmed QuickBooks alias" | "Phone";
  branch: string | null;
  priority: number;
}

async function readCustomers(env: Env, query: string, includeShop = true): Promise<CustomerMatch[]> {
  const wholesale = crmFeatureSQL("customers", "sources.wholesale");
  const lower = query.toLowerCase();
  const variants = includeShop ? phoneVariants(query) : null;
  const billing = crmFeatureSQL("account.billing");
  const access = crmFeatureSQL("account.access");
  const tradingName = "replace(replace(lower(name),' trading as ',' t/a '),' t/as ',' t/a ')";
  // The JSON locations belong to a single canonical wholesale record. Neither
  // textual matches nor receipt-review suggestions establish customer ownership.
  const { results } = await env.DB.prepare(`WITH
    businesses AS (
      SELECT c.id,c.data,COALESCE(NULLIF(trim(c.data->>'$.business'),''),'Wholesale account') name,
        COALESCE(c.data->>'$.status','') status
      FROM wholesale_preview c WHERE c.kind='customer' AND ${wholesale}
        AND (${access} OR EXISTS (
          SELECT 1 FROM crm_sources s JOIN crm_profiles p ON p.source=s.id AND p.generation=s.active_generation
          WHERE s.id='wholesale' AND p.external_id=c.id))
    ), trading AS (
      SELECT *,${tradingName} trading_label,instr(${tradingName},' t/a ') marker FROM businesses
    ), directory AS (
      SELECT p.source,p.external_id id,p.name,p.email,p.status
      ${crmView(env)} WHERE ?4 AND p.source='consumer' AND ${crmFeatureSQL("customers")}
    ), matches AS (
      SELECT 'wholesale' source,b.id,b.name,b.status,m.value matched,
        CASE m.key WHEN 0 THEN 'Email' WHEN 1 THEN 'Customer ID' WHEN 2 THEN 'QuickBooks name' WHEN 3 THEN 'Trading name' ELSE 'Business name' END reason,
        NULL branch,m.key+2 priority
      FROM trading b,json_each(json_array(b.data->>'$.email',b.id,b.data->>'$.quickbooksName',
        CASE WHEN marker>1 AND instr(substr(trading_label,marker+5),' t/a ')=0 THEN trim(substr(trading_label,marker+5)) END,b.name)) m
      UNION ALL
      SELECT 'wholesale',b.id,b.name,b.status,l.value->>'$.name','Location',l.value->>'$.id',5
      FROM businesses b,json_each(b.data,'$.locations') l WHERE l.value->>'$.name'<>'Main location'
      UNION ALL
      SELECT 'wholesale',b.id,b.name,b.status,a.display_name,'Confirmed QuickBooks alias',NULL,4
      FROM quickbooks_connections c JOIN qb_history_aliases a ON a.realm=c.realm_id AND a.generation=c.generation
        JOIN businesses b ON b.id=a.local_id
      WHERE a.enabled=1 AND c.environment='production' AND c.status='connected' AND c.country='GB' AND c.currency='GBP'
        AND c.realm_id<>'' AND c.generation<>''
      UNION ALL
      SELECT d.source,d.id,d.name,d.status,m.value,
        CASE m.key WHEN 0 THEN 'Email' WHEN 1 THEN 'Customer ID' ELSE 'Customer name' END,NULL,
        CASE m.key WHEN 2 THEN 6 ELSE m.key+2 END
      FROM directory d,json_each(json_array(d.email,d.id,d.name)) m
    ), matching AS (
      SELECT * FROM matches WHERE instr(lower(matched),?1)>0 OR (
        reason NOT IN ('Email','Customer ID') AND ${allSearchWordsSql("matched","?3")})
      ${variants ? `UNION ALL
      SELECT 'wholesale',b.id,b.name,b.status,'','Phone',NULL,6
      FROM businesses b WHERE (${billing} OR (${access} AND EXISTS (
        SELECT 1 FROM wholesale_accounts a WHERE a.customer_id=b.id AND a.approval_status='pending'
      ))) AND ${phoneMatchSql("b.data->>'$.phone'", "?5")}
      UNION ALL
      SELECT 'wholesale',b.id,b.name,b.status,COALESCE(l.value->>'$.name',''),'Phone',l.value->>'$.id',5
      FROM businesses b,json_each(b.data,'$.locations') l
      WHERE ${billing} AND l.value->>'$.id'<>'primary' AND ${phoneMatchSql("l.value->>'$.phone'", "?5")}` : ""}
    )
    SELECT * FROM matching
    ORDER BY (reason='Customer ID' AND lower(matched)=?1) DESC, reason='Phone' DESC, lower(matched)=?1 DESC, instr(lower(matched),?1)=1 DESC, instr(lower(matched),?1)>0 DESC,
      CASE WHEN reason<>'Phone' AND instr(lower(matched),?1)=0 THEN length(matched) END,priority DESC,name,id LIMIT ?2`)
    .bind(lower,limit * 3,searchWords(query),Number(includeShop),...(variants ? [variants] : [])).all<CustomerMatch>();
  const hits = new Map<string, CustomerMatch>();
  for (const row of results) {
    if (!crmExternalId.test(row.id) || row.branch && !validLocationId(row.branch)) continue;
    const key = `${row.source}:${row.id}${row.branch ? ":" + row.branch : ""}`;
    if (!hits.has(key)) hits.set(key,row);
  }
  return [...hits.values()].slice(0,limit);
}

function customerHit(row: CustomerMatch, query: string): SearchHit {
  const id = `${row.source}:${row.id}`;
  const extra = row.reason === "Trading name" ? row.name.split(/ (?:trading as|t\/as?) /i)[1]?.trim() || row.matched
    : row.reason === "Location" || row.reason.includes("QuickBooks") || row.reason === "Phone" && row.branch ? row.matched : "";
  const type = row.source === "wholesale" ? "Wholesale business" : "Shop customer";
  const isName = row.reason === "Business name" || row.reason === "Customer name";
  return {
    kind: "business", id: row.branch ? id + ":" + row.branch : id,
    title: row.name, subtitle: [type, label(extra)].filter(Boolean).join(" · "), status: label(row.status),
    route: "#crm/customers/" + encodeURIComponent(id) + (row.branch ? "?branch=" + encodeURIComponent(row.branch) : ""),
    score: row.reason === "Customer ID" && row.matched.toLowerCase() === query ? 100 : row.reason === "Phone" ? 88 : scoreMatch(row.matched,query),
    details: [{label: "Matched by",value: row.reason}, ...(!isName && extra ? [{label: row.reason === "Phone" ? "Location" : row.reason,value: label(extra)}] : [])],
  };
}

async function searchCustomers(env: Env, query: string): Promise<SearchHit[]> {
  const ref = commerceReference(query);
  if (exactShipment.test(ref) || exactShop.test(ref)) return [];
  return (await readCustomers(env,query)).map(row => customerHit(row,query.toLowerCase()));
}

interface WholesaleMatch {
  id: string;
  name: string | null;
  reference: string | null;
  location: string | null;
  delivery: string | null;
  status: string | null;
  price: number | null;
}
const wholesaleProjection = (hidden: boolean) => `o.id,o.data->>'$.business' name,o.data->>'$.reference' reference,
  o.data->>'$.locationSnapshot.name' location,o.data->>'$.delivery' delivery,o.data->>'$.status' status,
  ${hidden ? "NULL" : wholesaleOrderTotalSql("o.data")} price`;

function wholesaleHit(row: WholesaleMatch, reason: string, score: number, hidden: boolean): SearchHit {
  return {
    kind: "order", id: row.id,
    title: "Order " + (label(row.reference) || row.id),
    subtitle: [label(row.name), label(row.location), label(row.delivery)].filter(Boolean).join(" · "),
    status: label(row.status), route: wholesaleRoute(row.id), score, ...amount(row.price,hidden),
    details: [{label: "Order ID",value: row.id}, {label: "Matched by",value: reason}],
  };
}

async function searchWholesaleOrders(env: Env, query: string, hidden: boolean): Promise<SearchHit[]> {
  const fullId = commerceReference(query);
  const lower = query.toLowerCase();
  const projection = wholesaleProjection(hidden);
  if (exactWholesale.test(fullId)) {
    const row = await env.DB.prepare(`SELECT ${projection} FROM wholesale_preview o WHERE o.kind='order' AND o.id=? AND ${realWholesale}`)
      .bind(fullId).first<WholesaleMatch>();
    return row ? [wholesaleHit(row,"Order ID",100,hidden)] : [];
  }
  if (exactShop.test(fullId) || exactShipment.test(fullId)) return [];
  if (/^WS-[A-F0-9]{4,31}$/.test(fullId)) {
    const {results} = await env.DB.prepare(`SELECT ${projection} FROM wholesale_preview o
      WHERE o.kind='order' AND o.id>=? AND o.id<? AND ${realWholesale} ORDER BY o.id LIMIT ?`)
      .bind(fullId,fullId + "G",limit).all<WholesaleMatch>();
    if (results.length) return results.filter(row => exactWholesale.test(row.id)).map(row => wholesaleHit(row,"Order ID prefix",74,hidden));
  }
  // Match the phone saved with the order, including older orders with only a customer snapshot.
  const phone = "COALESCE(NULLIF(trim(o.data->>'$.locationSnapshot.phone'),''),o.data->>'$.customerSnapshot.phone')";
  const variants = phoneVariants(query);
  const direct = await env.DB.prepare(`SELECT ${projection},${variants ? phoneMatchSql(phone,"?3") : "0"} AS phone_match
    FROM wholesale_preview o WHERE o.kind='order' AND ${realWholesale}
    AND (instr(lower(o.data->>'$.reference'),?1)>0 ${variants ? "OR phone_match" : ""})
    ORDER BY COALESCE(lower(o.data->>'$.reference')=?1,0) DESC,phone_match DESC,o.updated_at DESC,o.id LIMIT ?2`)
    .bind(lower,limit,...(variants ? [variants] : [])).all<WholesaleMatch & {phone_match: number}>();
  const hits = new Map(direct.results.filter(row => exactWholesale.test(row.id)).map(row => {
    const exact = row.reference?.toLowerCase() === lower;
    return [row.id,wholesaleHit(row,exact || !row.phone_match ? "Order reference" : "Phone",exact ? 100 : row.phone_match ? 85 : 65,hidden)];
  }));
  if (hits.size === limit) return [...hits.values()];
  const customers = await readCustomers(env,query,false);
  // Fetch a small recent slice via the (kind, customerId, updated_at) index for each matched business.
  if (!customers.length) return [...hits.values()];
  const selected = await env.DB.batch<WholesaleMatch>(customers.map(row => env.DB.prepare(`SELECT ${projection}
    FROM wholesale_preview o WHERE o.kind='order' AND json_extract(o.data,'$.customerId')=?1 AND ${realWholesale}
    AND (?2 IS NULL OR COALESCE(o.data->>'$.locationSnapshot.id',o.data->>'$.locationId','primary')=?2)
    ORDER BY o.updated_at DESC,o.id LIMIT ?3`).bind(row.id,row.branch,limit)));
  selected.forEach(({results}, index) => {
    for (const row of results) {
      if (hits.size >= limit) break;
      if (exactWholesale.test(row.id) && !hits.has(row.id)) hits.set(row.id,wholesaleHit(row,customers[index].reason,44,hidden));
    }
  });
  return [...hits.values()];
}

interface ShopMatch { reference: string; name: string; status: string; price: number | null; mode: "live" | "preview" }
async function searchShopOrders(env: Env, query: string, hidden: boolean): Promise<SearchHit[]> {
  const ref = commerceReference(query);
  if (exactShipment.test(ref)) return [];
  const exact = exactShop.test(ref);
  const lower = query.toLowerCase();
  // Read the currently published, signed CRM import. Each profile contains at
  // most ten recent orders. Guest and older orders remain in the Shop orders queue.
  const predicate = exact ? "j.value->>'$.reference'=?1" :
    `instr(p.sort_name,?1)>0 OR instr(lower(p.email),?1)>0 OR ${allSearchWordsSql("p.sort_name","?3")}`;
  const {results} = await env.DB.prepare(`SELECT j.value->>'$.reference' reference,p.name,j.value->>'$.status' status,s.mode,
      ${hidden ? "NULL" : "j.value->>'$.totalPence'"} price
    ${crmView(env)} JOIN json_each(p.orders_json) j WHERE p.source='consumer' AND ${crmFeatureSQL("customers")}
    AND (s.mode='preview' OR COALESCE(j.value->>'$.test',0)=0)
    AND (${predicate}) ORDER BY j.value->>'$.at' DESC,reference LIMIT ?2`)
    .bind(...(exact ? [ref,limit] : [lower,limit,searchWords(query)])).all<ShopMatch>();
  return [...new Map(results.filter(row => exactShop.test(row.reference)).map(row => [row.reference,{
    kind: "shop" as const, id: row.reference, title: "Order " + row.reference,
    subtitle: [label(row.name), "Synced shop order", row.mode === "preview" ? "Preview" : ""].filter(Boolean).join(" · "), status: label(row.status),
    route: shopRoute(row.reference), score: exact ? 100 : 43, ...amount(row.price,hidden),
    details: [{label: "Matched by",value: exact ? "Order reference" : "Shop customer"}],
  }])).values()];
}

interface ParcelMatch { shipment: string; order_id: string; tracking: string; name: string | null; location: string | null; status: string }
async function searchParcels(env: Env, query: string): Promise<SearchHit[]> {
  const id = commerceReference(query);
  const shipment = exactShipment.test(id);
  if (!shipment && !trackingReference(id)) return [];
  const orderSearch = exactWholesale.test(id);
  const condition = orderSearch ? "substr(s.order_id,1,35)=?" : shipment ? "s.order_id=?" : "s.tracking_number=?";
  const reason = orderSearch ? "Related order" : shipment ? "Shipment reference" : "Tracking number";
  const {results} = await env.DB.prepare(`SELECT s.order_id shipment,o.id order_id,s.tracking_number tracking,
      o.data->>'$.business' name,o.data->>'$.locationSnapshot.name' location,
      CASE s.state WHEN 'dispatched' THEN 'Dispatched' ELSE 'Labelled' END status
    FROM wholesale_royal_mail_shipments s ${shipmentOrderJoin}
    WHERE ${condition} AND ${eligibleRoyalMailParcel} AND ${publicTrackingNumberSql}
    AND ${currentRoyalMailConsignment} AND (${matchesShippingPlan})
    ORDER BY s.label_downloaded_at DESC,s.order_id LIMIT ?`).bind(id,limit).all<ParcelMatch>();
  return results.map(row => ({
    kind: "parcel", id: row.shipment, title: row.tracking,
    subtitle: [label(row.name),label(row.location),"Royal Mail parcel"].filter(Boolean).join(" · "),
    status: label(row.status), route: wholesaleRoute(row.order_id), score: orderSearch ? 48 : 100,
    details: [{label: "Order ID",value: row.order_id},
      {label: "Matched by",value: reason}],
  }));
}

export const commerceSearchSources: SearchSource[] = [
  { name: "Customers", scopes: ["all", "customers"], search: searchCustomers },
  { name: "Wholesale orders", scopes: ["all", "orders"], search: searchWholesaleOrders },
  { name: "Shop orders", scopes: ["all", "orders"], search: searchShopOrders },
  { name: "Parcels", scopes: ["all", "orders"], search: searchParcels },
];

export async function searchCommerce(env: Env, query: string, scope: SearchScope, hidden: boolean): Promise<SearchHit[]> {
  const hits = await Promise.all(commerceSearchSources.filter(source => source.scopes.includes(scope))
    .map(source => source.search(env,query,hidden)));
  return hits.flat();
}
