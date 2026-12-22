// Made-up emails and PDFs of every kind Strangers sends, built from the real code with nothing sent anywhere.
// test/paper-words.test.mjs checks their words, figures and links against test/fixtures/paper-words.json.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const { build } = createRequire(import.meta.url)("esbuild");
const HERE = fileURLToPath(new URL("..", import.meta.url));

const ENTRY = `
export * as rota from "./src/email/templates";
export { weeklyEmail } from "./src/email/weekly";
export * as orders from "./src/email/orders";
export { handleUnsubscribe } from "./src/email/unsubscribe";
export { crmOccasions, crmExampleContext, renderCrmMessage } from "./src/crmMessages";
export { resetEmail } from "./src/wholesaleReset";
export { inviteEmail } from "./src/wholesaleImport";
export { sendRetailAccountMail } from "./src/retailAccountMail";
export { renderWholesaleInvoicePdf, accountStatementPdf } from "./src/wholesaleInvoicePdf";
export { consumerReceiptPdf } from "./src/consumerReceiptPdf";
export { consumerReceiptFromOrder } from "./src/consumerReceipt.js";
export { paymentReceiptPdf, adjustmentPdf } from "./src/invoicing/documentPdfs";
`;
const STUB = { name: "stub", setup(b) {
  b.onResolve({ filter: /^cloudflare:/ }, ({ path }) => ({ path, namespace: "stub" }));
  b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export class WorkerEntrypoint {} export class DurableObject {} export class WorkflowEntrypoint {} export const env = {};" }));
} };

export async function load(root = HERE) {
  const out = await build({ stdin: { contents: ENTRY, resolveDir: root, loader: "ts" }, bundle: true, write: false, platform: "node",
    format: "esm", logLevel: "silent", plugins: [STUB], loader: { ".wasm": "empty" } });
  return import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
}

const LINKS = { rota: "https://rota.example.test/", prefs: "https://rota.example.test/#avail", unsubscribe: "https://staff.example.test/email/unsubscribe?t=abc.def&x=1" };
const NAME = "Ada O'Example", BUSINESS = "Café <Lune> & \"Sons\"";
const shift = (day, start, end, site, siteName, hours, extra = {}) => ({ id: `s-${day}-${start}`, day, start, end, site, siteName, job: "", hours, with: [], ...extra });
const WEEK = "2026-11-09";
const SHIFTS = [
  shift("2026-11-09", "07:30", "15:30", "roastery", "Roastery", 7.5, { job: "opens" }),
  shift("2026-11-10", "09:00", "17:00", "cafe", "Cafe", 7.5, { job: "closes", with: ["Bo", "Cy", "Di"] }),
  shift("2026-11-11", "08:15", "13:00", "asg", "ASG", 4.75),
  shift("2026-11-12", "10:00", "16:20", "factory", "Factory", 6.33),
  shift("2026-11-14", "22:00", "02:00", "office", "Office", 4, { with: ["Bo"] }),
];
const times = (start, end, breakMins) => ({ start, end, breakMins });

function rotaEmails({ rota: r, weeklyEmail }) {
  const week = { name: NAME, week: WEEK, shifts: SHIFTS, contractMin: 16, contractMax: 40, links: LINKS };
  const admin = { name: "Eve Admin", links: LINKS };
  const span = (from, to, fromTime = null, toTime = null) => ({ from, to, fromTime, toTime });
  const claim = { who: NAME, day: "2026-11-10", siteName: "Cafe", claimed: times("09:00", "18:30", 30), extraHours: 1.5, reason: "Late delivery <crates> & stock count" };
  const item = (tag, title) => ({ tag, title, detail: "Fridge 2 read 9°C on Monday · nothing written & signed", action: "Open it", href: "https://staff.example.test/#today" });
  const stats = { signed: 5, open: 7, signedPrev: 7, openPrev: 7, out: 2, outPrev: 4, deliveries: 12, rejected: 1, rejectedNote: "Milk too warm" };
  const weekly = { name: NAME, week: "2026-11-02", sites: ["Roastery", "Cafe", "ASG", "Factory"], employeeDetails: true,
    urgent: [item("Temps", "Fridge 2 was out of range at the Cafe"), item("Urgent", "Dishwasher leaking")],
    thisWeek: [item("Diary", "Two days weren't signed off"), item("Cleaning", "Descale the coffee machine"), item("Other", "Something else")],
    toPlan: [item("Rota", "Next week isn't published"), item("Review", "4-weekly review due"), item("Checks", "Probe check")],
    grid: [{ name: "Roastery", inUse: true, cells: ["ok", "ok", "miss", "warn", "ok", "ok", "closed"] }, { name: "Cafe", inUse: true, cells: ["ok", "ok", "ok", "ok", "ok", "ok", "ok"] }, { name: "Factory", inUse: false, cells: [] }],
    stats, also: [["Training to do", "3 people"], ["Reviews", "Up to date"]] };
  const one = SHIFTS.slice(0, 1);
  const change = (kind, s, was) => ({ kind, shift: s, ...(was ? { was } : {}) });
  const out = {
    "rota published": r.publishedEmail(week),
    "rota published, one shift": r.publishedEmail({ ...week, shifts: one, contractMin: 8, contractMax: 8 }),
    "rota changed": r.changedEmail({ ...week, by: "Eve Admin", changes: [change("added", SHIFTS[1]), change("moved", SHIFTS[2], "09:00–13:00"), change("removed", shift("2026-11-13", "07:30", "12:00", "cafe", "Cafe", 4.5))] }),
    "rota changed, none left": r.changedEmail({ ...week, shifts: [], contractMin: null, contractMax: null, by: "Eve Admin", changes: [change("removed", SHIFTS[0])] }),
  };
  for (const role of ["asker", "taker"]) for (const kind of ["cover", "claim"]) for (const approved of [true, false]) {
    out[`rota ${kind} ${role} ${approved ? "approved" : "declined"}`] = r.requestEmail({ name: NAME, role, kind, approved, shift: SHIFTS[0], by: "Eve Admin", links: LINKS });
  }
  Object.assign(out, {
    "time off approved": r.timeOffEmail({ name: NAME, from: "2026-12-01", to: "2026-12-04", approved: true, by: "Eve Admin", links: LINKS }),
    "time off declined": r.timeOffEmail({ name: NAME, from: "2026-12-01", to: "2026-12-01", approved: false, by: "Eve Admin", links: LINKS }),
    "leave dates": r.leaveDatesEmail({ name: NAME, kind: "annual", pending: true, before: span("2026-12-01", "2026-12-04"), after: span("2026-12-08", "2026-12-08", "09:00", "13:00"), by: "Eve Admin", links: LINKS }),
    "extra hours claim": r.extraHoursClaimEmail({ ...admin, ...claim, kind: "longer", planned: times("09:00", "17:00", 30), reviewUrl: "https://admin.example.test/#requests" }),
    "extra hours claim, new shift": r.extraHoursClaimEmail({ ...admin, ...claim, kind: "extra", planned: null, reviewUrl: "https://admin.example.test/#requests" }),
    "extra hours approved": r.extraHoursDecidedEmail({ name: NAME, day: claim.day, siteName: "Cafe", approved: true, claimed: claim.claimed, final: times("09:00", "18:00", 0), extraHours: 1, note: "Thanks & well done", by: "Eve Admin", links: LINKS }),
    "extra hours declined": r.extraHoursDecidedEmail({ name: NAME, day: claim.day, siteName: "Cafe", approved: false, claimed: claim.claimed, final: null, extraHours: null, note: "Not agreed", by: "Eve Admin", links: LINKS }),
    "open shift": r.openShiftsEmail({ name: NAME, shifts: one, links: LINKS }),
    "open shifts": r.openShiftsEmail({ name: NAME, shifts: SHIFTS, links: LINKS }),
    "rota test": r.testEmail(admin),
    "holiday added": r.holidayAddedEmail({ name: NAME, quarter: "July to September 2026", days: 1.5, countedHours: 220.25, minimumHours: 120, extraHours: 100.25, accruedHours: 12.1, dayHours: 8, links: LINKS }),
    "holiday admin": r.holidayAdminEmail({ ...admin, people: [{ name: NAME, left: 6.5, stage: "3 months left", deadline: "2027-03-31", cutoff: "2027-03-12" }], quarter: "July to September 2026", manageUrl: "https://admin.example.test/#leave" }),
    "holiday admin, quarter only": r.holidayAdminEmail({ ...admin, people: [], quarter: "July to September 2026", manageUrl: "https://admin.example.test/#leave" }),
    "profile changed": r.profileChangedEmail({ ...admin, who: NAME, fields: ["phone number", "home address"], adminUrl: "https://admin.example.test/#people" }),
    "label replaced": r.labelReplacedEmail({ ...admin, who: NAME, business: BUSINESS, orderId: "WS-1", cancelled: "2 boxes, NDA", reason: "Two more bags <1 kg>", orderUrl: "https://staff.example.test/orders#WS-1" }),
    "monday summary": weeklyEmail(weekly, LINKS, "https://staff.example.test/"),
    "monday summary, all clear": weeklyEmail({ ...weekly, employeeDetails: false, sites: ["Cafe"], urgent: [], thisWeek: [], toPlan: [], also: [], grid: weekly.grid.slice(1, 2), stats: { ...stats, signed: 7, signedPrev: 7, out: 0, outPrev: 0, deliveries: 0, rejected: 0, rejectedNote: "" } }, LINKS, "https://staff.example.test/"),
  });
  for (const stage of ["half", "three", "final"]) out[`holiday reminder ${stage}`] = r.holidayReminderEmail({ name: NAME, stage, left: 8.5, deadline: "2027-03-31", canRequest: stage !== "three", links: LINKS });
  return out;
}

const ORDER = {
  id: "WS-0123456789ABCDEF0123456789ABCDEF", customerId: "c1", business: BUSINESS, createdAt: Date.UTC(2026, 10, 9, 9, 5), delivery: "Delivery",
  reference: "PO <42>", customerNote: "Leave by the side door.\nThanks & hello", pence: 26400, deliveryPence: 0, totalPence: 26400, grams: 7250,
  lines: [
    { title: "Brazil Fazenda Bom Jesus Natural", pack: "kilo", grindLabel: "Beans", quantity: 6, grams: 6000, price: 3700 },
    { title: "Decaf <House> Colombia", pack: "quarter", grindLabel: "Medium", grindHint: "Filter", quantity: 4, grams: 1000, price: 1050, decaf: true },
    { title: "Old bag", pack: "custom", packLabel: "Sample bag", grindLabel: "Coarse", grindHint: "Cafetiere and batch brewers", quantity: 1, grams: 250 },
  ],
  customerSnapshot: { name: BUSINESS, contact: "Flo O'Test", email: "orders@example.test", phone: "01603 000000", address: "1 Example Street\nNorwich", postcode: "NR1 0XX", deliveryNotes: "Ring the bell & wait" },
  paymentTerms: { label: "30 days from invoice", note: "Bank transfer" },
};

function orderEmails({ orders: o }) {
  const url = "https://staff.example.test/orders#" + ORDER.id, mine = "https://trade.example.test/#orders", day = "2026-11-19";
  const collect = { ...ORDER, delivery: "Roastery collection", customerNote: "", reference: "", deliveryPence: 0 };
  const bike = { ...ORDER, delivery: "Local bike delivery", deliveryPence: 744, totalPence: 27144 };
  const standing = { ...ORDER, dispatchDate: day, standing: { every: 2 }, previousRunId: "WS-OLD" };
  const asks = { ...ORDER, standingRequest: { every: "month", status: "requested" } };
  const box = (number, trackingNumber) => ({ number, count: 2, trackingNumber });
  const out = {
    "new order": o.buildOrderEmail(asks, url),
    "new order, entered by staff": o.buildOrderEmail({ ...collect, takenFor: { source: "Phone" }, createdName: "Gus Staff" }, url),
    "new order, standing": o.buildOrderEmail(standing, url),
    "new order, bike": o.buildOrderEmail({ ...bike, customerSnapshot: null }, url),
    "confirmation": o.buildCustomerConfirmation(asks, { showPrices: true, ordersUrl: mine }),
    "confirmation, no prices": o.buildCustomerConfirmation(collect, { showPrices: false, ordersUrl: mine }),
    "confirmation, bike": o.buildCustomerConfirmation(bike, { showPrices: true, ordersUrl: mine }),
    "shipped, tracked": o.buildDispatchEmail({ ...ORDER, trackingUrl: "https://track.example.test/abc?x=1&y=2" }, mine),
    "shipped, two boxes": o.buildDispatchEmail({ ...ORDER, deliveryParcels: [box(1, "AB123456789GB"), box(2, null)] }, mine),
    "shipped, no link": o.buildDispatchEmail({ ...ORDER, shippingDestination: { address: "9 Other Road", postcode: "NR2 0XX" } }, mine),
    "bike delivery": o.buildDispatchEmail(bike, mine),
    "collected": o.buildDispatchEmail(collect, mine),
    "ready to collect": o.buildReadyEmail({ ...collect, reference: "PO 7" }, mine),
  };
  for (const change of ["skipped", "once", "ongoing"]) out[`standing ${change}`] = o.buildStandingChangeEmail(standing, change, mine, "2026-12-03");
  for (const decision of ["approved", "declined"]) out[`standing request ${decision}`] = o.buildStandingRequestEmail({ ...asks, standing: { every: 4 } }, decision, mine, "2026-12-03");
  return out;
}

/** The ones built while sending: a stand-in provider and database, so the recipients and headers are checked too. */
async function sentEmails(all) {
  const sent = {}, realFetch = globalThis.fetch;
  let name = "";
  const statement = { bind: () => statement, first: async () => null, run: async () => ({ meta: { changes: 1 } }), all: async () => ({ results: [] }) };
  const env = { RESEND_API_KEY: "test", RESEND_API_URL: "https://mail.example.test/", DB: { prepare: () => statement, batch: async () => [] } };
  globalThis.fetch = async (_, { headers, body }) => {
    const { subject, html, text, ...rest } = JSON.parse(body);
    sent[name] = { subject, html, text, envelope: { ...rest, key: headers["idempotency-key"] } };
    return Response.json({ id: "mail_1" });
  };
  const run = (label, work) => { name = label; return work; };
  try {
    const o = all.orders, base = "https://staff.example.test/", order = { ...ORDER, dispatchDate: "2026-11-19" };
    await run("alert: customer changed", () => o.notifyCustomerChange(env, undefined, order, "once", base, "Ready"))();
    await run("alert: customer skipped", () => o.notifyCustomerChange(env, undefined, order, "skipped", base))();
    await run("alert: staff changed", () => o.notifyCustomerChange(env, undefined, order, "ongoing", base, "Preparing", "Gus Staff"))();
    await run("courier reply", () => o.notifyCourierReply(env, { orderId: ORDER.id, business: BUSINESS, matched: "only", text: "Yes <4pm>\nis fine", sentAt: Date.UTC(2026, 10, 9, 11, 4) }, base))();
    await run("courier reply, no order", () => o.notifyCourierReply(env, { orderId: null, business: null, matched: "none", text: "OK", sentAt: Date.UTC(2026, 6, 9, 11, 4) }, base))();
    await run("trade application", () => o.notifyApplication(env, { business: BUSINESS, contact: "Flo O'Test", email: "flo@example.test", accountsEmail: "accounts@example.test", phone: "01603 000000", address: "1 Example Street\nNorwich\nNR1 0XX", at: Date.UTC(2026, 10, 9, 11, 4) }, "https://admin.example.test/#overview"))();
    for (const kind of ["verify", "reset"]) await run("shop account " + kind, () => all.sendRetailAccountMail(env, "https://shop.example.test", kind, "flo@example.test", "tok-1"))();
  } finally { globalThis.fetch = realFetch; }
  return sent;
}

export async function emails(all) {
  const out = { ...rotaEmails(all), ...orderEmails(all),
    "wholesale invite": all.inviteEmail(BUSINESS, "Flo O'Test", "https://trade.example.test/sign-in?invite=tok&x=1"),
    "wholesale invite, no contact": all.inviteEmail(BUSINESS, "", "https://trade.example.test/sign-in?invite=tok"),
    "wholesale reset": all.resetEmail(BUSINESS, "Flo O'Test", "flo.test", "https://trade.example.test/sign-in?reset=tok&x=1") };
  for (const { id } of all.crmOccasions) {
    out["crm " + id] = all.renderCrmMessage(id, "email", all.crmExampleContext(id));
    out["crm " + id + ", no details"] = all.renderCrmMessage(id, "email", {});
  }
  out["crm written by hand"] = all.renderCrmMessage("general", "email", { subject: "The <roastery> & you", body: "Hello there.\nSecond line.\n\nA <new> coffee." });
  return Object.assign(out, await sentEmails(all));
}
export const calendar = ({ rota }) => rota.shiftsCalendar(SHIFTS, LINKS.rota).replace(/DTSTAMP:\w+/g, "DTSTAMP:now");

/* ---------- PDFs ---------- */

const issuedAt = Date.UTC(2026, 10, 9, 14, 25, 17);
const INVOICE = {
  id: 42, number: "INV-2026-000042", orderId: "WS-1", customerId: "c1", orderReference: "PO-42", invoiceDate: "2026-11-09", supplyDate: "2026-11-08", issuedAt, issuedBy: "Eve Admin",
  seller: { legalName: "Example Coffee Limited", address: "10 Example Street\nNorwich\nNR1 0XX", vatNumber: "GB000000000", companyNumber: "00000000", email: "accounts@example.test", phone: "01603 000000" },
  billTo: { name: "Café Exemple Limited", address: "20 Buyer Street\nNorwich", postcode: "NR2 0XX", vatNumber: "GB111111111" },
  deliveryLocation: { id: "primary", name: "Riverside café", address: "30 Riverside Road", postcode: "NR3 0XX" }, priceBasis: "inclusive",
  lines: [
    { kind: "coffee", description: "Brazil Natural", quantity: 2, unitPricePence: 3700, rateId: "standard", rateLabel: "Standard rate", vatBasisPoints: 2000, netPence: 6167, vatPence: 1233, grossPence: 7400, packLabel: "1 kg bag", grindLabel: "Beans" },
    { kind: "delivery", description: "Delivery", quantity: 1, unitPricePence: 600, rateId: "zero", rateLabel: "Zero rate", vatBasisPoints: 0, netPence: 600, vatPence: 0, grossPence: 600 },
  ],
  totals: { netPence: 6767, vatPence: 1233, grossPence: 8000 },
  vatBreakdown: [
    { rateId: "standard", label: "Standard rate", basisPoints: 2000, netPence: 6167, vatPence: 1233, grossPence: 7400 },
    { rateId: "zero", label: "Zero rate", basisPoints: 0, netPence: 600, vatPence: 0, grossPence: 600 },
  ],
  paymentTerms: { id: "net-14", label: "14 days from invoice", note: "Use the invoice number as your payment reference." },
  paymentInstructions: "Example Bank\nSort code: 00-00-00\nAccount number: 00000000", dueDate: "2026-11-23", orderVersion: 3, settingsVersion: 2,
  payment: { status: "unpaid", paid: false, paidDate: null, reference: "", version: 0, outstandingPence: 8000 },
};
const LEDGER = { id: 42, number: INVOICE.number, invoiceDate: "2026-11-09", totalPence: 8000, balancePence: 0, appliedPence: 8000, checkedAt: Date.UTC(2026, 10, 23, 15),
  source: "QuickBooks", status: "paid", adjustments: [], payments: [{ date: "2026-11-12", amountPence: 3000 }, { date: "2026-11-20", amountPence: 5000 }] };
const line = (number, dueDate, balancePence, extra = {}) => ({ number, dueDate, balancePence, invoiceDate: "2026-06-12", totalPence: 25000, appliedPence: balancePence === null ? null : 25000 - balancePence,
  source: "QuickBooks", checkedAt: Date.UTC(2026, 5, 30, 23), orderId: "WS-1", voided: 0, ...extra });
const statement = (lines) => ({ asAt: Date.UTC(2026, 5, 30, 23, 15), periodStart: "2026-07-01", business: "Juniper Example · Market", address: "11 Example Lane", postcode: "NR1 0XX", seller: "Example Coffee Ltd", recipient: "x",
  lines, unconfirmed: lines.filter(({ balancePence }) => balancePence === null).length, balancePence: lines.reduce((sum, { balancePence }) => sum + (balancePence ?? 0), 0) });
const RECEIPT = { createdAt: "2026-07-16T23:30:00Z", contact: { name: "x", email: "x@example.test" }, method: "delivery", deliveryService: "royal-mail-tracked-48",
  lines: [{ product: { name: "Brazil · Bom Jesus" }, size: "250g", grind: "Whole bean", qty: 2, unitPrice: 1400 }], pricing: { subtotal: 2800, shipping: 315, total: 3115 } };

export async function pdfs(all) {
  const invoice = (changes = {}, options) => all.renderWholesaleInvoicePdf({ ...structuredClone(INVOICE), ...changes }, options);
  const bytes = async (response) => new Uint8Array(await response.arrayBuffer());
  const receipt = (changes) => all.consumerReceiptPdf(all.consumerReceiptFromOrder({ reference: "SC-01ABCC50", ...RECEIPT, ...changes }, "SC-01ABCC50"));
  const adjustment = (kind) => all.adjustmentPdf({ id: "x", kind, number: "CN-102", day: "2026-11-13", netPence: -5000, grossPence: -6000, capturedAt: Date.UTC(2026, 10, 14),
    details: { lines: [{ description: "Bag of coffee", quantity: 2, netPence: -5000 }], vat: [{ basisPoints: 2000, netPence: -5000, vatPence: -1000 }], invoices: [{ number: "102", day: "2026-11-09" }] } }, "Sample account", "Example Coffee Ltd");
  const long = Array.from({ length: 60 }, (_, i) => ({ ...INVOICE.lines[0], description: `Coffee ${i + 1}: ${"a long description ".repeat(5)}` }));
  return {
    "invoice": invoice(), "invoice, draft": invoice({}, { draft: true }), "invoice, voided": invoice({ payment: { ...INVOICE.payment, status: "voided" } }),
    "invoice, long": invoice({ lines: long }), "invoice, paid": invoice({}, { current: LEDGER }),
    "invoice, part-paid": invoice({}, { current: { ...LEDGER, status: "part-paid", appliedPence: 3000, balancePence: 5000, payments: LEDGER.payments.slice(0, 1) } }),
    "invoice, under review": invoice({}, { current: { ...LEDGER, status: "review", balancePence: null, appliedPence: null, payments: [] } }),
    "statement": await bytes(all.accountStatementPdf(statement([line("LATER", "2026-07-06", 5000), line("TODAY", "2026-07-01", 12000), line("EARLIER", "2026-06-30", 21000), line("UNKNOWN", "2026-06-28", null), line("CLOSED", "2026-06-12", 0), line("VOID", null, 0, { voided: 1 })]), { branch: true, incomingPayment: true })),
    "statement, empty": await bytes(all.accountStatementPdf(statement([]))),
    "statement, long": await bytes(all.accountStatementPdf(statement(Array.from({ length: 70 }, (_, i) => line("INV-" + (1000 + i), "2026-07-01", 234567)))) ),
    "payment receipt": await bytes(all.paymentReceiptPdf(INVOICE, LEDGER)), "credit note": await bytes(adjustment("credit")), "refund": await bytes(adjustment("refund")),
    "shop receipt, test": receipt({ paymentMode: "test" }), "shop receipt": receipt({ paymentMode: "live" }),
    "shop receipt, cancelled": receipt({ status: "cancelled", timeline: [{ status: "cancelled", at: "2026-07-17T23:30:00Z" }], paymentMode: "test" }),
  };
}

/* ---------- what is compared ---------- */

const plain = (s) => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
/** The words of an email as someone reads them, in order: the tab title and inbox preview, then the message. */
export const words = (html) => plain(html.replace(/<!--[\s\S]*?-->/g, "").replace(/<img[^>]*\salt="([^"]*)"[^>]*>/g, " $1 ").replace(/<(?:b|strong|span|i|s|a|em)\b[^>]*>|<\/(?:b|strong|span|i|s|a|em)>/g, "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
export const links = (html) => [...html.matchAll(/\s(?:href|src)="([^"]*)"/g)].map(([, url]) => plain(url));
/** Everything in a PDF but its colours: words, sizes, places, page count and dates. */
export function pdfFacts(bytes) {
  const raw = Buffer.from(bytes).toString("latin1"), decode = new TextDecoder("windows-1252"), text = (hex) => decode.decode(Buffer.from(hex, "hex"));
  const info = raw.match(/<< \/Title <([0-9a-f]*)>[^\n]*\/CreationDate \((D:[^)]*)\)/);
  return { pages: Number(raw.match(/\/Type \/Pages [^>]*\/Count (\d+)/)[1]), title: text(info[1]), created: info[2],
    words: [...raw.matchAll(/<([0-9a-f]+)>\s*Tj/g)].map(([, hex]) => text(hex)),
    layout: raw.replace(/stream\n(?!BT|q )[\s\S]*?\nendstream/g, "stream endstream").replace(/(?:[\d.]+ ){3}(rg|RG)/g, "$1").replace(/\d{10} 00000 n|\/Length \d+|startxref\n\d+|\/CreationDate \([^)]*\)/g, "") };
}
export const colours = (bytes) => [...new Set([...Buffer.from(bytes).toString("latin1").matchAll(/([\d.]+ [\d.]+ [\d.]+) (?:rg|RG)/g)].map(([, colour]) => colour))];
export const squash = (value) => gzipSync(value).toString("base64");
