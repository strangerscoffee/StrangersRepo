// An email to Strangers (sales@strangerscoffee.com unless Admin changes it) for every new customer wholesale order,
// sent from orders@staffstrangerscoffee.com (the domain the rota's emails already use with Resend) after the order
// is saved, so it never slows or blocks checkout. Staff previews, retries of an order already placed and orders
// with no configured delivery path send nothing.
import { audit } from "../audit";
import "../../public/shared/wholesale-preparation.js";
import { LOCAL_BIKE_DELIVERY, isPostalDelivery, isWholesaleDelivery } from "../../public/wholesale/shipping.js";
import { ApiError, Env, invalid, json, readJson } from "../http";
import { object, get } from "../wholesaleStore";
import { emailSetup, emailDns } from "./health";
import { emailDeliveryStatus } from "./delivery";
import { orderSender } from "./sender";
import { notificationStatus } from "../notificationStatus";
import { retryDispatchEmails, dispatchEvent } from "./outbox";
import { wakeOrderNotifications } from "../workers/notificationClient";
import { cleanEmail, emailReady, send, type Outgoing } from "./send";
import { button, cell, colours, details, esc, footer, heading, label, link, note, page, para, pill, quiet, row, table, type Tone } from "./blocks";
const everyText = (every?: number | string) => every === "month" ? "every month" : every === 1 ? "every week" : every ? `every ${every} weeks` : "standing";
import { sendSlackTest, slackReady, retrySlackPosts } from "../slackOrders";
import { DEFAULT_ORDER_EMAIL, orderEmailAddress, orderEmailAdminSettings, orderEmailDeliveryAvailable, orderEmailSettings } from "./orderSettings";

const FROM = orderSender;
const MAX_RECIPIENTS = 5;

interface Line { price?: number; title: string; pack: string; packLabel?: string; grindLabel?: string; grindHint?: string; quantity: number; grams: number; pence?: number; decaf?: boolean }
interface MailOrder {
  id: string; customerId?: string | null; business?: string; createdAt: number; delivery: string; reference?: string; customerNote?: string;
  pence: number; deliveryPence?: number; totalPence?: number; grams: number; lines: Line[];
  takenFor?: { source?: string } | null; createdName?: string;
  /** Standing orders: the dispatch day, how often, and (for a run made after the last one went out) the run before. */
  dispatchDate?: string; standing?: { every?: number | string } | null; previousRunId?: string;
  /** The customer asked at checkout for it to repeat; an admin approves or declines. */
  standingRequest?: { every?: number | string; status?: string } | null;
  customerSnapshot?: { name?: string; contact?: string; email?: string; phone?: string; address?: string; postcode?: string; deliveryNotes?: string } | null;
  paymentTerms?: { label?: string; note?: string } | null;
  trackingUrl?: string;
  deliveryParcels?: Array<{ number: number; count: number; trackingNumber: string | null }>;
  locationSnapshot?: { name?: string; contact?: string; phone?: string; address?: string; postcode?: string; deliveryNotes?: string } | null;
  shippingDestination?: { address: string; postcode: string };
}

const money = (pence: number) => `£${(pence / 100).toFixed(2)}`;
const kg = (grams: number) => `${new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 }).format(grams / 1000)} kg`;
const packName: Record<string, string> = { quarter: "250 g", kilo: "1 kg", half: "500 g" };
const when = (at: number) => new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" }).format(new Date(at));

const longDay = (day: string) => new Date(day + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
const shortDay = (day: string) => new Date(day + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });

const LAST = { top: 18, bottom: 22 };
/** An order's bags. Strangers see the grind's hint and a Decaf label; customers see prices unless they're hidden. */
function bagTable(lines: Line[], show: "staff" | "customer" | "prices" | "plain") {
  // With prices there are five columns, which still fit a 320px phone.
  const priced = show === "prices", td = `${cell}font-size:${priced ? 13 : 14}px;line-height:1.4;`, gap = `padding-left:${priced ? 6 : 10}px;`, head = `padding:0 0 6px;font-size:12px;line-height:1.4;text-align:left;color:${colours.quiet};`;
  const heads = show === "plain" ? "" : `<tr><th style="${head}">Bags</th><th style="${head}${gap}">Coffee</th><th style="${head}${gap}">Size</th><th style="${head}${gap}">Grind</th>${priced ? `<th style="${head}${gap}text-align:right;">Price</th>` : ""}</tr>`;
  const decaf = show === "staff" ? ` <span style="font-size:11px;border:1px solid ${colours.quiet};border-radius:5px;padding:0 4px;">Decaf</span>` : " (decaf)";
  return table(heads + lines.map((l) => `<tr><td style="${td}font-weight:700;">${l.quantity}</td><td style="${td}${gap}min-width:58px;overflow-wrap:anywhere;">${esc(l.title)}${l.decaf ? decaf : ""}</td>` +
    `<td style="${td}${gap}${packName[l.pack] ? "white-space:nowrap;" : ""}">${esc(packName[l.pack] || l.packLabel || l.pack)}</td><td style="${td}${gap}">${esc(l.grindLabel || "")}${show === "staff" && l.grindHint ? `<div>${quiet(esc(l.grindHint), 12)}</div>` : ""}</td>` +
    (priced ? `<td align="right" style="${td}${gap}white-space:nowrap;">${Number.isInteger(l.price) ? esc(money(l.price! * l.quantity)) : ""}</td>` : "") + "</tr>").join(""), "word-break:normal;");
}

interface Status { tone: Tone; label: string }
/** News about one order for its customer: a status, what happened, the bags and a link to My orders. No prices. */
const updateEmail = (o: { tone: Status; headline: string; hello: string; lead: string; more?: string; order: MailOrder; lines: Line[]; help: string; ordersUrl: string }) => page({ rows:
  row(`${label("Strangers Coffee · Wholesale")}<div style="margin:12px 0 10px;">${pill(o.tone.label, o.tone.tone)}</div>${heading(o.headline)}${para(`${o.hello ? `Hi ${esc(o.hello)}, ` : ""}${esc(o.lead)}`)}`, { top: 22 }) +
  (o.more || "") + row(quiet(`Order ${esc(o.order.id)}${o.order.reference ? ` · your reference ${esc(o.order.reference)}` : ""}`, 13), { top: 16 }) +
  (o.lines.length ? row(bagTable(o.lines, "plain"), { top: 8 }) : "") + row(o.help, { size: 14 }) + row(link(o.ordersUrl, "See your orders"), LAST) +
  footer("Strangers Coffee · 10 Dove Street, Norwich NR2 1DE.") });

export function buildOrderEmail(order: MailOrder, orderUrl: string) {
  const place = order.locationSnapshot || order.customerSnapshot || {};
  const customer = order.customerSnapshot || {};
  const bags = { quarter: 0, kilo: 0, all: 0 };
  for (const line of order.lines) { if (line.pack === "quarter" || line.pack === "kilo") bags[line.pack] += line.quantity; bags.all += line.quantity; }
  const total = order.totalPence ?? order.pence + (order.deliveryPence || 0);
  const business = order.business || "A customer";
  const shipped = isWholesaleDelivery(order.delivery);
  const deliveryLabel = order.delivery === LOCAL_BIKE_DELIVERY ? "Local bike delivery to" : shipped ? "Deliver to" : "Collection";
  const where = shipped ? [place.name && place.name !== "Main location" ? place.name : "", place.address, place.postcode].filter(Boolean).join(", ") || "No address saved" : "Roastery collection";
  const contact = [place.contact || customer.contact, place.phone || customer.phone, customer.email].filter(Boolean).join(" · ");
  // An order Strangers entered for the customer (email, phone, at the door) says so, and who took it.
  // A standing order's next delivery, made when the last one was dispatched or skipped, says so (not "entered by staff").
  const nextRun = !!(order.standing && order.previousRunId);
  const taken = order.takenFor && !nextRun ? `${order.createdName || "Strangers"}${order.takenFor.source ? ` (${order.takenFor.source.toLowerCase()})` : ""}` : "";
  const schedule = order.standing ? `Standing order, ${everyText(order.standing.every)}${order.dispatchDate ? ` · dispatch ${longDay(order.dispatchDate)}` : ""}` : order.dispatchDate ? `Dispatch ${longDay(order.dispatchDate)}` : "";
  const kind = nextRun ? "Next standing order delivery" : "New wholesale order";
  const asks = order.standingRequest?.status === "requested" && !order.standing ? `Asks for a standing order, ${everyText(order.standingRequest.every)}: choose the dispatch day or decline the request in Admin → Orders` : "";
  const subject = `${kind}${taken ? " (entered by staff)" : ""}: ${business} · ${bags.all} ${bags.all === 1 ? "bag" : "bags"} · ${money(total)}${nextRun && order.dispatchDate ? ` · dispatch ${shortDay(order.dispatchDate)}` : ""}`;
  const lineText = (l: Line) => `${l.quantity} × ${l.title}, ${packName[l.pack] || l.packLabel || l.pack}, ${l.grindLabel || ""}${l.grindHint ? ` (${l.grindHint})` : ""}${l.decaf ? ", decaf" : ""}`;
  const settings = "Change who receives new order emails in Admin → Settings → Wholesale notifications.";
  const text = [
    `${kind} ${nextRun ? "for" : "from"} ${business}`, `${order.id} · ${when(order.createdAt)}`, ...(schedule ? [schedule] : []), ...(asks ? [asks] : []), "",
    ...order.lines.map(lineText), "",
    `${bags.quarter} × 250 g · ${bags.kilo} × 1 kg · ${bags.all} bags · ${kg(order.grams)}`,
    `Coffee ${money(order.pence)} · Delivery ${order.deliveryPence ? money(order.deliveryPence) : "free"} · Total ${money(total)}`, "",
    `${deliveryLabel}: ${where}`, ...(place.deliveryNotes ? [`Delivery notes: ${place.deliveryNotes}`] : []),
    ...(contact ? [`Contact: ${contact}`] : []), ...(order.reference ? [`Reference: ${order.reference}`] : []), ...(taken ? [`Entered by: ${taken}`] : []),
    ...(order.customerNote ? ["", "Customer comments:", order.customerNote] : []), "", `Open the order: ${orderUrl}`, "", settings,
  ].join("\n");
  const html = page({ rows:
    row(`${label(kind)}${heading(business)}<div style="margin-top:4px;">${quiet(`${esc(order.id)} · ${esc(when(order.createdAt))}`, 13)}</div>` +
      (schedule ? `<div style="font-size:14px;font-weight:600;color:${colours.accentText};margin-top:6px;">${esc(schedule)}</div>` : "") + (asks ? note(`<b>${esc(asks)}</b>`, "warn", 10) : ""), { top: 22 }) +
    row(bagTable(order.lines, "staff")) +
    row(`<b>${bags.quarter}</b> × 250 g · <b>${bags.kilo}</b> × 1 kg · <b>${bags.all} bags</b> · ${esc(kg(order.grams))}<br>Coffee ${esc(money(order.pence))} · Delivery ${esc(order.deliveryPence ? money(order.deliveryPence) : "free")} · <b>Total ${esc(money(total))}</b>`, { size: 14 }) +
    row(details([[deliveryLabel, where], ...(place.deliveryNotes ? [["Delivery notes", place.deliveryNotes] as const] : []), ...(contact ? [["Contact", contact] as const] : []),
      ...(order.reference ? [["Reference", order.reference] as const] : []), ...(taken ? [["Entered by", taken] as const] : [])])) +
    (order.customerNote ? row(table(`<tr><td style="border:1px solid ${colours.text};border-radius:12px;padding:10px 14px;">${label("Customer comments")}<div style="font-size:15px;line-height:1.5;white-space:pre-line;margin-top:3px;">${esc(order.customerNote)}</div></td></tr>`)) : "") +
    row(button(orderUrl, "Open the order"), LAST) + footer(`Sent by the Strangers staff site for each new wholesale order. ${settings}`) });
  return { subject, html, text };
}

/** The customer's own confirmation: what they ordered, where it's going, the totals (unless Strangers hides prices
 *  from this business) and their payment terms, with a link to My orders. Replies go to Strangers' order address. */
export function buildCustomerConfirmation(order: MailOrder, { showPrices, ordersUrl }: { showPrices: boolean; ordersUrl: string }) {
  const place = order.locationSnapshot || order.customerSnapshot || {};
  const customer = order.customerSnapshot || {};
  const bags = order.lines.reduce((t, l) => t + l.quantity, 0);
  const total = order.totalPence ?? order.pence + (order.deliveryPence || 0);
  const shipped = isWholesaleDelivery(order.delivery);
  const deliveryLabel = order.delivery === LOCAL_BIKE_DELIVERY ? "Local bike delivery to" : shipped ? "Delivering to" : "Collection";
  const where = shipped ? [place.name && place.name !== "Main location" ? place.name : "", place.address, place.postcode].filter(Boolean).join(", ") || "Your saved address" : "Collection from the Strangers Roastery, 10 Dove Street, Norwich NR2 1DE";
  const hello = (place.contact || customer.contact || "").split(/\s+/)[0];
  const terms = order.paymentTerms?.label ? `${order.paymentTerms.label}${order.paymentTerms.note ? `\n${order.paymentTerms.note}` : ""}` : "";
  const subject = `Order confirmed: ${bags} ${bags === 1 ? "bag" : "bags"} of Strangers Coffee (${order.id.slice(0, 11)})`;
  const lineText = (l: Line) => `${l.quantity} × ${l.title}, ${packName[l.pack] || l.packLabel || l.pack}, ${l.grindLabel || ""}${l.decaf ? ", decaf" : ""}${showPrices && Number.isInteger(l.price) ? ` · ${money(l.price! * l.quantity)}` : ""}`;
  const asked = order.standingRequest?.status === "requested" ? `You asked for this to be a standing order, ${everyText(order.standingRequest.every)}. We'll email you once we've set it up, with the day it's dispatched.` : "";
  const text = [
    `${hello ? `Hi ${hello},` : "Hello,"}`, "", `Thanks for your order${order.business ? ` for ${order.business}` : ""}. We've received it and will be in touch if anything changes.`, "", ...(asked ? [asked, ""] : []),
    `Order ${order.id} · ${when(order.createdAt)}`, "", ...order.lines.map(lineText), "",
    `${bags} ${bags === 1 ? "bag" : "bags"} · ${kg(order.grams)}`,
    ...(showPrices ? [`Coffee ${money(order.pence)} · ${shipped ? `Delivery ${order.deliveryPence ? money(order.deliveryPence) : "free"}` : "Collection, no charge"} · Total ${money(total)}`] : []), "",
    `${deliveryLabel}: ${where}`, ...(order.reference ? [`Your reference: ${order.reference}`] : []),
    ...(order.customerNote ? ["", "Your comments:", order.customerNote] : []), ...(terms ? ["", `Payment terms: ${terms}`] : []), "",
    "By placing this order, you accepted the payment terms and conditions set up for your account.", "",
    `See your orders: ${ordersUrl}`, "", "Strangers Coffee",
  ].join("\n");
  const html = page({ rows:
    row(`${label("Strangers Coffee · Wholesale")}${heading("Thanks, your order is confirmed")}` +
      para(`${hello ? `Hi ${esc(hello)}, thanks` : "Thanks"} for your order${order.business ? ` for ${esc(order.business)}` : ""}. We've received it and will be in touch if anything changes.`) +
      (asked ? note(esc(asked), "info", 12) : "") + `<div style="margin-top:10px;">${quiet(`Order ${esc(order.id)} · ${esc(when(order.createdAt))}`, 13)}</div>`, { top: 22 }) +
    row(bagTable(order.lines, showPrices ? "prices" : "customer")) +
    row(`<b>${bags} ${bags === 1 ? "bag" : "bags"}</b> · ${esc(kg(order.grams))}${showPrices ? `<br>Coffee ${esc(money(order.pence))} · ${shipped ? `Delivery ${esc(order.deliveryPence ? money(order.deliveryPence) : "free")}` : "Collection, no charge"}<br><b style="font-size:17px;">Total ${esc(money(total))}</b>` : ""}`, { size: 14 }) +
    row(details([[deliveryLabel, where], ...(order.reference ? [["Your reference", order.reference] as const] : []), ...(order.customerNote ? [["Your comments", order.customerNote] as const] : []), ...(terms ? [["Payment terms", terms] as const] : [])])) +
    row(quiet("By placing this order, you accepted the payment terms and conditions set up for your account.", 13)) +
    row(button(ordersUrl, "See your orders"), LAST) + footer("Strangers Coffee · 10 Dove Street, Norwich NR2 1DE. Questions about this order? Just reply to this email.") });
  return { subject, html, text };
}

/** Build email intents to commit with a new order. */
export async function prepareCheckoutEmails(env: Env, order: MailOrder, opts: { diaryBase: string } & (
  { emailCustomer: false } | { emailCustomer: boolean; showPrices: boolean; ordersUrl: string }
)) {
  const messages: {key: string; outgoing: import("./outbox").OrderOutboxMail}[] = [];
  if (!orderEmailDeliveryAvailable(env)) return messages;
  const [settings, email] = await Promise.all([orderEmailSettings(env), orderEmailAddress(env, order.customerId)]);
  if (settings.enabled) {
    const mail = buildOrderEmail(order, ordersPageUrl(opts.diaryBase, order.id));
    for (const [i, to] of settings.to.entries()) messages.push({ key: `created:${order.id}:${i}`, outgoing: {
      to: { id:"orders",name:to,email:to,email_prefs:"{}",active:1 }, kind:"order", mail,
      about:`new wholesale order ${order.id} (${order.business || "customer"})`, from:FROM(env), replyTo:email || undefined,
    }});
  }
  if (opts.emailCustomer && settings.confirmCustomers && email) {
    const mail = buildCustomerConfirmation(order, opts), name = order.business || "a wholesale customer";
    messages.push({ key: `confirmation:${order.id}`, outgoing:{
      to:{ id:"customer",name,email,email_prefs:"{}",active:1 }, kind:"order",mail, about:`order confirmation ${order.id} to ${name}`,
      from:FROM(env),replyTo:settings.to[0] || DEFAULT_ORDER_EMAIL,confirmationIncludesPrices:opts.showPrices,
    }});
  }
  return messages;
}

/** The customer's second email, when Strangers marks the order dispatched: shipped to their address (with the
 *  tracking link if one was added) or collected from the Roastery, said plainly at the top. */
export function buildDispatchEmail(order: MailOrder, ordersUrl: string) {
  const place = order.locationSnapshot || order.customerSnapshot || {};
  const customer = order.customerSnapshot || {};
  const shipped = isWholesaleDelivery(order.delivery);
  const bags = order.lines.reduce((t, l) => t + l.quantity, 0);
  const hello = (place.contact || customer.contact || "").split(/\s+/)[0];
  const destination = order.shippingDestination;
  const where = (destination ? [destination.address, destination.postcode]
    : [place.name && place.name !== "Main location" ? place.name : "", place.address, place.postcode]).filter(Boolean).join(", ") || "your saved address";
  const bike = order.delivery === LOCAL_BIKE_DELIVERY;
  const postal = isPostalDelivery(order.delivery);
  const boxes = postal ? (order.deliveryParcels || []).map(box => ({
    label: `Box ${box.number} of ${box.count}`,
    url: globalThis.SCWholesalePreparation.royalMailTrackingUrl(box.trackingNumber),
  })) : [];
  const tracking = postal && !boxes.length && typeof order.trackingUrl === "string" && /^https?:\/\//i.test(order.trackingUrl) ? order.trackingUrl : "";
  const ref = order.id.slice(0, 11);
  const headline = bike ? "Your order is with the local bike courier" : shipped ? "Your order has been shipped" : "Your order has been collected from the Roastery";
  const statusLabel = bike ? "Out for local bike delivery" : shipped ? "Shipped" : "Collected";
  const subject = `${statusLabel}: your Strangers Coffee order (${ref})`;
  const lead = shipped ? `Your order of ${bags} ${bags === 1 ? "bag" : "bags"} is on its way to ${where}.` : `Your order of ${bags} ${bags === 1 ? "bag" : "bags"} has been collected from the Strangers Roastery, 10 Dove Street, Norwich.`;
  const lineText = (l: Line) => `${l.quantity} × ${l.title}, ${packName[l.pack] || l.packLabel || l.pack}, ${l.grindLabel || ""}${l.decaf ? ", decaf" : ""}`;
  const text = [
    hello ? `Hi ${hello},` : "Hello,", "", shipped ? statusLabel.toUpperCase() : "COLLECTED FROM THE ROASTERY", lead, ...(tracking ? ["", `Track your delivery: ${tracking}`] : []),
    ...(boxes.length ? ["", `Your order is travelling in ${boxes.length} boxes.`, ...boxes.map(box =>
      box.url ? `${box.label}: ${box.url}` : `${box.label}: tracking unavailable`)] : []), "",
    `Order ${order.id}${order.reference ? ` · your reference ${order.reference}` : ""}`, ...order.lines.map(lineText), "",
    shipped ? "If anything's missing or damaged when it arrives, just reply to this email." : "If anything's missing or not right, just reply to this email.", "",
    `See your orders: ${ordersUrl}`, "", "Strangers Coffee",
  ].join("\n");
  const tone: Status = shipped ? { tone: "info", label: `${bike ? "\u{1F6B2}" : "\u{1F69A}"} ${statusLabel}` } : { tone: "ok", label: "\u2615 Collected from the Roastery" };
  const html = updateEmail({ tone, headline, hello, lead, order, lines: order.lines, ordersUrl,
    more: (boxes.length ? row(`<strong>Your order is travelling in ${boxes.length} boxes.</strong><ul style="margin:6px 0 0;padding-left:20px;">${boxes.map(box => `<li style="padding:5px 0;">${box.url
      ? link(box.url, `Track ${box.label.toLowerCase()}`) : `${box.label} · tracking unavailable`}</li>`).join("")}</ul>`) : "") + (tracking ? row(button(tracking, "Track your delivery")) : ""),
    help: shipped ? "If anything's missing or damaged when it arrives, just reply to this email." : "If anything's missing or not right, just reply to this email." });
  return { subject, html, text };
}

/** A collection order marked Ready: ready to collect from the Roastery. Bags only, no prices. */
export function buildReadyEmail(order: MailOrder, ordersUrl: string) {
  const place = order.locationSnapshot || order.customerSnapshot || {};
  const customer = order.customerSnapshot || {};
  const bags = order.lines.reduce((t, l) => t + l.quantity, 0);
  const hello = (place.contact || customer.contact || "").split(/\s+/)[0];
  const ref = order.id.slice(0, 11);
  const subject = `Ready to collect: your Strangers Coffee order (${ref})`;
  const headline = "Your order is ready to collect";
  const lead = `Your order of ${bags} ${bags === 1 ? "bag" : "bags"} is packed and ready to collect from the Strangers Roastery, 10 Dove Street, Norwich NR2 1DE.`;
  const lineText = (l: Line) => `${l.quantity} × ${l.title}, ${packName[l.pack] || l.packLabel || l.pack}, ${l.grindLabel || ""}${l.decaf ? ", decaf" : ""}`;
  const text = [
    hello ? `Hi ${hello},` : "Hello,", "", "READY TO COLLECT", lead, "Pop in during our opening hours.", "",
    `Order ${order.id}${order.reference ? ` · your reference ${order.reference}` : ""}`, ...order.lines.map(lineText), "",
    "If you have any questions, just reply to this email.", "", `See your orders: ${ordersUrl}`, "", "Strangers Coffee",
  ].join("\n");
  const html = updateEmail({ tone: { tone: "warn", label: "\u{1F4E6} Ready to collect" }, headline, hello, lead: `${lead} Pop in during our opening hours.`, order, lines: order.lines, ordersUrl,
    help: "If you have any questions, just reply to this email." });
  return { subject, html, text };
}

export async function prepareReadyEmail(env: Env, order: MailOrder, ordersUrl: string): Promise<Outgoing | null> {
  if (!orderEmailDeliveryAvailable(env) || isWholesaleDelivery(order.delivery)) return null;
  const [settings, email] = await Promise.all([orderEmailSettings(env), orderEmailAddress(env, order.customerId)]);
  if (!settings.confirmCustomers || !email) return null;
  const mail = buildReadyEmail(order, ordersUrl), name = order.business || "a wholesale customer";
  return { to: { id: "customer", name, email, email_prefs: "{}", active: 1 }, kind: "order", mail, about: `ready to collect email for ${order.id} to ${name}`, from: FROM(env), replyTo: settings.to[0] || DEFAULT_ORDER_EMAIL };
}

/** Freeze a dispatch notification before committing its durable event with the status change. */
export async function prepareDispatchEmail(env: Env, order: MailOrder, ordersUrl: string): Promise<Outgoing | null> {
  if (!orderEmailDeliveryAvailable(env)) return null;
  const [settings, email] = await Promise.all([orderEmailSettings(env), orderEmailAddress(env, order.customerId)]);
  if (!settings.confirmCustomers || !email) return null;
  const mail = buildDispatchEmail(order, ordersUrl), name = order.business || "a wholesale customer";
  return { to: { id: "customer", name, email, email_prefs: "{}", active: 1 }, kind: "order", mail, about: `${isWholesaleDelivery(order.delivery) ? "shipped" : "collected"} email for ${order.id} to ${name}`, from: FROM(env), replyTo: settings.to[0] || DEFAULT_ORDER_EMAIL };
}

/** The customer hears when Strangers changes the bags on, or skips, a delivery of their standing order for them
 *  (after a phone call, say). Bags only, no prices and never who made the change. */
export function buildStandingChangeEmail(order: MailOrder & { dispatchDate?: string }, change: "skipped" | "once" | "ongoing", ordersUrl: string, nextDispatchDate?: string) {
  const customer = order.customerSnapshot || {}, place = order.locationSnapshot || {};
  const hello = (place.contact || customer.contact || "").split(/\s+/)[0];
  const when = (d?: string) => d ? new Date(d + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }) : "";
  const day = when(order.dispatchDate), next = when(nextDispatchDate);
  const ref = order.id.slice(0, 11);
  const skipped = change === "skipped";
  const headline = skipped ? "We've skipped a delivery of your standing order" : "We've changed your standing order";
  const subject = skipped ? `Skipped: your Strangers Coffee standing order${day ? ` for ${day}` : ""} (${ref})` : `Changed: your Strangers Coffee standing order (${ref})`;
  const lead = skipped
    ? `As agreed, your standing order${day ? ` due for dispatch on ${day}` : ""} won't be sent.${next ? ` Your next delivery is due for dispatch on ${next}.` : ""}`
    : `As agreed, we've changed the bags on your standing order${day ? ` due for dispatch on ${day}` : ""}. ${change === "once" ? "This is for this delivery only: your usual order carries on after it." : "This is for every delivery from now on."}`;
  const lineText = (l: Line) => `${l.quantity} × ${l.title}, ${packName[l.pack] || l.packLabel || l.pack}, ${l.grindLabel || ""}${l.decaf ? ", decaf" : ""}`;
  const lines = skipped ? [] : order.lines;
  const text = [
    hello ? `Hi ${hello},` : "Hello,", "", skipped ? "DELIVERY SKIPPED" : "STANDING ORDER CHANGED", lead, "",
    `Order ${order.id}${order.reference ? ` · your reference ${order.reference}` : ""}`, ...lines.map(lineText), ...(lines.length ? [""] : []),
    "If this isn't right, just reply to this email.", "", `See your orders: ${ordersUrl}`, "", "Strangers Coffee",
  ].join("\n");
  const tone: Status = skipped ? { tone: "warn", label: "Delivery skipped" } : { tone: "info", label: "Standing order changed" };
  const html = updateEmail({ tone, headline, hello, lead, order, lines, ordersUrl, help: "If this isn't right, just reply to this email." });
  return { subject, html, text };
}

/** Whether Strangers set up the standing order the customer asked for at checkout (the owner's request, 7 Dec 2026). */
export function buildStandingRequestEmail(order: MailOrder, decision: "approved" | "declined", ordersUrl: string, nextDispatchDate?: string) {
  const customer = order.customerSnapshot || {}, place = order.locationSnapshot || {};
  const hello = (place.contact || customer.contact || "").split(/\s+/)[0];
  const approved = decision === "approved", ref = order.id.slice(0, 11);
  const every = everyText((approved ? order.standing?.every : undefined) ?? order.standingRequest?.every);
  const headline = approved ? "Your standing order is set up" : "We haven't set up a standing order";
  const subject = approved ? `Standing order set up: Strangers Coffee ${every} (${ref})` : `About your standing order request (${ref})`;
  const lead = approved
    ? `Your order will now repeat ${every}, with the same coffee.${nextDispatchDate ? ` Your next delivery is due for dispatch on ${longDay(nextDispatchDate)}.` : ""} You can change the bags or skip a delivery in My orders until it's dispatched.`
    : `Thanks for asking for this order to repeat ${every}. We haven't set it up as a standing order this time, so it stays a one-off order. Reply to this email if you'd like to talk about a regular order.`;
  const lineText = (l: Line) => `${l.quantity} × ${l.title}, ${packName[l.pack] || l.packLabel || l.pack}, ${l.grindLabel || ""}${l.decaf ? ", decaf" : ""}`;
  const lines = approved ? order.lines : [];
  const text = [
    hello ? `Hi ${hello},` : "Hello,", "", approved ? "STANDING ORDER SET UP" : "STANDING ORDER REQUEST", lead, "",
    `Order ${order.id}${order.reference ? ` · your reference ${order.reference}` : ""}`, ...lines.map(lineText), ...(lines.length ? [""] : []),
    "If this isn't right, just reply to this email.", "", `See your orders: ${ordersUrl}`, "", "Strangers Coffee",
  ].join("\n");
  const tone: Status = approved ? { tone: "ok", label: `Standing order, ${every}` } : { tone: "warn", label: "Standing order request" };
  const html = updateEmail({ tone, headline, hello, lead, order, lines, ordersUrl, help: "If this isn't right, just reply to this email." });
  return { subject, html, text };
}

/** Tells the customer whether their standing order request was set up (background; never throws; same switch as their
 *  other order emails). */
export async function standingRequestToCustomer(env: Env, ctx: ExecutionContext | undefined, order: MailOrder, decision: "approved" | "declined", ordersUrl: string, nextDispatchDate?: string) {
  if (!emailReady(env)) return;
  const run = (async () => {
    try {
      const [settings, email] = await Promise.all([orderEmailSettings(env), orderEmailAddress(env, order.customerId)]);
      if (!settings.confirmCustomers || !email) return;
      const mail = buildStandingRequestEmail(order, decision, ordersUrl, nextDispatchDate), name = order.business || "a wholesale customer";
      await send(env, { to: { id: "customer", name, email, email_prefs: "{}", active: 1 }, kind: "order", mail, about: `standing order request ${decision} ${order.id} to ${name}`, from: FROM(env), replyTo: settings.to[0] || DEFAULT_ORDER_EMAIL });
    } catch (error) {
      await audit(env, "wholesale_email_failed", null, `Couldn't email the customer about their standing order request ${order.id}: ${String((error as Error)?.message || error).slice(0, 160)}`).catch(() => {});
    }
  })();
  if (ctx) ctx.waitUntil(run); else await run;
}

/** Emails the customer that Strangers changed or skipped their standing delivery (background; never throws). Same
 *  switch as their other order emails ("Email customers about their orders"). */
export async function standingChangeToCustomer(env: Env, ctx: ExecutionContext | undefined, order: MailOrder & { dispatchDate?: string }, change: "skipped" | "once" | "ongoing", ordersUrl: string, nextDispatchDate?: string) {
  if (!emailReady(env)) return;
  const run = (async () => {
    try {
      const [settings, email] = await Promise.all([orderEmailSettings(env), orderEmailAddress(env, order.customerId)]);
      if (!settings.confirmCustomers || !email) return;
      const mail = buildStandingChangeEmail(order, change, ordersUrl, nextDispatchDate), name = order.business || "a wholesale customer";
      await send(env, { to: { id: "customer", name, email, email_prefs: "{}", active: 1 }, kind: "order", mail, about: `standing order ${change === "skipped" ? "skip" : "change"} ${order.id} to ${name}`, from: FROM(env), replyTo: settings.to[0] || DEFAULT_ORDER_EMAIL });
    } catch (error) {
      await audit(env, "wholesale_email_failed", null, `Couldn't email the customer about a standing order change ${order.id}: ${String((error as Error)?.message || error).slice(0, 160)}`).catch(() => {});
    }
  })();
  if (ctx) ctx.waitUntil(run); else await run;
}

/** The staff Wholesale orders page (diary host, /orders), opened on this order. */
const ordersPageUrl = (diaryBase: string, id?: string) => `${diaryBase.replace(/\/$/, "")}/orders${id ? `#${encodeURIComponent(id)}` : ""}`;

/** When a customer changes or skips a standing delivery themselves, the Order alerts addresses hear about it (the
 *  roastery may already be planning it). Runs in the background. */
export async function notifyCustomerChange(env: Env, ctx: ExecutionContext | undefined, order: MailOrder & { dispatchDate?: string }, change: "skipped" | "once" | "ongoing", diaryBase: string, already?: string, by?: string) {
  if (!emailReady(env)) return;
  // `by`: a member of Strangers made the change for the customer (the staff orders page or Admin).
  const business = by ? `${by} (Strangers)` : order.business || "A customer";
  const theirs = by ? `${order.business || "the customer"}'s` : "their";
  const warning = already ? `It was already ${already === "Ready" ? "packed and ready to go" : "being prepared"}: check the packing.` : "";
  const day = order.dispatchDate ? new Date(order.dispatchDate + "T12:00:00Z").toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }) : "";
  const what = change === "skipped" ? `skipped ${theirs} standing order delivery${day ? ` for ${day}` : ""}` : `changed the bags on ${theirs} standing order${day ? ` for ${day}` : ""}${change === "once" ? " (this delivery only)" : " (every delivery from now on)"}`;
  const url = ordersPageUrl(diaryBase, order.id);
  const lines = change === "skipped" ? [] : order.lines.map((l) => `${l.quantity} × ${l.title}, ${packName[l.pack] || l.packLabel || l.pack}, ${l.grindLabel || ""}`);
  const subject = by
    ? `${order.business || "A customer"}: standing order ${change === "skipped" ? "delivery skipped" : "changed"} by ${by}`
    : `${already ? "Already " + (already === "Ready" ? "ready" : "preparing") + ": " : ""}${business} ${change === "skipped" ? "skipped a standing order delivery" : "changed a standing order"}`;
  const text = [`${business} ${what}.`, ...(warning ? [warning] : []), order.id, "", ...lines, ...(lines.length ? [""] : []), `Open the order: ${url}`].join("\n");
  const html = page({ rows:
    row(`${label(`Standing order ${change === "skipped" ? "skipped" : "changed"}`)}${heading(order.business || "A customer")}${para(`${esc(business)} ${esc(what)}.`)}${warning ? note(`<b>${esc(warning)}</b>`, "warn", 12) : ""}` +
      (lines.length ? `<ul style="font-size:14px;margin:12px 0 0;padding-left:18px;">${lines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>` : ""), { top: 22 }) +
    row(button(url, "Open the order"), LAST) });
  const run = (async () => {
    try {
      const settings = await orderEmailSettings(env);
      if (!settings.enabled) return;
      const replyTo = by ? undefined : await orderEmailAddress(env, order.customerId) || undefined;
      for (const to of settings.to) await send(env, { to: { id: "orders", name: to, email: to, email_prefs: "{}", active: 1 }, kind: "order", mail: { subject, text, html }, about: `standing order change ${order.id} (${business})`, from: FROM(env), replyTo });
    } catch (error) {
      await audit(env, "wholesale_email_failed", null, `Couldn't email a standing order change ${order.id}: ${String((error as Error)?.message || error).slice(0, 160)}`).catch(() => {});
    }
  })();
  if (ctx) ctx.waitUntil(run); else await run;
}

/** The bike courier replied on WhatsApp (the owner's request, 9 Dec 2026): the Order alerts addresses get his words and
 *  a link to the order. Awaited by the webhook's background task; failures are logged there. */
export async function notifyCourierReply(env: Env, reply: { orderId: string | null; business: string | null; matched: string; text: string; sentAt: number }, diaryBase: string) {
  if (!emailReady(env)) return;
  const settings = await orderEmailSettings(env);
  if (!settings.enabled) return;
  const url = ordersPageUrl(diaryBase, reply.orderId || undefined);
  const when = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" }).format(new Date(reply.sentAt));
  const about = reply.orderId
    ? `${reply.business || "A customer"} · ${reply.orderId}${reply.matched === "only" ? " (the only order waiting for him)" : ""}`
    : "Not sure which order: more than one is waiting for him, or none is.";
  const subject = `Bike courier replied${reply.orderId ? ": " + (reply.business || reply.orderId) : ""}`;
  const text = ["The bike courier replied on WhatsApp.", "", about, "", reply.text, "", when, "", `Open ${reply.orderId ? "the order" : "wholesale orders"}: ${url}`].join("\n");
  const html = page({ rows:
    row(`${label("Bike courier replied")}${heading(reply.orderId ? reply.business || "A customer" : "Which order?")}<div style="margin:4px 0 12px;">${quiet(esc(about))}</div>` +
      `<blockquote style="margin:0 0 12px;padding:10px 14px;border-left:4px solid ${colours.accent};background:${colours.sunk};color:${colours.text};font-size:16px;white-space:pre-wrap;">${esc(reply.text)}</blockquote>${quiet(`${esc(when)} UK time`, 13)}`, { top: 22 }) +
    row(button(url, `Open ${reply.orderId ? "the order" : "wholesale orders"}`), LAST) });
  for (const to of settings.to) await send(env, { to: { id: "orders", name: to, email: to, email_prefs: "{}", active: 1 }, kind: "order", mail: { subject, text, html }, about: `bike courier reply${reply.orderId ? " about " + reply.orderId : ""}`, from: FROM(env) });
}

/** A new trade account application (the owner's request, 17 Dec 2026): emailed to the Order alerts addresses, with
 * Reply-To the applicant, so it doesn't wait unseen for someone to open Admin. No password or username. */
export async function notifyApplication(env: Env, app: { business: string; contact: string; email: string; accountsEmail?: string; phone: string; address?: string; at: number }, adminUrl: string) {
  if (!emailReady(env)) return;
  const settings = await orderEmailSettings(env);
  if (!settings.enabled) return;
  const when = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" }).format(new Date(app.at));
  const rows: [string, string][] = [["Business", app.business], ["Contact", app.contact], ["Email", app.email], ...(app.accountsEmail ? [["Accounts email", app.accountsEmail] as [string, string]] : []), ...(app.phone ? [["Phone", app.phone] as [string, string]] : []), ...(app.address ? [["Address", app.address.replace(/\n/g, ", ")] as [string, string]] : []), ["Applied", when + " UK time"]];
  const subject = `New trade account application: ${app.business}`;
  const text = [`${app.business} has applied for a trade account on the ordering site.`, "", ...rows.map(([k, v]) => `${k}: ${v}`), "", "Approve or decline it in Admin (Overview → Wholesale applications):", adminUrl, "", "They can't sign in or order until it's approved. Reply to this email to contact them."].join("\n");
  const html = page({ rows:
    row(`${label("New trade account application")}${heading(app.business)}`, { top: 22 }) + row(details(rows)) +
    row(quiet("They can't sign in or order until it's approved. Reply to this email to contact them.")) + row(button(adminUrl, "Review in Admin"), LAST) });
  for (const to of settings.to) await send(env, { to: { id: "orders", name: to, email: to, email_prefs: "{}", active: 1 }, kind: "order", mail: { subject, text, html }, about: `trade account application (${app.business})`, from: FROM(env), replyTo: app.email });
}

/** Admin: GET/PUT order-emails ({ifVersion, enabled, to}) and POST order-emails/test. */
export async function handleOrderEmailsAdmin(req: Request, env: Env, route: string, actor: string, diaryBase: string, ctx?: ExecutionContext): Promise<Response | null> {
  if (route === "order-emails/delivery/dns" && req.method === "GET") return json(await emailDns(env,req.url));
  if (route === "order-emails/delivery" && req.method === "GET") return json({...await emailDeliveryStatus(env),setup:emailSetup(env,req.url)});
  if (route === "order-emails" && req.method === "GET") return json({ ...await orderEmailAdminSettings(env), delivery: await notificationStatus(env) });
  if (route === "order-emails/legacy-retry" && req.method === "POST") {
    const body = object(await readJson(req, 2048));
    if (body.acknowledgeUnknown !== true) throw new ApiError(409, "delivery_unknown", "Check whether the dispatch email arrived before explicitly retrying it.");
    if (typeof body.orderId !== "string" || !/^WS-[A-F0-9]{32}$/.test(body.orderId)) throw invalid("Choose the failed dispatch order.");
    const eligible = (await notificationStatus(env)).legacyDispatch.some(row => row.id === body.orderId);
    const order = eligible ? await get<MailOrder & {status?: string; preview?: boolean; deletedAt?: number}>(env, "order", body.orderId) : null;
    if (!order || order.status !== "Dispatched" || order.preview || order.deletedAt) throw new ApiError(409, "delivery_changed", "This legacy failure is no longer available to retry. Reload the delivery list.");
    const outgoing = await prepareDispatchEmail(env, order, (env.PREVIEW_HOST ? `https://${env.PREVIEW_HOST}/` : new URL("/wholesale/", req.url).href) + "#orders");
    if (!outgoing) throw new ApiError(409, "email_off", "Customer emails must be configured and enabled before retrying.");
    const inserted = await dispatchEvent(env, order.id, order.version, outgoing).run();
    if (!inserted.meta.changes) throw new ApiError(409, "delivery_changed", "The order changed or its notification is already tracked. Reload before retrying.");
    await audit(env, "wholesale_email_retry", actor, `${actor} reviewed and retried the legacy dispatch email for ${order.id}.`);
    const delivery = wakeOrderNotifications(env, "email", "dispatch:" + order.id).catch(() => {});
    if (ctx) ctx.waitUntil(delivery); else await delivery;
    return json({ queued: 1, delivery: await notificationStatus(env) });
  }
  const retry = /^order-emails\/(email|slack)-retry$/.exec(route);
  if (retry && req.method === "POST") {
    const body = object(await readJson(req, 2048));
    if (body.acknowledgeUnknown !== undefined && typeof body.acknowledgeUnknown !== "boolean") throw invalid("Explicitly confirm whether uncertain delivery was reviewed.");
    const queued = retry[1] === "email" ? await retryDispatchEmails(env, actor, body.acknowledgeUnknown === true) : await retrySlackPosts(env, actor, body.acknowledgeUnknown === true);
    const delivery = (retry[1] === "email" ? wakeOrderNotifications(env, "email")
      : wakeOrderNotifications(env, "slack")).catch(() => {});
    if (ctx) ctx.waitUntil(delivery); else await delivery;
    return json({ queued, delivery: await notificationStatus(env) });
  }
  if (route === "order-emails" && req.method === "PUT") {
    const body = object(await readJson(req, 4096));
    const expected = body.ifVersion;
    if (!Number.isSafeInteger(expected) || expected < 0) throw invalid("Reload and try again.");
    if (typeof body.enabled !== "boolean") throw invalid("Choose whether to email new orders.");
    if (!Array.isArray(body.to) || body.to.length > MAX_RECIPIENTS) throw invalid(`Add up to ${MAX_RECIPIENTS} email addresses.`);
    const to = [...new Set(body.to.map((value: unknown) => cleanEmail(value)))];
    if (to.some((value) => !value)) throw invalid("Check the email addresses: one isn't valid.");
    if (body.enabled && !to.length) throw invalid("Add an email address, or switch order emails off.");
    if (body.confirmCustomers !== undefined && typeof body.confirmCustomers !== "boolean") throw invalid("Choose whether customers get a confirmation email.");
    const current = await orderEmailSettings(env);
    const data = JSON.stringify({ enabled: body.enabled, to, confirmCustomers: body.confirmCustomers ?? current.confirmCustomers }), at = Date.now();
    const result = expected === 0
      ? await env.DB.prepare("INSERT INTO wholesale_order_emails(id,data,version,updated_at) SELECT 1,?,1,? WHERE NOT EXISTS(SELECT 1 FROM wholesale_order_emails WHERE id=1)").bind(data, at).run()
      : await env.DB.prepare("UPDATE wholesale_order_emails SET data=?,version=version+1,updated_at=? WHERE id=1 AND version=?").bind(data, at, expected).run();
    if (!result.meta.changes) throw new ApiError(409, "conflict", "Order emails were changed on another device. Reload and try again.");
    await audit(env, "wholesale_order_emails", actor, `${actor} ${body.enabled ? `set new-order emails to ${(to as string[]).join(", ")}` : "switched new-order emails off"}.`);
    return json(await orderEmailAdminSettings(env));
  }
  if (route === "order-emails/slack-test" && req.method === "POST") {
    if (!slackReady(env)) throw new ApiError(409, "slack_off", "Slack isn't set up on this site (no SLACK_ORDERS_WEBHOOK_URL).");
    try { await sendSlackTest(env, diaryBase); } catch (error) { throw new ApiError(502, "slack_failed", `Couldn't confirm the Slack test post. ${String((error as Error)?.message || "").slice(0, 120)}`); }
    return json({ sent: true });
  }
  if (route === "order-emails/test" && req.method === "POST") {
    if (!emailReady(env)) throw new ApiError(409, "email_off", "Email isn't set up on this site (no RESEND_API_KEY).");
    const settings = await orderEmailSettings(env);
    const sample: MailOrder = { id: "WS-TEST", business: "Test order (no action needed)", createdAt: Date.now(), delivery: "Roastery collection", pence: 1800, deliveryPence: 0, totalPence: 1800, grams: 1000, customerNote: "This is a test of the new-order email.", lines: [{ title: "Brazil Fazenda Bom Jesus Natural", pack: "kilo", grindLabel: "Beans", quantity: 1, grams: 1000 }], customerSnapshot: null };
    const mail = buildOrderEmail(sample, ordersPageUrl(diaryBase));
    mail.subject = `Test: ${mail.subject}`;
    const results = [];
    for (const to of settings.to) results.push(await send(env, { to: { id: "orders", name: to, email: to, email_prefs: "{}", active: 1 }, kind: "test", mail, about: "test new-order email", from: FROM(env) }));
    if (results.some((r) => r !== "sent")) throw new ApiError(502, "email_failed", "The test email couldn't be sent. Admin → Activity has the reason.");
    return json({ sent: settings.to });
  }
  return null;
}
