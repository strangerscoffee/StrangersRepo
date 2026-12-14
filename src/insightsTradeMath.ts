import { addDays, daysBetween, mondayOf, type Pack } from "./insightsMath";
import type { DispatchOrder } from "./insightsOperations";

export interface TradeAccount { id: string; name: string; hold: boolean; internal: boolean }
export interface TradeLine {
  day: string; order: string; reference: string; account: string | null; branch: string | null; branchName: string;
  coffee: string; title: string; grams: number; pence: number; bags: number; pack: Pack;
  source: "site" | "quickbooks" | "csv"; adjustment: boolean; channel: "external" | "shops" | "unassigned";
}
const total = (lines: TradeLine[]) => lines.reduce((sum, line) => sum + (line.adjustment ? 0 : Math.max(0, line.grams)), 0);
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b), midd = Math.floor(sorted.length / 2);
  return sorted.length ? (sorted[midd] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2 : 0;
};
const eventsFor = (lines: TradeLine[]) => {
  const orders = new Map<string, { day: string; id: string; reference: string; source: string; grams: number; adjustment: boolean }>();
  for (const line of lines) {
    const row = orders.get(line.order) || { day: line.day, id: line.order, reference: line.reference, source: line.source, grams: 0, adjustment: line.adjustment };
    row.grams += line.grams;
    orders.set(line.order, row);
  }
  return [...orders.values()].sort((a, b) => b.day.localeCompare(a.day) || a.reference.localeCompare(b.reference));
};

export function customerFollowups(today: string, lines: TradeLine[], orders: DispatchOrder[], accounts: TradeAccount[]) {
  const end = mondayOf(today), start = addDays(end, -28), prior = addDays(start, -28), year = addDays(start, -364);
  const result = [];
  const accountLines = new Map<string, TradeLine[]>(), accountOrders = new Map<string, DispatchOrder[]>();
  for (const line of lines) {
    if (!line.account || line.source === "csv") continue;
    const rows = accountLines.get(line.account) || [];
    rows.push(line);
    accountLines.set(line.account, rows);
  }
  for (const order of orders) {
    if (!order.account) continue;
    const rows = accountOrders.get(order.account) || [];
    rows.push(order);
    accountOrders.set(order.account, rows);
  }
  for (const account of accounts) {
    if (account.internal || !accountLines.has(account.id)) continue;
    const history = accountLines.get(account.id)!;
    const recent = history.filter(line => line.day >= start && line.day < end);
    const older = history.filter(line => line.day >= prior && line.day < start);
    const weeks = Array(8).fill(0) as number[];
    const days = new Map<string, number>();
    for (const row of history) {
      if (row.adjustment || row.grams <= 0 || row.day > today) continue;
      days.set(row.day, (days.get(row.day) || 0) + row.grams);
      if (row.day >= prior && row.day < end) weeks[Math.floor(daysBetween(prior, row.day) / 7)] += row.grams;
    }
    const orderDays = [...days.keys()].sort(), last = orderDays.at(-1) || null;
    const lastYear = history.filter(line => line.day >= year && line.day < addDays(year, 28));
    const gaps = orderDays.slice(1).map((day, i) => daysBetween(orderDays[i], day)).slice(-12);
    const cadence = gaps.length >= 3 ? Math.max(1, Math.round(median(gaps))) : null;
    const due = last && cadence ? addDays(last, cadence) : null;
    const open = (accountOrders.get(account.id) || []).filter(order => ["New", "Preparing", "Ready"].includes(order.status));
    const next = open.filter(order => !order.promised || order.promised >= today)
      .sort((a, b) => (a.promised || today).localeCompare(b.promised || today));
    const standing = open.filter(order => order.standing);
    const skipped = (accountOrders.get(account.id) || []).filter(order => order.skipped && (order.promised || order.placed) >= prior);
    const paused = standing.some(order => order.standingIssue) || (accountOrders.get(account.id) || [])
      .some(order => order.standingIssue && (order.promised || order.placed) >= start);
    const previous = total(older), current = total(recent), drop = previous - current;
    const complete = !!orderDays[0] && orderDays[0] <= prior;
    const falling = complete && previous >= 2000 && drop >= Math.max(2000, previous * 0.2);
    const reorder = !!due && due <= addDays(today, 3) && !account.hold && !paused && !next.length && !skipped.some(order => (order.promised || order.placed) >= addDays(today, -(cadence || 7)));
    const usual = median(orderDays.slice(-8).map(day => days.get(day)!));
    const typical = median(weeks.slice(0, 7)), recentWeek = weeks[7];
    const unusual = complete && weeks.slice(0, 7).filter(Boolean).length >= 4 &&
      Math.abs(recentWeek - typical) >= Math.max(2000, typical * 0.5);
    if (!falling && !reorder && !unusual) continue;
    const branches = new Map<string, { name: string; current: number; previous: number }>();
    for (const [range, rows] of [["current", recent], ["previous", older]] as const) {
      for (const row of rows) {
        const branch = row.branch || "unassigned", value = branches.get(branch) || { name: row.branchName, current: 0, previous: 0 };
        if (!row.adjustment) value[range] += Math.max(0, row.grams);
        branches.set(branch, value);
      }
    }
    const score = Math.max(falling ? drop : 0, reorder ? usual : 0, unusual ? Math.abs(recentWeek - typical) : 0);
    result.push({ ...account, score, falling, reorder, unusual, current, previous, recentWeek, typical, due, last, cadence,
      priorYear: lastYear.length ? total(lastYear) : null, branches: [...branches.values()],
      paused, skipped: skipped.length, creditPence: [...recent, ...older].filter(line => line.adjustment).reduce((sum, line) => sum + line.pence, 0),
      next: next.slice(0, 4).map(order => ({ id: order.id, reference: order.reference, day: order.promised, standing: order.standing,
        grams: order.lines.reduce((sum, line) => sum + line.grams, 0) })),
      standing: standing.slice(0, 3).map(order => ({ id: order.id, reference: order.reference, day: order.promised,
        grams: order.lines.reduce((sum, line) => sum + line.grams, 0) })),
      orders: eventsFor([...recent, ...older]), saleOrders: eventsFor(lastYear) });
  }
  return { start, end: addDays(end, -1), prior, priorEnd: addDays(start, -1), year, yearEnd: addDays(year, 27),
    unresolved: eventsFor(lines.filter(line => !line.account)).slice(0, 50), rows: result.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)) };
}
