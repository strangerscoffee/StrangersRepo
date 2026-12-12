import { HISTORY_FROZEN_CUSTOMER_REF, historyNameKey, historySpecificName, historyUsableEmail } from './historyRouting';
import { PAYMENT_CUSTOMER_NAME_LIMIT, pendingPaymentEvidence } from './paymentReceipts';

// Only split a trading label when the source explicitly declares the relationship.
// The resulting labels are for comparison in review. Keep the original payment label.
const tradingPart = (key: string, side: 'before' | 'after') => {
  const label = `replace(replace(${key},' trading as ',' t/a '),' t/as ',' t/a ')`;
  const marker = `instr(${label},' t/a ')`;
  return `CASE WHEN ${marker}>1 AND instr(substr(${label},${marker}+5),' t/a ')=0
    THEN trim(${side === 'before' ? `substr(${label},1,${marker}-1)` : `substr(${label},${marker}+5)`}) ELSE '' END`;
};

const receiptIdentityAgrees = (identity: string, remote: string, local: string) => `
    AND NOT EXISTS(SELECT 1 FROM wholesale_accounts a WHERE a.customer_id=${local} AND a.approval_status<>'approved')
    AND NOT EXISTS(SELECT 1 FROM receipt_observed_names n WHERE n.remote_id=${remote}
      AND n.name NOT IN (${identity}.display_key,${identity}.company_key,${identity}.qualified_key))
    AND NOT EXISTS(SELECT 1 FROM receipt_draft_identities q WHERE q.remote_id=${remote}
      AND (q.child<>${identity}.child OR q.eligible<>${identity}.eligible OR q.display_key<>${identity}.display_key OR q.email<>${identity}.email
        OR (${identity}.directory_id IS NOT NULL AND (q.company_key<>${identity}.company_key OR q.qualified_key<>${identity}.qualified_key))))`;

const receiptOwnerEvidenceAgrees = (remote: string, local: string) => `
    AND NOT EXISTS(SELECT 1 FROM trusted t WHERE t.remote_id=${remote})
    AND NOT EXISTS(SELECT 1 FROM trusted t WHERE t.local_id=${local})
    AND NOT EXISTS(SELECT 1 FROM qb_history_aliases a WHERE a.realm=d.realm AND a.generation=d.generation
      AND a.remote_id=${remote} AND (a.enabled=0 OR a.local_id<>${local}))
    AND NOT EXISTS(SELECT 1 FROM qb_history_aliases a WHERE a.realm=d.realm AND a.generation=d.generation
      AND a.local_id=${local} AND a.remote_id<>${remote})
    AND NOT EXISTS(SELECT 1 FROM qb_history_auto_owners a WHERE a.realm=d.realm AND a.generation=d.generation
      AND a.remote_id=${remote} AND a.local_id<>${local})
    AND NOT EXISTS(SELECT 1 FROM qb_history_auto_owners a WHERE a.realm=d.realm AND a.generation=d.generation
      AND a.local_id=${local} AND a.remote_id<>${remote})
    AND NOT EXISTS(SELECT 1 FROM qb_history_delta_holds h WHERE h.realm=d.realm AND h.generation=d.generation
      AND h.entity='Customer' AND h.remote_id=${remote})
    AND NOT EXISTS(SELECT 1 FROM qb_history_delta_mirror h WHERE h.realm=d.realm AND h.generation=d.generation
      AND h.entity='Customer' AND h.remote_id=${remote} AND (h.pending=1 OR (h.provider_at>0
        AND (h.provider_conflict=1 OR h.provider_present=0 OR h.provider_void=1))))
    AND ${remote} NOT IN (SELECT remote_id FROM receipt_dirty_customers)
    AND NOT EXISTS(SELECT 1 FROM wholesale_invoiced_elsewhere x WHERE x.environment='production' AND x.realm_id=d.realm
      AND x.remote_customer_id<>'' AND x.remote_customer_id=${remote} AND x.customer_id<>${local})
    AND NOT EXISTS(SELECT 1 FROM wholesale_invoiced_elsewhere x WHERE x.environment='production' AND x.realm_id=d.realm
      AND x.customer_id=${local} AND x.remote_customer_id<>'' AND x.remote_customer_id<>${remote})
    AND NOT EXISTS(SELECT 1 FROM quickbooks_exports e INDEXED BY qb_payment_export_customer
      CROSS JOIN wholesale_invoices i ON i.seq=e.invoice_id
      WHERE e.environment='production' AND e.realm_id=d.realm AND e.state='linked' AND e.remote_id<>''
        AND ${HISTORY_FROZEN_CUSTOMER_REF}=+${remote} AND i.customer_id<>${local})
    AND NOT EXISTS(SELECT 1 FROM wholesale_invoices i INDEXED BY wholesale_invoices_customer
      CROSS JOIN quickbooks_exports e ON i.seq=e.invoice_id
      WHERE i.customer_id=${local} AND e.environment='production' AND e.realm_id=d.realm AND e.state='linked' AND e.remote_id<>''
        AND ${HISTORY_FROZEN_CUSTOMER_REF}<>${remote})`;

// The Admin register can recognize a business by name. Financial ownership uses verifiedOwnerQuery.
export const receiptNameMatches = (localFilter: string, ambiguousCustomer = '', tradingReview = false, emailReview = false) => `receipt_scoped_directories AS MATERIALIZED (
  SELECT r.id,r.connection_version,d.complete,d.captured_at FROM scope s
  JOIN qb_history_runs r ON s.mode='production' AND r.realm=s.realm AND r.generation=s.generation
  JOIN qb_history_directory d ON d.run_id=r.id
), receipt_directory AS MATERIALIZED (
  SELECT d.id,s.realm,s.generation,d.captured_at FROM scope s
  JOIN quickbooks_connections c ON c.environment=s.mode AND c.realm_id=s.realm AND c.generation=s.generation
  LEFT JOIN (SELECT * FROM receipt_scoped_directories ORDER BY connection_version DESC,complete DESC,captured_at DESC,id DESC LIMIT 1) d ON 1
  WHERE s.mode='production' AND c.status='connected' AND c.country='GB' AND c.currency='GBP' AND c.version=?5
    AND (d.id IS NULL OR (d.connection_version=?5 AND d.complete=1))
    AND NOT EXISTS(SELECT 1 FROM qb_history_feed_cursors f WHERE f.realm=s.realm AND f.generation=s.generation
      AND f.entity='Customer' AND d.id IS NOT NULL AND f.capture_after>d.captured_at)
    AND NOT EXISTS(SELECT 1 FROM qb_history_feed_events f WHERE f.realm=s.realm AND f.generation=s.generation
      AND f.entity='Customer' AND f.state IN ('queued','capture') AND f.operation IN ('create','update','merge')
      AND COALESCE(NULLIF(f.event_at,0),f.created_at)>COALESCE(d.captured_at,0))
    AND NOT EXISTS(SELECT 1 FROM qb_history_delta_mirror h WHERE h.realm=s.realm AND h.generation=s.generation
      AND h.entity='Customer' AND h.pending=1 AND h.provider_present=1 AND MAX(h.provider_at,h.source_at)>COALESCE(d.captured_at,0))
), receipt_observed_names AS MATERIALIZED (
  SELECT customer_id AS remote_id,${historyNameKey('customer_name')} AS name,
    MIN(length(CAST(customer_name AS BLOB))) AS name_bytes
  FROM (
    SELECT DISTINCT p.customer_id,p.customer_name
    FROM receipt_directory d CROSS JOIN qb_payment_receipts p
    WHERE p.environment='production' AND p.realm_id=d.realm AND p.connection_generation=d.generation AND p.connection_version=?5
      AND p.currency='GBP' AND p.provider_updated_at>0 AND p.sync_token>=0 AND p.customer_name<>''
      AND p.status IN ('available','applied','review')
      AND (d.id IS NULL OR p.provider_updated_at>d.captured_at)
  ) labels
  GROUP BY customer_id,name
), receipt_observed_identities AS MATERIALIZED (
  SELECT n.remote_id,MIN(n.name) AS display_key
  FROM receipt_directory d CROSS JOIN receipt_observed_names n
  WHERE length(n.remote_id) BETWEEN 1 AND 32 AND n.remote_id NOT GLOB '*[^0-9]*'
    AND NOT EXISTS(SELECT 1 FROM qb_history_identities i WHERE i.run_id=d.id AND i.remote_id=n.remote_id)
  GROUP BY n.remote_id HAVING MIN(n.name)=MAX(n.name) AND instr(MIN(n.name),':')=0
    AND MIN(n.name_bytes)<${PAYMENT_CUSTOMER_NAME_LIMIT} AND ${historySpecificName('MIN(n.name)')}
), receipt_identities AS MATERIALIZED (
  SELECT d.id AS directory_id,i.remote_id,${historyNameKey('i.display_name')} AS display_key,
    ${historyNameKey('i.company_name')} AS company_key,${historyNameKey('i.qualified_name')} AS qualified_key,
    i.email,i.child,i.eligible
  FROM receipt_directory d JOIN qb_history_identities i ON i.run_id=d.id
  UNION ALL SELECT NULL,o.remote_id,o.display_key,'','','',0,1 FROM receipt_observed_identities o
), receipt_draft_identities AS MATERIALIZED (
  SELECT i.remote_id,${historyNameKey('i.display_name')} AS display_key,${historyNameKey('i.company_name')} AS company_key,
    ${historyNameKey('i.qualified_name')} AS qualified_key,i.email,i.child,i.eligible
  FROM receipt_directory d JOIN receipt_scoped_directories s ON s.connection_version=?5 AND s.captured_at>d.captured_at
  JOIN qb_history_identities i ON i.run_id=s.id
), ${tradingReview ? 'receipt_local_labels' : 'receipt_local_names'} AS MATERIALIZED (
  SELECT c.id,${historyNameKey("c.data->>'$.business'")} AS name
    FROM receipt_directory CROSS JOIN wholesale_preview c WHERE c.kind='customer'
  UNION SELECT c.id,${historyNameKey("c.data->>'$.quickbooksName'")}
    FROM receipt_directory CROSS JOIN wholesale_preview c WHERE c.kind='customer'
), ${tradingReview ? 'receipt_remote_labels' : 'receipt_remote_names'} AS MATERIALIZED (
  SELECT i.remote_id,k.value AS name FROM receipt_identities i
    CROSS JOIN json_each(json_array(i.display_key,i.company_key,i.qualified_key)) k
  UNION SELECT remote_id,name FROM receipt_observed_names
  UNION SELECT i.remote_id,k.value FROM receipt_draft_identities i
    CROSS JOIN json_each(json_array(i.display_key,i.company_key,i.qualified_key)) k
)${tradingReview ? `, receipt_local_names AS MATERIALIZED (
  SELECT * FROM receipt_local_labels UNION SELECT id,${tradingPart('name','before')} FROM receipt_local_labels
    UNION SELECT id,${tradingPart('name','after')} FROM receipt_local_labels
), receipt_remote_names AS MATERIALIZED (
  SELECT * FROM receipt_remote_labels UNION SELECT remote_id,${tradingPart('name','before')} FROM receipt_remote_labels
    UNION SELECT remote_id,${tradingPart('name','after')} FROM receipt_remote_labels
)` : ''}, receipt_current_emails AS (
  SELECT c.id,lower(trim(COALESCE(c.data->>'$.email',''))) AS email,a.id IS NULL AS admin_only
    FROM receipt_directory CROSS JOIN wholesale_preview c LEFT JOIN wholesale_accounts a ON a.customer_id=c.id
    WHERE c.kind='customer' AND (a.id IS NULL OR a.approval_status='approved')
  UNION SELECT c.id,lower(trim(COALESCE(c.data->>'$.accountsEmail',''))),a.id IS NULL
    FROM receipt_directory CROSS JOIN wholesale_preview c LEFT JOIN wholesale_accounts a ON a.customer_id=c.id
    WHERE c.kind='customer' AND (a.id IS NULL OR a.approval_status='approved')
), receipt_trusted_emails AS MATERIALIZED (
  SELECT id,email FROM receipt_current_emails e WHERE email<>''
    AND (${historyUsableEmail('e.id','e.email','e.admin_only')})
), receipt_remote_emails AS MATERIALIZED (
  SELECT email,MIN(remote_id) AS first_id,MAX(remote_id) AS last_id FROM (
    SELECT email,remote_id FROM receipt_identities WHERE email<>''
    UNION ALL SELECT email,remote_id FROM receipt_draft_identities WHERE email<>''
  ) GROUP BY email
), receipt_local_keys AS MATERIALIZED (
  SELECT name,MIN(id) AS first_id,MAX(id) AS last_id FROM receipt_local_names
  WHERE ${historySpecificName('name')} GROUP BY name
), receipt_remote_keys AS MATERIALIZED (
  SELECT name,MIN(remote_id) AS first_id,MAX(remote_id) AS last_id FROM receipt_remote_names
  WHERE ${historySpecificName('name')} GROUP BY name
), receipt_local_matches AS MATERIALIZED (
  SELECT l.id,MIN(r.first_id) AS first_id,MAX(r.last_id) AS last_id
  FROM receipt_local_names l JOIN receipt_remote_keys r USING(name) GROUP BY l.id
), receipt_remote_matches AS MATERIALIZED (
  SELECT r.remote_id,MIN(l.first_id) AS first_id,MAX(l.last_id) AS last_id
  FROM receipt_remote_names r JOIN receipt_local_keys l USING(name) GROUP BY r.remote_id
), receipt_customer_changes AS MATERIALIZED (
  SELECT f.entity_id AS remote_id,f.merged_id FROM receipt_directory d
  JOIN qb_history_feed_events f ON f.realm=d.realm AND f.generation=d.generation
  WHERE f.entity='Customer' AND f.state IN ('queued','capture')
), receipt_dirty_customers AS MATERIALIZED (
  SELECT remote_id FROM receipt_customer_changes UNION SELECT merged_id FROM receipt_customer_changes WHERE merged_id<>''
  UNION SELECT m.source_id FROM receipt_directory d JOIN qb_history_delta_merges m
    ON m.realm=d.realm AND m.generation=d.generation WHERE m.state<>'confirmed'
  UNION SELECT m.survivor_id FROM receipt_directory d JOIN qb_history_delta_merges m
    ON m.realm=d.realm AND m.generation=d.generation WHERE m.state<>'confirmed'
), receipt_name_matches AS MATERIALIZED (
  SELECT r.remote_id,l.id AS local_id,c.data->>'$.business' AS business,i.directory_id,
    ${historyNameKey("c.data->>'$.business'")} AS business_key,${historyNameKey("c.data->>'$.quickbooksName'")} AS alias_key,
    i.display_key,i.company_key,i.qualified_key
  FROM receipt_remote_matches r JOIN receipt_local_matches l ON
    ${ambiguousCustomer ? 'l.first_id=r.remote_id' : 'l.id=r.first_id AND l.first_id=r.remote_id'}
  CROSS JOIN receipt_directory d
  JOIN wholesale_preview c ON c.kind='customer' AND c.id=l.id
  JOIN receipt_identities i ON i.remote_id=r.remote_id
  WHERE ${ambiguousCustomer ? `r.remote_id=${ambiguousCustomer} ${tradingReview ? '' : 'AND r.first_id<>r.last_id'}` : 'r.first_id=r.last_id'}
    AND l.first_id=l.last_id AND i.eligible=1 AND i.child=0
    ${localFilter ? `AND l.id=${localFilter}` : ''}
    ${receiptIdentityAgrees('i', 'r.remote_id', 'l.id')}
    AND (i.email='' OR (NOT EXISTS(SELECT 1 FROM receipt_trusted_emails e WHERE e.email=i.email AND e.id<>l.id)
      AND (EXISTS(SELECT 1 FROM receipt_trusted_emails e WHERE e.id=l.id AND e.email=i.email)
        OR NOT EXISTS(SELECT 1 FROM receipt_trusted_emails e WHERE e.id=l.id))))
    AND NOT EXISTS(SELECT 1 FROM receipt_trusted_emails e JOIN receipt_remote_emails q USING(email)
      WHERE e.id=l.id AND (q.first_id<>r.remote_id OR q.last_id<>r.remote_id))
    ${receiptOwnerEvidenceAgrees('r.remote_id', 'l.id')}
)${emailReview ? `, receipt_email_matches AS MATERIALIZED (
  SELECT identity.remote_id,l.id AS local_id,c.data->>'$.business' AS business,identity.directory_id,
    identity.display_key,identity.company_key,identity.qualified_key
  FROM receipt_directory d JOIN receipt_identities identity ON identity.directory_id=d.id
  JOIN receipt_current_emails l ON l.email=identity.email
  JOIN wholesale_preview c ON c.kind='customer' AND c.id=l.id
  WHERE identity.remote_id=${ambiguousCustomer} AND d.captured_at>0 AND identity.eligible=1 AND identity.child=0 AND identity.email<>''
    AND NOT EXISTS(SELECT 1 FROM receipt_scoped_directories newer WHERE newer.connection_version=?5 AND newer.captured_at>d.captured_at)
    AND (${historyUsableEmail('l.id', 'l.email', '0')})
    AND NOT EXISTS(SELECT 1 FROM receipt_current_emails e WHERE e.email=identity.email AND e.id<>l.id)
    AND NOT EXISTS(SELECT 1 FROM receipt_current_emails e JOIN qb_history_identities other
      ON other.run_id=d.id AND other.email=e.email WHERE e.id=l.id AND e.email<>'' AND other.remote_id<>identity.remote_id)
    AND NOT EXISTS(SELECT 1 FROM receipt_local_names local_name JOIN receipt_remote_names remote_name USING(name)
      WHERE ${historySpecificName('local_name.name')} AND ((local_name.id=l.id AND remote_name.remote_id<>identity.remote_id)
        OR (remote_name.remote_id=identity.remote_id AND local_name.id<>l.id)))
    ${receiptIdentityAgrees('identity', 'identity.remote_id', 'l.id')}
    ${receiptOwnerEvidenceAgrees('identity.remote_id', 'l.id')}
)` : ''}`;

// The provider projection caps this field. At the cap the persisted label may be only a prefix.
const receiptNameKey = historyNameKey('p.customer_name');
const receiptNameAgrees = `((p.customer_name='' AND m.directory_id IS NOT NULL) OR (length(CAST(p.customer_name AS BLOB))<${PAYMENT_CUSTOMER_NAME_LIMIT}
  AND ${historySpecificName(receiptNameKey)} AND ${receiptNameKey} IN (m.business_key,m.alias_key)
  AND ${receiptNameKey} IN (m.display_key,m.company_key,m.qualified_key)))`;

// Seek one payment's allocations before filtering their transaction type.
export const receiptInvoices = `FROM qb_payment_allocations a INDEXED BY sqlite_autoindex_qb_payment_allocations_1
  WHERE a.environment=p.environment AND a.realm_id=p.realm_id
  AND a.payment_id=p.payment_id AND a.txn_type='Invoice' AND a.reversed=0`;

// A directly linked invoice can contradict the candidate even if its frozen CustomerRef is absent.
export const receiptInvoiceOwnerConflict = `EXISTS(SELECT 1 ${receiptInvoices} AND (EXISTS(
    SELECT 1 FROM quickbooks_exports e LEFT JOIN wholesale_invoices i ON i.seq=e.invoice_id
    WHERE e.environment=a.environment AND e.realm_id=a.realm_id AND e.remote_id=a.txn_id AND e.remote_id<>'' AND e.state='linked'
      AND (i.customer_id IS NOT m.local_id OR COALESCE(${HISTORY_FROZEN_CUSTOMER_REF}<>p.customer_id,0))
  ) OR EXISTS(
    SELECT 1 FROM wholesale_invoiced_elsewhere x WHERE x.environment=a.environment AND x.realm_id=a.realm_id AND x.remote_id=a.txn_id
      AND (x.customer_id<>m.local_id OR (x.remote_customer_id<>'' AND x.remote_customer_id<>p.customer_id))
  )))`;

export const receiptCustomerEvidenceConflict = (environment: string, realm: string, generation: string, customer: string, includePending: boolean) => `EXISTS(
  SELECT 1 FROM qb_payment_receipts p WHERE p.environment=${environment} AND p.realm_id=${realm}
    AND p.connection_generation=${generation} AND p.customer_id=${customer} AND p.status IN ('available','applied')
    AND (${receiptInvoiceOwnerConflict}${includePending ? ` OR ${pendingPaymentEvidence}` : ''})
)`;

export const receiptNameCandidate = `m.remote_id=p.customer_id AND p.connection_generation=?3 AND p.connection_version=?5
  AND p.status IN ('available','applied') AND ${receiptNameAgrees} AND NOT ${receiptInvoiceOwnerConflict}`;

export const receiptTradingCandidate = `m.remote_id=p.customer_id AND p.connection_generation=?3 AND p.connection_version=?5
  AND p.status IN ('available','applied') AND length(CAST(p.customer_name AS BLOB))<${PAYMENT_CUSTOMER_NAME_LIMIT}
  AND ${receiptNameKey} IN (m.display_key,m.company_key,m.qualified_key)
  AND NOT ${receiptInvoiceOwnerConflict}`;

export const receiptReviewedAliasCandidate = `p.connection_generation=?3 AND p.connection_version=?5
  AND p.status IN ('available','applied') AND NOT ${receiptInvoiceOwnerConflict}
  AND NOT EXISTS(SELECT 1 FROM trusted t WHERE t.remote_id=p.customer_id AND t.local_id<>m.local_id)
  AND NOT EXISTS(SELECT 1 FROM qb_history_auto_owners h WHERE h.realm=?2 AND h.generation=?3
    AND h.remote_id=p.customer_id AND h.local_id<>m.local_id)
  AND NOT EXISTS(SELECT 1 FROM wholesale_invoiced_elsewhere x WHERE x.environment=?1 AND x.realm_id=?2
    AND x.remote_customer_id=p.customer_id AND x.customer_id<>m.local_id)
  AND NOT EXISTS(SELECT 1 FROM quickbooks_exports e INDEXED BY qb_payment_export_customer
    CROSS JOIN wholesale_invoices i ON i.seq=e.invoice_id WHERE e.environment=?1 AND e.realm_id=?2
    AND e.state='linked' AND e.remote_id<>'' AND ${HISTORY_FROZEN_CUSTOMER_REF}=+p.customer_id AND i.customer_id<>m.local_id)
  AND NOT EXISTS(SELECT 1 FROM wholesale_accounts a WHERE a.customer_id=m.local_id AND a.approval_status<>'approved')
  AND NOT EXISTS(SELECT 1 FROM qb_history_delta_holds h WHERE h.realm=?2 AND h.generation=?3
    AND h.entity='Customer' AND h.remote_id=p.customer_id)
  AND NOT EXISTS(SELECT 1 FROM qb_history_delta_mirror h WHERE h.realm=?2 AND h.generation=?3 AND h.entity='Customer'
    AND h.remote_id=p.customer_id AND (h.pending=1 OR (h.provider_at>0
      AND (h.provider_conflict=1 OR h.provider_present=0 OR h.provider_void=1))))
  AND NOT EXISTS(SELECT 1 FROM receipt_dirty_customers d WHERE d.remote_id=p.customer_id)`;

export const receiptApplicationIssue = `EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.environment=p.environment AND a.realm_id=p.realm_id
  AND a.payment_id=p.payment_id AND a.status IN ('sending','uncertain'))`;

export const receiptReservationIssue = (unverifiedOwner: string) => `EXISTS(SELECT 1 FROM qb_payment_reservations r
  WHERE r.environment=p.environment AND r.realm_id=p.realm_id AND r.payment_id=p.payment_id
    AND (r.status='review' OR (r.status='reserved' AND (p.status IN ('void','deleted') OR ${unverifiedOwner} OR r.allocation_baseline IS NULL))))`;

export const receiptNeedsVerifiedCreditOwner = `p.status='available' AND p.effect='cash' AND p.unapplied_pence>0
  AND NOT ${receiptApplicationIssue} AND NOT ${receiptReservationIssue('1')}`;
