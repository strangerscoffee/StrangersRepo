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
export const frozenCustomerRef = (payload: string) => `json_extract(${safeJson(payload)},'$.CustomerRef.value')`;
export const HISTORY_FROZEN_CUSTOMER_REF = frozenCustomerRef("e.payload");

// Only the exact foreign document observed before an export write can share a
// website number. Keep that proof if the export later links to a different ID.
const clashEvidence = safeJson("clash.number_conflict");
const clashPayload = safeJson("clash.payload");
const clashTarget = frozenCustomerRef("clash.payload");
const foreignInvoiceWithSameNumber = `site.customer_id<>own.confirmed_owner AND EXISTS (
  SELECT 1 FROM quickbooks_exports clash WHERE clash.invoice_id=site.seq AND clash.environment='production'
    AND clash.realm_id=r.realm AND clash.connection_generation=r.generation
    AND ((clash.state='review' AND clash.remote_id='' AND clash.write_started_at=0 AND clash.write_attempted_at=0 AND clash.created_remote=0)
      OR (clash.state='linked' AND ${remoteRef("clash.remote_id")} AND clash.remote_id<>d.remote_id))
    AND json_extract(${clashEvidence},'$.kind')='Invoice'
    AND json_type(${clashEvidence},'$.remoteId')='text' AND json_extract(${clashEvidence},'$.remoteId')=d.remote_id
    AND json_type(${clashEvidence},'$.customerRef')='text' AND json_extract(${clashEvidence},'$.customerRef')=d.customer_ref
    AND json_type(${clashPayload},'$.DocNumber')='text' AND json_extract(${clashPayload},'$.DocNumber')=site.invoice_number
    AND ${remoteRef(clashTarget)} AND ${clashTarget}<>d.customer_ref
)`;

// Use the same conservative key for the local record, the provider directory and older report files.
export const historyNameKey = (value: string) => {
  const spaced = "lower(trim(replace(replace(replace(replace(COALESCE(" + value + ",''),char(160),' '),'.',''),'&',' and '),char(9),' ')))";
  return `trim(replace(replace(replace(replace(' '||${spaced}||' ','  ',' '),'  ',' '),'  ',' '),' limited ',' ltd '))`;
};
const nameKey = historyNameKey;
export const historySpecificName = (key: string) => `length(${key})>=3 AND ${key} NOT IN
  ('unknown','unknown customer','unspecified','n/a','none','cash','cash sale','cash sales','cash customer','cash customers',
   'retail','retail customer','walk in','walk-in','walk in customer','walk-in customer','misc','miscellaneous','general','online','other','customer','customers')`;

const specific = historySpecificName;

export const historyUsableEmail = (localId: string, email: string, adminOnly: string) => `${adminOnly} OR EXISTS(
    SELECT 1 FROM wholesale_invites i WHERE i.customer_id=${localId} AND i.used_at IS NOT NULL AND lower(trim(i.email))=${email}
  ) OR EXISTS(SELECT 1 FROM qb_history_admin_emails a WHERE a.local_id=${localId} AND a.email=${email})`;

export const historyUnverifiedMerge = (entity:string,id:string,customer:string,day:string) => `EXISTS(SELECT 1 FROM qb_history_delta_merge_docs md INDEXED BY qb_history_delta_merged_document
          JOIN qb_history_delta_merges m ON m.realm=md.realm AND m.generation=md.generation AND m.event_key=md.event_key
          WHERE md.realm=r.realm AND md.generation=r.generation AND md.entity=${entity} AND md.remote_id=${id} AND m.state<>'confirmed')
        OR EXISTS(SELECT 1 FROM qb_history_delta_merges m INDEXED BY qb_history_delta_open_survivor
          WHERE m.realm=r.realm AND m.generation=r.generation AND m.survivor_id=${customer}
            AND m.state<>'confirmed' AND ${day}<=m.event_day
            AND NOT EXISTS(SELECT 1 FROM qb_history_delta_associations a WHERE a.realm=m.realm AND a.generation=m.generation
              AND a.entity=${entity} AND a.remote_id=${id} AND a.customer_ref=${customer} AND a.first_seen<m.event_at))`;

export const historyPointContradiction = (entity:string,id:string,customer:string) => `EXISTS(SELECT 1 FROM qb_history_delta_mirror h WHERE h.realm=r.realm AND h.generation=r.generation AND h.entity=${entity}
          AND h.remote_id=${id} AND h.provider_at>0 AND (h.provider_conflict=1 OR h.provider_present=0 OR h.provider_void=1 OR h.provider_ref<>${customer})) OR
        EXISTS(SELECT 1 FROM qb_history_delta_mirror h WHERE h.realm=r.realm AND h.generation=r.generation AND h.entity='Customer'
          AND h.remote_id=${customer} AND h.provider_at>0 AND (h.provider_conflict=1 OR h.provider_present=0 OR h.provider_void=1))`;

// An eligible comparison must resolve to one business in both directions. Even an
// ineligible/inactive QuickBooks customer can demonstrate that a name or inbox is shared.
const smartIdentities = `smart_capture AS (
  SELECT r.realm,r.generation,r.id FROM qb_history_runs r JOIN qb_history_directory q ON q.run_id=r.id
  WHERE r.id=?1 AND q.complete=1
), locals AS MATERIALIZED (
  SELECT c.id, c.data->>'$.business' AS business,c.data->>'$.quickbooksName' AS alias,
    lower(trim(COALESCE(c.data->>'$.email',''))) AS email,
    lower(trim(COALESCE(c.data->>'$.accountsEmail',''))) AS billing, a.id IS NULL AS admin_only
  FROM smart_capture CROSS JOIN wholesale_preview c LEFT JOIN wholesale_accounts a ON c.id=a.customer_id
  WHERE c.kind='customer' AND (a.id IS NULL OR a.approval_status='approved')
), local_names AS (
  SELECT id,${nameKey('business')} AS value FROM locals UNION SELECT id,${nameKey('alias')} FROM locals
), local_emails AS (
  SELECT id,email AS value,admin_only FROM locals UNION SELECT id,billing,admin_only FROM locals
), local_keys(id,kind,value,usable) AS MATERIALIZED (
  SELECT id,'name',value,1 FROM local_names WHERE ${specific('value')}
  UNION ALL SELECT id,'email',value,${historyUsableEmail('l.id', 'l.value', 'admin_only')}
  FROM local_emails l WHERE value<>''
  UNION ALL SELECT h.local_id,'pin',h.remote_id,1 FROM smart_capture r
    JOIN qb_history_auto_owners h ON h.realm=r.realm AND h.generation=r.generation JOIN locals l ON l.id=h.local_id
), directory AS MATERIALIZED (
  SELECT q.* FROM smart_capture r JOIN qb_history_identities q ON q.run_id=r.id
), remote_names AS (
  SELECT remote_id,eligible,${nameKey('qualified_name')} AS value FROM directory
  UNION SELECT remote_id,eligible,${nameKey('display_name')} FROM directory WHERE child=0
  UNION SELECT remote_id,eligible,${nameKey('company_name')} FROM directory WHERE child=0
), remote_keys(id,kind,value,usable) AS MATERIALIZED (
  SELECT remote_id,'name',value,eligible FROM remote_names WHERE ${specific('value')}
  UNION ALL SELECT remote_id,'email',email,eligible AND child=0 FROM directory WHERE email<>''
  UNION ALL SELECT remote_id,'pin',remote_id,eligible FROM directory
), local_values AS MATERIALIZED (
  SELECT kind,value,MIN(id) AS first_id,MAX(id) AS last_id,MAX(usable) AS usable
  FROM local_keys GROUP BY kind,value
), remote_values AS MATERIALIZED (
  SELECT kind,value,MIN(id) AS first_id,MAX(id) AS last_id FROM remote_keys GROUP BY kind,value
), candidates AS MATERIALIZED (
  -- If the smallest and largest connected IDs agree, there is exactly one owner.
  -- Shared names and inboxes retain all their ambiguity without constructing every pair.
  SELECT q.id AS remote_id,MIN(l.first_id) AS local_id,MAX(l.last_id) AS last_local,
    MAX(l.usable AND q.usable AND q.kind='name') AS by_name,
    MAX(l.usable AND q.usable AND q.kind='email') AS by_email,
    MAX(l.usable AND q.usable AND q.kind='pin') AS by_pin
  FROM remote_keys q JOIN local_values l ON l.kind=q.kind AND l.value=q.value GROUP BY q.id
), local_candidates AS MATERIALIZED (
  SELECT l.id AS local_id,MIN(q.first_id) AS first_remote,MAX(q.last_id) AS last_remote
  FROM local_keys l JOIN remote_values q ON q.kind=l.kind AND q.value=l.value GROUP BY l.id
), smart_proofs AS (
  SELECT p.remote_id,p.local_id,CASE WHEN by_name AND by_email THEN 'name-email' WHEN by_name THEN 'name' WHEN by_email THEN 'email' ELSE 'remembered' END AS method
  FROM candidates p JOIN local_candidates other ON other.local_id=p.local_id CROSS JOIN smart_capture r
  WHERE p.local_id=p.last_local AND (other.first_remote=other.last_remote OR (by_pin AND EXISTS (
    SELECT 1 FROM qb_history_aliases a INDEXED BY qb_history_alias_business WHERE a.realm=r.realm AND a.generation=r.generation AND a.enabled=1 AND a.local_id=p.local_id AND a.remote_id<>p.remote_id
  ))) AND (by_name OR by_email OR by_pin)
    AND (by_pin OR by_email OR NOT EXISTS(SELECT 1 FROM qb_history_identities d WHERE d.run_id=r.id
      AND d.remote_id=p.remote_id AND d.child=0 AND d.email<>'')
      OR NOT EXISTS(SELECT 1 FROM local_keys l WHERE l.id=p.local_id AND l.kind='email' AND l.usable=1))
    AND NOT EXISTS(SELECT 1 FROM qb_history_auto_owners h WHERE h.realm=r.realm AND h.generation=r.generation
      AND h.remote_id=p.remote_id AND h.local_id<>p.local_id)
    AND NOT EXISTS(SELECT 1 FROM qb_history_auto_owners h WHERE h.realm=r.realm AND h.generation=r.generation
      AND h.local_id=p.local_id AND h.remote_id<>p.remote_id)
    AND NOT EXISTS(SELECT 1 FROM recorded h WHERE h.local_id=p.local_id AND h.remote_id<>p.remote_id
      AND NOT EXISTS(SELECT 1 FROM qb_history_aliases a WHERE a.realm=r.realm AND a.generation=r.generation AND a.enabled=1 AND a.remote_id=h.remote_id AND a.local_id=h.local_id))
    AND NOT EXISTS(SELECT 1 FROM recorded h WHERE h.remote_id=p.remote_id AND h.local_id<>p.local_id)
)`;

// A financial exception can be grouped under a business only if the independent
// customer evidence passes the same checks used when routing an eligible sale.
const identityChecks = `WHEN own.owners>1 THEN 'ambiguous'
      WHEN history_alias.enabled=1 AND (EXISTS(SELECT 1 FROM wholesale_accounts a WHERE a.customer_id=history_alias.local_id
        AND a.approval_status<>'approved') OR candidate.local_id<>history_alias.local_id OR candidate.last_local<>history_alias.local_id
        OR EXISTS(SELECT 1 FROM qb_history_auto_owners a WHERE a.realm=r.realm AND a.generation=r.generation
          AND a.remote_id=d.customer_ref AND a.local_id<>history_alias.local_id)
        OR EXISTS(SELECT 1 FROM wholesale_invoiced_elsewhere x WHERE x.environment='production' AND x.realm_id=r.realm
          AND x.remote_customer_id=d.customer_ref AND x.remote_customer_id<>'' AND x.customer_id<>history_alias.local_id)) THEN 'identity-conflict'
      WHEN own.confirmed_owner IS NOT NULL AND COALESCE(history_alias.enabled=1 AND history_alias.local_id=own.confirmed_owner,0)=0 AND EXISTS (
        SELECT 1 FROM outbound l WHERE l.local_id=own.confirmed_owner AND l.remote_id<>d.customer_ref
      ) THEN 'outbound-conflict'
      WHEN customer.id IS NULL AND (candidate.by_name OR candidate.by_email)
        THEN 'identity-conflict'
      WHEN customer.id IS NULL THEN 'unconfirmed'`;

// ?1 is a single run ID. Consumers can append a SELECT, or insert selected
// rows in the same D1 statement as their publication/ownership checks.
export const HISTORY_ROUTING_CTE = `WITH capture AS (SELECT * FROM qb_history_runs WHERE id=?1), run_scope AS MATERIALIZED (
  SELECT r.*, ${HISTORY_SCOPE_VALID} AS current_scope FROM capture r
), outbound AS MATERIALIZED (
  SELECT j.key AS local_id,j.value AS remote_id FROM capture r
    JOIN quickbooks_environment_mappings m ON m.environment='production' AND m.realm_id=r.realm
    JOIN json_each(${safeJson("m.data")},'$.customerLinks') j
  WHERE j.type='text' AND ${localId("j.key")} AND ${remoteRef("j.value")}
), historical_aliases AS MATERIALIZED (
  SELECT a.remote_id,a.local_id,a.enabled,a.source FROM capture r
  JOIN qb_history_aliases a ON a.realm=r.realm AND a.generation=r.generation
), explicit_history AS (
  SELECT h.local_id,h.remote_id FROM capture r
  JOIN qb_history_links h ON h.realm=r.realm AND h.generation=r.generation
  WHERE ${localId("h.local_id")}
), frozen_exports AS (
  SELECT site.customer_id AS local_id,${HISTORY_FROZEN_CUSTOMER_REF} AS remote_id
  FROM capture r JOIN quickbooks_exports e ON e.environment='production' AND e.realm_id=r.realm
    AND e.state='linked' AND e.remote_id<>''
  JOIN wholesale_invoices site ON site.seq=e.invoice_id
), recorded AS MATERIALIZED (
  SELECT local_id,remote_id,0 AS confirmed FROM outbound
  UNION ALL
  SELECT h.local_id,h.remote_id,1 FROM explicit_history h WHERE ${remoteRef("h.remote_id")}
  UNION ALL
  SELECT f.local_id,f.remote_id,0 FROM frozen_exports f WHERE ${localId("f.local_id")} AND ${remoteRef("f.remote_id")}
  UNION ALL
  -- An invoice already attributed by hand can contradict a proposed business
  -- for other transactions on that same QuickBooks customer ID.
  SELECT DISTINCT x.customer_id,COALESCE(NULLIF(x.remote_customer_id,''),d.customer_ref),0 FROM qb_history_docs d JOIN qb_history_directory q ON q.run_id=d.run_id AND q.complete=1
    JOIN qb_history_runs r ON r.id=d.run_id JOIN wholesale_invoiced_elsewhere x ON x.environment='production' AND x.realm_id=r.realm
    AND x.remote_id=d.remote_id WHERE d.run_id=?1 AND d.kind='Invoice' AND ${remoteRef("d.customer_ref")}
), ${smartIdentities}, evidence AS (
  SELECT local_id,remote_id,confirmed,'confirmed' AS method FROM recorded
  UNION ALL SELECT local_id,remote_id,1,method FROM smart_proofs
  UNION ALL SELECT local_id,remote_id,1,'alias-'||source FROM historical_aliases WHERE enabled=1
), ownership AS (
  SELECT remote_id,COUNT(DISTINCT local_id) AS owners,MIN(local_id) AS first_owner,
    MIN(local_id) FILTER (WHERE confirmed=1) AS confirmed_owner,
    MIN(method) FILTER (WHERE confirmed=1) AS method
  FROM evidence GROUP BY remote_id
), elsewhere AS (
  SELECT x.remote_id,MIN(x.customer_id) AS local_id,COUNT(DISTINCT x.customer_id) AS owners,
    MIN(NULLIF(x.remote_customer_id,'')) AS expected_customer,COUNT(DISTINCT NULLIF(x.remote_customer_id,'')) AS customer_refs
  FROM capture r JOIN wholesale_invoiced_elsewhere x ON x.environment='production' AND x.realm_id=r.realm
  GROUP BY x.remote_id
), possible_site_owners AS (
  -- Explicit links and unique local candidates cover all possible confirmed owners.
  -- This only narrows the invoice index build; decisions still require live ownership.
  SELECT DISTINCT p.local_id FROM (
    SELECT local_id,remote_id FROM explicit_history
    UNION ALL SELECT local_id,remote_id FROM historical_aliases WHERE enabled=1
    UNION ALL SELECT l.first_id,q.id FROM local_values l JOIN remote_keys q ON l.kind=q.kind AND l.value=q.value
      WHERE l.first_id=l.last_id
  ) p WHERE EXISTS (SELECT 1 FROM qb_history_docs doc WHERE doc.run_id=?1 AND doc.customer_ref=p.remote_id)
), site_amount_dates AS MATERIALIZED (
  -- Typed lookup keys let SQLite index the overlap probe once per review.
  SELECT site.customer_id, ${siteGross} AS gross_raw, CAST(${siteGross} AS NUMERIC) AS gross,
    CAST(json_extract(${safeJson("site.data")},dates.path) AS TEXT) AS day
  FROM possible_site_owners h JOIN wholesale_invoices site ON site.customer_id=h.local_id
  CROSS JOIN (SELECT '$.invoiceDate' AS path UNION ALL SELECT '$.supplyDate') dates
), report_groups AS MATERIALIZED (
  SELECT h.date,h.doc,${nameKey('h.customer')} AS customer,
    CASE lower(h.kind) WHEN 'invoice' THEN 'Invoice' WHEN 'sales receipt' THEN 'SalesReceipt'
      WHEN 'credit memo' THEN 'CreditMemo' WHEN 'credit note' THEN 'CreditMemo'
      WHEN 'refund' THEN 'RefundReceipt' WHEN 'refund receipt' THEN 'RefundReceipt' END AS kind,SUM(h.pence) AS net
  FROM capture r JOIN sales_history h ON h.date BETWEEN r.from_day AND r.to_day
  WHERE h.doc<>'' GROUP BY h.date,h.doc,h.kind,h.customer
), decisions AS (
  SELECT d.run_id,d.kind,d.remote_id,own.confirmed_owner AS owner,
    CASE ${identityChecks} END AS identity_problem,
    CASE WHEN history_alias.enabled=1 AND history_alias.local_id=own.confirmed_owner THEN 'alias-'||history_alias.source ELSE own.method END AS method,
    dir.remote_id IS NOT NULL AND EXISTS(SELECT 1 FROM report_groups g WHERE g.date=d.day AND g.doc=d.doc_number AND g.kind=d.kind AND g.net=d.net
      AND ${specific('g.customer')} AND NOT EXISTS(SELECT 1 FROM local_names other
        WHERE other.value=g.customer AND other.id<>own.confirmed_owner)
      AND NOT EXISTS(SELECT 1 FROM remote_names other WHERE other.value=g.customer AND other.remote_id<>d.customer_ref)
      AND g.customer IN (${nameKey("customer.data->>'$.business'")},${nameKey("customer.data->>'$.quickbooksName'")},
        ${nameKey("dir.qualified_name")},${nameKey("CASE WHEN dir.child=0 THEN dir.display_name END")},
        ${nameKey("CASE WHEN dir.child=0 THEN dir.company_name END")})) AS uploaded_report,
    CASE
      WHEN NOT r.current_scope THEN 'scope'
      WHEN r.state='published' AND (${historyUnverifiedMerge('d.kind','d.remote_id','d.customer_ref','d.day')}) THEN 'merged-customer'
      WHEN r.state='published' AND (
        EXISTS(SELECT 1 FROM qb_history_delta_holds b WHERE b.realm=r.realm AND b.generation=r.generation AND b.entity=d.kind
          AND b.remote_id=d.remote_id) OR
        EXISTS(SELECT 1 FROM qb_history_delta_holds b WHERE b.realm=r.realm AND b.generation=r.generation AND b.entity='Customer'
          AND b.remote_id=d.customer_ref) OR
        (${historyPointContradiction('d.kind','d.remote_id','d.customer_ref')})
      ) THEN 'source-changed'
      WHEN d.kind='Invoice' AND e.id IS NOT NULL AND (e.state<>'linked' OR issued.seq IS NULL) THEN 'export-review'
      WHEN d.kind='Invoice' AND e.id IS NOT NULL AND x.remote_id IS NOT NULL
        AND (x.owners<>1 OR x.local_id<>issued.customer_id) THEN 'document-owner'
      WHEN d.kind='Invoice' AND (x.owners>1 OR x.customer_refs>1 OR x.expected_customer<>d.customer_ref) THEN 'document-owner'
      WHEN d.kind='Invoice' AND (e.id IS NOT NULL OR x.remote_id IS NOT NULL)
        AND (own.owners>1 OR (own.first_owner IS NOT NULL AND own.first_owner<>COALESCE(issued.customer_id,x.local_id)))
        THEN 'document-owner'
      WHEN d.kind='Invoice' AND (e.id IS NOT NULL OR x.remote_id IS NOT NULL) THEN 'represented'
      WHEN history_alias.enabled=0 THEN 'withdrawn-alias'
      WHEN r.state='published' AND history_alias.source IN ('invoice','merge') AND history_alias.verified_at>=r.created_at
        AND NOT EXISTS(SELECT 1 FROM qb_history_links l WHERE l.realm=r.realm AND l.generation=r.generation
          AND l.remote_id=d.customer_ref AND l.local_id=history_alias.local_id)
        THEN 'new-alias'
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
      ${identityChecks}
      WHEN COALESCE(d.doc_number,'')<>'' AND EXISTS (SELECT 1 FROM qb_history_docs other
        WHERE other.run_id=d.run_id AND other.kind=d.kind AND other.customer_ref=d.customer_ref
          AND other.doc_number=d.doc_number AND other.remote_id<>d.remote_id) THEN 'reused-reference'
      WHEN d.doc_number<>'' AND EXISTS(SELECT 1 FROM qb_history_aliases a INDEXED BY qb_history_alias_business WHERE a.realm=r.realm AND a.generation=r.generation AND a.local_id=own.confirmed_owner AND a.enabled=1)
        AND EXISTS(SELECT 1 FROM qb_history_docs other INDEXED BY qb_history_alias_document_ref
          WHERE other.run_id=d.run_id AND other.kind=d.kind AND other.doc_number=d.doc_number AND other.doc_number<>''
            AND other.day=d.day AND other.gross=d.gross AND other.net=d.net AND other.remote_id<>d.remote_id
            AND other.customer_ref<>d.customer_ref AND (other.approved_owner=own.confirmed_owner OR
              EXISTS(SELECT 1 FROM quickbooks_environment_mappings m WHERE m.environment='production' AND m.realm_id=r.realm
                AND json_extract(${safeJson('m.data')},'$.customerLinks.'||json_quote(own.confirmed_owner))=other.customer_ref) OR
              EXISTS(SELECT 1 FROM qb_history_aliases a WHERE a.realm=r.realm AND a.generation=r.generation AND a.remote_id=other.customer_ref AND a.local_id=own.confirmed_owner AND a.enabled=1) OR
              EXISTS(SELECT 1 FROM qb_history_links a WHERE a.realm=r.realm AND a.generation=r.generation AND a.remote_id=other.customer_ref AND a.local_id=own.confirmed_owner) OR
              EXISTS(SELECT 1 FROM qb_history_auto_owners a WHERE a.realm=r.realm AND a.generation=r.generation AND a.remote_id=other.customer_ref AND a.local_id=own.confirmed_owner)))
        THEN 'alias-overlap'
      WHEN d.kind='Invoice' AND COALESCE(d.doc_number,'')<>'' AND EXISTS (
        SELECT 1 FROM wholesale_invoices site WHERE site.invoice_number=d.doc_number AND site.customer_id=own.confirmed_owner
          AND ${siteGross}=d.gross AND site.data->>'$.invoiceDate'=d.day
          AND site.data->>'$.totals.netPence'=d.net
      ) THEN 'same-invoice'
      WHEN d.kind='Invoice' AND COALESCE(d.doc_number,'')<>'' AND EXISTS (
        SELECT 1 FROM wholesale_invoices site WHERE site.invoice_number=d.doc_number
          AND NOT (${foreignInvoiceWithSameNumber})
      ) THEN 'same-number'
      WHEN d.kind IN ('Invoice','SalesReceipt') AND d.gross>0 AND EXISTS (
        SELECT 1 FROM site_amount_dates site
        WHERE site.customer_id=own.confirmed_owner AND site.gross=d.gross AND site.day=d.day
          -- Keep the original amount comparison for legacy values such as '1200.00' or '1200p'.
          AND site.gross_raw=d.gross
      ) THEN 'same-date-amount'
      WHEN r.state IN ('ready','published') AND COALESCE(d.approved_owner,'')<>own.confirmed_owner THEN 'unreviewed-owner'
      ELSE 'matched'
    END AS decision
  FROM run_scope r JOIN qb_history_docs d ON d.run_id=r.id
  LEFT JOIN qb_history_identities dir ON dir.run_id=d.run_id AND dir.remote_id=d.customer_ref
  LEFT JOIN ownership own ON own.remote_id=d.customer_ref
  LEFT JOIN candidates candidate ON candidate.remote_id=d.customer_ref
  LEFT JOIN qb_history_aliases history_alias ON history_alias.realm=r.realm AND history_alias.generation=r.generation AND history_alias.remote_id=d.customer_ref
  LEFT JOIN wholesale_preview customer ON customer.kind='customer' AND customer.id=own.confirmed_owner
  LEFT JOIN quickbooks_exports e ON d.kind='Invoice' AND e.environment='production'
    AND e.realm_id=r.realm AND e.remote_id=d.remote_id AND e.remote_id<>''
  LEFT JOIN wholesale_invoices issued ON issued.seq=e.invoice_id
  LEFT JOIN elsewhere x ON d.kind='Invoice' AND x.remote_id=d.remote_id
), routed AS (
  SELECT d.*,c.method,c.uploaded_report,c.decision AS reason_code,
    CASE WHEN (c.decision IN ('reused-reference','same-number','same-date-amount','alias-overlap') OR
      (c.decision='unsupported' AND c.identity_problem IS NULL))
      AND (d.approved_owner='' OR d.approved_owner=c.owner) THEN c.owner END AS verified_business,
    CASE WHEN c.decision='matched' THEN c.owner ELSE NULL END AS local_id,
    CASE c.decision WHEN 'matched' THEN 'matched' WHEN 'represented' THEN 'duplicate' WHEN 'same-invoice' THEN 'duplicate'
      WHEN 'unsupported' THEN 'unsupported' WHEN 'unconfirmed' THEN 'unmatched' ELSE 'conflict' END AS disposition,
    CASE c.decision
      WHEN 'scope' THEN 'The Live company or mappings changed. Review a new import.'
      WHEN 'export-review' THEN 'A website export for this QuickBooks invoice still needs review.'
      WHEN 'document-owner' THEN 'The QuickBooks invoice has conflicting recorded business ownership.'
      WHEN 'represented' THEN 'This QuickBooks invoice is already represented in the website ledger.'
      WHEN 'site-marker' THEN 'This invoice carries a website reference. Check the original invoice before importing it.'
      WHEN 'unsupported' THEN COALESCE(NULLIF(d.issue,''),'QuickBooks did not confirm the customer, currency or reportable document values.')
      WHEN 'ambiguous' THEN 'This QuickBooks customer is linked to more than one wholesale business.'
      WHEN 'merged-customer' THEN 'QuickBooks moved this record in a customer merge. Ownership across the original and surviving businesses has not been verified.'
      WHEN 'source-changed' THEN 'QuickBooks changed this record. It is being checked against the current source.'
      WHEN 'new-alias' THEN 'The next complete history check will verify this newly linked billing ID.'
      WHEN 'withdrawn-alias' THEN 'An admin withdrew this historical customer ID.'
      WHEN 'outbound-conflict' THEN 'The history link conflicts with the saved outbound customer.'
      WHEN 'same-invoice' THEN 'The website invoice has the same business, reference, date, net and gross amounts.'
      WHEN 'identity-conflict' THEN 'The customer details are shared or conflict with a previously recorded business.'
      WHEN 'alias-overlap' THEN 'Two billing IDs for this business share a document type, reference, date and amount. Both records need checking.'
      WHEN 'reused-reference' THEN 'Two different QuickBooks records use this customer and document reference.'
      WHEN 'unconfirmed' THEN 'No verified match to a saved wholesale business.'
      WHEN 'unreviewed-owner' THEN 'This business was not the reviewed owner. Review a new import.'
      WHEN 'same-number' THEN 'A website invoice already uses this number. Verify the original document.'
      WHEN 'same-date-amount' THEN 'An invoice for this business has the same amount and date. Verify both documents.'
      ELSE ''
    END AS reason
  FROM decisions c JOIN qb_history_docs d ON d.run_id=c.run_id AND d.kind=c.kind AND d.remote_id=c.remote_id
)`;
