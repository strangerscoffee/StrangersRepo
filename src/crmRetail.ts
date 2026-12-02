import { readBytes, type Env } from "./http";
import { retailServiceRequest } from "./retailService";
import type { CrmMode, CrmOrder, CrmSourceProfile } from "./crmTypes";

export const crmExternalId = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,119}$/;
const paymentStates = new Set(["paid", "partially_refunded", "refunded", "unverified"]);

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid CRM source record");
  return value as Record<string, unknown>;
}

function text(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error("Invalid CRM source text");
  }
  return value.trim();
}

function amount(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid CRM source number");
  return value;
}

function orderRecord(value: unknown, mode: CrmMode): CrmOrder {
  const row = record(value);
  const at = amount(row.at);
  if (at === null || typeof row.test !== "boolean") throw new Error("Invalid CRM order");
  const test = row.test || mode === "preview";
  const totalPence = amount(row.totalPence);
  if (test) return { reference: text(row.reference, 120), at, status: text(row.status, 64), totalPence, test, payment: "test", netPaidPence: null };
  if (typeof row.payment !== "string" || !paymentStates.has(row.payment)) throw new Error("Invalid CRM payment evidence");
  const netPaidPence = amount(row.netPaidPence);
  const payment = row.payment as CrmOrder["payment"];
  if ((payment === "unverified" && netPaidPence !== null) ||
      (payment === "refunded" && netPaidPence !== 0) ||
      (payment === "paid" && (netPaidPence === null || netPaidPence !== totalPence)) ||
      (payment === "partially_refunded" && (netPaidPence === null || netPaidPence === 0 ||
        totalPence === null || netPaidPence >= totalPence))) {
    throw new Error("Inconsistent CRM payment evidence");
  }
  const order: CrmOrder = { reference: text(row.reference, 120), at, status: text(row.status, 64), totalPence, test, payment, netPaidPence };
  // Only the signed live source can supply fulfilment timestamps. A status alone
  // has neither the event time nor evidence of a carrier handover.
  for (const key of ["carrierAcceptedAt", "deliveredAt"] as const) {
    if (row[key] == null) continue;
    const eventTime = amount(row[key]);
    if (eventTime === null || eventTime < at || eventTime > Date.now()) throw new Error("Invalid CRM fulfilment event");
    order[key] = eventTime;
  }
  if (order.deliveredAt && order.carrierAcceptedAt && order.deliveredAt < order.carrierAcceptedAt) {
    throw new Error("Inconsistent CRM fulfilment events");
  }
  if (row.netCoffeePence != null) {
    const coffeePence = amount(row.netCoffeePence);
    if (coffeePence === null || netPaidPence === null || coffeePence > netPaidPence) {
      throw new Error("Invalid CRM coffee payment evidence");
    }
    order.netCoffeePence = coffeePence;
  }
  if (row.coffee != null) {
    const coffee = record(row.coffee);
    if ((coffee.grams !== 250 && coffee.grams !== 500 && coffee.grams !== 1000) || typeof coffee.availableForReorder !== "boolean") {
      throw new Error("Invalid CRM single-bag evidence");
    }
    order.coffee = { name: text(coffee.name, 160), grams: coffee.grams, grind: text(coffee.grind, 60),
      availableForReorder: coffee.availableForReorder };
  }
  return order;
}

function profileRecord(value: unknown, mode: CrmMode): CrmSourceProfile {
  const row = record(value);
  const externalId = text(row.externalId, 120);
  const orderCount = amount(row.orderCount);
  if (!crmExternalId.test(externalId) || orderCount === null || !Array.isArray(row.orders) || row.orders.length > 10) {
    throw new Error("Invalid CRM source profile");
  }
  return {
    externalId, name: text(row.name, 240), email: row.email === null ? null : text(row.email, 254),
    status: text(row.status, 64), orderCount, lastOrderAt: amount(row.lastOrderAt),
    netPaidPence: mode === "preview" ? null : amount(row.netPaidPence),
    outstandingPence: mode === "preview" ? null : amount(row.outstandingPence),
    orders: row.orders.map(order => orderRecord(order, mode)),
  };
}

export async function readRetailCrmPage(env: Env, after: string | null, limit: number) {
  const query = new URLSearchParams({ limit: String(limit) });
  if (after) query.set("after", after);
  const response = await retailServiceRequest(env, "/api/control/consumer/crm?" + query, { method: "GET" });
  if (!response.ok) throw new Error("Consumer CRM feed is unavailable");
  const source = record(JSON.parse(new TextDecoder().decode(await readBytes(response, 256 * 1024, "CRM source page too large."))));
  const expectedMode: CrmMode = env.CRM_CONSUMER_LIVE === "1" ? "live" : "preview";
  if (source.schemaVersion !== 1 || source.mode !== expectedMode || !Array.isArray(source.profiles) || source.profiles.length > limit) {
    throw new Error("Unsupported consumer CRM feed");
  }
  const profiles = source.profiles.map(profile => profileRecord(profile, expectedMode));
  const nextCursor = source.nextCursor;
  if (nextCursor !== null && (typeof nextCursor !== "string" || !crmExternalId.test(nextCursor) || nextCursor !== profiles.at(-1)?.externalId)) {
    throw new Error("Invalid CRM source cursor");
  }
  return { mode: expectedMode, profiles, nextCursor };
}
