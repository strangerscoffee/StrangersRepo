// Historical orders can store delivery separately without a grand total. Use the
// saved total when present, including zero, and leave unrecognised amounts unknown.
export function wholesaleOrderTotal(order: { totalPence?: unknown; pence?: unknown; deliveryPence?: unknown }) {
  const { totalPence, pence, deliveryPence } = order;
  const delivery = deliveryPence ?? 0;
  const total = totalPence ?? (typeof pence === "number" && Number.isSafeInteger(pence)
    && typeof delivery === "number" && Number.isSafeInteger(delivery) ? pence + delivery : null);
  return typeof total === "number" && Number.isSafeInteger(total) && total >= 0 ? total : null;
}

/** SQL equivalent of wholesaleOrderTotal for projections that don't decode the order. */
export function wholesaleOrderTotalSql(data: string) {
  const total = `json_extract(${data},'$.totalPence')`;
  const coffee = `json_extract(${data},'$.pence')`;
  const delivery = `json_extract(${data},'$.deliveryPence')`;
  const subtotal = `${coffee}+COALESCE(${delivery},0)`;
  return `CASE WHEN json_type(${data},'$.totalPence')='integer' AND ${total} BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
    THEN ${total}
    WHEN ${total} IS NULL AND json_type(${data},'$.pence')='integer'
      AND (${delivery} IS NULL OR json_type(${data},'$.deliveryPence')='integer')
      AND ${coffee} BETWEEN -${Number.MAX_SAFE_INTEGER} AND ${Number.MAX_SAFE_INTEGER}
      AND COALESCE(${delivery},0) BETWEEN -${Number.MAX_SAFE_INTEGER} AND ${Number.MAX_SAFE_INTEGER}
      AND ${subtotal} BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}
    THEN ${subtotal} END`;
}
