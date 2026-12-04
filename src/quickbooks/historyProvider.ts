import { readSizedHistoryPage } from './historyReadSize';
// Read-only import of sales documents. Header controls and item evidence are
// retained separately so customer history can reject an uncorroborated sale.
import { decimalPence, isVoided } from './preview';
import { ApiError } from '../http';

export const HISTORY_TYPES = ['Invoice', 'SalesReceipt', 'CreditMemo', 'RefundReceipt'] as const;
export type HistoryKind = typeof HISTORY_TYPES[number];
export interface HistoryDocument {
  id: string;
  day: string;
  customerRef: string;
  number: string;
  net: number | null;
  gross: number | null;
  balance: number | null;
  issue: string;
  voided?: boolean;
  lines: {item: string; qty: number; net: number}[];
}

type Reader = (path: string) => Promise<any>;
const PAGE_SIZE = 20;
const MAX_TIED_DOCUMENTS = 1000;
const DOCUMENT_LIMIT = 100_000;
export const HISTORY_MAX_PENCE = 10_000_000_000;
const LINE_LIMIT = 100;
const id = (value: unknown): value is string => typeof value === 'string' && /^\d{1,32}$/.test(value);
const unavailable = (message: string) => new ApiError(503, 'quickbooks_history_incomplete', message);
const changed = (message: string) => new ApiError(409, 'quickbooks_history_source_changed', message);

function day(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function timestamp(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value) || !day(value.slice(0, 10))) return NaN;
  return Date.parse(value);
}

function period(kind: HistoryKind, from: string, to: string, asOf: string) {
  if (!HISTORY_TYPES.includes(kind) || !day(from) || !day(to) || from > to || !Number.isFinite(timestamp(asOf))) {
    throw new ApiError(400, 'invalid_history_period', 'Choose a valid QuickBooks history period.');
  }
  return `FROM ${kind} WHERE TxnDate >= '${from}' AND TxnDate <= '${to}' AND MetaData.CreateTime <= '${asOf}'`;
}

async function query(read: Reader, sql: string) {
  const reply = await read('/query?minorversion=75&query=' + encodeURIComponent(sql));
  const result = reply?.QueryResponse;
  if (!result || typeof result !== 'object' || Array.isArray(result) || reply.Fault || result.Fault) {
    throw unavailable('QuickBooks did not return a complete history query.');
  }
  return result;
}

// Pagination metadata may be encoded as a JSON integer or decimal digits.
function pageNumber(value: unknown): number {
  const n = typeof value === 'string' && /^\d{1,8}$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : NaN;
}

function completeEnvelope(data: Record<string, unknown>, entity?: HistoryKind) {
  return (data.sparse === undefined || data.sparse === false || data.sparse === 'false') &&
    Object.entries(data).every(([key, value]) => key === entity || ['totalCount','startPosition','maxResults','sparse'].includes(key) ||
      (['time','domain'].includes(key) && typeof value === 'string'));
}

async function count(read: Reader, predicate: string) {
  const data = await query(read, 'SELECT COUNT(*) ' + predicate);
  const total = pageNumber(data.totalCount);
  if (!completeEnvelope(data) || !Number.isFinite(total) || total > DOCUMENT_LIMIT) {
    throw unavailable('QuickBooks could not confirm the number of documents in this period.');
  }
  return total;
}

// Repeat at publication using a fresh reader. A previously read document may
// have changed during pagination, even when the number of documents is stable.
export async function readHistoryCount(read: Reader, kind: HistoryKind, from: string, to: string, asOf: string, verifiedThrough = asOf) {
  const predicate = period(kind, from, to, asOf);
  if (!Number.isFinite(timestamp(verifiedThrough)) || timestamp(verifiedThrough) < timestamp(asOf)) throw changed('The QuickBooks revision checkpoint is invalid.');
  const total = await count(read, predicate);
  const changedCount = await count(read, predicate + ` AND MetaData.LastUpdatedTime > '${verifiedThrough}'`);
  if (changedCount) throw changed('QuickBooks documents changed during the history read. Start a fresh capture.');
  return total;
}

// Independent count and query for the fixed creation cohort. CDC alone can omit a
// record or report a tombstone without its old transaction date.
export async function readHistoryEdits(read: Reader, kind: HistoryKind, from: string, to: string, asOf: string, since: number, limit: number) {
  const predicate = period(kind, from, to, asOf) + ` AND MetaData.LastUpdatedTime >= '${new Date(since).toISOString()}'`;
  const size = await count(read, predicate);
  if (size > limit) throw changed('Too many changed documents for a bounded repair.');
  if (!size) return [];
  const data = await query(read, `SELECT * ${predicate} STARTPOSITION 1 MAXRESULTS ${size}`);
  const rows = data[kind];
  if (!completeEnvelope(data, kind) || !Array.isArray(rows) || rows.length !== size ||
      (data.totalCount !== undefined && pageNumber(data.totalCount) !== size) ||
      (data.startPosition !== undefined && pageNumber(data.startPosition) !== 1) ||
      (data.maxResults !== undefined && pageNumber(data.maxResults) !== size)) throw changed('The edits list did not agree with the separate count.');
  return rows;
}

// QBO supports COUNT(*) and Id IN (...), but does not support projecting just
// Id. A count equal to the size of a disjoint set proves every staged ID in it
// still exists in the period, including when a deletion is absent from CDC.
export async function verifyHistoryMemberIds(read: Reader, kind: HistoryKind, from: string, to: string, asOf: string,
    verifiedAt: string, ids: string[], requestBudget: number) {
  const filter = period(kind, from, to, asOf) + ` AND MetaData.LastUpdatedTime <= '${verifiedAt}' AND Id IN (`;
  // HTTPS serialisation escapes apostrophes, including the SQL string quotes.
  // 1,700 path/query bytes leave room under 1,800 for Intuit's host, /v3/company/
  // and a full 32-digit realm ID.
  const encodedQuery=encodeURIComponent('SELECT COUNT(*) '+filter+')').replaceAll("'",'%27');
  const baseBytes='/query?minorversion=75&query='.length+encodedQuery.length;
  let calls=0, start=0;
  while (start<ids.length) {
    if (++calls>requestBudget) throw changed('This cohort needs a full capture to verify its membership within the provider budget.');
    let end=start, bytes=baseBytes;
    while (end<ids.length && end-start<200) {
      const value=ids[end];
      if (!id(value)) throw changed('A staged document identity was invalid.');
      const next=bytes+value.length+6+(end>start ? 3 : 0); // two %27s and a %2C separator
      if (next>1700) break;
      bytes=next;
      end++;
    }
    if (end===start) throw changed('A membership check exceeded the provider URL limit.');
    const values=ids.slice(start,end).map(value=>"'"+value+"'").join(',');
    if (await count(read,filter+values+')')!==end-start) throw changed('The QuickBooks sales in this period no longer have the same identities.');
    start=end;
  }
  return calls;
}

export function historyRevision(row: any) {
  if (!row || !id(row.Id) || !day(row.TxnDate) || (row.sparse !== undefined && row.sparse !== false && row.sparse !== 'false')) {
    throw changed('The changed document could not be verified.');
  }
  const created = timestamp(row.MetaData?.CreateTime), updated = timestamp(row.MetaData?.LastUpdatedTime);
  if (!Number.isFinite(created) || !Number.isFinite(updated) || created > updated ||
      (row.SyncToken !== undefined && (typeof row.SyncToken !== 'string' || !/^\d{1,32}$/.test(row.SyncToken)))) {
    throw changed('The revision of a changed document could not be verified.');
  }
  return {created, updated, token:row.SyncToken ?? ''};
}

function pence(value: unknown) {
  const amount = decimalPence(value);
  return amount !== null && amount <= HISTORY_MAX_PENCE ? amount : null;
}

function quantity(value: unknown): number | null {
  if ((typeof value !== 'number' && typeof value !== 'string') || !/^(?:0|[1-9]\d{0,8})(?:\.\d{1,6})?$/.test(String(value))) return null;
  const actual = Number(value);
  return actual > 0 ? actual : null;
}

function homeRate(doc:any) {
  return !Object.hasOwn(doc,'ExchangeRate') || doc.ExchangeRate === 1 ||
    (typeof doc.ExchangeRate === 'string' && /^1(?:\.0{1,16})?$/.test(doc.ExchangeRate));
}

function needsCompanyCurrency(kind:HistoryKind, doc:any) {
  return kind === 'Invoice' && doc != null && !Object.hasOwn(doc,'CurrencyRef') && homeRate(doc);
}

export function normalizeHistoryDocument(kind: HistoryKind, doc: any, singleCurrencyGBP: boolean): HistoryDocument {
  const text = doc.DocNumber;
  const document: HistoryDocument = {id: doc.Id, day: doc.TxnDate, customerRef: id(doc.CustomerRef?.value) ? doc.CustomerRef.value : '',
    number: typeof text === 'string' && text.length <= 100 && !/[\u0000-\u001f\u007f]/.test(text) ? text : '',
    net: null, gross: null, balance: null, issue: '', lines: []};
  const review = (issue: string) => ({...document, issue});
  if ([doc.status, doc.TxnStatus].some(status => typeof status === 'string' && status.trim().toLowerCase() === 'deleted')) {
    return review('Deleted in QuickBooks');
  }
  if ([doc.status, doc.TxnStatus, doc.invoiceStatus].some(status => typeof status === 'string' && /^(?:draft|pending|cancelled|canceled)$/i.test(status.trim()))) {
    return review('Document is not confirmed as posted in QuickBooks');
  }
  if (kind === 'Invoice' && typeof doc.PrivateNote === 'string' &&
      /^sc-qbo-invoice-v1\r?\nStrangers request: sc-inv-[a-f0-9]{40}(?:\r?\n|$)/.test(doc.PrivateNote)) {
    return review('Strangers invoice reference needs review');
  }
  const explicitGBP = doc.CurrencyRef?.value === 'GBP' && homeRate(doc);
  if (!explicitGBP && !(singleCurrencyGBP && needsCompanyCurrency(kind,doc))) return review('Currency is not confirmed as GBP');
  const gross = pence(doc.TotalAmt);
  const reportedBalance = kind === 'Invoice' && doc.Balance != null;
  const balance = reportedBalance ? pence(doc.Balance) : null;
  if (gross === null || (reportedBalance && (balance === null || balance > gross))) return review('Check the QuickBooks total or invoice balance');
  const basis = doc.GlobalTaxCalculation;
  if (basis != null && !['TaxInclusive','TaxExcluded','NotApplicable'].includes(basis)) return review('Unrecognised QuickBooks tax treatment');
  const taxDetail = doc.TxnTaxDetail;
  if (taxDetail != null && (typeof taxDetail !== 'object' || Array.isArray(taxDetail))) return review('Check the QuickBooks VAT breakdown');
  const tax = taxDetail?.TotalTax === undefined && basis === 'NotApplicable' ? 0 : pence(taxDetail?.TotalTax);
  if (isVoided(doc)) {
    if (gross !== 0 || (taxDetail?.TotalTax != null && tax !== 0) || (reportedBalance && balance !== 0)) return review('Voided QuickBooks document has conflicting totals');
    return {...document, voided: true, issue: 'Voided in QuickBooks', net: 0, gross: 0, balance};
  }
  if (!document.customerRef) return review('QuickBooks customer reference is missing');
  if (tax === null || tax > gross || (basis === 'NotApplicable' && tax !== 0)) return review('VAT control is missing or inconsistent');
  if (taxDetail?.TaxLine != null) {
    const taxLines = taxDetail.TaxLine;
    if (!Array.isArray(taxLines) || taxLines.length > LINE_LIMIT) return review('Check the QuickBooks VAT breakdown');
    let taxSum = 0;
    for (const entry of taxLines) {
      const amount = pence(entry?.Amount);
      if (amount === null) return review('Check the QuickBooks VAT breakdown');
      taxSum += amount;
    }
    if (taxSum !== tax) return review('The VAT breakdown differs from the QuickBooks VAT control');
  }
  if (!Array.isArray(doc.Line) || !doc.Line.length || doc.Line.length > LINE_LIMIT) return review('Order lines are missing or exceed the history limit');

  const sign = kind === 'CreditMemo' || kind === 'RefundReceipt' ? -1 : 1;
  const lines: HistoryDocument['lines'] = [];
  let saleTotal = 0, saleLines = 0, discounts = 0, inclusiveTax = 0, completeInclusive = true;
  for (const line of doc.Line) {
    const amount = pence(line?.Amount);
    switch (line?.DetailType) {
      case 'SalesItemLineDetail': {
        const detail = line.SalesItemLineDetail;
        // Intuit uses a reserved item, usually without Qty, for its shipping charge.
        const shipping = detail?.ItemRef?.value === 'SHIPPING_ITEM_ID';
        if (amount === null || (!shipping && !id(detail?.ItemRef?.value))) return review('Sales item or line amount is unconfirmed');
        // An item amount can be recorded without Qty. Preserve its financial
        // value without turning an absent unit count into product evidence.
        const qty = Object.hasOwn(detail,'Qty') ? quantity(detail.Qty) : 0;
        if (qty === null) return review('Sales item quantity is unconfirmed');
        const product = !shipping && qty > 0;
        if (detail.TaxInclusiveAmt != null) {
          const inclusive = pence(detail.TaxInclusiveAmt);
          if (inclusive === null || inclusive < amount) return review('Check the VAT-inclusive line amount');
          inclusiveTax += inclusive - amount;
        } else completeInclusive = false;
        saleTotal += amount;
        saleLines++;
        lines.push({item: product ? detail.ItemRef.value : '', qty: product ? sign * qty : 0, net: sign * amount || 0});
        break;
      }
      case 'DiscountLineDetail':
        // Amount is the recorded discount in currency, including for percentage discounts.
        // It is a reduction in sales value and buys no units of any coffee.
        if (amount === null || !line.DiscountLineDetail || typeof line.DiscountLineDetail !== 'object') return review('Discount amount is unconfirmed');
        discounts += amount;
        lines.push({item: '', qty: 0, net: -sign * amount || 0});
        break;
      case 'SubTotalLineDetail':
        if (amount === null) return review('Subtotal line is incomplete');
        break; // A printed subtotal repeats earlier lines; it is never a sale.
      case 'DescriptionOnly':
        if (line.Amount != null && amount !== 0) return review('Description-only line carries a financial amount');
        break;
      default:
        // Group quantities can be per bundle or per component. The document
        // stays in review until those line types have a verified adapter.
        return review('Unrecognised or grouped QuickBooks line needs review');
    }
  }
  const net = gross - tax;
  if (!saleLines || saleTotal > HISTORY_MAX_PENCE || discounts > saleTotal || saleTotal - discounts !== net) {
    return review('Sales and discount lines do not reconcile to the header less VAT');
  }
  if (inclusiveTax > tax || (completeInclusive && inclusiveTax !== tax)) return review('VAT-inclusive lines do not reconcile to the VAT control');
  return {...document, net: sign * net || 0, gross: sign * gross || 0, balance, lines};
}

// Point reads and full captures use the same currency evidence and normalization.
export async function historyHomeCurrency(read: Reader, kind: HistoryKind, rows: any[]) {
  if (!rows.some(row => needsCompanyCurrency(kind, row))) return false;
  const reply = await read('/preferences?minorversion=75');
  const prefs = reply?.Preferences?.CurrencyPrefs;
  return !reply?.Fault && prefs?.MultiCurrencyEnabled === false && prefs?.HomeCurrency?.value === 'GBP';
}

export async function readHistoryPage(read: Reader, kind: HistoryKind, from: string, to: string, offset: number, asOf: string, pageSize = PAGE_SIZE, unattended = false) {
  const filter = period(kind, from, to, asOf);
  if (!Number.isSafeInteger(offset) || offset < 1 || offset > DOCUMENT_LIMIT + 1) throw new ApiError(400, 'invalid_history_offset', 'Invalid QuickBooks history position.');
  const totalCount = await count(read, filter);
  if (offset > Math.max(1, totalCount)) throw changed('The QuickBooks history count changed during pagination.');
  const remaining = totalCount - offset + 1;
  const cutoff = timestamp(asOf);
  let singleCurrencyGBP: boolean | undefined;
  let needsRepair = false;
  // Id is filterable but not a documented sort key on all four forms.
  // Keep a group of identical sort keys together when advancing STARTPOSITION.
  type Entry = {doc:HistoryDocument; created:number};
  const collected:Entry[] = [], seen = new Set<string>();
  let previousCreated = -Infinity, previousDay = '', maxRequest = pageSize * 2;
  async function readWindow(size: number, initial=false) {
    let wanted = Math.min(size, remaining);
    do {
      const start = offset + collected.length, requested = Math.max(1, Math.min(maxRequest, wanted - collected.length));
      const {page:data,limit} = await readSizedHistoryPage(requested, limit => query(read,
        `SELECT * ${filter} ORDERBY MetaData.CreateTime ASC, TxnDate ASC, DocNumber ASC STARTPOSITION ${start} MAXRESULTS ${limit}`));
      if(limit < requested) {
        maxRequest=limit;
        if(initial) {
          pageSize=Math.min(pageSize,collected.length+limit);
          wanted=Math.min(wanted,pageSize+1);
        }
      }
      const records = data[kind] === undefined && remaining === 0 ? [] : data[kind];
      const failed = (why: string) => unavailable(`QuickBooks history stopped at ${kind} record ${start}. ${why} Your saved preview is unchanged.`);
      if (!completeEnvelope(data, kind) || !Array.isArray(records)) throw failed('The reply did not contain a complete record list.');
      if (records.length > limit || records.length > wanted - collected.length || (!records.length && wanted > collected.length)) {
        throw failed('The number of records returned does not agree with the separate count for this period.');
      }
      if (data.startPosition !== undefined && pageNumber(data.startPosition) !== start &&
          !(remaining === 0 && pageNumber(data.startPosition) === 0)) throw failed('The reply began at a different position.');
      // Some envelopes echo the requested maximum, others report the number
      // returned. Neither can prove the period complete; COUNT(*) does that.
      if (data.maxResults !== undefined) {
        const maximum = pageNumber(data.maxResults);
        if (!(maximum >= records.length && maximum <= limit)) throw failed('The reported page size does not match this request.');
      }
      if (data.totalCount !== undefined) {
        const reported = pageNumber(data.totalCount);
        if (reported !== totalCount && reported !== records.length) throw failed('The reported total disagrees with both the page and the period.');
      }
      if (singleCurrencyGBP === undefined && records.some((row:any) => needsCompanyCurrency(kind,row))) {
        singleCurrencyGBP = await historyHomeCurrency(read, kind, records);
      }
      for(const row of records) {
        if (!row || (row.sparse !== undefined && row.sparse !== false && row.sparse !== 'false') || !id(row.Id) || seen.has(row.Id) || !day(row.TxnDate) || row.TxnDate < from || row.TxnDate > to) {
          throw unavailable('QuickBooks returned a partial, invalid, repeated or out-of-period document.');
        }
        const created = timestamp(row.MetaData?.CreateTime), updated = timestamp(row.MetaData?.LastUpdatedTime);
        if (!Number.isFinite(created) || !Number.isFinite(updated) || created > updated || created > cutoff)
          throw unavailable('QuickBooks document timestamps are missing or inconsistent with the capture.');
        if (updated > cutoff) {
          if (!unattended) throw changed('A QuickBooks document changed since the capture. Start a fresh capture.');
          needsRepair = true;
        }
        if (previousCreated > created || (previousCreated === created && previousDay > row.TxnDate)) {
          throw unavailable('QuickBooks returned documents out of their requested order.');
        }
        seen.add(row.Id);
        previousCreated = created;
        previousDay = row.TxnDate;
        const doc = normalizeHistoryDocument(kind,row,singleCurrencyGBP === true);
        collected.push({doc,created});
      }
    } while(collected.length < wanted);
    return collected;
  }
  const collator = new Intl.Collator('en-GB', {sensitivity:'base',numeric:true});
  function sameGroup(a:Entry,b:Entry) {
    return a.created === b.created && a.doc.day === b.doc.day && collator.compare(a.doc.number,b.doc.number) === 0;
  }
  function boundary(rows:Entry[], target:number) {
    let end = Math.min(target, rows.length);
    while (end && end < rows.length && sameGroup(rows[end-1],rows[end])) end--;
    return end;
  }
  let rows = await readWindow(pageSize + 1,true), end = boundary(rows,pageSize);
  if (!end && remaining) {
    // A bulk import can give hundreds of forms the same creation time, date and
    // reference. Extend the verified prefix until the first distinct key or EOF.
    // One lookahead distinguishes a complete 1,000-row tie from a larger group.
    const ceiling = Math.min(remaining, MAX_TIED_DOCUMENTS + 1);
    while (!end && rows.length < ceiling) {
      rows = await readWindow(Math.min(ceiling, rows.length * 2));
      const different = rows.findIndex(entry => !sameGroup(rows[0],entry));
      if (different > 0) end = different;
    }
    if (!end && rows.length === remaining && remaining <= MAX_TIED_DOCUMENTS) end = remaining;
    if (!end) throw unavailable('QuickBooks could not give these documents a stable page boundary within 1,000 tied records.');
  }
  // QBO can choose any order inside a tie. Emit each complete tied group in
  // immutable ID order, without imposing the browser's collation on QBO.
  const documents:HistoryDocument[] = [];
  for (let start=0; start<end;) {
    let stop=start+1;
    while(stop<end && sameGroup(rows[start],rows[stop]))stop++;
    documents.push(...rows.slice(start,stop).map((entry:Entry)=>entry.doc)
      .sort((a:HistoryDocument,b:HistoryDocument)=>a.id.localeCompare(b.id,'en')));
    start=stop;
  }
  return {documents, done:documents.length===remaining, nextOffset:offset+documents.length, totalCount, ...(needsRepair ? {needsRepair:true} : {})};
}
