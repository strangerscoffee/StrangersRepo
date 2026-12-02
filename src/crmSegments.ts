import type { CrmSource } from "./crmTypes";
import type { Env } from "./http";

const DAY=86_400_000;
type SegmentSource = "all" | CrmSource;
export type SegmentRule = "customers" | "never_ordered" | "recent" | "lapsed" | "outstanding" | "single_paid";
export type Segment = { id: string; name: string; source: SegmentSource; rule: SegmentRule; system: boolean };

// Only a complete, reconciled history can establish that this was the first paid order.
export const onePaidOrderSQL = `(p.source='consumer' AND s.mode='live' AND lower(p.status)='active'
  AND p.order_count=json_array_length(p.orders_json)
  AND p.order_count=(SELECT COUNT(DISTINCT json_extract(o.value,'$.reference')) FROM json_each(p.orders_json) o)
  AND (SELECT COUNT(*)=1 FROM json_each(p.orders_json) o WHERE json_extract(o.value,'$.test')=0
    AND json_extract(o.value,'$.payment') IN ('paid','partially_refunded') AND json_extract(o.value,'$.netPaidPence')>0
    AND lower(json_extract(o.value,'$.status')) NOT IN ('cancelled','refunded','pending','unpaid'))
  AND NOT EXISTS(SELECT 1 FROM json_each(p.orders_json) o WHERE json_extract(o.value,'$.test')=0
    AND (json_extract(o.value,'$.payment') IS NULL OR json_extract(o.value,'$.payment')='unverified'
      OR json_type(o.value,'$.at') IS NOT 'integer' OR json_extract(o.value,'$.at')<=0
      OR json_extract(o.value,'$.at')>unixepoch('now','subsec')*1000)))`;
export const sourceNames = new Set(["all", "consumer", "wholesale"]);
export const builtInSegments: Segment[] = [
  { id: "all-customers", name: "All customers", source: "all", rule: "customers", system: true },
  { id: "first-order", name: "Yet to order", source: "all", rule: "never_ordered", system: true },
  { id: "second-order", name: "First to second order", source: "consumer", rule: "single_paid", system: true },
  { id: "recent-buyers", name: "Recent order activity", source: "all", rule: "recent", system: true },
  { id: "lapsed-buyers", name: "Due for a follow-up", source: "all", rule: "lapsed", system: true },
  { id: "outstanding-balance", name: "Outstanding balance", source: "wholesale", rule: "outstanding", system: true },
];

export function segmentFilter(segment: Segment, now: number): [string, Array<string | number>] {
  const conditions: string[] = [];
  const values: Array<string | number> = [];
  if (segment.source !== "all") { conditions.push("p.source=?"); values.push(segment.source); }
  switch (segment.rule) {
    case "never_ordered": conditions.push("p.order_count=0"); break;
    case "recent": conditions.push("p.last_order_at>=?"); values.push(now - 30 * DAY); break;
    case "lapsed": conditions.push("p.last_order_at<?"); values.push(now - 60 * DAY); break;
    case "outstanding": conditions.push("p.outstanding_pence>0"); break;
    case "single_paid": conditions.push(onePaidOrderSQL); break;
  }
  return [conditions.length ? " WHERE " + conditions.join(" AND ") : "", values];
}


export async function findSegment(env:Env,id:string):Promise<Segment|null>{
  const builtIn=builtInSegments.find(s=>s.id===id);
  if (builtIn) return builtIn;
  const saved=await env.DB.prepare("SELECT id,name,source,rule FROM crm_segments WHERE id=?").bind(id).first<Omit<Segment,"system">>();
  return saved ? {...saved,system:false} : null;
}
