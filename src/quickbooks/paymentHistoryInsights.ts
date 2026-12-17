import type { Env } from "../http";
import { ukDay } from "../insightsMath";
import { liveCompany } from "./customerSearch";
import { internalShopReceipt } from "./internalShopPayments";
import { RECEIPT_STALE_AFTER } from "./paymentReceiptSync";
import { pendingPaymentEvidence } from "./paymentReceipts";
import { verifiedOwnerQuery } from "./paymentReservations";

type PaymentYear = { year: number; count: number; receivedPence: number };
export type PaymentHistoryInsights = {
  status: "complete" | "partial" | "stale" | "unconfirmed";
  from: string | null; to: string | null; asOf: number | null;
  count: number; receivedPence: number | null; lastDay: string | null; years: PaymentYear[];
  reviewCount: number; excludedCount: number; syncPending: boolean;
  medianGapDays: number | null; gapCount: number;
};

type Summary = {
  verified: number; fresh: number; checkpoint: number | null; pending: number;
  firstDay: string | null; lastDay: string | null; lastRead: number | null;
  reviewCount: number; excludedCount: number; years: string; medianGapDays: number | null; gapCount: number;
};

// Cash received is independent of invoice sales, reservations and available credit.
// Use the register's Live revision and evidence gates. Only a confirmed one-to-one
// owner can scope an account. Entire-company totals include unassigned external cash.
export async function paymentHistoryInsights(env: Env, account: string | null): Promise<PaymentHistoryInsights | null> {
  const company = await env.DB.prepare(`WITH ${liveCompany} SELECT * FROM live`)
    .first<{ realm: string; generation: string; version: number }>();
  if (!company) return null;
  const now = Date.now();
  const scoped = account !== null;
  // Recheck the connection in the same statement as receipt and owner reads.
  // When the full scan is incomplete or old, only recent point reads can count.
  const row = await env.DB.prepare(`WITH ${verifiedOwnerQuery("?6")}, ${liveCompany},
    excluded_payers AS MATERIALIZED (
      SELECT t.remote_id FROM trusted t JOIN wholesale_preview c ON c.kind='customer' AND c.id=t.local_id
      WHERE t.remote_id IS NOT NULL AND (c.data->>'$.hidePrices'=1 OR c.data->>'$.deletedAt' IS NOT NULL)
    ), external_owners AS MATERIALIZED (
      SELECT * FROM owners WHERE remote_id NOT IN (SELECT remote_id FROM excluded_payers)
    ), coverage AS MATERIALIZED (
      SELECT s.covered_through AS checkpoint,
        COALESCE(s.phase='cdc' AND s.covered_through>=s.scan_started_at AND s.covered_through BETWEEN ?7 AND ?8,0) AS fresh,
        (s.last_error<>'' OR s.pending_through>0 OR EXISTS(
          SELECT 1 FROM quickbooks_events e WHERE e.environment=?1 AND e.realm_id=?2
            AND e.entity='Payment' AND e.state<>'done' AND (e.state IN ('queued','processing')
              OR MAX(e.event_at,e.created_at)>s.covered_through OR NOT EXISTS (
                SELECT 1 FROM qb_payment_receipts r WHERE r.environment=e.environment AND r.realm_id=e.realm_id
                  AND r.payment_id=e.entity_id AND r.connection_generation=?3 AND r.connection_version=?5)))) AS pending,
        (?6 IS NULL OR EXISTS(SELECT 1 FROM external_owners WHERE local_id=?6)) AS verified
      FROM live l LEFT JOIN qb_payment_sync s ON s.environment=?1 AND s.realm_id=l.realm
        AND s.connection_generation=l.generation AND s.connection_version=l.version
      WHERE l.realm=?2 AND l.generation=?3 AND l.version=?5
    ), classified AS MATERIALIZED (
      SELECT p.customer_id,p.txn_date,p.total_pence,p.observed_at,
        CASE
          WHEN p.status IN ('deleted','void') THEN 'excluded'
          WHEN ${pendingPaymentEvidence} THEN 'review'
          WHEN p.total_pence=0 AND p.effect IN ('noncash','credit') AND p.status IN ('recorded','applied') THEN 'excluded'
          WHEN p.effect<>'cash' OR p.status NOT IN ('available','applied') OR p.currency<>'GBP'
            OR p.sync_token<0 OR p.provider_updated_at<=0 OR p.provider_updated_at>p.read_started_at+120000
            OR length(p.payment_id) NOT BETWEEN 1 AND 32 OR p.payment_id GLOB '*[^0-9]*'
            OR p.observed_at NOT BETWEEN 1 AND ?8 OR p.reason<>''
            OR length(p.customer_id) NOT BETWEEN 1 AND 32 OR p.customer_id GLOB '*[^0-9]*'
            OR date(p.txn_date,'+0 days') IS NOT p.txn_date OR p.txn_date>?9
            OR typeof(p.total_pence)<>'integer' OR p.total_pence NOT BETWEEN 1 AND 9007199254740991
            OR typeof(p.unapplied_pence)<>'integer' OR p.unapplied_pence NOT BETWEEN 0 AND p.total_pence
            OR (p.status='available')<>(p.unapplied_pence>0) THEN 'review'
          WHEN NOT s.fresh AND p.observed_at<?7 THEN 'stale'
          ELSE 'cash' END AS category
      FROM coverage s ${scoped ? "CROSS JOIN external_owners v ON v.local_id=?6" : ""}
      CROSS JOIN qb_payment_receipts p
      WHERE p.environment=?1 AND p.realm_id=?2 AND p.connection_generation=?3 AND p.connection_version=?5
        AND ${scoped ? "p.customer_id=v.remote_id" : "p.customer_id NOT IN (SELECT remote_id FROM excluded_payers) AND NOT " + internalShopReceipt("p")}
    ), yearly AS (
      SELECT CAST(substr(txn_date,1,4) AS INTEGER) AS year,COUNT(*) AS n,TOTAL(total_pence) AS pence
      FROM classified WHERE category='cash' GROUP BY year ORDER BY year DESC
    ), intervals AS (
      SELECT julianday(txn_date)-julianday(LAG(txn_date) OVER (PARTITION BY customer_id ORDER BY txn_date)) AS gap
      FROM classified WHERE category='cash' GROUP BY customer_id,txn_date
    ), ranked AS (
      SELECT gap,ROW_NUMBER() OVER (ORDER BY gap) AS rn,COUNT(*) OVER () AS n FROM intervals WHERE gap>0
    ), cadence AS (
      SELECT COUNT(*) AS gapCount,AVG(gap) FILTER (WHERE rn IN ((n+1)/2,(n+2)/2)) AS medianGapDays FROM ranked
    ), totals AS (
      SELECT MIN(txn_date) FILTER (WHERE category='cash') AS firstDay,
        MAX(txn_date) FILTER (WHERE category='cash') AS lastDay,MAX(observed_at) FILTER (WHERE category='cash') AS lastRead,
        COUNT(*) FILTER (WHERE category='review') AS reviewCount,COUNT(*) FILTER (WHERE category<>'cash') AS excludedCount
      FROM classified
    )
    SELECT coverage.*,totals.*,cadence.*,
      (SELECT json_group_array(json_object('year',year,'count',n,'receivedPence',pence)) FROM yearly) AS years
    FROM coverage CROSS JOIN totals CROSS JOIN cadence`)
    .bind("production",company.realm,company.generation,null,company.version,account,now-RECEIPT_STALE_AFTER,now,ukDay(now))
    .first<Summary>();
  if (!row) return null;
  const years: PaymentYear[] = JSON.parse(row.years);
  const pence = years.reduce((sum, year) => sum + year.receivedPence, 0);
  if (!Number.isSafeInteger(pence)) return null;
  const syncPending = !row.fresh || !!row.pending;
  const status = !row.verified ? "unconfirmed" : !row.fresh && !years.length && row.checkpoint ? "stale"
    : syncPending || row.reviewCount ? "partial" : "complete";
  const asOf = row.checkpoint && row.checkpoint <= now ? row.checkpoint : null;
  // Gaps between distinct receipt dates are payment cadence, never days to
  // settle an invoice. Missing receipts would artificially lengthen a gap.
  return {
    status, from: row.firstDay, to: row.lastDay, lastDay: row.lastDay,
    asOf: row.fresh ? asOf : row.lastRead ?? asOf, syncPending,
    count: years.reduce((sum, year) => sum + year.count, 0),
    receivedPence: years.length || status === "complete" ? pence : null, years,
    reviewCount: row.reviewCount, excludedCount: row.excludedCount,
    medianGapDays: status === "complete" ? row.medianGapDays : null,
    gapCount: status === "complete" ? row.gapCount : 0,
  };
}
