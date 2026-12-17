import type { SearchHit, SearchOptions, SearchScope, SearchSource } from "./adminSearch";
import { allSearchWordsSql, londonSearchBounds, searchTokens, searchWords, supportsFilters } from "./adminSearchQuery";
import { crmFeatureSQL } from "./crmFeatures";
import { crmExternalId } from "./crmRetail";
import { crmView } from "./crmScope";
import type { Env } from "./http";
import { confirmedLinks, liveCompany, verifiedAliases } from "./quickbooks/customerSearch";
import { currentRoyalMailConsignment, matchesShippingPlan, shipmentOrderJoin, WHOLESALE_SHIPMENT_REFERENCE } from "./royalMailShipmentOrder";
import { validLocationId } from "./wholesaleCustomers";
import { eligibleRoyalMailParcel, publicTrackingNumberSql } from "./wholesale/deliveryAttention";
import { wholesaleOrderTotalSql } from "./wholesale/orderAmounts";

// An expanded search fetches at most one row beyond the visible 30.
const commerceLimit = (options?: SearchOptions) =>
  options?.resultLimit === 31 ? 31 : options?.resultLimit === 9 ? 9 : 6;
const hasTotal = (options?: SearchOptions) =>
  options?.amountPence !== undefined || options?.minPence !== undefined || options?.maxPence !== undefined;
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

// A partial number or outward postcode is too broad to identify a contact.
function contactLookup(query: string) {
  const phone = phoneVariants(query);
  if (phone) return { reason: "Phone", field: "phone", value: phone, sql: phoneMatchSql } as const;
  const postcode = query.toUpperCase().replace(/\s/g, "");
  if (/^(?:[A-Z]{1,2}\d[\dA-Z]?\d[A-Z]{2}|GIR0AA)$/.test(postcode)) {
    return {
      reason: "Postcode", field: "postcode", value: postcode,
      sql: (field: string, param: string) => `replace(upper(trim(${field})),' ','')=${param}`,
    } as const;
  }
}

// SQLite's lower() only folds ASCII. Café is common in both account and location names.
const nameText = (text: string) => text.toLowerCase().replace(/é/g,"e");
const nameSql = (field: string) => `replace(replace(${field},'é','e'),'É','e')`;

const amount = (pence: number | null, hidden: boolean) =>
  !hidden && pence !== null && Number.isSafeInteger(pence) && pence >= 0 ? { amountPence: pence } : {};

interface CustomerMatch {
  source: "wholesale" | "consumer";
  id: string;
  name: string;
  status: string;
  matched: string;
  reason: "Business name" | "Customer name" | "Customer ID" | "Email" | "Location" | "Trading name" | "QuickBooks name" | "Confirmed QuickBooks alias" | "Phone" | "Postcode" | "Contact" | "Accounts email";
  branch: string | null;
  priority: number;
}

type RelatedOrders = { filters: ReturnType<typeof orderFilters>; directIds: string };
function relatedOrderSql(customer: string, branch: string, related: RelatedOrders) {
  return `o.kind='order' AND json_extract(o.data,'$.customerId')=${customer} AND ${realWholesale}
    AND (${branch} IS NULL OR COALESCE(o.data->>'$.locationSnapshot.id',o.data->>'$.locationId','primary')=${branch})
    AND o.id NOT IN (SELECT value FROM json_each(?))${related.filters.sql}`;
}

async function readCustomers(env: Env, query: string, limit: number, related?: RelatedOrders): Promise<CustomerMatch[]> {
  const forDirectory = !related;
  const wholesale = crmFeatureSQL("customers", "sources.wholesale");
  const lower = query.toLowerCase();
  const contact = forDirectory ? contactLookup(query) : null;
  const billing = crmFeatureSQL("account.billing");
  const access = crmFeatureSQL("account.access");
  const tradingName = "replace(replace(lower(name),' trading as ',' t/a '),' t/as ',' t/a ')";
  // Multiple contacts or aliases of one business must never crowd other accounts out of the window.
  const ranking = `(reason='Customer ID' AND lower(matched)=?1) DESC, (reason IN ('Phone','Postcode')) DESC,
    lower(matched)=?1 DESC, instr(lower(matched),?1)=1 DESC, instr(lower(matched),?1)>0 DESC,
    CASE WHEN reason NOT IN ('Phone','Postcode') AND instr(lower(matched),?1)=0 THEN length(matched) END,
    priority DESC,name,id,branch,matched`;
  // Select eligible accounts before the limit. An earlier alias may have no
  // orders in the requested period, or only orders already found directly.
  const eligible = related ? `AND EXISTS (
    SELECT 1 FROM wholesale_preview o WHERE ${relatedOrderSql("ranked.id","ranked.branch",related)}
  )` : "";
  // The JSON locations belong to a single canonical wholesale record. Neither
  // textual matches nor receipt-review suggestions establish customer ownership.
  const { results } = await env.DB.prepare(`WITH
    ${liveCompany},${confirmedLinks},${verifiedAliases},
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
    ), contacts AS (
      SELECT 'wholesale',b.id,b.name,b.status,m.value,CASE m.key WHEN 0 THEN 'Contact' ELSE 'Accounts email' END,NULL,2
      FROM businesses b,json_each(json_array(b.data->>'$.contact',b.data->>'$.accountsEmail')) m
      WHERE ?4 AND ${billing}
      UNION ALL
      SELECT 'wholesale',b.id,b.name,b.status,l.value->>'$.contact','Contact',l.value->>'$.id',2
      FROM businesses b,json_each(b.data,'$.locations') l
      WHERE ?4 AND ${billing} AND l.value->>'$.id'<>'primary'
      UNION ALL
      SELECT 'wholesale',b.id,b.name,b.status,m.value,CASE m.key WHEN 0 THEN 'Contact' ELSE 'Email' END,NULL,2
      ${crmView(env)} JOIN businesses b ON p.external_id=b.id
      JOIN crm_account_records r ON r.source=p.source AND r.mode=s.mode AND r.customer=b.id
      JOIN json_each(json_array(r.title,CASE WHEN json_valid(r.extra) THEN r.extra->>'$.email' END)) m
      WHERE ?4 AND p.source='wholesale' AND ${crmFeatureSQL("account.people")} AND r.kind='contact' AND r.complete=0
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
      SELECT * FROM contacts
      UNION ALL
      SELECT 'wholesale',b.id,b.name,b.status,a.display_name,'Confirmed QuickBooks alias',NULL,4
      FROM verified_aliases a JOIN businesses b ON b.id=a.local_id
      UNION ALL
      SELECT d.source,d.id,d.name,d.status,m.value,
        CASE m.key WHEN 0 THEN 'Email' WHEN 1 THEN 'Customer ID' ELSE 'Customer name' END,NULL,
        CASE m.key WHEN 2 THEN 6 ELSE m.key+2 END
      FROM directory d,json_each(json_array(d.email,d.id,d.name)) m
    ), matching AS (
      SELECT * FROM matches WHERE instr(lower(matched),?1)>0 OR (
        reason NOT IN ('Email','Accounts email','Customer ID') AND ${allSearchWordsSql(nameSql("matched"),"?3")})
        OR (reason IN ('Location','Contact') AND json_array_length(?3)>1
          AND ${allSearchWordsSql(nameSql("name||' '||matched"),"?3")}
          AND NOT ${allSearchWordsSql(nameSql("name"),"?3")})
      ${contact ? `UNION ALL
      SELECT 'wholesale',b.id,b.name,b.status,'','${contact.reason}',NULL,6
      FROM businesses b WHERE (${billing} OR ('${contact.reason}'='Phone' AND ${access} AND EXISTS (
        SELECT 1 FROM wholesale_accounts a WHERE a.customer_id=b.id AND a.approval_status='pending'
      ))) AND ${contact.sql(`b.data->>'$.${contact.field}'`, "?5")}
      UNION ALL
      SELECT 'wholesale',b.id,b.name,b.status,COALESCE(l.value->>'$.name',''),'${contact.reason}',l.value->>'$.id',5
      FROM businesses b,json_each(b.data,'$.locations') l
      WHERE ${billing} AND l.value->>'$.id'<>'primary' AND ${contact.sql(`l.value->>'$.${contact.field}'`, "?5")}` : ""}
    ), ranked AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY source,id,branch ORDER BY ${ranking}) AS choice FROM matching
    )
    SELECT * FROM ranked WHERE choice=1 ${eligible} ORDER BY ${ranking} LIMIT ?2`)
    .bind(lower,limit,searchWords(nameText(query)),Number(forDirectory),...(contact ? [contact.value] : []),
      ...(related ? [related.directIds,...related.filters.params] : [])).all<CustomerMatch>();
  return results.filter(row => crmExternalId.test(row.id) && (!row.branch || validLocationId(row.branch)));
}

function customerHit(row: CustomerMatch, query: string): SearchHit {
  const id = `${row.source}:${row.id}`;
  const byContact = row.reason === "Phone" || row.reason === "Postcode";
  const extra = row.reason === "Trading name" ? row.name.split(/ (?:trading as|t\/as?) /i)[1]?.trim() || row.matched
    : row.reason === "Location" || row.reason.includes("QuickBooks") || byContact && row.branch ? row.matched : "";
  const type = row.source === "wholesale" ? "Wholesale business" : "Shop customer";
  const isName = row.reason === "Business name" || row.reason === "Customer name";
  return {
    kind: "business", id: row.branch ? id + ":" + row.branch : id,
    title: row.name, subtitle: [type, label(extra)].filter(Boolean).join(" · "), status: label(row.status),
    route: "#crm/customers/" + encodeURIComponent(id) + (row.branch ? "?branch=" + encodeURIComponent(row.branch) : ""),
    score: row.reason === "Customer ID" && row.matched.toLowerCase() === query ? 100 : byContact ? 88 : scoreMatch(row.matched,query),
    details: [{label: "Matched by",value: row.reason}, ...(!isName && extra ? [{label: byContact ? "Location" : row.reason,value: label(extra)}] : [])],
  };
}

async function searchCustomers(env: Env, query: string, hidden: boolean, site?: string, options?: SearchOptions): Promise<SearchHit[]> {
  if (!query || hidden || site || options && !supportsFilters("Customers",options)) return [];
  const ref = commerceReference(query);
  if (exactShipment.test(ref) || exactShop.test(ref)) return [];
  return (await readCustomers(env,query,commerceLimit(options))).map(row => customerHit(row,query.toLowerCase()));
}

// Apply all filters to each eligible row before slicing, including direct ID
// lookups and orders reached through a saved business or QuickBooks alias.
function orderFilters(options: SearchOptions | undefined, shop = false) {
  const params: (string | number)[] = [];
  const terms: string[] = [];
  const {from,until} = londonSearchBounds(options ?? {});
  const placed = shop ? "j.value->>'$.at'" : "o.data->>'$.createdAt'";
  if (from !== null || until !== null) terms.push(`typeof(${placed})='integer'`);
  if (from !== null) { terms.push(`${placed}>=?`); params.push(from); }
  if (until !== null) { terms.push(`${placed}<?`); params.push(until); }
  if (options?.status) {
    const status = shop ? "lower(j.value->>'$.status')" : "lower(o.data->>'$.status')";
    const initial = shop ? "placed" : "new";
    if (options.status === "to-pack") {
      terms.push(`${status} IN (?,'preparing')`);
      params.push(initial);
    } else {
      terms.push(`${status}=?`);
      params.push(options.status === "new" ? initial : options.status);
    }
  }
  if (hasTotal(options)) {
    // Restrict both ends even for a one-sided search. Unknown, negative and unsafe
    // totals must never be inferred as £0 or satisfy a maximum-only filter.
    const min = options?.amountPence ?? options?.minPence ?? 0;
    const max = options?.amountPence ?? options?.maxPence ?? Number.MAX_SAFE_INTEGER;
    if (shop) terms.push("json_type(j.value,'$.totalPence')='integer'");
    const field = shop ? "j.value->>'$.totalPence'" : wholesaleOrderTotalSql("o.data");
    terms.push(`(${field}) BETWEEN ? AND ?`);
    params.push(min,max);
  }
  return { sql: terms.length ? " AND " + terms.join(" AND ") : "", params };
}

const placedDate = new Intl.DateTimeFormat("en-GB", { timeZone:"Europe/London", day:"numeric", month:"short", year:"numeric" });
function orderDetails(placed: number | null, reason: string, options?: SearchOptions) {
  const evidence = [reason, hasTotal(options) && "Order total",
    (options?.dateFrom || options?.dateTo) && "Order date", options?.status && "Order status"].filter(Boolean).join(" · ");
  return [
    ...(typeof placed === "number" && placed > 0 && Number.isFinite(new Date(placed).getTime()) ? [{label:"Placed",value:placedDate.format(placed)}] : []),
    {label: "Matched by",value: evidence},
  ];
}

interface WholesaleMatch {
  id: string;
  name: string | null;
  reference: string | null;
  location: string | null;
  delivery: string | null;
  status: string | null;
  placed: number | null;
  price: number | null;
}
const wholesaleProjection = (hidden: boolean) => `o.id,o.data->>'$.business' name,o.data->>'$.reference' reference,
  o.data->>'$.locationSnapshot.name' location,o.data->>'$.delivery' delivery,o.data->>'$.status' status,
  o.data->>'$.createdAt' placed,${hidden ? "NULL" : wholesaleOrderTotalSql("o.data")} price`;

function wholesaleHit(row: WholesaleMatch, reason: string, score: number, hidden: boolean, options?: SearchOptions): SearchHit {
  return {
    kind: "order", id: row.id,
    title: "Order " + (label(row.reference) || row.id),
    subtitle: [label(row.name), label(row.location), label(row.delivery)].filter(Boolean).join(" · "),
    status: label(row.status), route: wholesaleRoute(row.id), score, ...amount(row.price,hidden),
    details: [{label: "Order ID",value: row.id}, ...orderDetails(row.placed,reason,options)],
  };
}

async function searchWholesaleOrders(env: Env, query: string, hidden: boolean, site?: string, options?: SearchOptions): Promise<SearchHit[]> {
  if (site || hidden && hasTotal(options) || options && !supportsFilters("Wholesale orders",options)) return [];
  const limit = commerceLimit(options);
  const fullId = commerceReference(query);
  const lower = query.toLowerCase();
  const projection = wholesaleProjection(hidden);
  const filters = orderFilters(options);
  if (!query && !filters.sql) return [];
  if (exactWholesale.test(fullId)) {
    const row = await env.DB.prepare(`SELECT ${projection} FROM wholesale_preview o WHERE o.kind='order' AND o.id=? AND ${realWholesale}${filters.sql}`)
      .bind(fullId,...filters.params).first<WholesaleMatch>();
    return row ? [wholesaleHit(row,"Order ID",100,hidden,options)] : [];
  }
  if (exactShop.test(fullId) || exactShipment.test(fullId)) return [];
  if (/^WS-[A-F0-9]{4,31}$/.test(fullId)) {
    const {results} = await env.DB.prepare(`SELECT ${projection} FROM wholesale_preview o
      WHERE o.kind='order' AND o.id>=? AND o.id<? AND ${realWholesale}${filters.sql} ORDER BY o.id LIMIT ?`)
      .bind(fullId,fullId + "G",...filters.params,limit).all<WholesaleMatch>();
    return results.filter(row => exactWholesale.test(row.id)).map(row => wholesaleHit(row,"Order ID prefix",74,hidden,options));
  }

  // Search saved order facts together, never joining one account's contact or
  // location to another's order. Historical snapshots survive account renames.
  const contact = contactLookup(query);
  const field = contact && `COALESCE(NULLIF(trim(o.data->>'$.locationSnapshot.${contact.field}'),''),o.data->>'$.customerSnapshot.${contact.field}')`;
  const words = searchTokens(nameText(query));
  const params: string[] = [];
  const conditions: string[] = [];
  if (query) {
    params.push(lower);
    conditions.push("instr(lower(o.data->>'$.reference'),?1)>0");
    if (contact && field) {
      params.push(contact.value);
      conditions.push(contact.sql(field,"?2"));
    } else if (/\p{L}/u.test(query)) {
      // Do not split partial phone numbers into loose reference matches.
      const clues = nameSql("COALESCE(o.data->>'$.business','')||' '||COALESCE(o.data->>'$.locationSnapshot.name','')||' '||COALESCE(o.data->>'$.reference','')");
      if (words.length > 1) {
        params.push(JSON.stringify(words));
        conditions.push(allSearchWordsSql(clues,"?2"));
      } else {
        params.push(nameText(query));
        conditions.push(`instr(lower(${clues}),?2)>0`);
      }
    }
  }
  const direct = await env.DB.prepare(`SELECT ${projection}
    FROM wholesale_preview o WHERE o.kind='order' AND ${realWholesale}
    ${conditions.length ? "AND (" + conditions.join(" OR ") + ")" : ""}${filters.sql}
    ORDER BY ${query ? "COALESCE(lower(o.data->>'$.reference')=?1,0) DESC," : ""}placed DESC,o.id LIMIT ?`)
    .bind(...params,...filters.params,limit).all<WholesaleMatch>();
  const hits = new Map(direct.results.filter(row => exactWholesale.test(row.id)).map(row => {
    const reference = label(row.reference).toLowerCase();
    const exact = !!query && reference === lower;
    const reason = !query ? "" : reference.includes(lower) ? "Order reference" : contact?.reason ?? "Order details";
    return [row.id,wholesaleHit(row,reason,exact ? 100 : contact ? 85 : 65,hidden,options)];
  }));
  if (!query || hits.size === limit) return [...hits.values()];
  const related = {filters,directIds:JSON.stringify([...hits.keys()])};
  // Each remaining order can match both its account and one branch.
  const customers = await readCustomers(env,query,2 * (limit-hits.size),related);
  if (!customers.length) return [...hits.values()];
  // One indexed lookup across all candidate accounts. Keep a branch tied to
  // its owner, and collapse overlapping alias/branch matches before limiting.
  const keys = JSON.stringify(customers.map(({id,branch}) => ({id,branch})));
  const selected = await env.DB.prepare(`SELECT ${projection}, MIN(c.key) AS matchIndex
    FROM json_each(?) c CROSS JOIN wholesale_preview o
    WHERE ${relatedOrderSql("c.value->>'$.id'","c.value->>'$.branch'",related)}
    GROUP BY o.id ORDER BY matchIndex,placed DESC,o.id LIMIT ?`)
    .bind(keys,related.directIds,...filters.params,limit-hits.size)
    .all<WholesaleMatch & {matchIndex:number}>();
  for (const row of selected.results) {
    if (exactWholesale.test(row.id)) hits.set(row.id,wholesaleHit(row,customers[row.matchIndex].reason,44,hidden,options));
  }
  return [...hits.values()];
}

interface ShopMatch { reference: string; name: string; status: string; placed: number; price: number | null; mode: "live" | "preview" }
async function searchShopOrders(env: Env, query: string, hidden: boolean, site?: string, options?: SearchOptions): Promise<SearchHit[]> {
  if (site || hidden && hasTotal(options) || options && !supportsFilters("Shop orders",options)) return [];
  const ref = commerceReference(query);
  if (exactShipment.test(ref)) return [];
  const exact = exactShop.test(ref);
  const filters = orderFilters(options,true);
  if (!query && !filters.sql) return [];
  // Read the currently published, signed CRM import. Each profile contains at
  // most ten recent orders. Guest and older orders remain in the Shop orders queue.
  const clues = nameSql("p.sort_name||' '||(j.value->>'$.reference')");
  const predicate = !query ? "1" : exact ? "j.value->>'$.reference'=?1" :
    `instr(p.sort_name,?1)>0 OR instr(lower(p.email),?1)>0 OR ${allSearchWordsSql(clues,"?2")}`;
  const params = !query ? [] : exact ? [ref] : [query.toLowerCase(),searchWords(nameText(query))];
  const {results} = await env.DB.prepare(`SELECT j.value->>'$.reference' reference,p.name,j.value->>'$.status' status,s.mode,
      j.value->>'$.at' placed,${hidden ? "NULL" : "j.value->>'$.totalPence'"} price
    ${crmView(env)} JOIN json_each(p.orders_json) j WHERE p.source='consumer' AND ${crmFeatureSQL("customers")}
    AND (s.mode='preview' OR COALESCE(j.value->>'$.test',0)=0)
    AND (${predicate})${filters.sql} ORDER BY placed DESC,reference LIMIT ?`)
    .bind(...params,...filters.params,commerceLimit(options)).all<ShopMatch>();
  return [...new Map(results.filter(row => exactShop.test(row.reference)).map(row => [row.reference,{
    kind: "shop" as const, id: row.reference, title: "Order " + row.reference,
    subtitle: [label(row.name), "Synced shop order", row.mode === "preview" ? "Preview" : ""].filter(Boolean).join(" · "), status: label(row.status),
    route: shopRoute(row.reference), score: exact ? 100 : 43, ...amount(row.price,hidden),
    details: orderDetails(row.placed,!query ? "" : exact ? "Order reference" : "Shop order details",options),
  }])).values()];
}

interface ParcelMatch { shipment: string; order_id: string; tracking: string; name: string | null; location: string | null; status: string }
async function searchParcels(env: Env, query: string, _hidden: boolean, site?: string, options?: SearchOptions): Promise<SearchHit[]> {
  if (site || options && !supportsFilters("Parcels",options)) return [];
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
    ORDER BY s.label_downloaded_at DESC,s.order_id LIMIT ?`).bind(id,commerceLimit(options)).all<ParcelMatch>();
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
