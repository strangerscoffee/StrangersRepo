import { HISTORY_FROZEN_CUSTOMER_REF } from "./historyRouting";

// Shared read-only identity scope for Admin search, Customers and the Payments register.
// A name can find a record. It never verifies ownership or makes credit available.
export const liveCompany = `live AS MATERIALIZED (
  SELECT realm_id AS realm,generation,version FROM quickbooks_connections
  WHERE environment='production' AND status='connected' AND country='GB' AND currency='GBP'
    AND realm_id<>'' AND generation<>''
)`;
// Pull pending and post-capture customer events once for the selected snapshot.
// A merge invalidates both IDs. Keep the retained feed out of the identity loop.
export const identityDirectory = `qb_directory AS MATERIALIZED (
  SELECT r.id,d.captured_at FROM live l JOIN qb_history_runs r ON r.realm=l.realm
    AND r.generation=l.generation AND r.connection_version=l.version
  JOIN qb_history_directory d ON d.run_id=r.id AND d.complete=1
  ORDER BY d.captured_at DESC,r.id DESC LIMIT 1
), changed_customers AS MATERIALIZED (
  SELECT f.entity_id,f.merged_id FROM qb_directory d CROSS JOIN live l
  CROSS JOIN qb_history_feed_events f ON f.realm=l.realm AND f.generation=l.generation
  WHERE f.entity='Customer' AND (f.state IN ('queued','capture') OR MAX(f.event_at,f.created_at)>d.captured_at)
), changed_customer_ids AS MATERIALIZED (
  SELECT entity_id AS remote_id FROM changed_customers
  UNION SELECT merged_id FROM changed_customers WHERE merged_id<>''
)`;
export const liveReceipts = `p.environment='production' AND p.realm_id=l.realm
  AND p.connection_generation=l.generation AND p.connection_version=l.version AND p.currency='GBP'`;
// Keep conflicting mappings until unambiguous_links can reject both. A revoked
// alias suppresses all sources for the remote ID.
export const confirmedLinks = `confirmed_links AS MATERIALIZED (
  SELECT a.local_id,a.remote_id FROM live l JOIN qb_history_aliases a ON a.realm=l.realm AND a.generation=l.generation
    WHERE a.enabled=1
  UNION SELECT h.local_id,h.remote_id FROM live l JOIN qb_history_links h ON h.realm=l.realm AND h.generation=l.generation
    WHERE NOT EXISTS(SELECT 1 FROM qb_history_aliases a WHERE a.realm=l.realm AND a.generation=l.generation
      AND a.remote_id=h.remote_id AND a.enabled=0)
  UNION SELECT j.key,j.value FROM live l JOIN quickbooks_environment_mappings m ON m.environment='production' AND m.realm_id=l.realm
    JOIN json_each(m.data,'$.customerLinks') j WHERE j.type='text' AND NOT EXISTS(
      SELECT 1 FROM qb_history_aliases a WHERE a.realm=l.realm AND a.generation=l.generation
        AND a.remote_id=j.value AND a.enabled=0)
), unambiguous_links AS MATERIALIZED (
  SELECT v.local_id,v.remote_id FROM confirmed_links v CROSS JOIN live l
  JOIN wholesale_preview c ON c.kind='customer' AND c.id=v.local_id
  WHERE NOT EXISTS(SELECT 1 FROM confirmed_links x WHERE x.remote_id=v.remote_id AND x.local_id<>v.local_id)
    AND NOT EXISTS(SELECT 1 FROM wholesale_accounts wa WHERE wa.customer_id=v.local_id AND wa.approval_status<>'approved')
    AND NOT EXISTS(SELECT 1 FROM wholesale_invoiced_elsewhere x WHERE x.environment='production' AND x.realm_id=l.realm
      AND x.remote_customer_id<>'' AND x.remote_customer_id=v.remote_id AND x.customer_id<>v.local_id)
    AND NOT EXISTS(SELECT 1 FROM quickbooks_exports e JOIN wholesale_invoices i ON i.seq=e.invoice_id
      WHERE e.environment='production' AND e.realm_id=l.realm AND e.state='linked' AND e.remote_id<>''
        AND ${HISTORY_FROZEN_CUSTOMER_REF}=v.remote_id AND i.customer_id<>v.local_id)
)`;
export const verifiedAliases = `verified_aliases AS MATERIALIZED (
  SELECT a.local_id,a.remote_id,a.display_name
  FROM live l JOIN qb_history_aliases a ON a.realm=l.realm AND a.generation=l.generation
  JOIN unambiguous_links u ON u.local_id=a.local_id AND u.remote_id=a.remote_id
  WHERE a.enabled=1
)`;
export const currentIdentity = `i.eligible=1
        AND i.remote_id NOT IN (SELECT remote_id FROM changed_customer_ids)
        AND NOT EXISTS(SELECT 1 FROM qb_history_delta_mirror m WHERE m.realm=l.realm AND m.generation=l.generation
          AND m.entity='Customer' AND m.remote_id=i.remote_id AND (m.pending=1 OR m.provider_at>d.captured_at))
        AND NOT EXISTS(SELECT 1 FROM qb_history_delta_holds h WHERE h.realm=l.realm AND h.generation=l.generation
          AND h.entity='Customer' AND h.remote_id=i.remote_id)`;

// Each IN set is built once per register query. The bound company and receipt
// must be on the same connection version before using a current trading name.
export const receiptCustomerSearch = `(p.connection_generation=?3 AND p.connection_version=?5 AND (
  v.local_id IN (SELECT c.id FROM wholesale_preview c WHERE c.kind='customer'
    AND instr(lower(c.data->>'$.quickbooksName'),?8)>0)
  OR (v.local_id,p.customer_id) IN (SELECT a.local_id,a.remote_id FROM qb_history_aliases a
    WHERE a.realm=?2 AND a.generation=?3 AND a.enabled=1 AND instr(lower(a.display_name),?8)>0)
  OR p.customer_id IN (
    WITH ${liveCompany},${identityDirectory}
    SELECT i.remote_id FROM qb_directory d CROSS JOIN qb_history_identities i ON i.run_id=d.id CROSS JOIN live l
    WHERE l.realm=?2 AND l.generation=?3 AND l.version=?5 AND ${currentIdentity}
      AND (instr(lower(i.display_name),?8)>0 OR instr(lower(i.qualified_name),?8)>0 OR instr(lower(i.company_name),?8)>0)
  )
))`;
