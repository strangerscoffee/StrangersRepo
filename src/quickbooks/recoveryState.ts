import type { InvoiceDocument } from '../wholesaleInvoices';
import { SQL_NOW_MS } from '../http';
import { digest } from './crypto';
import type { ExportOperation } from './operationTypes';
import { withOnlinePayment } from './payload';
import type { ExportPreview } from './preview';

export type RecoveryCheck = 'unavailable' | 'unresolved' | 'retryable';
type Activity = { type: RecoveryCheck | 'attempted' | 'retrying' | 'linked' | 'posted'; at: number };

export const recoveryPending = (alias: string) => `(${alias}.environment='production' AND ${alias}.state<>'linked'
  AND (${alias}.write_started_at>0 OR ${alias}.recovery_refusal<>'' OR ${alias}.recovery_state<>'')
  AND (${alias}.recovery_state<>'' OR ${alias}.state<>'sending' OR ${alias}.lease_until<=${SQL_NOW_MS}))`;
export const originalRetryCompany = (alias: string) => `EXISTS(SELECT 1 FROM quickbooks_connections c JOIN quickbooks_settings s ON s.id=1
  WHERE c.environment='production' AND c.status='connected' AND c.country='GB' AND c.currency='GBP' AND s.active_environment='production'
    AND c.realm_id=${alias}.realm_id AND c.generation=${alias}.connection_generation)`;

export function needsRecovery(row: ExportOperation) {
  return row.environment === 'production' && row.state !== 'linked'
    && !!(row.write_started_at || row.recovery_refusal || row.recovery_state);
}

export function savedChecks(row: ExportOperation): Activity[] {
  return JSON.parse(row.recovery_checks || '[]') as Activity[];
}

// A refusal belongs to exactly this transmitted body and request, in the original company generation.
export async function refusalProof(row: ExportOperation, attemptedAt: number) {
  return digest(JSON.stringify([row.environment, row.realm_id, row.connection_generation, row.request_id,
    attemptedAt, row.payload_hash, withOnlinePayment(row.payload)]));
}

export async function hasRefusalProof(row: ExportOperation) {
  return !row.write_started_at && !!row.write_attempted_at && !row.remote_id
    && !!row.recovery_refusal && row.recovery_refusal === await refusalProof(row, row.write_attempted_at);
}

type InvoiceDetails = Pick<InvoiceDocument, 'orderReference' | 'orderId' | 'totals'>;

export function recoveryDTO(row: ExportOperation, invoice: InvoiceDetails, paid: boolean, originalCompany: boolean) {
  if (!needsRecovery(row) && !row.recovery_resolved_at) return null;
  const checks = savedChecks(row), checkedAt = row.recovery_checked_at || null;
  const attemptedAt = row.write_attempted_at || row.write_started_at || null;
  const resolvedAt = row.recovery_resolved_at || null;
  const state = row.recovery_state === 'retryable' && !originalCompany ? 'unconfirmed' : row.recovery_state || 'unconfirmed';
  const resolution: Activity[] = resolvedAt && (state === 'linked' || state === 'posted') ? [{ type: state, at: resolvedAt }] : [];
  const activity: Activity[] = [
    ...(attemptedAt ? [{ type: 'attempted' as const, at: attemptedAt }] : []),
    ...checks,
    ...(row.recovery_retry_at ? [{ type: 'retrying' as const, at: row.recovery_retry_at }] : []),
    ...resolution,
  ];
  const preview = JSON.parse(row.preview) as ExportPreview;
  const emailState = row.email_state === 'sent' || row.email_state === 'sending' ? row.email_state
    : ['unknown', 'failed'].includes(row.email_state) ? 'unconfirmed' : 'pending';
  return {
    exportId: row.id, version: row.version, state, canRetry: state === 'retryable' && !paid && !!row.recovery_refusal,
    attemptedAt, checkedAt, resolvedAt, remoteNumber: resolvedAt ? preview.candidate?.number || null : null,
    emailState, totalPence: preview.candidate?.totals.grossPence ?? invoice.totals.grossPence, orderReference: invoice.orderReference || invoice.orderId,
    reason: row.last_error, activity: activity.sort((a, b) => a.at - b.at),
  };
}
