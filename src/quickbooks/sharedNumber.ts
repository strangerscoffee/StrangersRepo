// One invoice number series shared with QuickBooks (the owner's request, 25 Nov 2026). QuickBooks suggests the number
// after the last one entered on any invoice, sales receipt or credit note (they share one list), so the website's own
// STR series kept being followed by invoices typed in by hand, which then took the website's next number. With
// "Use QuickBooks invoice numbers" on, each invoice the website issues first asks QuickBooks for the highest plain
// number in use and takes the next one, so everyone draws from one series and QuickBooks's suggestion stays right.
// If QuickBooks can't be reached, no number is chosen: automatic invoices wait and are tried again.
import { ApiError, type Env } from '../http';
import { connection, qbError, resourceReader } from './connection';
import type { Environment } from './preview';
import { settings } from './settings';

export const PLAIN_NUMBER = /^\d{1,12}$/;
/** Sales forms that share QuickBooks's custom transaction number list. */
export const SHARED_FORMS = ['Invoice', 'SalesReceipt', 'CreditMemo'] as const;
export type SalesForm = typeof SHARED_FORMS[number];
type Read = Awaited<ReturnType<typeof resourceReader>>['read'];

/** Recent forms suggest a starting point. Exact lookups catch older or renumbered documents. */
const RECENT = 100;
const CANDIDATE_WINDOW = 24;
const NUMBER_WINDOWS = 10;
// Three recent reads plus up to 39 candidate reads leave room within the 45-call resource budget.
const CANDIDATE_READ_GROUPS = 13;
const FORM_LIMIT = 100;

export class NumberUnavailable extends ApiError {
  constructor(message: string) { super(503, 'invoice_number_unavailable', message); }
}

export interface NumberingCompany {
  environment: Environment;
  realm: string;
  generation: string;
}

/** The highest number issued here, including the numeric part of prefixed references. */
export const HIGHEST_LOCAL_INVOICE_NUMBER_SQL = `COALESCE((SELECT MAX(CAST(digits AS INTEGER))
  FROM (SELECT substr(invoice_number,length(rtrim(invoice_number,'0123456789'))+1) AS digits
    FROM wholesale_invoices) WHERE digits<>''),0)`;

/** The highest number issued here, plain or by the digits after its prefix. */
async function highestLocal(env: Env) {
  // Prefixed numbers count by their digits (STR010248 as 10248), so the shared series never repeats a number
  // the website has already used under its prefix, and no "10248" sits beside an older "STR010248".
  const row = await env.DB.prepare(`SELECT ${HIGHEST_LOCAL_INVOICE_NUMBER_SQL} AS n`).first<{ n: number }>();
  return row?.n || 0;
}

async function salesFormQuery(read: Read, form: SalesForm, query: string, requireComplete = false): Promise<any[]> {
  const data = await read('/query?minorversion=75&query=' + encodeURIComponent(`SELECT * FROM ${form} ${query}`));
  const response = data?.QueryResponse;
  if (!response || typeof response !== 'object' || Array.isArray(response)) throw qbError();
  const rows = response[form];
  if (rows !== undefined && (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row)))) throw qbError();
  const forms = rows ?? [];
  const counts = [response.maxResults, response.totalCount].filter(count => count !== undefined);
  if (counts.some(count => !Number.isSafeInteger(count) || count < 0)) throw qbError();
  if (response.startPosition !== undefined && response.startPosition !== 1) throw qbError();
  if (!forms.length && Object.keys(response).some(key => ![form, 'startPosition', 'maxResults', 'totalCount'].includes(key))) throw qbError();
  if ((!forms.length || requireComplete) && counts.some(count => count > forms.length)) throw qbError();
  return forms;
}

export async function salesFormsWithNumber(read: Read, form: SalesForm, number: string, limit: number) {
  const quoted = number.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const rows = await salesFormQuery(read, form, `WHERE DocNumber = '${quoted}' MAXRESULTS ${limit}`, limit > 1);
  if (rows.some(row => row.DocNumber !== number)) throw qbError();
  return rows;
}

async function findAvailableNumber(read: Read, highest: number) {
  let groups = 0;
  const readAllForms = (get: (form: SalesForm) => Promise<any[]>) => {
    if (groups === CANDIDATE_READ_GROUPS) throw new NumberUnavailable('QuickBooks records changed while checking the shared number. The next number will be checked again.');
    groups++;
    return Promise.all(SHARED_FORMS.map(get));
  };
  for (let window = 0; window < NUMBER_WINDOWS; window++) {
    const start = highest + window * CANDIDATE_WINDOW + 1;
    const candidates = Array.from({ length: CANDIDATE_WINDOW }, (_, index) => String(start + index))
      .filter(number => PLAIN_NUMBER.test(number));
    if (!candidates.length) throw new NumberUnavailable('The next shared invoice number is outside the supported range. Review invoice numbering in QuickBooks.');
    const wanted = new Set(candidates);
    const quoted = candidates.map(number => `'${number}'`).join(',');
    const results = await readAllForms(form =>
      salesFormQuery(read, form, `WHERE DocNumber IN (${quoted}) MAXRESULTS ${FORM_LIMIT}`),
    );
    const taken = new Set<string>();
    for (const remote of results.flat()) {
      if (!wanted.has(remote.DocNumber)) throw qbError();
      taken.add(remote.DocNumber);
    }
    for (const candidate of candidates) {
      if (taken.has(candidate)) continue;
      // Advance past a missing list result only when the exact check proves it is occupied.
      const exact = await readAllForms(form => salesFormsWithNumber(read, form, candidate, 1));
      if (exact.every(rows => rows.length === 0)) return candidate;
    }
  }
  throw new NumberUnavailable('QuickBooks already uses many upcoming invoice numbers. Review the shared number series in QuickBooks.');
}

/** One greater than both recent QuickBooks numbers and every local issued number, verified before issuance. */
export async function nextSharedNumber(req: Request, env: Env, expected?: NumberingCompany) {
  const state = await settings(env), mode = state.active_environment, company = await connection(env, mode);
  const companyChanged = () => new NumberUnavailable(expected
    ? 'Switch back to the approved QuickBooks company to number the invoices in this batch.'
    : 'The active QuickBooks company changed while checking the next invoice number. Try again.');
  if (expected && (expected.environment !== mode || expected.realm !== company.realm_id || expected.generation !== company.generation)) throw companyChanged();
  if (company.status !== 'connected') throw new NumberUnavailable("QuickBooks isn't connected, so the next invoice number can't be checked. Connect QuickBooks, or switch off \"Use QuickBooks invoice numbers\".");
  try {
    const [{ read, check }, local] = await Promise.all([resourceReader(req, env, company), highestLocal(env)]);
    let highest = local;
    for (const form of SHARED_FORMS) {
      const rows = await salesFormQuery(read, form, `ORDERBY MetaData.CreateTime DESC MAXRESULTS ${RECENT}`);
      for (const row of rows) if (PLAIN_NUMBER.test(String(row.DocNumber || ''))) highest = Math.max(highest, Number(row.DocNumber));
    }
    if (!highest) throw new NumberUnavailable('QuickBooks has no plain invoice numbers yet to follow on from. Switch off "Use QuickBooks invoice numbers", or enter one invoice in QuickBooks first.');
    const candidate = await findAvailableNumber(read, highest);
    await check();
    const latest = await settings(env);
    if (latest.active_environment !== mode || latest.version !== state.version) throw companyChanged();
    return candidate;
  } catch (error) {
    if (error instanceof NumberUnavailable) throw error;
    throw new NumberUnavailable("QuickBooks couldn't be reached to choose the next invoice number. It will be tried again." + (error instanceof Error && /Intuit ref/.test(error.message) ? ' ' + error.message : ''));
  }
}
