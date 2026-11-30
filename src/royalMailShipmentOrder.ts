// A conventional label uses the wholesale order ID. A multi-box booking uses either
// one reference per box or one consignment reference for the entire plan.
export const WHOLESALE_SHIPMENT_REFERENCE = String.raw`WS-[A-F0-9]{32}(?:-(?:B(?:[1-9]|[1-4]\d|50)|C(?:[2-9]|[1-4]\d|50)))?`;
export const boxNumberSql = "CAST(substr(s.order_id,38) AS INTEGER)";
const plannedCount = "json_array_length(p.weights)";
export const shipmentOrderJoin = `CROSS JOIN wholesale_preview o ON o.kind='order' AND o.id=substr(s.order_id,1,35)
  LEFT JOIN wholesale_royal_mail_box_plans p ON length(s.order_id)>35 AND p.order_id=o.id`;
export const wholeConsignmentSql = `(s.order_id=o.id||'-C'||${plannedCount} AND ${plannedCount} BETWEEN 2 AND 50)`;
export const belongsToOrder = `(s.order_id=o.id OR (${boxNumberSql} BETWEEN 1 AND ${plannedCount}
  AND s.order_id=o.id||'-B'||${boxNumberSql}) OR ${wholeConsignmentSql})`;

// A well-formed row can still refer to a different revision/weight. Keep it visible
// for review without offering the PDF or using it as proof in setup checks.
export const matchesShippingPlan = `CASE WHEN s.order_id=o.id THEN 1
  WHEN ${wholeConsignmentSql} THEN p.shipping_fingerprint=s.shipping_fingerprint AND s.package_weights=p.weights
    AND s.weight_grams=(SELECT sum(value) FROM json_each(p.weights))
  ELSE p.shipping_fingerprint=s.shipping_fingerprint AND s.weight_grams=json_extract(p.weights,'$['||MAX(0,${boxNumberSql}-1)||']') END`;
