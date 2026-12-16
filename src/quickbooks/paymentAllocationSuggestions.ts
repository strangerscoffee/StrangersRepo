import { invalid, type Env } from '../http';
import type { Connection } from './connection';
import { heldReservationAmount } from './paymentAllocationEvidence';
import { HISTORY_FROZEN_CUSTOMER_REF, historySourceChanged, historyUnverifiedMerge } from './historyRouting';
import { reservationIntegrityIssue } from './paymentIntegrity';
import { receiptApplicationIssue, receiptReservationIssue } from './paymentReceiptMatches';
import { ownerBindings, verifiedOwners, type ReservationReceipt } from './paymentReservations';
import { pendingPaymentEvidence } from './paymentReceipts';
import { maxSplitTargets } from './paymentSplitReferences';
import { receiptEvidenceHeld, splitInvoiceBusy, splitReceiptBusy } from './paymentSplitSchema';

const maximumAmountCandidates = 16;
const maximumEvidenceRows = 64;
const invoiceCheckAge = 24 * 60 * 60 * 1000;
const invoiceNumber = /^[A-Z0-9][A-Z0-9._-]{0,20}$/;
const providerId = /^\d{1,32}$/;

export interface AllocationEvidence {
  invoiceId: number | null; remoteId: string; number: string; outstandingPence: number | null;
  checkedAt: number | null; state: 'open' | 'closed' | 'held' | 'history' | 'unconfirmed';
}
type ReviewReason = 'reference-unverified' | 'duplicate-reference' | 'balance-unverified' | 'invoice-held' |
  'remittance-conflict' | 'remittance-over-balance' | 'remittance-over-funds' |
  'multiple-matches' | 'no-exact-match' | 'too-many-invoices' | 'split-underdetermined' | 'already-allocated';
type Method = 'reference' | 'amount' | 'remittance';
type RemittanceLine = { number: string; applyPence: number };
type Suggestion =
  | { status: 'review'; reason: ReviewReason }
  | { status: 'suggested'; method: Method; availablePence: number; remainingPence: number;
      lines: { invoiceId: number; number: string; outstandingPence: number; applyPence: number; checkedAt: number }[] };

const review = (reason: ReviewReason): Suggestion => ({ status: 'review', reason });
const positiveInteger = (value: number | null): value is number => value !== null && Number.isSafeInteger(value) && value > 0;

// Only the invoice numbers and integer GBP amounts leave the browser. Never accept
// invoice IDs, balances or ownership evidence from a remittance.
function validRemittance(lines: unknown): lines is RemittanceLine[] {
  return Array.isArray(lines) && lines.length > 0 && lines.length <= maxSplitTargets && lines.every(line =>
    typeof line?.number === 'string' && invoiceNumber.test(line.number) && positiveInteger(line.applyPence));
}

export function readRemittance(lines: unknown): RemittanceLine[] {
  if (!validRemittance(lines)) throw invalid(`Check up to ${maxSplitTargets} invoices with exact numbers and positive amounts in pence.`);
  return lines.map(({number, applyPence}) => ({number, applyPence}));
}

function parseReference(reference: string) {
  if (!reference.trim()) return [];
  const references = reference.split(/[/,;&+]/)
    .map(part => part.trim().replace(/^invoice\s+/i, '').replace(/^#/, '').trim().toUpperCase());
  return references.length <= maxSplitTargets && references.every(ref => invoiceNumber.test(ref)) ? references : null;
}

type InvoiceBalance = AllocationEvidence & { outstandingPence: number };

function amountMatches(invoices: InvoiceBalance[], amount: number) {
  const matches: AllocationEvidence[][] = [];
  const selected: AllocationEvidence[] = [];
  function search(start: number, remaining: number) {
    if (!remaining) {
      matches.push([...selected]);
      return;
    }
    for (let index = start; index < invoices.length && matches.length < 2; index++) {
      const invoice = invoices[index]!;
      if (invoice.outstandingPence > remaining) continue;
      selected.push(invoice);
      search(index + 1, remaining - invoice.outstandingPence);
      selected.pop();
    }
  }
  search(0, amount);
  return matches;
}

export function suggestAllocation(reference: string, availablePence: number, invoices: AllocationEvidence[],
  { complete = true, alreadyAllocated = false, remittance }:
  { complete?: boolean; alreadyAllocated?: boolean; remittance?: RemittanceLine[] } = {}): Suggestion | null {
  if (!positiveInteger(availablePence)) return null;
  const original = parseReference(reference);
  if (!original || (remittance !== undefined && !validRemittance(remittance))) return review('reference-unverified');
  const references = remittance?.map(line => line.number) ?? original;
  if (new Set(original).size !== original.length || new Set(references).size !== references.length) return review('duplicate-reference');
  if (!complete) return review('too-many-invoices');
  if (remittance) {
    if (alreadyAllocated) return review('already-allocated');
    // An explicit invoice reference must agree even when it is missing from
    // this customer's evidence. A bank memo like BANK-ADVICE can still be used.
    const explicit = original.length > 1 || /^(?:inv(?:oice)?(?:[\s\d._-]|$)|#|\d+$)/i.test(reference.trim())
      || invoices.some(invoice => original.includes(invoice.number.toUpperCase()));
    if (explicit && (original.length !== references.length || original.some(ref => !references.includes(ref)))) {
      return review('remittance-conflict');
    }
  }
  const method = remittance ? 'remittance' : references.length ? 'reference' : 'amount';
  let targets: AllocationEvidence[] = [];
  if (references.length) {
    for (const ref of references) {
      const matches = invoices.filter(invoice => invoice.number.toUpperCase() === ref);
      if (matches.length > 1) return review('duplicate-reference');
      if (!matches.length) return review('reference-unverified');
      targets.push(matches[0]!);
    }
  } else {
    if (alreadyAllocated) return review('already-allocated');
    if (invoices.some(invoice => invoice.state === 'unconfirmed')) return review('balance-unverified');
    const candidates = invoices.filter((invoice): invoice is InvoiceBalance =>
      (invoice.state === 'open' || invoice.state === 'held' || invoice.state === 'history') && positiveInteger(invoice.outstandingPence)
      && invoice.outstandingPence <= availablePence);
    if (candidates.length > maximumAmountCandidates) return review('too-many-invoices');
    const matches = amountMatches(candidates, availablePence);
    if (matches.length > 1) return review('multiple-matches');
    if (!matches.length) return review('no-exact-match');
    targets = matches[0]!;
    if (targets.length > maxSplitTargets) return review('too-many-invoices');
  }

  for (const target of targets) {
    if (invoices.some(other => other !== target &&
      (other.remoteId === target.remoteId || other.number.toUpperCase() === target.number.toUpperCase()))) {
      return review('duplicate-reference');
    }
    if (target.state === 'held') return review('invoice-held');
    if (target.state !== 'open' || !target.invoiceId || !providerId.test(target.remoteId) ||
      !positiveInteger(target.outstandingPence) || !positiveInteger(target.checkedAt)) return review('balance-unverified');
  }

  let remainingPence = availablePence;
  const lines: Extract<Suggestion, { status: 'suggested' }>['lines'] = [];
  for (const target of targets) {
    const outstandingPence = target.outstandingPence!;
    if (!remittance && targets.length > 1 && outstandingPence > remainingPence) return review('split-underdetermined');
    const applyPence = remittance ? remittance[lines.length]!.applyPence : Math.min(remainingPence, outstandingPence);
    if (applyPence > outstandingPence) return review('remittance-over-balance');
    if (applyPence > remainingPence) return review('remittance-over-funds');
    remainingPence -= applyPence;
    lines.push({ invoiceId: target.invoiceId!, number: target.number, outstandingPence, applyPence, checkedAt: target.checkedAt! });
  }
  return { status: 'suggested', method, availablePence, remainingPence, lines };
}

type DisplayReceipt = ReservationReceipt & { account_id: string | null; review_issue: string | null; available_pence: number };

const invoiceHeld = `EXISTS(SELECT 1 FROM qb_payment_reservations h WHERE h.environment=e.environment AND h.realm_id=e.realm_id
    AND h.status IN ('reserved','review') AND (h.provider_invoice_id=e.remote_id OR h.invoice_id=e.invoice_id OR EXISTS(
      SELECT 1 FROM wholesale_invoice_coverage c WHERE c.invoice_id=e.invoice_id AND c.order_id=h.order_id)))
  OR EXISTS(SELECT 1 FROM qb_payment_applications a WHERE a.environment=e.environment AND a.realm_id=e.realm_id
    AND a.invoice_id=e.invoice_id AND a.status IN ('sending','uncertain'))
  OR ${splitInvoiceBusy('e.environment', 'e.realm_id', 'e.invoice_id')}`;

const invoiceChanged = (remoteId: string, checkedAt: string, day: string) => `EXISTS(SELECT 1 FROM quickbooks_events q
    WHERE q.environment=p.environment AND q.realm_id=p.realm_id AND q.entity='Invoice' AND q.entity_id=${remoteId}
      AND q.state<>'done' AND MAX(q.created_at,q.event_at)>=${checkedAt})
  OR EXISTS(SELECT 1 FROM qb_history_delta_mirror h WHERE h.realm=r.realm AND h.generation=r.generation
    AND h.entity='Invoice' AND h.remote_id=${remoteId} AND (h.pending=1 OR h.provider_at>${checkedAt}))
  OR ${historySourceChanged("'Invoice'", remoteId, 'p.customer_id')}
  OR ${historyUnverifiedMerge("'Invoice'", remoteId, 'p.customer_id', day)}`;

export async function receiptAllocationSuggestion(env: Env, company: Connection, receipt: DisplayReceipt, stale: boolean,
  remittance?: RemittanceLine[]) {
  if (stale || company.status !== 'connected' || company.country !== 'GB' || company.currency !== 'GBP' || receipt.internal_shop ||
    !receipt.account_id || !positiveInteger(receipt.available_pence) ||
    (receipt.review_issue && receipt.review_issue !== 'suggested')) return null;
  const references = parseReference(receipt.reference);
  if (!references) return review('reference-unverified');
  if (new Set(references).size !== references.length) return review('duplicate-reference');

  if (remittance) references.push(...remittance.map(line => line.number));

  // Read the receipt fence and all candidates in one statement. Published history may
  // disqualify a match, but only a verified linked invoice can form a suggestion.
  const { results } = await env.DB.prepare(`WITH ${verifiedOwners}, eligible AS (
    SELECT p.*,v.local_id AS owner,
      MAX(0,p.unapplied_pence-COALESCE((SELECT SUM(${heldReservationAmount('h')}) FROM qb_payment_reservations h
        WHERE h.environment=p.environment AND h.realm_id=p.realm_id AND h.payment_id=p.payment_id AND h.status IN ('reserved','review')),0)) AS available,
      (p.total_pence<>p.unapplied_pence OR EXISTS(SELECT 1 FROM qb_payment_allocations a
        WHERE a.environment=p.environment AND a.realm_id=p.realm_id AND a.payment_id=p.payment_id AND a.reversed=0)) AS alreadyAllocated
    FROM qb_payment_receipts p JOIN owners v ON v.remote_id=p.customer_id CROSS JOIN scope r
    WHERE p.environment=r.mode AND p.realm_id=r.realm AND p.connection_generation=r.generation AND p.connection_version=?5
      AND p.payment_id=?6 AND p.version=?7 AND v.local_id=?8 AND p.effect='cash' AND p.status='available'
      AND p.currency='GBP' AND p.unapplied_pence>0 AND NOT ${receiptEvidenceHeld('p')} AND NOT ${splitReceiptBusy('p')}
      AND NOT ${receiptApplicationIssue} AND NOT ${receiptReservationIssue('0')} AND NOT ${reservationIntegrityIssue}
      AND NOT ${pendingPaymentEvidence}
  ), linked AS (
    SELECT i.seq AS invoiceId,e.remote_id AS remoteId,upper(i.invoice_number) AS number,o.outstanding_pence AS outstandingPence,
      o.observed_at AS checkedAt,CASE
        WHEN e.connection_generation<>r.generation OR ${HISTORY_FROZEN_CUSTOMER_REF} IS NOT p.customer_id
          OR o.export_id IS NULL OR o.reason<>'' OR o.invoice_issue<>'' OR
          (${invoiceChanged('e.remote_id', 'o.read_started_at', "COALESCE(json_extract(i.data,'$.invoiceDate'),p.txn_date)")}) THEN 'unconfirmed'
        WHEN (o.status='paid' AND o.outstanding_pence=0 OR o.status='voided') THEN 'closed'
        WHEN o.status NOT IN ('unpaid','part-paid') OR o.outstanding_pence<=0 OR o.outstanding_pence IS NULL
          OR o.observed_at<?9 OR o.sync_token='' THEN 'unconfirmed'
        WHEN ${invoiceHeld} THEN 'held' ELSE 'open' END AS state
    FROM eligible p CROSS JOIN scope r JOIN wholesale_invoices i ON i.customer_id=p.owner
    JOIN quickbooks_exports e ON e.invoice_id=i.seq AND e.environment=p.environment AND e.realm_id=p.realm_id
      AND e.state='linked' AND e.remote_id<>''
    LEFT JOIN quickbooks_observations o ON o.export_id=e.id
  ), posted_elsewhere AS (
    SELECT x.remote_id AS remoteId,upper(x.doc_number) AS number
    FROM eligible p JOIN wholesale_invoiced_elsewhere x ON x.customer_id=p.owner AND x.environment=p.environment
      AND x.realm_id=p.realm_id AND (x.remote_customer_id='' OR x.remote_customer_id=p.customer_id)
    WHERE x.remote_id NOT GLOB 'none:*'
  ), candidates AS (
    SELECT * FROM linked
    UNION
    SELECT NULL,x.remoteId,x.number,NULL,NULL,'unconfirmed'
    FROM posted_elsewhere x
    WHERE NOT EXISTS(SELECT 1 FROM linked l WHERE l.remoteId=x.remoteId AND l.number=x.number)
    UNION
    SELECT NULL,d.remote_id,upper(d.doc_number),d.balance,run.published_at,CASE
      WHEN d.issue<>'' OR d.approved_owner<>p.owner OR d.balance IS NULL OR d.balance<0 OR
        (${invoiceChanged('d.remote_id', 'run.created_at', 'd.day')}) THEN 'unconfirmed'
      WHEN d.balance=0 THEN 'closed' ELSE 'history' END
    FROM eligible p CROSS JOIN scope r JOIN qb_history_settings cfg ON cfg.id=1
    JOIN qb_history_runs run ON run.id=cfg.active_run AND run.realm=r.realm AND run.generation=r.generation
      AND run.connection_version=p.connection_version AND run.state='published'
    JOIN qb_history_docs d ON d.run_id=run.id AND d.kind='Invoice' AND d.customer_ref=p.customer_id
    WHERE r.mode='production' AND NOT EXISTS(SELECT 1 FROM linked l WHERE l.remoteId=d.remote_id)
      AND NOT EXISTS(SELECT 1 FROM posted_elsewhere x WHERE x.remoteId=d.remote_id AND x.number=upper(d.doc_number))
  )
  SELECT p.available,p.alreadyAllocated,c.* FROM eligible p LEFT JOIN (
    SELECT * FROM candidates WHERE CASE WHEN ?10='[]' THEN state<>'closed'
      ELSE number IN (SELECT value FROM json_each(?10)) OR remoteId IN (
        SELECT remoteId FROM candidates WHERE number IN (SELECT value FROM json_each(?10))) END
    ORDER BY invoiceId,number,remoteId LIMIT ?11
  ) c ON 1`)
    .bind(...ownerBindings(company, [receipt.customer_id]), company.version, receipt.payment_id, receipt.version,
      receipt.account_id, Date.now() - invoiceCheckAge, JSON.stringify(references), maximumEvidenceRows + 1)
    .all<AllocationEvidence & { available: number; alreadyAllocated: number }>();
  const first = results[0];
  if (!first || first.available !== receipt.available_pence) return null;
  return suggestAllocation(receipt.reference, first.available, results.filter(row => row.state !== null), {
    complete: results.length <= maximumEvidenceRows, alreadyAllocated: Boolean(first.alreadyAllocated), remittance,
  });
}
