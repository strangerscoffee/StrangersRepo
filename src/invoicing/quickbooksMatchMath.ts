// How unbilled orders are paired with invoices raised by hand in QuickBooks (src/invoicing/quickbooksMatches.ts). Import-free
// so the rules can be tested on their own.
const DAY = 86400000;
const nameKey = (value: unknown) => String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const londonDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" });
export const ukDay = (at: number) => londonDate.format(at);
export const shift = (date: string, days: number) => new Date(Date.parse(date + "T12:00:00Z") + days * DAY).toISOString().slice(0, 10);

export interface OrderRow {
  id: string; version: number; customerId: string; customerVersion?: number; business: string; quickbooksName: string | null;
  totalPence: number; createdAt: number; dispatchedAt: number | null; onTab: number; reference?: string | null;
}
export interface Remote { id: string; number: string; date: string; totalPence: number; customerId: string; customerName: string; balancePence: number | null; currency?: string }
export interface Suggestion {
  orderId: string; version: number; customerId: string; business: string; totalPence: number; createdAt: number;
  dispatchedAt: number | null; onTab: boolean; orderReference: string | null;
  match: "exact" | "ambiguous" | "amount" | "none"; invoice: Remote | null; candidates: Remote[]; candidateCount: number;
}
export const orderWindow = (order: OrderRow, today: string) => ({ from: shift(ukDay(order.createdAt), -1),
  to: shift(order.dispatchedAt ? ukDay(order.dispatchedAt) : today, 14) });

type CustomerName = Pick<OrderRow, "customerId" | "quickbooksName" | "business">;
type ReviewScope = { orderIds: ReadonlySet<string>; candidateLimit: number };
const namesOf = (customer: CustomerName) => [...new Set([nameKey(customer.quickbooksName), nameKey(customer.business)].filter(Boolean))];

function addOwner(owners: Map<string, Set<string>>, name: string, id: string) {
  if (!name || !id) return;
  if (!owners.has(name)) owners.set(name, new Set());
  owners.get(name)!.add(id);
}

function firstDate(invoices: Remote[], from: string) {
  let low = 0, high = invoices.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (invoices[middle].date < from) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** An exact suggestion requires a unique order and invoice. A different total is offered for manual review. */
export function pairUp(orders: OrderRow[], invoices: Remote[], links: Record<string, string>, used: Set<string>, today: string,
  customers: CustomerName[] = orders, review?: ReviewScope): Suggestion[] {
  const localOwners = new Map<string, Set<string>>(), remoteOwners = new Map<string, Set<string>>();
  for (const customer of customers) for (const name of namesOf(customer)) addOwner(localOwners, name, customer.customerId);
  const linked = new Set(Object.values(links));
  const byCustomer = new Map<string, { invoices: Remote[]; byTotal: Map<number, Remote[]> }>();
  const remoteNames = new Map<string, string>();
  for (const invoice of [...invoices].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id))) {
    const name = nameKey(invoice.customerName);
    remoteNames.set(invoice.id, name);
    addOwner(remoteOwners, name, invoice.customerId);
    if (used.has(invoice.id) || !invoice.customerId || !Number.isSafeInteger(invoice.totalPence) || invoice.totalPence <= 0 ||
      (invoice.currency !== undefined && invoice.currency !== "GBP")) continue;
    let customer = byCustomer.get(invoice.customerId);
    if (!customer) {
      customer = { invoices: [], byTotal: new Map() };
      byCustomer.set(invoice.customerId, customer);
    }
    customer.invoices.push(invoice);
    if (!customer.byTotal.has(invoice.totalPence)) customer.byTotal.set(invoice.totalPence, []);
    customer.byTotal.get(invoice.totalPence)!.push(invoice);
  }
  const fallbackOwners = new Map<string, Set<string>>();
  for (const [name, ids] of remoteOwners) {
    for (const id of ids) for (const local of localOwners.get(name) ?? []) addOwner(fallbackOwners, id, local);
  }
  const uniqueExact = new Map<string, boolean>();
  const prepared = orders.map(order => {
    let customerId = links[order.customerId];
    let acceptedNames: Set<string> | null = null;
    if (!customerId) {
      const names = namesOf(order);
      const owners = new Set(names.flatMap(name => [...(remoteOwners.get(name) || [])]));
      if (owners.size === 1 && names.every(name => localOwners.get(name)?.size === 1)) {
        const [owner] = owners;
        if (!linked.has(owner) && fallbackOwners.get(owner)?.size === 1) {
          customerId = owner;
          acceptedNames = new Set(names);
        }
      }
    }
    const customer = byCustomer.get(customerId);
    const { from, to } = orderWindow(order, today);
    const exact = customer?.byTotal.get(order.totalPence) ?? [];
    const visible = review?.orderIds.has(order.id) ?? true;
    const candidateLimit = visible ? review?.candidateLimit ?? exact.length : 0;
    const candidates: Remote[] = [];
    let candidateCount = 0;
    for (let i = firstDate(exact, from); i < exact.length && exact[i].date <= to; i++) {
      const invoice = exact[i];
      if (acceptedNames && !acceptedNames.has(remoteNames.get(invoice.id)!)) continue;
      if (candidateCount < candidateLimit) candidates.push(invoice);
      candidateCount++;
      const unique = uniqueExact.get(invoice.id);
      if (unique !== false) uniqueExact.set(invoice.id, unique === undefined);
    }
    return { order, invoices: customer?.invoices ?? [], acceptedNames, from, to, visible, candidates, candidateCount };
  });
  const taken = new Set<string>();
  const amountMatches = new Map<string, Remote>();
  for (const { order, invoices, acceptedNames, from, to, visible, candidateCount } of prepared) {
    if (candidateCount) continue;
    for (let i = firstDate(invoices, from); i < invoices.length && invoices[i].date <= to; i++) {
      const invoice = invoices[i];
      // Keep all exact candidates available to their eligible orders, including the unresolved ones.
      if (uniqueExact.has(invoice.id) || taken.has(invoice.id) || (acceptedNames && !acceptedNames.has(remoteNames.get(invoice.id)!))) continue;
      taken.add(invoice.id);
      if (visible) amountMatches.set(order.id, invoice);
      break;
    }
  }
  return prepared.filter(row => row.visible).map(({ order, candidates, candidateCount }) => {
    const row = { orderId: order.id, version: order.version, customerId: order.customerId, business: order.business, totalPence: order.totalPence,
      createdAt: order.createdAt, dispatchedAt: order.dispatchedAt || null, onTab: !!order.onTab, orderReference: order.reference || null };
    if (candidateCount === 1 && uniqueExact.get(candidates[0].id)) {
      return { ...row, match: "exact", invoice: candidates[0], candidates: [], candidateCount: 0 };
    }
    if (candidateCount) return { ...row, match: "ambiguous", invoice: null, candidates, candidateCount };
    const invoice = amountMatches.get(order.id) ?? null;
    return { ...row, match: invoice ? "amount" : "none", invoice, candidates: [], candidateCount: 0 };
  });
}

