// Sample wholesale for staging (src/stagingSeed.ts): businesses with sign-ins, orders at every stage and a year of
// dispatched ones, tabs, standing orders, invoices, and what Sales reports, Roasting Hub and Customers read.
import type { Seeder, Unit } from "./stagingSeed";
import { addDays, mondayOf } from "./rota/util";

type Pack = "quarter" | "kilo";
type Line = [coffee: string, pack: Pack, grind: string, quantity: number];
interface Business {
  name: string; contact: string; terms: string; what: string; lines: Line[];
  /** Days between the orders of the last year, for businesses with a history. */
  every?: number; hold?: true; extra?: Record<string, unknown>; sites?: string[]; method?: string;
}

// Plainly invented. example.com takes no email, 01632 960 is Ofcom's range for drama, and no real postcode starts ZZ.
const BUSINESSES: Business[] = [
  { name: "Harbour Lamp Cafe", contact: "Mina Sample", terms: "net-30", what: "orders every month, one very big order", every: 28, lines: [["brazil", "kilo", "beans", 8], ["decaf", "kilo", "espresso", 1]] },
  { name: "Paper Kite Bakery", contact: "Otis Example", terms: "net-14", what: "three locations", every: 42, sites: ["Paper Kite Mill Lane", "Paper Kite Station"], lines: [["house", "kilo", "filter", 5], ["colombia", "quarter", "beans", 8]] },
  { name: "Bramble and Slate", contact: "Ines Sample", terms: "net-30", what: "white-label coffee of its own", lines: [["house", "kilo", "beans", 6]] },
  { name: "Nettle Row Deli", contact: "Kit Example", terms: "net-30", what: "prices hidden, no minimum order", extra: { hidePrices: true, noMinimumOrder: true }, lines: [["house", "kilo", "espresso", 4]] },
  { name: "Copper Fox Kitchen", contact: "Wren Sample", terms: "net-14", what: "no minimum order, collects", every: 56, method: "Roastery collection", extra: { noMinimumOrder: true }, lines: [["fine-city", "kilo", "beans", 3], ["rocko", "quarter", "filter", 4]] },
  { name: "Old Ferry Rooms", contact: "Bo Example", terms: "to-agree", what: "never invoiced, free delivery, standing order", extra: { noInvoice: true, freeDelivery: true }, lines: [["campo", "kilo", "beans", 6]] },
  { name: "Little Acorn Cafe", contact: "Ada Sample", terms: "net-7", what: "on hold", hold: true, lines: [["brazil", "kilo", "beans", 6]] },
  { name: "Tide Table", contact: "Finn Example", terms: "net-30", what: "orders go on a tab", extra: { autoTab: true, noMinimumOrder: true }, lines: [["brazil", "kilo", "espresso", 2], ["ethiopia", "quarter", "filter", 2]] },
  { name: "Quarry Lane Cycles", contact: "Uma Sample", terms: "before-dispatch", what: "pays before dispatch", lines: [["roasters", "kilo", "beans", 6]] },
  { name: "Moss and Mortar", contact: "Leo Example", terms: "net-14", what: "has asked for a standing order", every: 60, lines: [["twin-peaks", "kilo", "beans", 4], ["half-caff", "kilo", "beans", 2]] },
  { name: "Windmill Street Social", contact: "Tess Sample", terms: "net-7", what: "delivered by bike", method: "Local bike delivery", extra: { localBikeDelivery: true }, lines: [["colombia", "kilo", "beans", 6]] },
  { name: "Larkspur Hotel", contact: "Hugo Example", terms: "net-30", what: "separate accounts email, monthly standing order", every: 45, extra: { accountsEmail: "accounts@larkspur-hotel.example.com" }, lines: [["christmas", "kilo", "espresso", 5], ["rosalina", "kilo", "cafetiere", 2]] },
];
const APPLICANT = "Fig Tree Pantry";
const slug = (name: string) => name.toLowerCase().replaceAll(" ", "-");
const username = (name: string) => name.toLowerCase().split(" ").slice(0, 2).join(".");
/** For the Sample data page. */
export const sampleBusinesses = [...BUSINESSES.map(b => ({ name: b.name, username: username(b.name), what: b.what })), { name: APPLICANT, username: username(APPLICANT), what: "waiting for approval" }];

const customerId = async (s: Seeder, name: string) => {
  const row = await s.db.prepare("SELECT id FROM wholesale_preview WHERE kind='customer' AND json_extract(data,'$.business')=?").bind(name).first<{ id: string }>();
  if (!row) throw new Error(`The sample business ${name} is missing. Press Start again.`);
  return row.id;
};
const placeId = (b: Business, i: number) => `${10 + i} Sample Quay`;

const business = (b: Business, n: number) => async (s: Seeder) => {
  const email = `orders@${slug(b.name)}.example.com`, phone = "01632 9602" + String(10 + n), address = `${placeId(b, n)}\nSampleton`;
  const place = (name: string, i: number) => ({ ...(i ? {} : { id: "primary" }), name, contact: b.contact, phone, address: i ? `${40 + i} Sample Lane\nSampleton` : address, postcode: `ZZ${n + 2} ${i + 1}AA`, deliveryNotes: i ? "" : "Side door. Ring the bell." });
  const id = (await s.db.prepare("SELECT id FROM wholesale_preview WHERE kind='customer' AND json_extract(data,'$.business')=?").bind(b.name).first<{ id: string }>())?.id
    ?? (await s.call("", "POST", "admin/api/admin/wholesale/customers", {
      business: b.name, contact: b.contact, email, phone, address, postcode: `ZZ${n + 2} 1AA`, deliveryNotes: "Side door. Ring the bell.", status: "Active", paymentTerms: b.terms, paymentNote: "", note: n % 4 ? "" : "Sample note: likes a call before a new coffee.",
      ...b.extra, locations: [b.name, ...(b.sites ?? [])].map(place), requestId: await s.uuid("customer:" + b.name),
    })).customer.id;
  await signIn(s, id, username(b.name), "approved");
};

async function signIn(s: Seeder, customer: string, name: string, status: "approved" | "pending") {
  if (!s.state.hash || !s.state.salt) throw new Error("The password has gone. Press Start again.");
  const at = status === "approved" ? s.at(s.day(-300), "09:00") : s.at(s.today, "08:30");
  await s.insert("wholesale_accounts", ["id", "customer_id", "username", "password_hash", "password_salt", "must_change", "active", "approval_status", "created_at", "updated_at"],
    [[await s.uuid("account:" + name), customer, name, s.state.hash, s.state.salt, 0, status === "approved" ? 1 : 0, status, at, at]]);
}

/** As if they had filled in the form on the ordering site today. */
async function applicant(s: Seeder) {
  const id = await s.uuid("customer:" + APPLICANT);
  await s.insert("wholesale_preview", ["kind", "id", "data", "version", "updated_at"], [["customer", id, JSON.stringify({ business: APPLICANT, contact: "Nell Sample", email: "hello@fig-tree-pantry.example.com", phone: "01632 960240", address: "90 Sample Row\nSampleton", postcode: "ZZ9 9AA", deliveryNotes: "", status: "On hold", paymentTerms: "to-agree", paymentNote: "", note: "" }), 1, s.at(s.today, "08:30")]]);
  await signIn(s, id, username(APPLICANT), "pending");
}

/* ---------- coffees ---------- */

const OWN = { "Bramble and Slate House Blend": false, "Larkspur Reserve": true } as const;
const coffeeId = async (s: Seeder, title: string) => (await s.db.prepare("SELECT id FROM wholesale_preview WHERE kind='catalogue' AND json_extract(data,'$.product.title')=?").bind(title).first<{ id: string }>())?.id;
async function coffees(s: Seeder) {
  const [white, custom] = Object.keys(OWN);
  if (!await coffeeId(s, white)) await s.call("", "POST", "admin/api/admin/wholesale/catalogue", { title: white, name: white, origin: "Brazil and Colombia", process: "Natural", notes: "Toffee / Cocoa", badge: "", categories: ["blend"], prices: { quarter: 575, kilo: 1950 }, active: true, inStock: true,
    whiteLabel: [await customerId(s, "Bramble and Slate")], recipe: [{ coffee: "brazil", name: "Brazil Fazenda Bom Jesus", percent: 60 }, { coffee: "campo", name: "Colombia Campo Santo", percent: 40 }] });
  if (!await coffeeId(s, custom)) await s.call("", "POST", "admin/api/admin/wholesale/catalogue", { title: custom, name: custom, origin: "Ethiopia", process: "Washed", notes: "Peach / Honey", badge: "", categories: ["single-origin"], prices: { quarter: 900, kilo: 3300 }, active: true, inStock: true,
    whiteLabel: [await customerId(s, "Larkspur Hotel")], customerOnly: true });
}

/* ---------- orders ---------- */

interface Sale {
  key: string; to: string; back: number; status: string; lines?: Line[]; at?: string; method?: string; site?: number; note?: string; reference?: string; tab?: true; source?: string;
  /** Backdated straight to Dispatched, as an order from before today would be. */
  past?: true; every?: number | "month"; mail?: true; tracking?: true;
}
const LAST = 14; // days: older than this, history; newer, the orders listed below
const history = (): Sale[] => BUSINESSES.filter(b => b.every).flatMap((b, n) => {
  const out: Sale[] = [];
  for (let back = LAST + 2 + n * 3; back <= 360; back += b.every!) {
    // A little up and down through the year, and more before Christmas, so the reports have a shape.
    const size = [1, 1.25, 0.75, 1, 1.5][out.length % 5];
    out.push({ key: `past-${n}-${out.length}`, to: b.name, back, status: "Dispatched", past: true, lines: b.lines.map(([c, p, g, q]) => [c, p, g, Math.max(1, Math.round(q * size))]), ...(b.sites && out.length % 3 ? { site: out.length % 3 } : {}), ...(out.length % 2 ? { reference: "PO-" + (4100 + out.length) } : {}) });
  }
  return out;
});
const RECENT: Sale[] = [
  { key: "acorn", to: "Little Acorn Cafe", back: 50, status: "Dispatched", past: true },
  { key: "tab-1", to: "Tide Table", back: 24, status: "Dispatched", past: true, lines: [["brazil", "kilo", "espresso", 4]] },
  { key: "tab-2", to: "Tide Table", back: 18, status: "Dispatched", past: true },
  { key: "dispatched-1", to: "Windmill Street Social", back: 9, status: "Dispatched", past: true },
  { key: "dispatched-2", to: "Bramble and Slate", back: 7, status: "Dispatched", past: true, tracking: true },
  { key: "dispatched-3", to: "Nettle Row Deli", back: 6, status: "Dispatched", past: true, tracking: true },
  { key: "dispatched-4", to: "Harbour Lamp Cafe", back: 4, status: "Dispatched", tracking: true, mail: true, reference: "PO-5012" },
  { key: "standing-1", to: "Old Ferry Rooms", back: 3, status: "Dispatched", every: 2 },
  { key: "cancelled", to: "Copper Fox Kitchen", back: 5, status: "Cancelled", note: "Ordered twice by mistake." },
  { key: "big", to: "Harbour Lamp Cafe", back: 3, status: "Ready", reference: "PO-5013", lines: [["brazil", "kilo", "beans", 24], ["house", "kilo", "beans", 16]] },
  { key: "ready-1", to: "Copper Fox Kitchen", back: 2, status: "Ready", mail: true },
  { key: "ready-2", to: "Quarry Lane Cycles", back: 2, status: "Ready" },
  { key: "tab-3", to: "Tide Table", back: 6, status: "Ready", lines: [["brazil", "kilo", "espresso", 3]] },
  { key: "tab-4", to: "Tide Table", back: 1, status: "New", lines: [["brazil", "kilo", "espresso", 3], ["ethiopia", "quarter", "filter", 4]] },
  { key: "preparing-1", to: "Larkspur Hotel", back: 1, status: "Preparing", every: "month", lines: [["christmas", "kilo", "espresso", 5], ["rosalina", "kilo", "cafetiere", 2], ["decaf", "quarter", "beans", 6]] },
  { key: "preparing-2", to: "Bramble and Slate", back: 1, status: "Preparing", lines: [["white", "kilo", "beans", 6], ["white", "quarter", "beans", 12]] },
  { key: "tab-5", to: "Quarry Lane Cycles", back: 1, status: "New", tab: true, source: "Phone", lines: [["roasters", "kilo", "beans", 2]] },
  { key: "new-1", to: "Paper Kite Bakery", back: 1, status: "New", site: 1, note: "Please leave with the bakery, not the cafe." },
  { key: "new-2", to: "Paper Kite Bakery", back: 1, status: "New", site: 2, source: "Email" },
  { key: "new-3", to: "Windmill Street Social", back: 0, status: "New" },
  { key: "new-4", to: "Nettle Row Deli", back: 0, status: "New", source: "In person" },
];
const orderId = async (s: Seeder, key: string) => "WS-" + (await s.uuid("order:" + key)).replaceAll("-", "").toUpperCase();
const rowOf = async (s: Seeder, id: string) => {
  const row = await s.db.prepare("SELECT data, version FROM wholesale_preview WHERE kind='order' AND id=?").bind(id).first<{ data: string; version: number }>();
  return row && { version: row.version, data: JSON.parse(row.data) as Record<string, any> };
};

/** Taken through the site's own order entry, so prices, delivery and the address are what the site would save; then
 *  given the day it was "placed". */
const sale = (o: Sale) => async (s: Seeder) => {
  const b = BUSINESSES.find(x => x.name === o.to)!, id = await orderId(s, o.key), placed = s.at(s.day(-o.back), o.at ?? (o.back ? "10:40" : "08:20"));
  let row = await rowOf(s, id);
  if (!row) {
    const customer = await customerId(s, b.name), own = (o.lines ?? b.lines).some(l => l[0] === "white") ? await coffeeId(s, Object.keys(OWN)[0]) : "";
    const locations = o.site ? (await s.db.prepare("SELECT json_extract(data,'$.locations') AS places FROM wholesale_preview WHERE kind='customer' AND id=?").bind(customer).first<{ places: string }>())!.places : "[]";
    await s.call("tilly.marsh", "POST", "staff/api/staff-orders/orders", {
      requestId: await s.uuid("order:" + o.key), customerId: customer, source: o.source ?? "Email", emailCustomer: false, onTab: !!o.tab,
      lines: (o.lines ?? b.lines).map(([coffee, pack, grind, quantity]) => ({ productId: coffee === "white" ? own : coffee, pack, grind, quantity })),
      delivery: o.method ?? b.method ?? "Delivery", locationId: o.site ? JSON.parse(locations)[o.site].id : "primary", reference: o.reference ?? "", customerNote: o.note ?? "",
    });
    row = (await rowOf(s, id))!;
  }
  if (row.data.createdAt > placed + 60_000 || (o.past && row.data.status === "New")) {
    const data = { ...row.data, createdAt: placed, date: s.day(-o.back) } as Record<string, any>;
    if (!o.source) { delete data.takenFor; delete data.createdName; } // as if ordered on the site
    if (data.tab) data.tab = { ...data.tab, at: placed };
    let changed = placed;
    if (o.past) {
      changed = s.at(s.day(Math.min(0, 1 - o.back)), "14:30");
      Object.assign(data, { status: "Dispatched", dispatchedAt: changed, dispatchedBy: o.back % 2 ? "Tilly Marsh" : "Fergus Holt" });
      if (o.tracking) data.trackingUrl = "https://tracking.example.com/SAMPLE-" + o.key;
    }
    await s.db.prepare("UPDATE wholesale_preview SET data=?, updated_at=? WHERE kind='order' AND id=? AND version=?").bind(JSON.stringify(data), changed, id, row.version).run();
    row.data = data;
  }
};

/** The stage a recent order has reached, through the same routes the staff page and Admin use. */
const stage = (o: Sale) => async (s: Seeder) => {
  const id = await orderId(s, o.key);
  const row = (await rowOf(s, id))!;
  if (row.data.status === o.status && !(o.every && !row.data.standing)) return;
  let version = row.version;
  if (o.every && !row.data.standing) {
    const saved = await s.call("", "PATCH", `admin/api/admin/wholesale/orders/${id}`, { ifVersion: version, customerId: row.data.customerId, status: row.data.status, note: "", trackingUrl: "", schedule: { dispatchDate: standingDay(s, o), every: o.every } });
    version = saved.order.version;
  }
  if (row.data.status !== o.status) await s.call(o.status === "Cancelled" ? "" : "fergus.holt", "PATCH", `${o.status === "Cancelled" ? "admin/api/admin/wholesale" : "staff/api/staff-orders"}/orders/${id}`,
    { ifVersion: version, customerId: row.data.customerId, status: o.status, note: "", trackingUrl: o.tracking ? "https://tracking.example.com/SAMPLE-" + o.key : "" }, { mail: o.mail });
};
/** Monthly orders go out on the 1st to the 28th. */
const standingDay = (s: Seeder, o: Sale) => { let day = s.day(o.status === "Dispatched" ? 0 : 2); while (o.every === "month" && Number(day.slice(8)) > 28) day = addDays(day, 1); return day; };

async function partPacked(s: Seeder) {
  const id = await orderId(s, "preparing-1"), row = (await rowOf(s, id))!;
  if (!row.data.packedLines?.length) await s.call("fergus.holt", "PATCH", `staff/api/staff-orders/orders/${id}/packing`, { ifVersion: row.version, packedLines: [0] });
}
async function boxes(s: Seeder) {
  const id = await orderId(s, "big"), row = (await rowOf(s, id))!;
  if (await s.db.prepare("SELECT 1 FROM wholesale_royal_mail_box_plans WHERE order_id=?").bind(id).first()) return;
  const half = row.data.lines.map((l: { quantity: number }) => l.quantity / 2);
  await s.call("", "PUT", `admin/api/admin/wholesale/orders/${id}/shipping/boxes`, { ifVersion: row.version, planVersion: null, weights: [21600, 21600], contents: [half, half] });
}
async function clearedTab(s: Seeder) {
  const customer = await customerId(s, "Tide Table"), first = await rowOf(s, await orderId(s, "tab-1"));
  if (first!.data.tabClearedId) return;
  const orderIds = await Promise.all(["tab-1", "tab-2"].map(key => orderId(s, key)));
  const { results } = await s.db.prepare("SELECT id FROM wholesale_preview WHERE kind='order' AND json_extract(data,'$.customerId')=? AND json_extract(data,'$.tab') IS NOT NULL AND json_extract(data,'$.tabClearedId') IS NULL AND json_extract(data,'$.status')<>'Cancelled'").bind(customer).all<{ id: string }>();
  await s.call("marlow.finch", "POST", `staff/api/staff-orders/tabs/${customer}/clear`, { orderIds, seen: results.map(r => r.id) });
}

/** One order placed by a business itself on the ordering site, asking for it to be repeated. */
async function ownOrder(s: Seeder) {
  const name = "Moss and Mortar", id = await orderId(s, "own");
  if (await rowOf(s, id)) return;
  const token = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, "0")).join("");
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))].map(b => b.toString(16).padStart(2, "0")).join("");
  const account = await s.uuid("account:" + username(name));
  await s.db.prepare("INSERT INTO wholesale_sessions (hash, account_id, session_ver, expires_at) SELECT ?, id, session_ver, ? FROM wholesale_accounts WHERE id=?").bind(hash, Date.now() + 600_000, account).run();
  const options = { cookie: "sf_wholesale_session=" + token };
  const session = await s.call("", "GET", "wholesale/api/wholesale/catalogue", undefined, options);
  const line = (coffee: string, quantity: number) => ({ productId: coffee, pack: "kilo", grind: "beans", quantity, price: session.products.find((p: { id: string }) => p.id === coffee).prices.kilo });
  await s.call("", "POST", "wholesale/api/wholesale/orders", { requestId: await s.uuid("order:own"), customerVersion: session.customer.version, orderingIdentity: session.me.id, locationId: "primary",
    lines: [line("twin-peaks", 5), line("half-caff", 2)], delivery: "Delivery", reference: "", customerNote: "Same again every fortnight, please.", standingRequest: { every: 2 } }, { ...options, mail: true });
  await s.db.prepare("DELETE FROM wholesale_sessions WHERE hash=?").bind(hash).run();
}

async function onHold(s: Seeder) {
  for (const b of BUSINESSES.filter(x => x.hold)) await s.db.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.status','On hold','$.note','Sample: on hold until the last invoice is settled.'), version=version+1 WHERE kind='customer' AND json_extract(data,'$.business')=? AND json_extract(data,'$.status')='Active'").bind(b.name).run();
}

async function notices(s: Seeder) {
  const alerts = await s.call("", "GET", "admin/api/admin/wholesale/order-emails");
  if (!alerts.version) await s.call("", "PUT", "admin/api/admin/wholesale/order-emails", { ifVersion: 0, enabled: true, to: ["orders@strangers-sample.example.com"], confirmCustomers: true });
  const now = await s.call("", "GET", "admin/api/admin/wholesale/announcement"), version = now.version ?? now.announcement?.version ?? 0;
  if (!version) await s.call("", "PUT", "admin/api/admin/wholesale/announcement", { ifVersion: 0, enabled: true, title: "Sample announcement", message: "This is a made-up notice for the staging site.\nOrders placed here go nowhere.", tone: "info", from: "", until: "" });
}

/* ---------- invoices ---------- */

const INVOICED = ["Harbour Lamp Cafe", "Paper Kite Bakery", "Copper Fox Kitchen", "Larkspur Hotel", "Moss and Mortar", "Little Acorn Cafe"], NEVER_PAID = ["Copper Fox Kitchen", "Larkspur Hotel", "Little Acorn Cafe"];
const INVOICES = 14, UNPAID_DAYS = 40;

async function invoiceSettings(s: Seeder) {
  const now = await s.call("", "GET", "admin/api/admin/wholesale/invoice-settings");
  const version = now.version ?? now.settings?.version ?? 0;
  if (!version) await s.call("", "PUT", "admin/api/admin/wholesale/invoice-settings", { ifVersion: 0, seller: { legalName: "Strangers Sample Supplies", address: "1 Sample Yard\nSampleton ZZ1 1AA", vatNumber: "SAMPLE-ONLY", companyNumber: "SAMPLE", email: "accounts@strangers-sample.example.com", phone: "01632 960100" },
    priceBasis: "exclusive", vatRates: [{ id: "zero", label: "Zero rated", basisPoints: 0 }, { id: "standard", label: "Standard 20%", basisPoints: 2000 }], defaultCoffeeRateId: "zero", deliveryRateId: "standard", invoicePrefix: "SAMPLE", firstInvoiceNumber: 1001, paymentInstructions: "Sample invoice for staging. Please don't pay it.", confirmed: true });
}
const inBusinesses = "json_extract(c.data,'$.business') IN (SELECT value FROM json_each(?))";
/** Invoices the oldest dispatched order of the last four months that has none, dated the day it went out. A couple are
 *  left for Unbilled dispatches. */
async function invoice(s: Seeder) {
  if ((await s.db.prepare("SELECT COUNT(*) AS n FROM wholesale_invoices").first<{ n: number }>())!.n >= INVOICES) return;
  const row = await s.db.prepare(`SELECT o.id, o.version, json_extract(o.data,'$.dispatchedAt') AS at FROM wholesale_preview o JOIN wholesale_preview c ON c.kind='customer' AND c.id=json_extract(o.data,'$.customerId')
    WHERE o.kind='order' AND json_extract(o.data,'$.status')='Dispatched' AND json_extract(o.data,'$.dispatchedAt')>? AND ${inBusinesses}
      AND NOT EXISTS (SELECT 1 FROM wholesale_invoice_coverage i WHERE i.order_id=o.id) ORDER BY at, o.id LIMIT 1`).bind(s.at(s.day(-120), "00:00"), JSON.stringify(INVOICED)).first<{ id: string; version: number; at: number }>();
  if (!row) return;
  const { version } = (await s.db.prepare("SELECT version FROM wholesale_invoice_settings WHERE id=1").first<{ version: number }>())!;
  const day = new Date(row.at).toISOString().slice(0, 10);
  await s.call("", "POST", `admin/api/admin/wholesale/orders/${row.id}/invoice`, { orderVersion: row.version, settingsVersion: version, invoiceDate: day, supplyDate: day });
  await s.db.prepare("UPDATE wholesale_invoices SET issued_at=? WHERE order_id=?").bind(row.at + 3_600_000, row.id).run();
}
/** Marks the oldest unpaid invoice paid, leaving some businesses behind and recent ones not due yet. */
async function pay(s: Seeder) {
  const row = await s.db.prepare(`SELECT i.seq, i.invoice_number AS number, i.payment_version AS version, json_extract(i.data,'$.invoiceDate') AS day FROM wholesale_invoices i JOIN wholesale_preview c ON c.kind='customer' AND c.id=i.customer_id
    WHERE i.paid=0 AND json_extract(i.data,'$.invoiceDate')<? AND NOT ${inBusinesses} ORDER BY i.seq LIMIT 1`).bind(s.day(-UNPAID_DAYS), JSON.stringify(NEVER_PAID)).first<{ seq: number; number: string; version: number; day: string }>();
  if (row) await s.call("", "PATCH", `admin/api/admin/wholesale/invoices/${row.seq}/payment`, { ifVersion: row.version, paid: true, paidDate: addDays(row.day, 12), reference: "Bank transfer " + row.number });
}
/** Part payments only ever come from QuickBooks, which staging can't be connected to, so this is the row it would leave. */
async function partPaid(s: Seeder) {
  const row = await s.db.prepare(`SELECT i.seq, json_extract(i.data,'$.totals.grossPence') AS gross, json_extract(i.data,'$.dueDate') AS due FROM wholesale_invoices i JOIN wholesale_preview c ON c.kind='customer' AND c.id=i.customer_id
    WHERE i.paid=0 AND json_extract(c.data,'$.business')='Larkspur Hotel' ORDER BY i.seq LIMIT 1`).first<{ seq: number; gross: number; due: string }>();
  if (!row) return;
  const at = Date.now(), paid = Math.round(row.gross * 0.4);
  await s.insert("quickbooks_exports", ["environment", "realm_id", "company_name", "company_vat", "invoice_id", "request_id", "fingerprint", "payload", "payload_hash", "source_hash", "created_by", "preview", "profiles", "connection_generation", "mapping_version", "state", "remote_id", "created_at", "updated_at"],
    [["production", "sample-company", "Sample company", "", row.seq, "sample-" + row.seq, "sample", "{}", "sample", "sample", s.admin.id, "{}", "[]", "sample", 1, "linked", "sample-" + row.seq, at, at]]);
  await s.db.prepare(`INSERT OR IGNORE INTO quickbooks_observations (export_id, status, outstanding_pence, paid_pence, read_started_at, observed_at, due_date)
    SELECT id, 'part-paid', ?, ?, ?, ?, ? FROM quickbooks_exports WHERE realm_id='sample-company' AND invoice_id=?`).bind(row.gross - paid, paid, at, at, row.due, row.seq).run();
}

/* ---------- email orders ---------- */

async function emailOrders(s: Seeder) {
  const at = s.at(s.today, "08:05");
  await s.insert("email_order_settings", ["id", "data", "version", "updated_at"], [[1, JSON.stringify({ enabled: true, trial: false, address: "orders@strangers-sample.example.com", dailyNeurons: 8000 }), 1, at]]);
  const mail = async (key: string, b: string, minutes: number, subject: string, body: string, draft: Record<string, unknown>, problems: string[], state: string, closed?: string) => {
    const { contact } = BUSINESSES.find(x => x.name === b)!, received = at - minutes * 60_000;
    return ["sample-" + key, received, `<sample-${key}@example.com>`, `orders@${slug(b)}.example.com`, contact, subject, body, 1, await customerId(s, b), state,
      JSON.stringify({ lines: [], unmatched: [], delivery: "Delivery", deliveryFrom: "previous", locationId: "primary", locationFrom: "previous", reference: "", customerNote: "", summary: subject, fromPrevious: ["Delivery"], problems, ...draft }), JSON.stringify(problems), closed ? "Automatic" : null, closed ? received : null, closed ?? null, received];
  };
  const line = (productId: string, pack: Pack, quantity: number, said: string, coffee = "sure") => ({ productId, pack, grind: "beans", quantity, said, packFrom: "email", grindFrom: "previous", coffee });
  await s.insert("email_orders", ["id", "received_at", "message_id", "from_addr", "from_name", "subject", "body", "verified", "customer_id", "state", "draft", "problems", "dismissed_by", "dismissed_at", "dismissed_reason", "updated_at"], [
    await mail("1", "Harbour Lamp Cafe", 20, "Coffee order for this week", "Hello,\n\nCould we have 8 x 1kg Bom Jesus please, usual delivery.\n\nThanks,\nMina", { lines: [line("brazil", "kilo", 8, "8 x 1kg Bom Jesus")] }, [], "waiting"),
    await mail("2", "Copper Fox Kitchen", 75, "Order", "Hi, 3kg of Fine City and a couple of bags of the fruity one please. Wren", { lines: [line("fine-city", "kilo", 3, "3kg of Fine City")], unmatched: [{ said: "the fruity one", quantity: 2 }], delivery: "Roastery collection" }, ["Couldn't match \"the fruity one\" to a coffee."], "attention"),
    await mail("3", "Larkspur Hotel", 190, "Re: your last invoice", "Thanks, received. Hugo", {}, [], "dismissed", "Not an order (checked automatically)"),
  ]);
}

/* ---------- Sales reports, Roasting Hub and Customers ---------- */

const OLD_PRODUCTS: Record<string, { coffee: string | null; title: string; pack: string; grams: number; price: number }> = {
  "Sample Brazil 1kg": { coffee: "brazil", title: "Brazil Fazenda Bom Jesus Natural", pack: "kilo", grams: 1000, price: 1700 },
  "Sample House 1kg": { coffee: "house", title: "House Blend", pack: "kilo", grams: 1000, price: 1700 },
  "Sample Decaf 250g": { coffee: "decaf", title: "Decaf Colombia San Lorenzo", pack: "quarter", grams: 250, price: 520 },
  "Sample carriage": { coffee: null, title: "Sample carriage", pack: "ignore", grams: 0, price: 620 },
};
/** Sales from before the orders above, as an imported QuickBooks report would hold them. */
async function salesHistory(s: Seeder) {
  const rows: (string | number)[][] = [], importId = await s.uuid("sales-import"), names = Object.entries(OLD_PRODUCTS);
  for (let back = 370, n = 0; back <= 730; back += 9, n++) {
    const customer = BUSINESSES[n % 6].name, [product, { price }] = names[n % 3], qty = 4 + (n * 5) % 7 + (Math.floor(back / 60) % 3) * 2;
    rows.push([await s.id("sale:" + n), importId, s.day(-back), customer, product, qty, qty * price, "OLD-" + (2000 + n), "Invoice"]);
    if (n % 4 === 0) rows.push([await s.id("carriage:" + n), importId, s.day(-back), customer, "Sample carriage", 1, 620, "OLD-" + (2000 + n), "Invoice"]);
  }
  const at = s.at(s.today, "07:00");
  await s.insert("sales_history", ["id", "import_id", "date", "customer", "product", "qty", "pence", "doc", "kind"], rows);
  await s.insert("sales_history_products", ["product", "data", "reviewed", "updated_at"], names.map(([product, { price, ...data }]) => [product, JSON.stringify(data), 1, at]));
  await s.insert("sales_history_imports", ["id", "file_name", "imported_at", "imported_by", "rows", "first_date", "last_date"], [[importId, "sample-sales-by-product.xlsx", at, "Sample data", rows.length, rows.at(-1)![2], rows[0][2]]]);
}

const SHOPS: [string, string, string][] = [["dove", "Dove Street", "demand"], ["pottergate", "Pottergate", "view"], ["asg", "All Saints Green", "view"]];
const SHOP_PRODUCTS: [string, string, string, number, number][] = [["Brazil 250g", "brazil", "Brazil Fazenda Bom Jesus Natural", 250, 950], ["House Blend 250g", "house", "House Blend", 250, 900], ["Idido 250g", "ethiopia", "Ethiopia Idido Anaerobic Natural", 250, 1450]];
/** Shop till sales, by day, as Zettle's receipts would add up to. Weekly amounts put on one day each keep it small. */
async function shopSales(s: Seeder) {
  const at = s.at(s.today, "07:00"), sites = await Promise.all(SHOPS.map(async ([key, name, role]) => [await s.uuid("shop:" + key), name, role, at, "Sample data"]));
  await s.insert("shop_sales_sites", ["uuid", "name", "role", "updated_at", "updated_by"], sites);
  await s.insert("shop_sales_products", ["product", "data", "reviewed", "updated_at"], SHOP_PRODUCTS.map(([product, coffee, title, grams]) => [product, JSON.stringify({ coffee, title, pack: "quarter", grams }), 1, at]));
  const rows: (string | number)[][] = [];
  for (let back = 1; back <= 420; back += back < 62 ? 1 : 7) for (const [i, site] of sites.entries()) for (const [j, [product, , , , price]] of SHOP_PRODUCTS.entries()) {
    const qty = Math.max(1, Math.round((2 + (back * 3 + i * 5 + j * 7) % 6) * (i ? 0.6 : 1))) * (back < 62 ? 1 : 6);
    if (back < 62 && (back + i + j) % 4 === 0) continue;
    rows.push([s.day(-back), site[0] as string, product, qty, qty * price]);
  }
  await s.insert("shop_sales_days", ["day", "site", "product", "qty", "pence"], rows);
  await s.db.prepare("UPDATE shop_sales_sync SET next_day=?, refreshed_at=?, last_run=?, last_error=NULL WHERE id=1").bind(s.today, at, at).run();
}

const key = (name: string) => "sample-roasting-" + name;
const roast = (body: (s: Seeder) => Promise<Record<string, unknown>>, name: string) => async (s: Seeder) => {
  if (!await s.db.prepare("SELECT 1 FROM roasting_events WHERE request_id=?").bind(key(name)).first()) await s.call("", "POST", "admin/api/admin/roasting", { requestId: key(name), ...await body(s) });
};
const lot = (coffee: string, code: string, grams: number) => roast(async () => ({ action: "lot", coffee, code, supplier: "Sample Green Importers", grams }), "lot-" + code);
const batch = (code: string, name: string, status: string, note: string) => roast(async s => {
  const row = (await s.db.prepare("SELECT id, version FROM roasting_lots WHERE code=?").bind(code).first<{ id: string; version: number }>())!;
  return { action: "batch", lotId: row.id, ifVersion: row.version, greenGrams: 10000, roastedGrams: 8400, status, note };
}, name);
/** Counted last: anything roasted, ordered or dispatched afterwards would mark a count as out of date. */
const count = (coffee: string, grams: number) => roast(async s => ({ action: "stock", coffee, grams, countedDay: ukToday(),
  ifVersion: (await s.db.prepare("SELECT revision FROM roasting_stock_state WHERE coffee=?").bind(coffee).first<{ revision: number }>())?.revision ?? 0 }), "count-" + coffee);
const ukToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

const CRM = ["workspace", "sources.wholesale", "sync.schedule", "overview", "customers", "account.tasks", "account.prices", "account.standing", "account.billing", "account.people", "account.access", "account.ledger", "account.shipping", "account.tab",
  "account.rules", "account.buying", "account.support", "account.onboarding", "account.service", "account.preferences", "insights", "followups", "activity", "segments", "drafts", "drafts.assist", "messages"];
const switchOn = (ids: string[]) => (s: Seeder) => s.insert("crm_features", ["id", "enabled", "changed_at", "revision"], ids.map(id => [id, 1, s.at(s.today, "07:00"), 1]));
/** Shop customers live on the shop's own service, which staging can't reach, so these stand in for a finished refresh. */
async function shoppers(s: Seeder) {
  await switchOn(["sources.consumer"])(s);
  const rows = await Promise.all(["Ivy Sample", "Ned Example", "Orla Sample", "Perry Example", "Quinn Sample", "Ruth Example", "Seth Sample", "Thea Example"].map(async (name, i) => {
    const orders = [...Array(1 + (i * 3) % 5).keys()].map(k => ({ reference: `SAMPLE-${i + 1}0${k + 1}`, at: s.at(s.day(-(4 + i * 3 + k * 24)), "19:10"), status: k ? "fulfilled" : i % 3 ? "fulfilled" : "paid", totalPence: 1250 + i * 175 + k * 90, test: true, payment: "test", netPaidPence: null }));
    return ["consumer", 1, await s.uuid("shopper:" + name), name, name.toLowerCase(), name.toLowerCase().replace(" ", ".") + "@example.com", "active", orders.length, orders[0].at, null, null, JSON.stringify(orders)];
  }));
  await s.insert("crm_profiles", ["source", "generation", "external_id", "name", "sort_name", "email", "status", "order_count", "last_order_at", "net_paid_pence", "outstanding_pence", "orders_json"], rows);
  await s.db.prepare("UPDATE crm_sources SET active_generation=1, generation=1, last_sync_at=?, next_attempt_at=?, error=NULL WHERE id='consumer' AND active_generation=0").bind(Date.now(), Date.now() + 900_000).run();
}

async function reports(s: Seeder) {
  const { refreshInsights } = await import("./insights");
  await refreshInsights(s.env);
}

export const tradeUnits = (): Unit[] => [
  ...BUSINESSES.map((b, n) => ({ label: "Wholesale: " + b.name, run: business(b, n) })), { label: "Wholesale: an application", run: applicant },
  { label: "Wholesale: coffees", run: coffees }, { label: "Wholesale: notices", run: notices },
  ...[...history(), ...RECENT].map(o => ({ label: "Orders: " + o.to, run: sale(o) })),
  ...RECENT.filter(o => !o.past && (o.status !== "New" || o.every)).map(o => ({ label: "Orders: moving them on", run: stage(o) })),
  { label: "Orders: packing", run: partPacked }, { label: "Orders: boxes", run: boxes }, { label: "Orders: tabs", run: clearedTab }, { label: "Orders: one from the ordering site", run: ownOrder }, { label: "Wholesale: on hold", run: onHold },
  { label: "Invoices", run: invoiceSettings }, ...Array.from({ length: INVOICES }, () => ({ label: "Invoices", run: invoice })), ...Array.from({ length: INVOICES / 2 }, () => ({ label: "Invoices: payments", run: pay })), { label: "Invoices: payments", run: partPaid },
  { label: "Email orders", run: emailOrders }, { label: "Sales reports: last year", run: salesHistory }, { label: "Sales reports: shop sales", run: shopSales },
  { label: "Roasting: green coffee", run: lot("brazil", "SAMPLE-BR-1", 60000) }, { label: "Roasting: green coffee", run: lot("house", "SAMPLE-HB-1", 45000) }, { label: "Roasting: green coffee", run: lot("colombia", "SAMPLE-CO-1", 9000) },
  { label: "Roasting: batches", run: batch("SAMPLE-BR-1", "batch-one", "released", "") }, { label: "Roasting: batches", run: batch("SAMPLE-HB-1", "batch-two", "held", "Sample: waiting for a cupping.") },
  { label: "Customers", run: switchOn(CRM) }, { label: "Customers", run: s => s.call("", "POST", "admin/api/admin/crm/sync", {}) }, { label: "Customers", run: shoppers },
  ...([["brazil", 14000], ["house", 6000], ["colombia", 2500], ["decaf", 4000], ["fine-city", 9000]] as const).map(([c, g]) => ({ label: "Roasting: stock", run: count(c, g) })),
  { label: "Sales reports", run: reports },
];
