// Email orders (stage one): turning what Workers AI read from a customer's email into a draft the staff orders page
// can review. No imports, so the tests load it directly. Nothing here places an order: a person approves each draft
// through "New order for a customer".

export const NOT_AN_ORDER = "This email may not be an order. Check it before doing anything.";
/** Read as not an order and no coffees found in it (a reply, thanks, a question about an invoice): closed by itself. */
export const plainlyNotAnOrder = (draft: { lines: unknown[]; unmatched: unknown[]; problems: string[] } | null) =>
  !!draft && !draft.lines.length && !draft.unmatched.length && draft.problems.includes(NOT_AN_ORDER);
export const NOT_ORDER_REASON = "Not an order (checked automatically)";

export type Pack = "quarter" | "kilo";
export interface Product { id: string; title: string; packs: Pack[]; grinds: { id: string; label: string; hint?: string }[]; inStock: boolean; yours?: boolean }
export interface Location { id: string; name: string; address?: string; postcode?: string }
export interface PastLine { productId: string; pack: string; grind: string; quantity: number; title?: string }
export interface PastOrder { id: string; createdAt: number; delivery: string; locationId?: string; lines: PastLine[]; status?: string; source?: string }
/** What the AI is asked to return (src/emailOrders/read.ts). */
export interface Reading {
  isOrder: boolean; usual: boolean;
  items: { coffee: string; size: string; grind: string; quantity: number }[];
  delivery: string; location: string; reference: string; notes: string; summary: string;
}
export interface DraftLine {
  productId: string; pack: Pack; grind: string; quantity: number;
  /** what the email said, word for word as the AI read it */
  said: string;
  /** "email": the email says it; "previous": filled in from previous orders; "guess": the usual default */
  packFrom: "email" | "previous" | "guess" | "staff"; grindFrom: "email" | "previous" | "guess" | "staff";
  /** how sure the coffee is: "sure" or "check" */
  coffee: "sure" | "check" | "previous" | "staff";
}
export interface Draft {
  lines: DraftLine[];
  unmatched: { said: string; quantity: number }[];
  delivery: string; deliveryFrom: "email" | "previous" | "guess" | "staff";
  locationId: string; locationFrom: "email" | "previous" | "guess" | "staff";
  reference: string; customerNote: string; summary: string;
  /** "From previous orders": every part of the draft filled in from what they ordered before, in words */
  fromPrevious: string[];
  problems: string[];
  /** set when staff changed the draft on the Email orders tab */
  edited?: { by: string; at: number };
}

export const DELIVERY = "Delivery", COLLECTION = "Roastery collection", BIKE = "Local bike delivery";
const MAX_BAGS = 999;

export const norm = (s: string) => (s || "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
  .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
const STOP = new Set(["the", "and", "of", "a", "coffee", "beans", "bag", "bags", "x", "kg", "g", "please", "blend", "single", "origin"]);
const words = (s: string) => norm(s).split(" ").filter(w => w && !STOP.has(w));

/** How well a product title fits what was written, 0 to 1. */
export function fit(said: string, title: string): number {
  const a = words(said), b = words(title);
  if (!a.length || !b.length) return 0;
  const n = norm(said), t = norm(title);
  if (n === t) return 1;
  let hits = 0;
  for (const w of a) if (b.some(x => x === w || (w.length >= 4 && (x.startsWith(w) || w.startsWith(x))))) hits++;
  const recall = hits / a.length, cover = hits / b.length;
  return Math.min(1, 0.7 * recall + 0.3 * cover + (t.includes(n) || n.includes(t) ? 0.15 : 0));
}

// White-label coffees (the owner's rule, 21 Dec 2026): one is only used for an email when it's plainly that
// customer's, because its own name (the words not shared with the general coffees, such as "Unthank Kitchen" in
// "Unthank Kitchen Bom Jesus") matches the business's name or their email address. Otherwise "Bom Jesus" is the
// general coffee, whatever white labels the business is allowed to order.
const LABEL_GENERIC = new Set(["own", "brand", "house", "roast", "espresso", "filter", "grind", "decaf", "label", "white", "special", "edition", "co", "company", "ltd", "limited"]);
const stem = (w: string) => w.length > 4 && w.endsWith("s") ? w.slice(0, -1) : w;
/** The words that name a white label's customer: its title less the general coffees' words. */
export function labelWords(title: string, generalTitles: string[]) {
  const general = new Set(generalTitles.flatMap(t => words(t)).map(stem));
  return [...new Set(words(title))].filter(w => w.length >= 3 && !LABEL_GENERIC.has(w) && !general.has(stem(w)));
}
/** Whether a white label's own name matches the business's name or one of its email addresses. */
export function whiteLabelFits(title: string, generalTitles: string[], customer: { business: string; emails: string[] }) {
  const label = labelWords(title, generalTitles);
  if (!label.length) return false;
  const business = new Set(words(customer.business).map(stem));
  const mail = customer.emails.filter(Boolean).map(e => e.toLowerCase().replace(/[^a-z0-9]/g, "")).join(" ");
  const hits = label.filter(w => business.has(stem(w)) || (w.length >= 4 && mail.includes(stem(w)))).length;
  return hits >= Math.max(1, Math.ceil(label.length / 2));
}
/** The coffees an email can be matched to: every general coffee, and only the white labels that fit the customer. */
export function coffeesForEmail(products: Product[], customer: { business: string; emails: string[] } | null) {
  const general = products.filter(p => !p.yours).map(p => p.title);
  return products.filter(p => !p.yours || (customer && whiteLabelFits(p.title, general, customer)));
}

/** The product meant by a name, preferring the customer's own coffee and coffees they've had before. */
export function matchProduct(said: string, products: Product[], usual: Set<string>) {
  let best: { product: Product; score: number } | null = null, second = 0;
  for (const product of products) {
    const score = fit(said, product.title) + (usual.has(product.id) ? 0.08 : 0) + (product.yours ? 0.2 : 0);
    if (!best || score > best.score) { second = best?.score ?? 0; best = { product, score }; }
    else if (score > second) second = score;
  }
  if (!best || best.score < 0.5) return null;
  return { product: best.product, sure: best.score >= 0.8 && best.score - second >= 0.15 };
}

export function packOf(size: string): Pack | null {
  const s = norm(size).replace(/\s+/g, "");
  if (!s) return null;
  if (/^(1kg|1000g|kilo|kg|1kilo|onekg|onekilo|1k)$/.test(s) || /kilo|1kg|1000/.test(s)) return "kilo";
  if (/250|quarter|small/.test(s)) return "quarter";
  return null;
}

const GRIND_WORDS: [RegExp, string[]][] = [
  [/\b(bean|beans|whole|wholebean|unground)\b/, ["beans", "bean", "whole"]],
  [/\b(espresso|fine|machine)\b/, ["fine", "espresso"]],
  [/\b(filter|medium|v60|aeropress|pour)\b/, ["medium", "filter"]],
  [/\b(cafetiere|french|press|coarse|batch|plunger)\b/, ["coarse", "cafetiere"]],
];
export function grindOf(said: string, options: Product["grinds"]): string | null {
  const s = norm(said);
  if (!s) return null;
  for (const option of options) if (norm(option.label) === s || option.id === s) return option.id;
  for (const [pattern, keys] of GRIND_WORDS) {
    if (!pattern.test(s)) continue;
    const found = options.find(o => keys.some(k => o.id === k || norm(o.label).includes(k) || norm(o.hint || "").includes(k)));
    if (found) return found.id;
  }
  return null;
}

const day = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Builds the draft from what the AI read. `past` is the customer's recent orders, newest first. */
export function buildDraft(reading: Reading, products: Product[], past: PastOrder[], locations: Location[], defaults: { locationId: string; localBike: boolean }): Draft {
  const usual = new Set(past.flatMap(o => o.lines.map(l => l.productId)));
  const lastLine = (productId: string) => past.flatMap(o => o.lines).find(l => l.productId === productId);
  const fromPrevious: string[] = [], problems: string[] = [], lines: DraftLine[] = [], unmatched: Draft["unmatched"] = [];
  const last = past[0];
  if (!reading.isOrder) problems.push(NOT_AN_ORDER);
  let items = reading.items.filter(i => i.coffee.trim() || i.quantity);
  if (!items.length && reading.usual && last) {
    // "Same as usual" or "same as last week": the bags of their last order, marked as such.
    for (const l of last.lines) {
      const product = products.find(p => p.id === l.productId);
      if (!product) { unmatched.push({ said: l.title || l.productId, quantity: l.quantity }); continue; }
      lines.push({ productId: product.id, pack: (product.packs.includes(l.pack as Pack) ? l.pack : product.packs[0]) as Pack, grind: product.grinds.some(g => g.id === l.grind) ? l.grind : product.grinds[0]?.id || "beans", quantity: l.quantity, said: "Same as their last order", packFrom: "previous", grindFrom: "previous", coffee: "previous" });
    }
    fromPrevious.push(`Bags: the same as their last order (${last.id.slice(0, 11)}…, ${day(last.createdAt)})`);
  }
  for (const item of items) {
    const quantity = Number.isInteger(item.quantity) && item.quantity > 0 ? Math.min(item.quantity, MAX_BAGS) : 1;
    const said = [item.quantity ? `${item.quantity} ×` : "", item.size, item.coffee, item.grind].filter(Boolean).join(" ").trim();
    const match = matchProduct(item.coffee, products, usual);
    if (!match) { unmatched.push({ said: said || item.coffee, quantity }); continue; }
    const p = match.product, before = lastLine(p.id);
    let pack = packOf(item.size), packFrom: DraftLine["packFrom"] = "email";
    if (!pack || !p.packs.includes(pack)) {
      if (pack && !p.packs.includes(pack)) problems.push(`${p.title} isn't sold in ${pack === "kilo" ? "1 kg" : "250 g"} bags.`);
      if (before && p.packs.includes(before.pack as Pack)) { pack = before.pack as Pack; packFrom = "previous"; fromPrevious.push(`${p.title}: bag size`); }
      else { pack = p.packs.includes("kilo") ? "kilo" : p.packs[0]; packFrom = "guess"; }
    }
    let grind = grindOf(item.grind, p.grinds), grindFrom: DraftLine["grindFrom"] = "email";
    if (!grind) {
      if (before && p.grinds.some(g => g.id === before.grind)) { grind = before.grind; grindFrom = "previous"; fromPrevious.push(`${p.title}: grind`); }
      else { grind = p.grinds[0]?.id || "beans"; grindFrom = "guess"; }
    }
    if (!p.inStock) problems.push(`${p.title} is out of stock.`);
    const same = lines.find(l => l.productId === p.id && l.pack === pack && l.grind === grind);
    if (same) { same.quantity = Math.min(MAX_BAGS, same.quantity + quantity); same.said += "; " + said; continue; }
    lines.push({ productId: p.id, pack, grind, quantity, said, packFrom, grindFrom, coffee: match.sure ? "sure" : "check" });
  }
  for (const u of unmatched) problems.push(`Couldn't match “${u.said}” to a coffee.`);
  if (!lines.length && !unmatched.length && reading.isOrder) problems.push("No bags found in the email.");
  if (lines.some(l => l.coffee === "check")) problems.push("Check the coffees marked “Check”.");

  // Delivery: what the email says, else what they had last time, else delivery.
  const said = norm(reading.delivery);
  let delivery = /collect|pick/.test(said) ? COLLECTION : /bike/.test(said) && defaults.localBike ? BIKE : /deliver|post|send|ship/.test(said) ? (defaults.localBike ? BIKE : DELIVERY) : "";
  let deliveryFrom: Draft["deliveryFrom"] = "email";
  if (!delivery && last) { delivery = last.delivery === BIKE && !defaults.localBike ? DELIVERY : last.delivery; deliveryFrom = "previous"; fromPrevious.push("Delivery or collection"); }
  if (!delivery) { delivery = defaults.localBike ? BIKE : DELIVERY; deliveryFrom = "guess"; }

  // Location: one the email names, else the last order's, else their default.
  let locationId = "", locationFrom: Draft["locationFrom"] = "email";
  if (reading.location.trim() && locations.length > 1) {
    const scored = locations.map(l => ({ l, s: Math.max(fit(reading.location, l.name), fit(reading.location, `${l.address || ""} ${l.postcode || ""}`)) })).sort((a, b) => b.s - a.s);
    if (scored[0]?.s >= 0.6) locationId = scored[0].l.id;
  }
  if (!locationId && locations.length > 1 && last?.locationId && locations.some(l => l.id === last.locationId)) { locationId = last.locationId; locationFrom = "previous"; fromPrevious.push("Location"); }
  if (!locationId) { locationId = locations.some(l => l.id === defaults.locationId) ? defaults.locationId : locations[0]?.id || "primary"; locationFrom = locations.length > 1 ? "guess" : "email"; }
  if (locations.length > 1 && locationFrom === "guess") problems.push("Check which location this is for.");

  return {
    lines, unmatched, delivery, deliveryFrom, locationId, locationFrom,
    reference: reading.reference.trim().slice(0, 80), customerNote: reading.notes.trim().slice(0, 1000), summary: reading.summary.trim().slice(0, 200),
    fromPrevious: [...new Set(fromPrevious)], problems: [...new Set(problems)],
  };
}

const key = (l: { productId: string; pack: string; grind: string }) => `${l.productId}/${l.pack}/${l.grind}`;
const bagSet = (lines: { productId: string; pack: string; grind: string; quantity: number }[]) => {
  const m = new Map<string, number>();
  for (const l of lines) m.set(key(l), (m.get(key(l)) || 0) + l.quantity);
  return m;
};
/** Whether two lists of bags are the same, and if not, in words how they differ. */
export function compareBags(draft: { productId: string; pack: string; grind: string; quantity: number }[], order: { productId: string; pack: string; grind: string; quantity: number }[], titleOf: (id: string) => string) {
  const a = bagSet(draft), b = bagSet(order), differences: string[] = [];
  const label = (k: string) => { const [id, pack, grind] = k.split("/"); return `${titleOf(id)} ${pack === "kilo" ? "1 kg" : "250 g"} ${grind}`; };
  for (const [k, n] of a) if (b.get(k) !== n) differences.push(`${label(k)}: draft ${n}, entered ${b.get(k) || 0}`);
  for (const [k, n] of b) if (!a.has(k)) differences.push(`${label(k)}: draft 0, entered ${n}`);
  return { same: !differences.length, differences };
}

/** Orders that look like this one: the same customer within `days`, with most of the same coffees. */
export function possibleDuplicates(lines: DraftLine[], orders: PastOrder[], at: number, days = 3) {
  if (!lines.length) return [];
  const mine = new Set(lines.map(l => l.productId));
  return orders.filter(o => Math.abs(o.createdAt - at) <= days * 864e5 && o.status !== "Cancelled").filter(o => {
    const theirs = new Set(o.lines.map(l => l.productId));
    const shared = [...mine].filter(id => theirs.has(id)).length;
    return shared && shared / Math.max(mine.size, theirs.size) >= 0.6;
  }).map(o => ({ orderId: o.id, createdAt: o.createdAt }));
}

/** Reads the AI's reply into a Reading, or null if it isn't one. Tolerates a reply wrapped in prose or code fences. */
export function parseReading(reply: unknown): Reading | null {
  let value: any = reply;
  if (typeof value === "string") {
    const start = value.indexOf("{"), end = value.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try { value = JSON.parse(value.slice(start, end + 1)); } catch { return null; }
  }
  if (!value || typeof value !== "object") return null;
  const str = (v: unknown, max: number) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "").replace(/\s+/g, " ").trim().slice(0, max);
  const items = Array.isArray(value.items) ? value.items.slice(0, 60).map((i: any) => ({
    coffee: str(i?.coffee, 120), size: str(i?.size, 30), grind: str(i?.grind, 60),
    quantity: Math.max(0, Math.min(MAX_BAGS, Math.round(Number(i?.quantity) || 0))),
  })) : [];
  return {
    isOrder: value.isOrder !== false, usual: value.usual === true, items,
    delivery: str(value.delivery, 60), location: str(value.location, 120), reference: str(value.reference, 80),
    notes: str(value.notes, 1000), summary: str(value.summary, 200),
  };
}

/** The address part of a From header: lower case, or "" if there isn't one. */
export function addressOf(from: string) {
  const m = /<([^<>\s]+@[^<>\s]+)>/.exec(from) || /([^\s<>"',;]+@[^\s<>"',;]+)/.exec(from);
  return m ? m[1].toLowerCase().replace(/^mailto:/, "") : "";
}

/** Whether Gmail's or Cloudflare's checks say the sender's domain really sent it (DMARC, or DKIM for that domain). */
export function senderVerified(headers: { key: string; value: string }[], from: string) {
  const domain = from.split("@")[1] || "";
  if (!domain) return false;
  for (const h of headers) {
    if (!/^(arc-)?authentication-results$/i.test(h.key)) continue;
    const v = h.value.toLowerCase();
    if (/\bdmarc=pass\b/.test(v) && v.includes(`header.from=${domain}`)) return true;
    if (new RegExp(`\\bdkim=pass\\b[^;]*header\\.(?:i=@?|d=)${domain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(v)) return true;
  }
  return false;
}

/** Plain text of an HTML email, for when it has no text part. */
export function htmlText(html: string) {
  return html.replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, " ").replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** The new part of a reply: drops quoted earlier messages ("On … wrote:", "> …") and signatures after "-- ". */
export function newPart(text: string) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n"), kept: string[] = [];
  for (const line of lines) {
    if (/^\s*(On .{4,200}wrote:|-----\s*Original Message|From: .+|Sent from my )/i.test(line) && kept.join("").trim()) break;
    if (/^-- ?$/.test(line)) break;
    if (/^\s*>/.test(line)) continue;
    kept.push(line);
  }
  return kept.join("\n").trim() || text.trim();
}

/** Workers AI's cost of one reply, in neurons (src/emailOrders/read.ts's model). */
export const neuronsFor = (usage: { prompt_tokens?: number; completion_tokens?: number } | undefined, rates = { in: 26668, out: 204805 }) =>
  ((usage?.prompt_tokens || 0) * rates.in + (usage?.completion_tokens || 0) * rates.out) / 1e6;
