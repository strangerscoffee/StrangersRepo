import { LOCAL_BIKE_DELIVERY } from "../public/wholesale/shipping.js";
// The new-order Slack post's timing and text (src/slackOrders.ts sends it). No imports, so tests load it directly.
// When posts go out, in minutes after midnight UK time: Monday to Saturday from 07:45 to 16:45 (anything held posts
// at 07:50); Sunday from 10:00 to 15:30 (anything held posts at 10:00).
const HOURS = { week: { open: 7 * 60 + 45, close: 16 * 60 + 45, postAt: 7 * 60 + 50 }, sunday: { open: 10 * 60, close: 15 * 60 + 30, postAt: 10 * 60 } };
const hoursOn = (date: string) => (new Date(`${date}T12:00:00Z`).getUTCDay() === 0 ? HOURS.sunday : HOURS.week);

/** UK date and minutes past midnight of a moment. */
function london(at: number) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}
/** The moment it is `minutes` past midnight, UK time, on a UK date (handles GMT and BST). */
function londonMoment(date: string, minutes: number) {
  const guess = Date.parse(`${date}T00:00:00Z`) + minutes * 60000;
  for (const offset of [0, 60, -60]) {
    const at = guess - offset * 60000, seen = london(at);
    if (seen.date === date && seen.minutes === minutes) return at;
  }
  return guess - 60 * 60000;
}
const nextDay = (date: string) => new Date(Date.parse(`${date}T12:00:00Z`) + 864e5).toISOString().slice(0, 10);

/** When an order placed at `at` should reach Slack: now within that day's hours (UK time), otherwise when they
 *  next start: 07:50 Monday to Saturday, 10:00 on Sunday. */
/** UK date of a moment. */
export const ukDateOf = (at: number) => london(at).date;
/** Like slackPostTime, but days the Roastery is marked closed in the diary (`closed`: UK dates) are skipped: posts
 *  wait for the first open day's start (the owner's request, 24 Dec 2026: no order posts over Christmas). */
export function slackPostTimeOpen(at: number, closed: Set<string>): number {
  let when = slackPostTime(at);
  for (let i = 0; i < 31 && closed.has(london(when).date); i++) {
    const next = nextDay(london(when).date);
    when = londonMoment(next, hoursOn(next).postAt);
  }
  return when;
}
export function slackPostTime(at: number): number {
  const { date, minutes } = london(at), today = hoursOn(date);
  if (minutes >= today.open && minutes <= today.close) return at;
  const day = minutes < today.open ? date : nextDay(date);
  return londonMoment(day, hoursOn(day).postAt);
}

interface Line { title: string; pack: string; packLabel?: string; grindLabel?: string; quantity: number; decaf?: boolean }
export interface SlackOrder {
  id: string; business?: string; createdAt: number; delivery: string; reference?: string; customerNote?: string; grams: number; lines: Line[];
  locationSnapshot?: { name?: string; postcode?: string } | null; customerSnapshot?: { postcode?: string } | null;
  dispatchDate?: string; standing?: { every?: number | string } | null; previousRunId?: string;
  standingRequest?: { every?: number | string; status?: string } | null;
}
// Slack's own escaping for message text: everything else is shown as typed.
const esc = (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const packName: Record<string, string> = { quarter: "250 g", kilo: "1 kg", half: "500 g" };
const kg = (grams: number) => `${new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 }).format(grams / 1000)} kg`;
const placed = (at: number) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" }).format(new Date(at));

const everyOf = (every?: number | string) => every === "month" ? "every month" : every === 1 ? "every week" : `every ${every} weeks`;
export function buildSlackOrder(order: SlackOrder, ordersUrl: string, held: boolean) {
  const business = order.business || "A customer";
  const bags = { quarter: 0, kilo: 0, all: 0 };
  for (const l of order.lines) { if (l.pack === "quarter" || l.pack === "kilo") bags[l.pack] += l.quantity; bags.all += l.quantity; }
  const place = order.locationSnapshot?.name && order.locationSnapshot.name !== "Main location" && order.locationSnapshot.name !== order.business ? order.locationSnapshot.name : "";
  const postcode = order.locationSnapshot?.postcode || order.customerSnapshot?.postcode || "";
  const fulfil = (order.delivery === "Delivery" || order.delivery === LOCAL_BIKE_DELIVERY) ? `${order.delivery}${[place, postcode].filter(Boolean).length ? ` to ${[place, postcode].filter(Boolean).join(", ")}` : ""}` : "Roastery collection";
  const sizes = [bags.quarter ? `${bags.quarter} × 250 g` : "", bags.kilo ? `${bags.kilo} × 1 kg` : ""].filter(Boolean).join(" + ");
  const lines = order.lines.map((l) => `• *${l.quantity}* × ${esc(l.title)} · ${esc(packName[l.pack] || l.packLabel || l.pack)} · ${esc(l.grindLabel || "Beans")}${l.decaf ? " · decaf" : ""}`);
  const note = order.customerNote ? `\n>${esc(order.customerNote).replace(/\n/g, "\n>")}` : "";
  // A standing order's next delivery, made when the last one was dispatched or skipped.
  const nextRun = !!(order.standing && order.previousRunId);
  const every = order.standing ? (order.standing.every === "month" ? "every month" : order.standing.every === 1 ? "every week" : `every ${order.standing.every} weeks`) : "";
  const schedule = order.standing ? `Standing order, ${every}${order.dispatchDate ? ` · dispatch ${esc(ukDate(order.dispatchDate))}` : ""}` : order.dispatchDate ? `Dispatch ${esc(ukDate(order.dispatchDate))}` : "";
  const text = [
    nextRun ? `:repeat: *Next standing order delivery: ${esc(business)}*` : `:coffee: *New wholesale order: ${esc(business)}*`,
    ...(schedule ? [`*${schedule}*`] : []),
    ...(order.standingRequest?.status === "requested" && !order.standing ? [`:repeat: *Asks for a standing order, ${everyOf(order.standingRequest.every)}*: approve it in Admin (choose the dispatch day) or decline it`] : []),
    `${esc(order.id)} · ${nextRun ? "made" : "placed"} ${esc(placed(order.createdAt))}${held ? " (overnight, posted this morning)" : ""}${order.reference ? ` · ref ${esc(order.reference)}` : ""}`,
    `*${bags.all} ${bags.all === 1 ? "bag" : "bags"}* (${sizes || "no bags"}) · ${kg(order.grams)} · ${esc(fulfil)}`,
    ...lines,
  ].join("\n") + note + (/^https?:\/\//.test(ordersUrl) ? `\n<${ordersUrl}|Open wholesale orders>` : "");
  return { text, unfurl_links: false, unfurl_media: false };
}

/** A customer changed or skipped a delivery of their standing order themselves: the same channel hears about it,
 *  with the new bags (none for a skip), the dispatch day and, for a skip, when the next delivery is. */
export interface SlackChange extends Pick<SlackOrder, "id" | "business" | "lines"> { dispatchDate?: string; nextDispatchDate?: string; already?: string; /** a member of Strangers made it */ by?: string }
const ukDate = (day?: string) => day ? new Date(`${day}T12:00:00Z`).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }) : "";
export function buildSlackChange(order: SlackChange, change: "skipped" | "once" | "ongoing", ordersUrl: string, at: number, held: boolean) {
  const business = order.business || "A customer";
  const day = ukDate(order.dispatchDate);
  const head = order.by
    ? (change === "skipped" ? `:no_entry_sign: *${esc(order.by)} skipped a standing order delivery for ${esc(business)}*` : `:pencil2: *${esc(order.by)} changed ${esc(business)}'s standing order*`)
    : change === "skipped"
    ? `:no_entry_sign: *${esc(business)} skipped a standing order delivery*`
    : `:pencil2: *${esc(business)} changed their standing order*`;
  const what = change === "skipped"
    ? `${day ? `Dispatch ${esc(day)} won't go out` : "This delivery won't go out"}${order.nextDispatchDate ? ` · next delivery ${esc(ukDate(order.nextDispatchDate))}` : ""}`
    : `${change === "once" ? "This delivery only" : "Every delivery from now on"}${day ? ` · dispatch ${esc(day)}` : ""}`;
  const bags = change === "skipped" ? [] : order.lines.map((l) => `• *${l.quantity}* × ${esc(l.title)} · ${esc(packName[l.pack] || l.packLabel || l.pack)} · ${esc(l.grindLabel || "Beans")}${l.decaf ? " · decaf" : ""}`);
  const warn = order.already ? [`:warning: *It was already ${order.already === "Ready" ? "packed and ready to go" : "being prepared"}: check the packing.*`] : [];
  const text = [head, ...warn, `${esc(order.id)} · ${esc(placed(at))}${held ? " (overnight, posted this morning)" : ""}`, what, ...bags].join("\n") + (/^https?:\/\//.test(ordersUrl) ? `\n<${ordersUrl}|Open wholesale orders>` : "");
  return { text, unfurl_links: false, unfurl_media: false };
}

/** The bike courier answered a Ready for collection WhatsApp (the owner's request, 9 Dec 2026). His words, quoted. */
export function buildSlackCourierReply(reply: { orderId: string | null; business: string | null; matched: string; text: string; sentAt: number }, ordersUrl: string) {
  const about = reply.orderId
    ? `${esc(reply.business || "A customer")} · ${esc(reply.orderId)}${reply.matched === "only" ? " (the only order waiting for him)" : ""}`
    : "Not sure which order: more than one is waiting, or none is";
  const quote = reply.text.split("\n").map(line => "> " + esc(line)).join("\n");
  const text = [":bike: *The bike courier replied on WhatsApp*", about, quote, esc(placed(reply.sentAt))].join("\n")
    + (/^https?:\/\//.test(ordersUrl) ? `\n<${ordersUrl}|Open ${reply.orderId ? "the order" : "wholesale orders"}>` : "");
  return { text, unfurl_links: false, unfurl_media: false };
}
