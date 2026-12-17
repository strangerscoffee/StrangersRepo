import { ApiError, invalid, type Env } from '../http';
import { ukDay } from '../insightsMath';
import { connection, resourceReader } from '../quickbooks/connection';
import { digest } from '../quickbooks/crypto';
import { currentHistoryObject } from '../quickbooks/historyCurrentObject';
import { HISTORY_MAX_PENCE, normalizeHistoryDocument, type HistoryDocument } from '../quickbooks/historyProvider';
import { HISTORY_ROUTING_CTE } from '../quickbooks/historyRouting';
import { publishedHistory } from '../quickbooks/historyState';
import { verifiedOwnerQuery } from '../quickbooks/paymentReservations';
import { decimalPence } from '../quickbooks/preview';

export type AdjustmentDetails = {
  lines: { description: string; quantity: number | null; netPence: number }[];
  vat: { basisPoints: number; netPence: number; vatPence: number }[];
  invoices: { number: string; day: string }[];
};
export type AdjustmentDocument = {
  id: string; kind: 'credit' | 'refund'; number: string; day: string;
  netPence: number; grossPence: number; capturedAt: number; details?: AdjustmentDetails;
};

type Routed = {
  position: number; realm: string; generation: string; version: number; customer: string;
  entity: 'CreditMemo' | 'RefundReceipt' | 'Invoice'; remote: string; number: string; day: string;
  netPence: number; grossPence: number; capturedAt: number; lines: string;
};
type Source = Routed & { entity: 'CreditMemo' | 'RefundReceipt' };
const pageSize = 25;
const key = /^([1-9]\d{0,6})-([a-f0-9]{32})$/;

// Number the immutable, reviewed rows before checking live holds. A newly withheld record
// cannot shift a page or point an existing link at another record. Never send provider IDs.
async function reference(run: string, customer: string, position: number, source?: Source) {
  const hash = await digest(JSON.stringify([run, customer, position, source && [
    source.realm, source.generation, source.version, source.customer, source.entity, source.remote,
    source.day, source.number, source.netPence, source.grossPence,
  ]]));
  return position + '-' + hash.slice(0, 32);
}

async function document(run: string, customer: string, source: Source): Promise<AdjustmentDocument> {
  const { number, day, netPence, grossPence, capturedAt } = source;
  return { id: await reference(run, customer, source.position, source),
    kind: source.entity === 'CreditMemo' ? 'credit' : 'refund', number, day, netPence, grossPence, capturedAt };
}

// A matched history record can be based on directory evidence. Financial documents also
// require the current one-to-one external accounting owner, in the same SQLite snapshot.
const ownerScope = "SELECT 'production' AS mode,realm,generation FROM run_scope WHERE current_scope";
async function readRows(env: Env, run: string, customer: string, position: number, single: boolean, linked: string[] = []) {
  const now = Date.now();
  const { results } = await env.DB.prepare(`${HISTORY_ROUTING_CTE}, ${verifiedOwnerQuery('?2', ownerScope)},
    numbered AS (
      SELECT kind,remote_id,ROW_NUMBER() OVER (ORDER BY day DESC,kind DESC,remote_id DESC) AS position
      FROM qb_history_docs WHERE run_id=?1 AND approved_owner=?2 AND kind IN ('CreditMemo','RefundReceipt')
    ), wanted AS (
      SELECT * FROM numbered WHERE position${single ? '=' : '>'}?3
      UNION ALL SELECT 'Invoice',value,0 FROM json_each(?7)
    )
    SELECT w.position,r.realm,r.generation,r.connection_version AS version,r.created_at AS capturedAt,
      d.customer_ref AS customer,d.kind AS entity,d.remote_id AS remote,d.day,d.doc_number AS number,
      d.net AS netPence,d.gross AS grossPence,${single ? 'd.lines' : "''"} AS lines
    FROM run_scope r JOIN qb_history_settings s ON s.active_run=r.id AND s.id=1 AND s.customers=1
    JOIN owners o ON o.local_id=?2 CROSS JOIN wanted w
    JOIN routed d ON d.run_id=r.id AND d.kind=w.kind AND d.remote_id=w.remote_id
    WHERE r.current_scope AND r.state='published' AND r.created_at>0 AND r.published_at BETWEEN r.created_at AND ?5
      AND d.local_id=?2 AND d.approved_owner=?2 AND d.customer_ref=o.remote_id AND d.disposition='matched'
      AND d.day<=?6 AND ((w.position>0 AND d.gross BETWEEN -${HISTORY_MAX_PENCE} AND -1)
        OR (w.position=0 AND d.gross>0 AND trim(d.doc_number)<>''))
      AND EXISTS(SELECT 1 FROM wholesale_preview c WHERE c.kind='customer' AND c.id=?2
        AND COALESCE(c.data->>'$.hidePrices',0)=0 AND COALESCE(c.data->>'$.noInvoice',0)=0
        AND c.data->>'$.deletedAt' IS NULL)
      AND NOT EXISTS(SELECT 1 FROM qb_history_delta_mirror m WHERE m.realm=r.realm AND m.generation=r.generation
        AND m.pending=1 AND ((m.entity=d.kind AND m.remote_id=d.remote_id)
          OR (m.entity='Customer' AND m.remote_id=d.customer_ref)))
      AND NOT EXISTS(SELECT 1 FROM qb_history_feed_events e WHERE e.realm=r.realm AND e.generation=r.generation
        AND e.state IN ('queued','capture') AND ((e.entity=d.kind AND e.entity_id=d.remote_id)
          OR (e.entity='Customer' AND d.customer_ref IN (e.entity_id,e.merged_id))))
    ORDER BY w.position,d.day,d.doc_number${single ? '' : ' LIMIT ' + (pageSize + 1)}`)
    .bind(run,customer,position,null,now,ukDay(now),JSON.stringify(linked)).all<Routed>();
  return {
    rows: results.filter((row): row is Source => row.entity !== 'Invoice'),
    invoices: results.filter(row => row.entity === 'Invoice').map(({ number, day }) => ({ number, day })),
  };
}

export async function adjustmentDocuments(env: Env, customerId: string, cursor?: string | null) {
  const run = await publishedHistory(env, 'customers');
  const position = cursor == null ? 0 : Number(key.exec(cursor)?.[1]);
  if (cursor != null && (!run || !position || cursor !== await reference(run.id, customerId, position))) {
    throw invalid('Reopen the list of credit notes and refunds.');
  }
  if (!run) return { items: [], nextCursor: null };
  const { rows } = await readRows(env, run.id, customerId, position, false);
  const page = rows.slice(0, pageSize);
  return {
    items: await Promise.all(page.map(row => document(run.id, customerId, row))),
    nextCursor: rows.length > pageSize ? await reference(run.id, customerId, page[pageSize-1].position) : null,
  };
}

// The VAT control alone does not tell us the VAT rate. Only include explicit, simple
// QuickBooks tax bands whose taxable bases and amounts reconcile to both signed totals.
function vatBands(taxLines: any, source: Source): AdjustmentDetails['vat'] {
  if (!Array.isArray(taxLines)) return [];
  const vat: AdjustmentDetails['vat'] = [];
  let net = 0, tax = 0;
  for (const line of taxLines) {
    const detail = line?.TaxLineDetail;
    const rate = decimalPence(detail?.TaxPercent), base = decimalPence(detail?.NetAmountTaxable);
    const amount = decimalPence(line?.Amount);
    if (line?.DetailType !== 'TaxLineDetail' || detail?.PercentBased !== true ||
        rate === null || rate > 10000 || base === null || base > HISTORY_MAX_PENCE || amount === null ||
        Math.round(base * rate / 10000) !== amount) return [];
    net += base;
    tax += amount;
    vat.push({ basisPoints: rate, netPence: -base || 0, vatPence: -amount || 0 });
  }
  return net === -source.netPence && tax === source.netPence - source.grossPence ? vat : [];
}

function description(value: unknown) {
  return typeof value === 'string' && value.length <= 500 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)
    ? value.replace(/\s+/g, ' ').trim() : '';
}

function details(raw: any, source: Source, verified: HistoryDocument): AdjustmentDetails | undefined {
  const lines: AdjustmentDetails['lines'] = [];
  for (const entry of raw.Line) {
    if (entry.DetailType !== 'SalesItemLineDetail' && entry.DetailType !== 'DiscountLineDetail') continue;
    const item = entry.SalesItemLineDetail?.ItemRef;
    const label = description(entry.Description) || (entry.DetailType === 'DiscountLineDetail' ? 'Discount' :
      item?.value === 'SHIPPING_ITEM_ID' ? 'Delivery' : description(item?.name));
    if (!label) return;
    const line = verified.lines[lines.length];
    lines.push({ description: label, quantity: Math.abs(line.qty) || null, netPence: line.net });
  }
  return { lines, vat: vatBands(raw.TxnTaxDetail?.TaxLine, source), invoices: [] };
}

function invoiceIds(links: unknown): string[] {
  if (!Array.isArray(links) || links.length > 100) return [];
  return [...new Set<string>(links.filter(link => link?.TxnType === 'Invoice' &&
    typeof link.TxnId === 'string' && /^\d{1,32}$/.test(link.TxnId)).map(link => link.TxnId))];
}

// A dated summary is available from a published capture when live detail is unavailable.
// Positive evidence of a change, deletion, void or different customer suppresses the copy.
async function liveEvidence(req: Request, env: Env, source: Source): Promise<{ details?: AdjustmentDetails; linked?: string[] } | null> {
  const company = await connection(env, 'production');
  if (company.status !== 'connected' || company.realm_id !== source.realm || company.generation !== source.generation ||
      company.version !== source.version) return null;
  if (!company.token_data) return {};
  try {
    const reader = await resourceReader(req, env, company);
    const raw = await currentHistoryObject(reader.read, source.entity, source.remote);
    await reader.check();
    if (!raw) return null;
    const verified = normalizeHistoryDocument(source.entity, raw, false);
    const captured: HistoryDocument['lines'] = JSON.parse(source.lines);
    if (verified.issue || verified.customerRef !== source.customer || verified.day !== source.day ||
        verified.number !== source.number || verified.net !== source.netPence || verified.gross !== source.grossPence ||
        verified.lines.length !== captured.length || verified.lines.some(({ item, qty, net }, i) =>
          item !== captured[i]?.item || qty !== captured[i]?.qty || net !== captured[i]?.net)) return null;
    return { details: details(raw, source, verified), linked: invoiceIds(raw.LinkedTxn) };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    return ['quickbooks_not_configured','quickbooks_unavailable','quickbooks_busy','quickbooks_read_too_large'].includes(error.code)
      ? {} : null;
  }
}

export async function adjustmentDocument(env: Env, customerId: string, id: string, req?: Request): Promise<AdjustmentDocument | null> {
  const position = Number(key.exec(id)?.[1]);
  if (!position) return null;
  const run = await publishedHistory(env, 'customers');
  if (!run) return null;
  const { rows: [source] } = await readRows(env, run.id, customerId, position, true);
  if (!source) return null;
  const result = await document(run.id, customerId, source);
  if (result.id !== id) return null;
  if (!req) return result;
  const evidence = await liveEvidence(req, env, source);
  if (!evidence) return null;
  // A capture, mapping, feed hold or ownership change may have raced the point read.
  const { rows: [current], invoices } = await readRows(env, run.id, customerId, position, true, evidence.linked);
  if (!current || current.lines !== source.lines || await reference(run.id, customerId, position, current) !== id) return null;
  if (evidence.details) result.details = { ...evidence.details, invoices };
  return result;
}
