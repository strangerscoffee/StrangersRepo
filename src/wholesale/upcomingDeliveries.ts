import type { Env } from "../http";
import { addDays, ukDay } from "../insightsMath";
import { isDay } from "../rota/util";
import { nextDispatchDay, STANDING_EVERY, type Every } from "../wholesaleStanding";

const sampleLimit = 200;

interface ScheduledOrder {
  id: string;
  reference: string | null;
  branch: string | null;
  dispatchDate: string | null;
  seriesId: string | null;
  every: Every | null;
  status: "New" | "Preparing" | "Ready";
  method: string | null;
}

export async function upcomingDeliveries(env: Env, customerId: string, today = ukDay(Date.now())) {
  const through = addDays(today, 41);
  const { results } = await env.DB.prepare(`SELECT id,json_extract(data,'$.reference') AS reference,
    json_extract(data,'$.locationSnapshot.name') AS branch,json_extract(data,'$.delivery') AS method,
    json_extract(data,'$.dispatchDate') AS dispatchDate,json_extract(data,'$.standing.seriesId') AS seriesId,
    json_extract(data,'$.standing.every') AS every,
    json_extract(data,'$.status') AS status FROM wholesale_preview
    WHERE kind='order' AND json_extract(data,'$.customerId')=?
      AND json_extract(data,'$.preview')=0 AND json_extract(data,'$.deletedAt') IS NULL
      AND json_extract(data,'$.status') IN ('New','Preparing','Ready')
    ORDER BY dispatchDate IS NULL,dispatchDate,id LIMIT ?`).bind(customerId, sampleLimit + 1).all<ScheduledOrder>();

  const orders = results.slice(0, sampleLimit).map(({ seriesId, every, ...order }) => {
    const series = typeof seriesId === "string" && seriesId && every && STANDING_EVERY.includes(every) ? { seriesId, every } : null;
    return { ...order, date: isDay(order.dispatchDate) ? order.dispatchDate : null, series };
  });
  const capped = results.length > sampleLimit;
  const seriesCounts = new Map<string, number>();
  for (const { series } of orders) {
    if (series) seriesCounts.set(series.seriesId, (seriesCounts.get(series.seriesId) ?? 0) + 1);
  }
  const confirmed = orders.map(({ id, reference, branch, date, method, status, series }) =>
    ({ id, reference: reference || id, branch, date, method, status, standing: Boolean(series), projected: false }));
  const projected = [];
  for (const order of orders) {
    const { date, series, branch, method } = order;
    if (capped || !date || date < today || date > through || !series || seriesCounts.get(series.seriesId) !== 1) continue;
    for (let next = nextDispatchDay(date, series.every, today); next <= through; next = nextDispatchDay(next, series.every, today)) {
      projected.push({ id: null, reference: null, branch, date: next, method, status: null, standing: true, projected: true });
    }
  }
  const events = [...confirmed.filter(order => !order.date || order.date <= through), ...projected]
    .sort((a, b) => (a.date ?? "9999").localeCompare(b.date ?? "9999") || Number(a.projected) - Number(b.projected));
  return { customerId, today, through, events, capped, laterOrders: confirmed.filter(order => order.date && order.date > through).length };
}
