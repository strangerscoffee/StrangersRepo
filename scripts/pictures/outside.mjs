// Answers the few outside services a page asks for, with made-up records, so the picture check never contacts anyone.
// Anything not listed here is refused, exactly as if the service were down.
import { Response } from "miniflare";

const PLACED = "2026-11-10T08:15:00.000Z";
const person = (name, email) => ({ name, email, phone: "01603 000000", address: "10 Sample Street", town: "Norwich", postcode: "NR1 1AA" });
const line = (id, name, qty, grind = "Whole bean") => ({ id, product: { id, name }, size: "250g", grind, qty, unitPrice: 1050 });
const order = (reference, method, status, contact, lines) => ({
  reference, createdAt: PLACED, method, contact, cafe: method === "collection" ? { id: "roastery", name: "Roastery", address: "10 Dove Street" } : null,
  deliveryService: "Royal Mail Tracked 48", total: lines.reduce((sum, l) => sum + l.qty * l.unitPrice, method === "delivery" ? 300 : 0),
  paymentMode: "test", paymentStatus: "test", status, version: 1, packedLines: [], tracking: null, timeline: [{ status: "placed", at: PLACED }], lines,
});
const ORDERS = [
  order("SC-10000001", "delivery", "placed", person("Jamie Sample", "jamie@example.test"), [line("bom-jesus", "Fazenda Bom Jesus", 2), line("rocko", "Rocko Mountain", 1, "Filter / Medium")]),
  order("SC-10000002", "collection", "ready", person("Robin Sample", "robin@example.test"), [line("house-blend", "House Blend", 1)]),
  order("SC-10000003", "delivery", "preparing", person("Morgan Sample", "morgan@example.test"), [line("house-blend", "House Blend", 3)]),
];
const MESSAGES = [
  { reference: "HELP-10000001", subject: "Order enquiry", name: "Jamie Sample", email: "jamie@example.test", message: "Please can you check when my order will arrive?", orderReference: "SC-10000001", createdAt: "2026-11-10T09:05:00.000Z", resolved: false },
  { reference: "HELP-10000002", subject: "Brewing advice", name: "Robin Sample", email: "robin@example.test", message: "Which grind suits a small cafetiere?", orderReference: "", createdAt: "2026-11-09T14:30:00.000Z", resolved: true },
];
const hours = { weekday: { opens: "08:00", closes: "16:00" }, saturday: { opens: "09:00", closes: "16:30" }, sunday: { opens: "10:00", closes: "16:00" } };
const CAFES = [["roastery", "Roastery", "10 Dove Street, Norwich"], ["pottergate", "Cafe", "21 Pottergate, Norwich"]]
  .map(([id, name, address]) => ({ id, name, address, available: true, version: 1, regular: hours, exceptions: {} }));

export async function answerOutside(request, products) {
  const url = new URL(request.url), path = url.pathname;
  const list = products.map((product) => ({ ...product, available: product.available !== false, version: 1 }));
  const summary = { total: ORDERS.length, toPack: 2, ready: 1, dispatched: 0 };
  if (request.method === "GET") {
    if (path === "/consumer-bridge/catalogue") return Response.json({ products: list });
    if (path === "/consumer-bridge/availability") return Response.json({ unavailable: [] });
    if (path === "/consumer-bridge/collection") return Response.json({ cafes: CAFES.map(({ id, name, address }) => ({ id, name, address, available: true, opens: "08:00", closes: "16:00" })) });
    if (path === "/api/control/consumer") return Response.json({ connected: true, orders: ORDERS, orderCount: ORDERS.length, orderSummary: summary, orderCursor: null, customers: ORDERS.map((o) => ({ name: o.contact.name, phone: o.contact.phone })), products: list, readiness: [], settings: { acceptOrders: true } });
    if (path === "/api/control/consumer/orders") return Response.json({ orders: ORDERS, count: ORDERS.length, nextCursor: null, summary });
    if (path === "/api/control/consumer/support") return Response.json({ messages: MESSAGES, count: MESSAGES.length, nextCursor: null, query: { search: url.searchParams.get("q") || "", cursor: null } });
    if (path === "/api/control/consumer/products") return Response.json({ products: list });
    if (path === "/api/control/consumer/collection") return Response.json({ cafes: CAFES });
  }
  return Response.json({ message: "Not part of the picture check" }, { status: 503 });
}
