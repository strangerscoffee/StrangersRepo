// Use the confirmed Live company for read-only history, independently of the
// environment selected for new exports. Callers also use this fence in writes.
export const HISTORY_SCOPE_VALID = `(EXISTS (
  SELECT 1 FROM quickbooks_connections history_connection
  WHERE history_connection.environment='production' AND history_connection.status='connected'
    AND history_connection.country='GB' AND history_connection.currency='GBP'
    AND history_connection.realm_id=r.realm AND history_connection.generation=r.generation
    AND history_connection.version=r.connection_version AND history_connection.realm_id<>''
  ) AND COALESCE((
    SELECT version FROM quickbooks_environment_mappings
    WHERE environment='production' AND realm_id=r.realm
  ),0)=r.mapping_version AND COALESCE((
    SELECT version FROM qb_history_link_versions WHERE realm=r.realm AND generation=r.generation
  ),0)=r.link_version)`;

const remoteRef = (value: string) => `(typeof(${value})='text' AND length(${value}) BETWEEN 1 AND 32
  AND ${value} NOT GLOB '*[^0-9]*')`;
const localId = (value: string) => `(typeof(${value})='text' AND length(${value}) BETWEEN 1 AND 120
  AND ${value} NOT GLOB '*[^A-Za-z0-9:._-]*')`;
const safeJson = (value: string) => `(CASE WHEN json_valid(${value}) THEN ${value} ELSE '{}' END)`;
const siteGross = `json_extract(${safeJson("site.data")},'$.totals.grossPence')`;
export const HISTORY_FROZEN_CUSTOMER_REF = `json_extract(${safeJson("e.payload")},'$.CustomerRef.value')`;

// ?1 is a single run ID. Consumers can append a SELECT, or insert selected
// rows in the same D1 statement as their publication/ownership checks.
export const HISTORY_ROUTING_CTE = `WITH run_scope AS (
  SELECT r.*, ${HISTORY_SCOPE_VALID} AS current_scope, ${safeJson("m.data")} AS mapping_data
  FROM qb_history_runs r LEFT JOIN quickbooks_environment_mappings m ON m.environment='production' AND m.realm_id=r.realm
  WHERE r.id=?1
), outbound AS (
  SELECT j.key AS local_id,j.value AS remote_id FROM run_scope r,json_each(r.mapping_data,'$.customerLinks') j
  WHERE j.type='text' AND ${localId("j.key")} AND ${remoteRef("j.value")}
), explicit_history AS (
  SELECT h.local_id,h.remote_id FROM run_scope r
  JOIN qb_history_links h ON h.realm=r.realm AND h.generation=r.generation
  WHERE ${localId("h.local_id")}
), frozen_exports AS (
  SELECT site.customer_id AS local_id,${HISTORY_FROZEN_CUSTOMER_REF} AS remote_id
  FROM run_scope r JOIN quickbooks_exports e ON e.environment='production' AND e.realm_id=r.realm
    AND e.state='linked' AND e.remote_id<>''
  JOIN wholesale_invoices site ON site.seq=e.invoice_id
), evidence AS (
  SELECT local_id,remote_id,0 AS confirmed FROM outbound
  UNION ALL
  SELECT h.local_id,h.remote_id,1 FROM explicit_history h WHERE ${remoteRef("h.remote_id")}
  UNION ALL
  SELECT f.local_id,f.remote_id,0 FROM frozen_exports f WHERE ${localId("f.local_id")} AND ${remoteRef("f.remote_id")}
), ownership AS (
  SELECT remote_id,COUNT(DISTINCT local_id) AS owners,MIN(local_id) AS first_owner,
    MIN(local_id) FILTER (WHERE confirmed=1) AS confirmed_owner
  FROM evidence GROUP BY remote_id
), elsewhere AS (
  SELECT x.remote_id,MIN(x.customer_id) AS local_id,COUNT(DISTINCT x.customer_id) AS owners
  FROM run_scope r JOIN wholesale_invoiced_elsewhere x ON x.environment='production' AND x.realm_id=r.realm
  GROUP BY x.remote_id
), site_amount_dates AS MATERIALIZED (
  -- Typed lookup keys let SQLite index the overlap probe once per review.
  SELECT site.customer_id, ${siteGross} AS gross_raw, CAST(${siteGross} AS NUMERIC) AS gross,
    CAST(json_extract(${safeJson("site.data")},dates.path) AS TEXT) AS day
  FROM explicit_history h JOIN wholesale_invoices site ON site.customer_id=h.local_id
  CROSS JOIN (SELECT '$.invoiceDate' AS path UNION ALL SELECT '$.supplyDate') dates
), decisions AS (
  SELECT d.run_id,d.kind,d.remote_id,own.confirmed_owner AS owner,
    CASE
      WHEN NOT r.current_scope THEN 'scope'
      WHEN d.kind='Invoice' AND e.id IS NOT NULL AND (e.state<>'linked' OR issued.seq IS NULL) THEN 'export-review'
      WHEN d.kind='Invoice' AND e.id IS NOT NULL AND x.remote_id IS NOT NULL
        AND (x.owners<>1 OR x.local_id<>issued.customer_id) THEN 'document-owner'
      WHEN d.kind='Invoice' AND x.owners>1 THEN 'document-owner'
      WHEN d.kind='Invoice' AND (e.id IS NOT NULL OR x.remote_id IS NOT NULL)
        AND (own.owners>1 OR (own.first_owner IS NOT NULL AND own.first_owner<>COALESCE(issued.customer_id,x.local_id)))
        THEN 'document-owner'
      WHEN d.kind='Invoice' AND (e.id IS NOT NULL OR x.remote_id IS NOT NULL) THEN 'represented'
      WHEN d.issue='Strangers invoice reference needs review' THEN 'site-marker'
      WHEN COALESCE(d.issue,'')<>'' OR d.kind NOT IN ('Invoice','SalesReceipt','CreditMemo','RefundReceipt')
        OR typeof(d.day)<>'text' OR d.day NOT BETWEEN r.from_day AND r.to_day OR date(d.day,'+0 days') IS NOT d.day
        OR NOT ${remoteRef("d.remote_id")} OR NOT ${remoteRef("d.customer_ref")}
        OR typeof(d.net)<>'integer' OR typeof(d.gross)<>'integer'
        OR (d.kind IN ('Invoice','SalesReceipt') AND (d.net<0 OR d.gross<0 OR d.net>d.gross))
        OR (d.kind IN ('CreditMemo','RefundReceipt') AND (d.net>0 OR d.gross>0 OR d.net<d.gross))
        OR (d.kind='Invoice' AND d.balance IS NOT NULL AND (typeof(d.balance)<>'integer' OR d.balance<0 OR d.balance>d.gross))
        OR (d.kind<>'Invoice' AND d.balance IS NOT NULL)
        OR json_type(${safeJson("d.lines")})<>'array' THEN 'unsupported'
      WHEN own.owners>1 THEN 'ambiguous'
      WHEN own.confirmed_owner IS NOT NULL AND EXISTS (
        SELECT 1 FROM outbound l WHERE l.local_id=own.confirmed_owner AND l.remote_id<>d.customer_ref
      ) THEN 'outbound-conflict'
      WHEN customer.id IS NULL THEN 'unconfirmed'
      WHEN r.state IN ('ready','published') AND COALESCE(d.approved_owner,'')<>own.confirmed_owner THEN 'unreviewed-owner'
      WHEN d.kind='Invoice' AND COALESCE(d.doc_number,'')<>'' AND EXISTS (
        SELECT 1 FROM wholesale_invoices site WHERE site.invoice_number=d.doc_number
      ) THEN 'same-number'
      WHEN d.kind IN ('Invoice','SalesReceipt') AND d.gross>0 AND EXISTS (
        SELECT 1 FROM site_amount_dates site
        WHERE site.customer_id=own.confirmed_owner AND site.gross=d.gross AND site.day=d.day
          -- Keep the original amount comparison for legacy values such as '1200.00' or '1200p'.
          AND site.gross_raw=d.gross
      ) THEN 'same-date-amount'
      ELSE 'matched'
    END AS decision
  FROM run_scope r JOIN qb_history_docs d ON d.run_id=r.id
  LEFT JOIN ownership own ON own.remote_id=d.customer_ref
  LEFT JOIN wholesale_preview customer ON customer.kind='customer' AND customer.id=own.confirmed_owner
  LEFT JOIN quickbooks_exports e ON d.kind='Invoice' AND e.environment='production'
    AND e.realm_id=r.realm AND e.remote_id=d.remote_id AND e.remote_id<>''
  LEFT JOIN wholesale_invoices issued ON issued.seq=e.invoice_id
  LEFT JOIN elsewhere x ON d.kind='Invoice' AND x.remote_id=d.remote_id
), routed AS (
  SELECT d.*,
    CASE WHEN c.decision='matched' THEN c.owner ELSE NULL END AS local_id,
    CASE c.decision WHEN 'matched' THEN 'matched' WHEN 'represented' THEN 'duplicate'
      WHEN 'unsupported' THEN 'unsupported' WHEN 'unconfirmed' THEN 'unmatched' ELSE 'conflict' END AS disposition,
    CASE c.decision
      WHEN 'scope' THEN 'The Live company or mappings changed. Review a new import.'
      WHEN 'export-review' THEN 'A website export for this QuickBooks invoice still needs review.'
      WHEN 'document-owner' THEN 'The QuickBooks invoice has conflicting recorded business ownership.'
      WHEN 'represented' THEN 'This QuickBooks invoice is already represented in the website ledger.'
      WHEN 'site-marker' THEN 'This invoice carries a website reference. Check the original invoice before importing it.'
      WHEN 'unsupported' THEN COALESCE(NULLIF(d.issue,''),'QuickBooks did not confirm the customer, currency or reportable document values.')
      WHEN 'ambiguous' THEN 'This QuickBooks customer is linked to more than one wholesale business.'
      WHEN 'outbound-conflict' THEN 'The history link conflicts with the saved outbound customer.'
      WHEN 'unconfirmed' THEN 'Confirm the exact QuickBooks customer for a saved wholesale business.'
      WHEN 'unreviewed-owner' THEN 'This business was not the reviewed owner. Review a new import.'
      WHEN 'same-number' THEN 'A website invoice already uses this number. Verify the original document.'
      WHEN 'same-date-amount' THEN 'An invoice for this business has the same amount and date. Verify both documents.'
      ELSE ''
    END AS reason
  FROM decisions c JOIN qb_history_docs d ON d.run_id=c.run_id AND d.kind=c.kind AND d.remote_id=c.remote_id
)`;
