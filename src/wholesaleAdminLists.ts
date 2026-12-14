// Admin search and keyset pages use the existing (kind, updated_at DESC, id) index.
import { type Env, invalid } from "./http";
import { matchAttention, type WorkSteps } from "./wholesale/dispatchQueue";
import { londonToday } from "./rota/util";
import { decode, type Row, type Versioned } from "./wholesaleStore";
import { deliveryMethodFilter, dispatchFilter, orderSort } from "./wholesalePacking";

type ListKind = "order" | "customer";
const PAGE_SIZE = 200;
const ORDER_STATUSES = ["New", "Preparing", "Ready", "Dispatched", "Cancelled"];
// Search keys tolerate the common formatting differences between the two systems' names and postcodes.
const paymentLinkFormatting = " \t\r\n\u00a0'‘’\".,-‐‑–—/()";
const paymentLinkKey = (field: string) => [...paymentLinkFormatting].reduce(
  (sql, char) => `replace(${sql},char(${char.charCodeAt(0)}),'')`, `replace(lower(COALESCE(${field},'')),'&','and')`,
);

function filters(kind: ListKind, query: URLSearchParams, attention?: WorkSteps) {
  const where = ["kind = ?"];
  const values: (string | number)[] = [kind];
  if (kind === "order") {
    const scope = dispatchFilter(query);
    where.push("json_extract(data, '$.deletedAt') IS NULL" + scope.sql + deliveryMethodFilter(query));
    values.push(...scope.args);
  }
  const queue = query.get("queue");
  if (queue) {
    if (kind !== "order" || !["prepare", "ready", "due-prepare", "due-ready", "late-dispatch", "standing-requests"].includes(queue)) throw invalid("Choose a listed order queue.");
    where.push("json_extract(data, '$.preview') = 0");
    if (queue === "late-dispatch") {
      where.push("id IN (SELECT id FROM reporting_open_orders WHERE day>'' AND day<?)");
      values.push(londonToday());
    } else if (queue === "standing-requests") {
      where.push("json_extract(data,'$.standingRequest.status')='requested'");
    } else {
      where.push(queue.endsWith("prepare") ? "json_extract(data, '$.status') IN ('New','Preparing')" : "json_extract(data, '$.status') = 'Ready'");
      if (queue.startsWith("due-")) {
        where.push("json_extract(data, '$.dispatchDate') = ?");
        values.push(londonToday());
      }
    }
  }
  const q = (query.get("q") || "").trim();
  if (q.length > 120) throw invalid("Search can be up to 120 characters.");
  if (q) {
    const pattern = "%" + q.replace(/[\\%_]/g, "\\$&") + "%";
    const paymentLink = kind === "customer" && query.get("paymentLink") === "1";
    const fields = kind === "order" ? ["business", "reference", "createdName", "locationSnapshot.name"] : ["business", "contact", "email", "phone"];
    if (paymentLink) fields.push("quickbooksName", "accountsEmail", "postcode");
    const field = (name: string) => `json_extract(data, '$.${name}')`;
    const literal = (sql: string) => {
      values.push(pattern);
      return `${sql} LIKE ? ESCAPE '\\'`;
    };
    const terms = [literal("id"), ...fields.map(name => literal(field(name)))];
    if (paymentLink) {
      const normalize = /[\p{L}\p{N}]/u.test(q) && !/[\\%_]/.test(q);
      const formatted = (sql: string) => {
        values.push(q);
        return `instr(${paymentLinkKey(sql)},${paymentLinkKey("?")})>0`;
      };
      if (normalize) terms.push(...["business", "quickbooksName", "postcode"].map(name => formatted(field(name))));
      const locationFields = ["name", "postcode"].map(name => `json_extract(wholesale_preview.data, location.fullkey||'.${name}')`);
      const locations = locationFields.map(literal);
      if (normalize) locations.push(...locationFields.map(formatted));
      terms.push(`EXISTS (SELECT 1 FROM json_each(wholesale_preview.data, '$.locations') location
        WHERE location.type='object' AND (${locations.join(" OR ")}))`);
    }
    where.push(`(${terms.join(" OR ")})`);
  }
  const status = query.get("status") || "all";
  if (status !== "all") {
    const choices = kind === "order" ? [...ORDER_STATUSES, "open", "history", "attention"] : ["Active", "On hold"];
    if (!choices.includes(status)) throw invalid("Choose a listed status.");
    if (status === "open") where.push("json_extract(data, '$.preview') = 0", "json_extract(data, '$.status') IN ('New','Preparing','Ready')");
    else if (status === "history") where.push("json_extract(data,'$.preview')=0", "json_extract(data,'$.status') IN ('Dispatched','Cancelled')");
    else if (status === "attention") {
      if (!attention) throw invalid("Reload orders requiring attention.");
      const match = matchAttention(attention);
      where.push(match.sql);
      values.push(match.value);
    }
    else { where.push("json_extract(data, '$.status') = ?"); values.push(status); }
  }
  const approval = query.get("approval") || "all";
  if (approval !== "all") {
    if (kind !== "customer" || !["pending", "approved", "rejected"].includes(approval)) throw invalid("Choose a listed account approval state.");
    where.push("EXISTS (SELECT 1 FROM wholesale_accounts a WHERE a.customer_id = wholesale_preview.id AND a.approval_status = ?)");
    values.push(approval);
  }
  return { where: where.join(" AND "), values };
}

// Admin order lists are newest order first unless another sort is asked for (the owner's request, 23 Nov 2026);
// the Dispatched list newest dispatched first.
export async function adminWholesalePage<T>(env: Env, kind: ListKind, query = new URLSearchParams(), attention?: WorkSteps): Promise<{ records: (T & Versioned)[]; nextCursor: string | null; count: number }> {
  const filter = filters(kind, query, attention);
  const { key, direction, values, after } = orderSort(kind === "order" ? query : new URLSearchParams(query.has("cursor") ? { cursor: query.get("cursor")! } : {}), kind === "order" ? (query.get("status") === "Dispatched" ? "dispatched" : "ordered") : "updated");
  const [result, total] = await Promise.all([
    env.DB.prepare(`SELECT id, data, version, updated_at, ${key} AS sort_key FROM wholesale_preview WHERE ${filter.where}${after} ORDER BY sort_key ${direction}, id LIMIT ?`).bind(...filter.values, ...values, PAGE_SIZE + 1).all<Row & { sort_key: string | number }>(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM wholesale_preview WHERE ${filter.where}`).bind(...filter.values).first<{ n: number }>(),
  ]);
  const records = result.results.slice(0, PAGE_SIZE).map((row) => decode<T>(row));
  const last = result.results[PAGE_SIZE-1];
  return { records, nextCursor: result.results.length > PAGE_SIZE && last ? `${last.sort_key}:${last.id}` : null, count: total?.n || 0 };
}

export async function pendingWholesaleAccounts(env: Env): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM wholesale_accounts WHERE approval_status = 'pending'").first<{ n: number }>();
  return row?.n || 0;
}

export async function adminWholesaleStats(env: Env) {
  const [orders, pendingAccounts, statuses] = await Promise.all([
    env.DB.prepare(`SELECT COALESCE(SUM(orders), 0) AS openOrders,
      COALESCE(SUM(CASE WHEN status IN ('New','Preparing') THEN orders END), 0) AS toPrepare,
      COALESCE(SUM(CASE WHEN status='Ready' THEN orders END), 0) AS ready,
      COALESCE(SUM(CASE WHEN status IN ('New','Preparing') THEN grams END), 0) AS gramsToPrepare
      FROM reporting_order_totals`).first<{ openOrders: number; gramsToPrepare: number; toPrepare: number; ready: number }>(),
    pendingWholesaleAccounts(env),
    env.DB.prepare("SELECT json_extract(data, '$.status') AS status, COUNT(*) AS n FROM wholesale_preview WHERE kind = 'order' AND json_extract(data, '$.deletedAt') IS NULL GROUP BY json_extract(data, '$.status')").all<{ status: string; n: number }>(),
  ]);
  return { statusCounts: Object.fromEntries(statuses.results.map(row => [row.status, row.n])), openOrders: orders?.openOrders || 0, toPrepare: orders?.toPrepare || 0, ready: orders?.ready || 0, gramsToPrepare: orders?.gramsToPrepare || 0, pendingAccounts };
}

export async function adminStandingIssues(env: Env) {
  const rows = await env.DB.prepare(`SELECT id, json_extract(data,'$.business') AS business, COUNT(*) OVER() AS count
    FROM wholesale_preview WHERE kind='order' AND json_extract(data,'$.preview')=0 AND json_extract(data,'$.deletedAt') IS NULL
      AND json_extract(data,'$.standingIssue') IS NOT NULL AND json_extract(data,'$.status') IN ('Dispatched','Cancelled')
    ORDER BY updated_at DESC LIMIT 20`).all<{ id: string; business: string; count: number }>();
  return rows.results;
}

/** Customer orders whose standing order request (asked for at checkout) is waiting for an admin. */
export async function adminStandingRequests(env: Env) {
  const rows = await env.DB.prepare(`SELECT id, json_extract(data,'$.business') AS business, json_extract(data,'$.standingRequest.every') AS every, COUNT(*) OVER() AS count
    FROM wholesale_preview INDEXED BY wholesale_standing_request_queue WHERE kind='order' AND json_extract(data,'$.preview')=0 AND json_extract(data,'$.deletedAt') IS NULL
      AND json_extract(data,'$.standingRequest.status')='requested'
    ORDER BY json_extract(data,'$.createdAt'), id LIMIT 20`).all<{ id: string; business: string; every: number | string; count: number }>();
  return rows.results;
}

export async function adminOrderReferences(env: Env, orders: { customerId: string | null; lines: { productId: string }[] }[]) {
  const customerIds = [...new Set(orders.map(order => order.customerId).filter(Boolean))];
  const productIds = [...new Set(orders.flatMap(order => (order.lines || []).map(line => line.productId)).filter(Boolean))];
  // One bind per list keeps a full page within D1's parameter limit.
  const [customers, colours] = await Promise.all([
    customerIds.length ? env.DB.prepare(`SELECT id, json_extract(data,'$.business') AS business FROM wholesale_preview
      WHERE kind='customer' AND id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(customerIds)).all<{ id: string; business: string }>() : null,
    productIds.length ? env.DB.prepare(`SELECT id, json_extract(data,'$.product.colours') AS colours, json_extract(data,'$.product.colourStyle') AS colourStyle
      FROM wholesale_preview WHERE kind='catalogue' AND id IN (SELECT value FROM json_each(?)) AND json_array_length(data,'$.product.colours') > 0`)
      .bind(JSON.stringify(productIds)).all<{ id: string; colours: string; colourStyle: string | null }>() : null,
  ]);
  return { customers: customers?.results || [], productColours: (colours?.results || []).map(row => ({ ...row, colours: JSON.parse(row.colours) })) };
}
