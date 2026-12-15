import type {Environment,ExportPreview} from './preview';
import type {InvoiceDocument} from '../wholesaleInvoices';
import {digest} from './crypto';
export interface ExportOperation {id:number;environment:Environment;realm_id:string;company_name:string;company_vat:string;invoice_id:number;request_id:string;fingerprint:string;payload:string;payload_hash:string;source_hash:string;created_by:string;preview:string;profiles:string;connection_generation:string;mapping_version:number;state:string;remote_id:string;sync_token:string;created_remote:number;sandbox_eligible:number;write_started_at:number;write_attempted_at:number;attempts:number;retry_at:number;lease_owner:string|null;lease_until:number;last_error:string;version:number;created_at:number;updated_at:number;auto:number;manual_retry:number;paid_review_version:number;email_to:string;email_state:string;email_at:number;email_error:string;number_conflict:string}
export interface ExportOperation {
  recovery_state: string;
  recovery_checks: string;
  recovery_checked_at: number;
  recovery_retry_at: number;
  recovery_resolved_at: number;
  recovery_refusal: string;
}
export interface Observation {export_id:number;status:string;outstanding_pence:number|null;paid_pence:number|null;sync_token:string;reason:string;read_started_at:number;observed_at:number;version:number;payment_voided:number;due_date:string|null;invoice_issue:string}
export const sourceHash=(value:InvoiceDocument)=>digest(JSON.stringify({id:value.id,number:value.number,customerId:value.customerId,invoiceDate:value.invoiceDate,supplyDate:value.supplyDate,dueDate:value.dueDate,seller:value.seller,billTo:value.billTo,deliveryLocation:value.deliveryLocation,priceBasis:value.priceBasis,lines:value.lines,totals:value.totals,vatBreakdown:value.vatBreakdown,paymentTerms:value.paymentTerms,paymentInstructions:value.paymentInstructions,originalInvoiceNumber:value.originalInvoiceNumber}));
export function isPrewriteNumberConflict(row: Pick<ExportOperation, 'state' | 'write_started_at' | 'write_attempted_at' | 'created_remote' | 'last_error'>) {
  return row.state === 'review' && !row.write_started_at && !row.write_attempted_at && !row.created_remote && row.last_error.startsWith('Number taken: ');
}

export function numberConflictMessage(message: string) {
  // Historic holds still contain the old instruction to change the other customer's invoice.
  return message.replace(/^QuickBooks: (?=Number taken: )/, '')
    .replace("Change that invoice's number in QuickBooks to your next usual number, then press Try again.",
      'Review the website invoice number. Leave the QuickBooks record unchanged.')
    .replace(/Compare it with the website invoice for (.+) and try again once the number is available\.$/,
      'Review the website invoice for $1. Leave the QuickBooks record unchanged.');
}

export function operationDTO(row:ExportOperation){const preview=JSON.parse(row.preview) as ExportPreview;const numberConflict=isPrewriteNumberConflict(row);return{id:row.id,version:row.version,environment:row.environment,realmId:row.realm_id,companyName:row.company_name,companyVat:row.company_vat,invoiceId:row.invoice_id,number:preview.candidate?.number,state:row.state,remoteId:numberConflict?'':row.remote_id,numberConflict,createdRemote:!!row.created_remote,attempts:row.attempts,retryAt:row.retry_at,lastError:numberConflict?numberConflictMessage(row.last_error):row.last_error,createdAt:row.created_at,updatedAt:row.updated_at};}
