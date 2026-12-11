import { staffSessionForWrite, type User } from '../auth';
import { audit } from '../audit';
import { ApiError, SQL_NOW_MS, invalid, type Env } from '../http';
import { issuedInvoice } from '../wholesaleInvoices';
import { version } from '../wholesaleStore';
import { automaticAllowed } from './autoPolicy';
import { connection, resourceReader } from './connection';
import { digest } from './crypto';
import { foreignCustomerIndependentSql, foreignCustomerIsIndependent, verifyForeignNumberConflict } from './ledger';
import { mapping, mappingStillMatches, productLinks, verifyFrozenCustomer } from './mappings';
import { buildPayload } from './payload';
import { correctedInvoiceRequestId, type ExportPreview } from './preview';
import { requireExportMode } from './settings';
import { HIGHEST_LOCAL_INVOICE_NUMBER_SQL, nextSharedNumber, PLAIN_NUMBER } from './sharedNumber';
import { isPrewriteNumberConflict, numberConflictMessage, sourceHash, type ExportOperation } from './operationTypes';

const correctionChanged = () => new ApiError(409, 'quickbooks_number_correction_changed',
  'The invoice, conflict or next available number changed. Open the current review before confirming.');

const eligible = `e.environment='production' AND e.state='review' AND e.last_error LIKE 'Number taken: %'
  AND (e.number_conflict<>'' OR e.remote_id<>'')
  AND length(i.invoice_number) BETWEEN 1 AND 12 AND i.invoice_number NOT GLOB '*[^0-9]*'
  AND e.write_started_at=0 AND e.write_attempted_at=0 AND e.created_remote=0 AND e.sync_token=''
  AND e.email_state='' AND e.email_to='' AND e.email_at=0 AND e.email_error='' AND e.paid_review_version=0 AND e.lease_until<=${SQL_NOW_MS}
  AND i.paid=0 AND i.payment_version=1 AND i.paid_date IS NULL AND i.paid_at IS NULL AND i.payment_reference=''
  AND NOT EXISTS(SELECT 1 FROM wholesale_invoice_number_corrections c WHERE c.invoice_id=i.seq)
  AND NOT EXISTS(SELECT 1 FROM quickbooks_exports other WHERE other.invoice_id=i.seq AND other.id<>e.id)
  AND NOT EXISTS(SELECT 1 FROM quickbooks_observations o WHERE o.export_id=e.id)
  AND NOT EXISTS(SELECT 1 FROM quickbooks_payment_links p WHERE p.export_id=e.id)
  AND NOT EXISTS(SELECT 1 FROM quickbooks_verifications v WHERE v.export_id=e.id)
  AND NOT EXISTS(SELECT 1 FROM wholesale_invoice_reminders r WHERE r.invoice_id=i.seq)
  AND NOT EXISTS(SELECT 1 FROM wholesale_auto_invoices a WHERE a.invoice_id=i.seq AND a.lease_until>${SQL_NOW_MS})
  AND (e.auto=0 OR e.manual_retry=1 OR ${automaticAllowed('e.invoice_id', 'e.created_by')})`;

export async function canCorrectInvoiceNumber(env: Env, row: ExportOperation) {
  if (row.environment !== 'production' || !isPrewriteNumberConflict(row)) return false;
  return !!await env.DB.prepare(`SELECT 1 FROM quickbooks_exports e JOIN wholesale_invoices i ON i.seq=e.invoice_id
    WHERE e.id=? AND e.version=? AND ${eligible}`).bind(row.id, row.version).first();
}

async function inspectCorrection(req: Request, env: Env, row: ExportOperation) {
  if (!await canCorrectInvoiceNumber(env, row)) throw correctionChanged();
  const invoice = await issuedInvoice(env, row.invoice_id);
  const preview = JSON.parse(row.preview) as ExportPreview;
  if (!invoice.number || !PLAIN_NUMBER.test(invoice.number) || !preview.candidate || preview.candidate.number !== invoice.number
      || preview.candidate.localInvoiceId !== invoice.id || preview.candidate.localCustomerId !== invoice.customerId
      || preview.scope.environment !== row.environment || preview.scope.realmId !== row.realm_id
      || preview.requestId !== row.request_id || preview.fingerprint !== row.fingerprint
      || await digest(JSON.stringify(preview.candidate)) !== row.fingerprint || await digest(row.payload) !== row.payload_hash
      || await sourceHash(invoice) !== row.source_hash || JSON.stringify(buildPayload(preview).payload) !== row.payload) throw correctionChanged();

  const company = await connection(env, row.environment);
  if (company.status !== 'connected' || company.realm_id !== row.realm_id || company.generation !== row.connection_generation) throw correctionChanged();
  const currentMapping = await mapping(env, row.environment, row.realm_id);
  const items = await productLinks(env,row.environment,row.realm_id,preview.candidate.lines.flatMap(line=>line.productKey?[line.productKey]:[]));
  if (!mappingStillMatches(currentMapping.data, preview.candidate, items)) throw correctionChanged();
  const mode = await requireExportMode(req, env, company, JSON.parse(row.profiles));
  const resources = await resourceReader(req, env, company);
  const conflict = await verifyForeignNumberConflict(resources.read, preview, row.remote_id);
  if (!conflict || conflict.kind !== 'Invoice'
      || !await foreignCustomerIsIndependent(env,row,invoice.customerId,conflict.customerRef)) throw correctionChanged();
  if (row.number_conflict) {
    const previous = JSON.parse(row.number_conflict);
    if (previous.kind !== conflict.kind || previous.remoteId !== conflict.remoteId || previous.customerRef !== conflict.customerRef) throw correctionChanged();
  }
  const nextNumber = await nextSharedNumber(req, env, { environment: row.environment, realm: row.realm_id, generation: company.generation });
  if (Number(nextNumber) <= Number(invoice.number)) throw correctionChanged();
  const fresh = await resourceReader(req, env, company);
  const currentConflict = await verifyForeignNumberConflict(fresh.read, preview, conflict.remoteId);
  if (!currentConflict || currentConflict.customerRef !== conflict.customerRef) throw correctionChanged();
  await verifyFrozenCustomer(fresh.read, preview.candidate);
  await fresh.check();
  const { record, ...proof } = currentConflict;
  return { invoice, preview, company, mode, conflict: proof, blockingInvoice: record, nextNumber, mappingVersion: currentMapping.version };
}

export async function reviewInvoiceNumberCorrection(req: Request, env: Env, row: ExportOperation) {
  const { invoice, company, nextNumber, blockingInvoice } = await inspectCorrection(req, env, row);
  return { invoiceId: invoice.id, number: invoice.number, nextNumber, business: invoice.billTo.name, company: company.company_name,
    blockingRecord: numberConflictMessage(row.last_error), blockingInvoice: { ...blockingInvoice, currency: blockingInvoice.currency || company.currency },
    automatic: !!row.auto && !row.manual_retry, version: row.version };
}

export async function correctInvoiceNumber(req: Request, env: Env, row: ExportOperation, body: Record<string, any>, user: User) {
  const { requestKey, nextNumber } = body;
  if (body.reviewed !== true || typeof requestKey !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestKey)
      || typeof nextNumber !== 'string' || !PLAIN_NUMBER.test(nextNumber)) throw invalid('Review and confirm the next invoice number.');
  const findCorrection = () => env.DB.prepare(`SELECT invoice_id,export_id,actor_id,corrected_number FROM wholesale_invoice_number_corrections WHERE request_key=?`)
    .bind(requestKey).first<{ invoice_id: number; export_id: number; actor_id: string; corrected_number: string }>();
  const assertReplay = (prior: NonNullable<Awaited<ReturnType<typeof findCorrection>>>) => {
    if (prior.invoice_id !== row.invoice_id || prior.export_id !== row.id || prior.actor_id !== user.id || prior.corrected_number !== nextNumber) throw correctionChanged();
    return { invoiceId: prior.invoice_id, number: prior.corrected_number, repeated: true };
  };
  const existing = await findCorrection();
  if (existing) return assertReplay(existing);
  if (row.version !== version(body.ifVersion)) throw correctionChanged();
  let inspected;
  try {
    inspected = await inspectCorrection(req, env, row);
    if (inspected.nextNumber !== nextNumber) throw correctionChanged();
  } catch (error) {
    const replay = await findCorrection();
    if (replay) return assertReplay(replay);
    throw error;
  }
  const { invoice, preview, company, mode, conflict, mappingVersion } = inspected;
  const session = await staffSessionForWrite(req, env);
  if (!session || session.user.id !== user.id || session.user.role !== 'admin') throw new ApiError(403, 'permission_denied', 'Sign in again as an administrator to confirm this correction.');

  const original = invoice.number!;
  const correctedInvoice = { ...invoice, number: nextNumber, originalInvoiceNumber: original };
  const candidate = { ...preview.candidate!, number: nextNumber, originalInvoiceNumber: original };
  const requestId = await correctedInvoiceRequestId(row.request_id, nextNumber);
  const fingerprint = await digest(JSON.stringify(candidate));
  const revised = { ...preview, candidate, requestId, fingerprint };
  const payload = JSON.stringify(buildPayload(revised).payload);
  const at = Date.now(), payloadHash = await digest(payload), invoiceHash = await sourceHash(correctedInvoice);
  const originalExport = JSON.stringify({ requestId: row.request_id, fingerprint: row.fingerprint, sourceHash: row.source_hash,
    payload: JSON.parse(row.payload), preview, numberConflict: row.number_conflict || null, conflict });
  const permitted = await env.DB.batch([
    env.DB.prepare(`INSERT INTO wholesale_invoice_number_corrections
      (invoice_id,request_key,original_number,corrected_number,export_id,environment,realm_id,actor_id,corrected_at,original_invoice,original_export)
      SELECT i.seq,?,i.invoice_number,?,e.id,e.environment,e.realm_id,?,?,?,?
      FROM quickbooks_exports e JOIN wholesale_invoices i ON i.seq=e.invoice_id CROSS JOIN (SELECT ? AS remote_id,? AS customer_ref) proof
      WHERE e.id=? AND e.version=? AND e.remote_id=? AND i.invoice_number=? AND ${eligible}
      AND CAST(? AS INTEGER)>${HIGHEST_LOCAL_INVOICE_NUMBER_SQL}
      AND ${foreignCustomerIndependentSql('e.realm_id','e.connection_generation','proof.customer_ref','i.customer_id',"json_extract(e.payload,'$.CustomerRef.value')")}
      AND NOT EXISTS(SELECT 1 FROM wholesale_invoiced_elsewhere m WHERE m.environment=e.environment AND m.realm_id=e.realm_id
        AND (m.remote_id=proof.remote_id OR m.remote_customer_id=proof.customer_ref)
        AND (m.customer_id=i.customer_id OR EXISTS(SELECT 1 FROM wholesale_invoice_coverage cov WHERE cov.invoice_id=i.seq AND cov.order_id=m.order_id)))
      AND NOT EXISTS(SELECT 1 FROM quickbooks_exports linked JOIN wholesale_invoices previous ON previous.seq=linked.invoice_id
        WHERE previous.customer_id=i.customer_id AND linked.environment=e.environment AND linked.realm_id=e.realm_id
        AND linked.state='linked' AND (linked.remote_id=proof.remote_id OR json_extract(linked.payload,'$.CustomerRef.value')=proof.customer_ref))
      AND EXISTS(SELECT 1 FROM quickbooks_environment_mappings m WHERE m.environment=e.environment AND m.realm_id=e.realm_id AND m.version=?
        AND json_extract(m.data,'$.customerLinks.'||json_quote(i.customer_id))=json_extract(e.payload,'$.CustomerRef.value'))
      AND EXISTS(SELECT 1 FROM quickbooks_connections c WHERE c.environment=e.environment AND c.realm_id=e.realm_id
        AND c.generation=e.connection_generation AND c.status='connected' AND c.version=?)
      AND EXISTS(SELECT 1 FROM quickbooks_settings s WHERE s.id=1 AND s.active_environment=e.environment AND s.version=?)
      AND EXISTS(SELECT 1 FROM users u WHERE u.id=? AND u.role='admin' AND u.active=1 AND u.session_ver=?)
      AND ?>=${SQL_NOW_MS} AND NOT EXISTS(SELECT 1 FROM revoked_sessions WHERE sid=?) ON CONFLICT DO NOTHING`)
      .bind(requestKey, nextNumber, user.id, at, JSON.stringify(invoice), originalExport, conflict.remoteId, conflict.customerRef,
        row.id, row.version, row.remote_id, original, nextNumber, mappingVersion, company.version, mode.version,
        user.id, session.sessionVersion, session.exp, session.sid),
    env.DB.prepare(`UPDATE wholesale_invoices SET invoice_number=?,data=json_set(data,'$.originalInvoiceNumber',?)
      WHERE seq=? AND invoice_number=? AND EXISTS(SELECT 1 FROM wholesale_invoice_number_corrections c WHERE c.invoice_id=wholesale_invoices.seq AND c.request_key=? AND c.export_id=?)`)
      .bind(nextNumber, original, row.invoice_id, original, requestKey, row.id),
    env.DB.prepare(`UPDATE quickbooks_exports SET request_id=?,fingerprint=?,payload=?,payload_hash=?,source_hash=?,preview=?,
      state='queued',remote_id='',number_conflict='',last_error='',attempts=0,retry_at=0,lease_owner=NULL,lease_until=0,updated_at=?,version=version+1
      WHERE id=? AND version=? AND EXISTS(SELECT 1 FROM wholesale_invoice_number_corrections c WHERE c.export_id=quickbooks_exports.id AND c.request_key=?)`)
      .bind(requestId, fingerprint, payload, payloadHash, invoiceHash, JSON.stringify(revised), at, row.id, row.version, requestKey),
    env.DB.prepare(`UPDATE wholesale_auto_invoices SET state='exporting',reason='',retry_at=0,updated_at=?
      WHERE invoice_id=? AND state IN ('issued','held','exporting') AND EXISTS(SELECT 1 FROM quickbooks_exports e
        JOIN wholesale_invoice_number_corrections c ON c.export_id=e.id WHERE e.id=? AND e.version=? AND c.request_key=? AND e.auto=1)`)
      .bind(at, row.invoice_id, row.id, row.version + 1, requestKey),
  ]);
  if (!permitted[0].meta.changes) {
    const replay = await findCorrection();
    if (replay) return assertReplay(replay);
    throw correctionChanged();
  }
  await audit(env, 'wholesale_invoice_number_corrected', user.name, `${user.name} corrected invoice ${original} to ${nextNumber} before QuickBooks export.`);
  return { invoiceId: row.invoice_id, number: nextNumber, repeated: false };
}
