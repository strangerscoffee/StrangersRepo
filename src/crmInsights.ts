import type { CrmMode, CrmOrder, CrmSource } from "./crmTypes";

const DAY = 86_400_000;
const fulfilled = new Set(["dispatched", "completed", "delivered", "collected"]);

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function crmInsights(source: CrmSource, mode: CrmMode, orders: CrmOrder[], now = Date.now()) {
  const paid = orders.filter(order => !order.test && order.at <= now && (order.netPaidPence ?? 0) > 0 &&
    (order.payment === "paid" || order.payment === "partially_refunded"));
  const qualifying = source === "consumer" ? paid : orders.filter(order => !order.test && order.at <= now &&
    fulfilled.has(order.status.toLowerCase()));
  const times = qualifying.map(order => order.at).sort((a, b) => b - a);
  const gaps = times.slice(1).map((at, index) => (times[index] - at) / DAY);
  const intervals = gaps.filter(gap => gap >= 3 && gap <= 120);
  const averageOrderValuePence = paid.length
    ? Math.round(paid.reduce((sum, order) => sum + order.netPaidPence!, 0) / paid.length) : null;
  const baseline = {
    averageOrderValuePence, averageOrderIntervalDays: gaps.length
      ? Math.round(10 * gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length) / 10 : null,
    nextOrderAt: null as number | null, nextOrderWindow: null as { start: number; end: number } | null,
    projected90DayRevenuePence: null as number | null, confidence: "none",
    reason: mode === "preview" ? "Test orders appear in history. Forecasts need live purchases."
      : "There is too little recent order history for a forecast.",
  };
  if (mode === "preview" || intervals.length < 2) return baseline;
  const typical = median(intervals);
  const age = (now - times[0]) / DAY;
  if (age > Math.max(90, 2.5 * typical) || gaps[0] > 120) return baseline;
  const variation = median(intervals.map(gap => Math.abs(gap - typical)));
  const confidence = intervals.length >= 4 && variation <= typical * .25 && age <= typical * 1.5 ? "high"
    : variation <= typical * .5 ? "medium" : "low";
  const width = Math.max(3, typical * (confidence === "high" ? .25 : .5), variation);
  const next = times[0] + typical * DAY;
  const firstOpportunity = Math.max(0, (next - now) / DAY);
  return {
    ...baseline, nextOrderAt: Math.round(next), nextOrderWindow: {
      start: Math.round(Math.max(times[0], next - width * DAY)), end: Math.round(next + width * DAY),
    }, confidence,
    projected90DayRevenuePence: averageOrderValuePence !== null && confidence !== "low" && firstOpportunity <= 90
      ? Math.round(averageOrderValuePence * (1 + Math.floor((90 - firstOpportunity) / typical)) *
        (confidence === "high" ? .85 : .6) * Math.min(1, typical / Math.max(1, age))) : null,
    reason: `Based on ${intervals.length} recent intervals between ${source === "consumer" ? "paid" : "fulfilled"} orders. The order window is an estimate.`,
  };
}
