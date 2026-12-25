// Shop sales from Zettle (the owner's request, 22 Dec 2026): the pure sums, no imports, so tests run them directly.
// Each Zettle receipt carries the shop it came from (`site`); a day's receipts are added up per shop and product
// name, and the day is replaced whole on every read, so reading a day again never counts a sale twice.

export const SHOP_SALES_FROM = "2025-01-01"; // the owner's choice: history back to January 2025 only
export type ShopRole = "demand" | "view" | "off";
export const SHOP_ROLES: ShopRole[] = ["demand", "view", "off"];

const ukDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" });
export const ukDayOf = (ms: number) => ukDate.format(ms);
export const addDays = (day: string, n: number) => new Date(Date.parse(day + "T12:00:00Z") + n * 86400000).toISOString().slice(0, 10);

/** The UTC time of midnight in London at the start of `day` (GMT or BST). */
export function ukMidnight(day: string) {
  const utc = Date.parse(day + "T00:00:00Z"), bst = utc - 3600000;
  return ukDayOf(bst) === day ? bst : utc;
}

/** How a shop counts until an admin changes it: the Roastery shop (Dove Street) has no trade orders, so its sales
 *  are demand; Pottergate and All Saints Green order through the trade site, so their shop sales are view only;
 *  Ber Street (the Factory, not open yet) and Jarrolds (closed) are left out. */
export function defaultRole(name: string): ShopRole {
  const n = name.toLowerCase();
  if (/dove street|roastery/.test(n)) return "demand";
  if (/ber street|factory|jarrold/.test(n)) return "off";
  return "view";
}

/** A shop's name as the rest of the site calls it (Zettle names them by street), wherever its sales are shown. */
export function shopName(name: string) {
  const n = name.toLowerCase();
  if (/dove street/.test(n)) return "Roastery";
  if (/pottergate/.test(n)) return "Cafe";
  if (/all saints/.test(n)) return "ASG";
  if (/ber street/.test(n)) return "Factory";
  return name;
}

/** Whether an unchecked product is probably a bag of coffee: guessed as one of ours, in Zettle's roasted coffee
 *  category, or with a bag weight in its name. A coffee the guess doesn't know (new or past) must still be asked about. */
export function looksLikeCoffee(product: string, category: string | null, mapping: { coffee?: string | null }) {
  return !!mapping.coffee || /roasted|beans|retail coffee/i.test(category || "") || /\b\d+(?:\.\d+)?\s?k?g\b/i.test(product);
}

export interface ZettleLine { name?: unknown; variantName?: unknown; quantity?: unknown; unitPrice?: unknown }
export interface ZettlePayment { uuid?: unknown; amount?: unknown; type?: unknown }
export interface ZettlePurchase { site?: { uuid?: unknown; displayName?: unknown } | null; products?: ZettleLine[] | null; amount?: unknown; payments?: ZettlePayment[] | null }
/** `pence`: what was charged, after discounts (the owner's request, 23 Dec 2026); `discount`: what discounts took off. */
export interface DayRow { site: string; product: string; qty: number; pence: number; discount: number }
export interface SiteSeen { uuid: string; name: string }

/** A product's name as sold: its name, plus the option chosen (often the bag size) when there is one. */
export function productName(line: ZettleLine) {
  const name = typeof line.name === "string" && line.name.trim() ? line.name.trim() : "Custom amount";
  const variant = typeof line.variantName === "string" ? line.variantName.trim() : "";
  return (variant && variant.toLowerCase() !== name.toLowerCase() ? `${name} – ${variant}` : name).slice(0, 160);
}

/** One day's receipts → totals per shop and product. Refunds carry negative quantities, so they take sales back.
 *  Each line is counted at what was charged: the receipt's own total (`amount`, after line and whole-receipt
 *  discounts) shared over its lines by their full prices, the rest being discount. Never more than the full price,
 *  so anything added on top (a tip) isn't counted as a sale. */
export function aggregateDay(purchases: ZettlePurchase[]) {
  const rows = new Map<string, DayRow>(), sites = new Map<string, string>();
  for (const p of purchases) {
    const uuid = typeof p.site?.uuid === "string" && /^[\w-]{1,64}$/.test(p.site.uuid) ? p.site.uuid : "none";
    const name = typeof p.site?.displayName === "string" && p.site.displayName.trim() ? p.site.displayName.trim().slice(0, 80) : "No shop recorded";
    sites.set(uuid, name);
    const lines = (p.products || []).flatMap(line => {
      const qty = Number(line.quantity), price = Number(line.unitPrice);
      return Number.isFinite(qty) && qty !== 0 ? [{ product: productName(line), qty, full: Number.isFinite(price) ? Math.round(qty * price) : 0 }] : [];
    });
    const gross = lines.reduce((t, l) => t + l.full, 0), amount = Number(p.amount);
    const charged = !Number.isFinite(amount) || !gross ? gross : gross > 0 ? Math.max(0, Math.min(gross, Math.round(amount))) : Math.min(0, Math.max(gross, Math.round(amount)));
    let left = charged;
    lines.forEach((l, i) => {
      const pence = i === lines.length - 1 ? left : gross ? Math.round(l.full * charged / gross) : 0;
      left -= pence;
      const key = uuid + "\u0000" + l.product, row = rows.get(key) || { site: uuid, product: l.product, qty: 0, pence: 0, discount: 0 };
      row.qty += l.qty; row.pence += pence; row.discount += l.full - pence;
      rows.set(key, row);
    });
  }
  return { rows: [...rows.values()].filter(r => r.qty !== 0 || r.pence !== 0), sites: [...sites].map(([uuid, name]): SiteSeen => ({ uuid, name })) };
}

const siteOf = (p: ZettlePurchase) => typeof p.site?.uuid === "string" && /^[\w-]{1,64}$/.test(p.site.uuid) ? p.site.uuid : "none";

/** How a day's receipts were paid, per shop (the owner's request, 23 Dec 2026: what to expect in the bank):
 *  card and PayPal payments, which Zettle pays into the bank, cash, and anything else (gift cards, invoices…).
 *  Amounts include tips. `payments` maps each card payment's id to its shop, to find Zettle's fee for it. */
export interface PayRow { site: string; card: number; cash: number; other: number; cardCount: number }
export function paymentsOfDay(purchases: ZettlePurchase[]) {
  const rows = new Map<string, PayRow>(), payments = new Map<string, string>();
  for (const p of purchases) {
    const site = siteOf(p), row = rows.get(site) || { site, card: 0, cash: 0, other: 0, cardCount: 0 };
    for (const pay of Array.isArray(p.payments) ? p.payments : []) {
      const amount = Math.round(Number(pay?.amount)), type = typeof pay?.type === "string" ? pay.type.toUpperCase() : "";
      if (!Number.isFinite(amount)) continue;
      if (/CASH/.test(type)) row.cash += amount;
      else if (!/GIFT/.test(type) && /CARD|PAYPAL|QRC|VENMO/.test(type)) {
        row.card += amount; row.cardCount++;
        if (typeof pay.uuid === "string" && pay.uuid) payments.set(pay.uuid.toLowerCase(), site);
      } else row.other += amount;
    }
    rows.set(site, row);
  }
  return { rows: [...rows.values()].filter(r => r.card || r.cash || r.other), payments };
}

/** Zettle's fees for one day's card payments, per shop. Zettle lists each fee (negative, positive when a refund
 *  gives it back) against the payment it was for, in the preliminary account and, once settled, the liquid one;
 *  the liquid record wins so a fee is never counted twice. Fees for payments on other days are left out. */
export interface FeeTxn { originatorTransactionUuid?: unknown; originatingTransactionUuid?: unknown; amount?: unknown }
export function feesOfDay(payments: Map<string, string>, liquid: FeeTxn[], preliminary: FeeTxn[]) {
  const sum = (list: FeeTxn[]) => {
    const m = new Map<string, number>();
    for (const t of list) {
      const id = String(t.originatorTransactionUuid ?? t.originatingTransactionUuid ?? "").toLowerCase(), amount = Number(t.amount);
      if (id && Number.isFinite(amount)) m.set(id, (m.get(id) || 0) + amount);
    }
    return m;
  };
  const settled = sum(liquid), pending = sum(preliminary), out = new Map<string, { fees: number; count: number }>();
  for (const [id, site] of payments) {
    const amount = settled.has(id) ? settled.get(id)! : pending.get(id);
    if (amount === undefined) continue;
    const r = out.get(site) || { fees: 0, count: 0 };
    r.fees += -Math.round(amount); r.count++;
    out.set(site, r);
  }
  return out;
}

export const packOf = (grams: number) => grams === 250 ? "quarter" : grams === 500 ? "half" : grams === 1000 ? "kilo" : "other";

/** Wholesale pence for one bag of a coffee (the owner's decision, 22 Dec 2026): today's catalogue price for its size
 *  (500 g and other weights pro rata from the 1 kg price); a past coffee, or a size with no price, at the current
 *  range's average £ per kg for that size. Retail till prices stay on the Shop sales page and in the retail figures. */
export function wholesaleBagPrice(coffees: { id: string; prices?: { quarter?: number; kilo?: number }; customerOnly?: boolean; whiteLabel?: string[] }[]) {
  const general = coffees.filter(c => !c.customerOnly && !c.whiteLabel?.length);
  const avg = (perKg: (c: typeof coffees[number]) => number | undefined) => {
    const v = general.map(perKg).filter((x): x is number => typeof x === "number" && x > 0);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0;
  };
  const kiloAvg = avg(c => c.prices?.kilo), quarterAvg = avg(c => c.prices?.quarter ? c.prices.quarter * 4 : undefined) || kiloAvg;
  const byId = new Map(coffees.map(c => [c.id, c.prices || {}]));
  return (coffee: string | null, grams: number) => {
    const p = coffee ? byId.get(coffee) : undefined;
    if (grams === 250) return p?.quarter || (p?.kilo ? p.kilo / 4 : quarterAvg / 4);
    const perKg = p?.kilo || (p?.quarter ? p.quarter * 4 : kiloAvg);
    return perKg * grams / 1000;
  };
}

/** Grams of espresso a drink uses (the owner's figures, 23 Dec 2026): 19 g for each espresso drink, iced ones and
 *  an extra shot included, Bam and Wam too; filter, tea, chai (unless dirty), hot chocolate and the like use none.
 *  A rough estimate for the roast plan, not tied to any one coffee; decaf isn't told apart. */
export const ESPRESSO_GRAMS = 19;
export function espressoGrams(product: string) {
  const p = product.toLowerCase();
  if (/\+\s*1\s*shot|extra shot/.test(p)) return ESPRESSO_GRAMS;
  if (/filter|batch brew|babychino|babyccino|hot choc|\bkids\b|matcha|\btea\b|syrup|\boat\b|\bmilk\b|juice|water/.test(p)) return 0;
  if (/chai/.test(p) && !/dirty/.test(p)) return 0;
  return /latte|flat white|cappuc|capuc|cortado|cortardo|mocha|espresso|macchiato|long black|americano|piccolo|affogato|dirty chai|\bbam\b|\bwam\b|iced coffee/.test(p) ? ESPRESSO_GRAMS : 0;
}

/** Filter coffee, from the owner's recipe (25 Dec 2026): 115 g to 2.2 litres is about 52 g a litre, so about 12 g for
 *  a small (8oz) and 19 g for a large (12oz) or iced one. Only the drink itself ("Filter – Small"), never filter papers. */
export const FILTER_GRAMS = { small: 12, large: 19 };
export function filterGrams(product: string) {
  const size = /^filter\s*[–-]\s*(small|large|iced)\b/i.exec(product.trim())?.[1].toLowerCase();
  return !size ? 0 : size === "small" ? FILTER_GRAMS.small : FILTER_GRAMS.large;
}
/** About how much coffee goes into a drink, espresso or filter. */
export const drinkGrams = (product: string) => espressoGrams(product) || filterGrams(product);
