import { readSizedHistoryPage } from './historyReadSize';
import { cleanEmail } from '../email/address';
import { ApiError, type Env } from '../http';
import { HISTORY_SCOPE_VALID } from './historyRouting';

type Read = (path: string) => Promise<any>;
export type Directory = { cursor: number; expected: number | null; complete: number; captured_at: number };
const incomplete = () => new ApiError(503, 'quickbooks_directory_changed', 'The QuickBooks customer directory changed or returned an incomplete page.');
const PAGE = 100;
const query = (read: Read, sql: string) => read('/query?minorversion=75&query=' + encodeURIComponent(sql));
const predicate = (directory: Directory) => "FROM Customer WHERE Active IN (true, false) AND MetaData.CreateTime <= '" +
  new Date(directory.captured_at).toISOString() + "'";
const integer = (v: unknown) => typeof v === 'number' || (typeof v === 'string' && /^\d{1,8}$/.test(v)) ? Number(v) : NaN;

async function count(read: Read, filter: string) {
  const response = await query(read, 'SELECT COUNT(*) ' + filter);
  const n = integer(response?.QueryResponse?.totalCount);
  if (response?.Fault || response?.QueryResponse?.Fault || !Number.isSafeInteger(n) || n < 0 || n > 100_000) throw incomplete();
  return n;
}

export async function verifyDirectory(read: Read, directory: Directory) {
  const filter = predicate(directory);
  const [total, changed] = await Promise.all([
    count(read, filter),
    count(read, filter + " AND MetaData.LastUpdatedTime > '" + new Date(directory.captured_at).toISOString() + "'"),
  ]);
  if (total !== directory.expected || changed !== 0) throw incomplete();
}

const field = (value: unknown) => typeof value === 'string' && value.length <= 600 ? value.trim() : '';
export function historyIdentity(customer: any) {
  if (!customer || !field(customer.DisplayName) || typeof customer.Id !== 'string' || !/^\d{1,32}$/.test(customer.Id) ||
      (customer.sparse != null && customer.sparse !== false && customer.sparse !== 'false')) throw incomplete();
  const qualified = field(customer.FullyQualifiedName);
  const hasParent=customer.ParentRef!=null;
  const parentValid=!hasParent||(typeof customer.ParentRef==='object'&&!Array.isArray(customer.ParentRef)&&
    typeof customer.ParentRef.value==='string'&&/^\d{1,32}$/.test(customer.ParentRef.value)&&customer.ParentRef.value!==customer.Id);
  const jobValid=customer.Job===undefined||typeof customer.Job==='boolean';
  const child=hasParent||customer.Job===true||!jobValid||qualified.includes(':');
  const qualifiedBranch=qualified.includes(':')&&qualified.split(':').every((part:string)=>part.trim());
  return { id: customer.Id, display: field(customer.DisplayName), company: field(customer.CompanyName), qualified,
    email: cleanEmail(customer.PrimaryEmailAddr?.Address) || '', child: Number(child),
    eligible: Number(parentValid&&jobValid&&customer.Active === true && (!customer.CurrencyRef || customer.CurrencyRef.value === 'GBP') &&
      (!child || qualifiedBranch)) };
}

export async function readDirectoryPage(env: Env, id: string, directory: Directory, reader: { read: Read; check(): Promise<void> }) {
  const filter = predicate(directory);
  const total = directory.expected ?? await count(reader.read, filter);
  const remaining = total - directory.cursor + 1;
  if (remaining < 0) throw incomplete();
  const {page:reply,limit} = remaining ? await readSizedHistoryPage(Math.min(PAGE, remaining), size =>
    query(reader.read, `SELECT * ${filter} ORDERBY DisplayName STARTPOSITION ${directory.cursor} MAXRESULTS ${size}`)) :
    {page:{QueryResponse:{Customer:[]}},limit:0};
  const page = reply?.QueryResponse;
  const rows = page?.Customer;
  if (reply?.Fault || page?.Fault || !Array.isArray(rows) || rows.length > limit || (limit && !rows.length) ||
      (page.startPosition != null && integer(page.startPosition) !== directory.cursor)) throw incomplete();
  const seen = new Set<string>();
  const identities = rows.map(customer => {
    const identity = historyIdentity(customer);
    if (seen.has(identity.id)) throw incomplete();
    seen.add(identity.id);
    return identity;
  });
  const complete = identities.length === remaining;
  if (complete) await verifyDirectory(reader.read, { ...directory, expected: total });
  await reader.check();
  const token = crypto.randomUUID(), data = JSON.stringify(identities);
  const [updated] = await env.DB.batch([
    env.DB.prepare(`UPDATE qb_history_directory SET cursor=cursor+?3,expected=?4,complete=?5,page_token=?6
      WHERE run_id=?1 AND cursor=?2 AND complete=0 AND EXISTS (
        SELECT 1 FROM qb_history_runs r WHERE r.id=?1 AND r.state='reading' AND ${HISTORY_SCOPE_VALID}
      ) AND NOT EXISTS(SELECT 1 FROM json_each(?7) j JOIN qb_history_identities q ON q.run_id=?1 AND q.remote_id=j.value->>'$.id')`)
      .bind(id,directory.cursor,identities.length,total,Number(complete),token,data),
    env.DB.prepare(`INSERT INTO qb_history_identities(run_id,remote_id,display_name,company_name,qualified_name,email,child,eligible)
      SELECT ?1,j.value->>'$.id',j.value->>'$.display',j.value->>'$.company',j.value->>'$.qualified',
        j.value->>'$.email',j.value->>'$.child',j.value->>'$.eligible' FROM json_each(?2) j
      WHERE EXISTS(SELECT 1 FROM qb_history_directory WHERE run_id=?1 AND page_token=?3)`).bind(id,data,token),
  ]);
  if (!updated.meta.changes) {
    const current = await env.DB.prepare('SELECT cursor,complete FROM qb_history_directory WHERE run_id=?').bind(id).first<Directory>();
    if (!current || (!current.complete && current.cursor === directory.cursor)) throw incomplete();
  }
}
