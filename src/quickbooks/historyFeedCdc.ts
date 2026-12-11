import { ApiError } from '../http';
import type { FeedNotice, HistoryFeedEntity } from './historyFeedTypes';

const broken = () => new ApiError(503, 'quickbooks_history_cdc_incomplete', 'The QuickBooks change page could not be verified.');
const integer = (value:unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function object(value:unknown): value is Record<string,unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
const milliseconds = (value:unknown) => typeof value === 'string' ? Date.parse(value) : NaN;
export function readHistoryCdc(data:unknown, entity:HistoryFeedEntity, since:number, started:number) {
  if (!object(data) || Object.hasOwn(data,'Fault') || !Array.isArray(data.CDCResponse) || data.CDCResponse.length !== 1) throw broken();
  const envelope = data.CDCResponse[0], remoteTime = milliseconds(data.time);
  if (!object(envelope) || Object.hasOwn(envelope,'Fault') || !Array.isArray(envelope.QueryResponse) || envelope.QueryResponse.length !== 1 ||
      !Number.isFinite(remoteTime) || remoteTime < since || remoteTime > Date.now() + 120_000) throw broken();
  const query = envelope.QueryResponse[0];
  if (!object(query)) throw broken();
  const through = Math.min(remoteTime, started);
  // Intuit returns QueryResponse:[{}] for an unchanged company. Faults or a response to
  // a different entity request cannot be interpreted as an empty page.
  if (!Object.keys(query).length) return { through, complete:true, notices:[] as FeedNotice[] };
  if (Object.keys(query).some(key => ![entity, 'startPosition', 'maxResults', 'totalCount'].includes(key))) throw broken();
  const records = query[entity];
  if (!Array.isArray(records) || (query.startPosition !== undefined && query.startPosition !== 1)) throw broken();
  for (const field of ['maxResults','totalCount']) {
    if (query[field] !== undefined && !integer(query[field])) throw broken();
  }
  if (records.length >= 1000 || Number(query.maxResults) >= 1000 || Number(query.totalCount) >= 1000 || Number(query.totalCount) > records.length) {
    return { through, complete:false, notices:[] as FeedNotice[] };
  }
  if ((query.maxResults !== undefined && Number(query.maxResults) !== records.length) ||
      (query.totalCount !== undefined && Number(query.totalCount) < records.length)) throw broken();
  const notices:FeedNotice[] = [],seen=new Set<string>();
  for (const record of records) {
    if (!object(record) || typeof record.Id !== 'string' || !/^\d{1,32}$/.test(record.Id) || seen.has(record.Id) || !object(record.MetaData)) throw broken();
    seen.add(record.Id);
    const at = milliseconds(record.MetaData.LastUpdatedTime);
    // Timestamps can be rounded to seconds. A record outside this overlapping request
    // indicates a different or incomplete response, and cannot move our watermark.
    if (!Number.isFinite(at) || at <= 0 || at < since-2000 || at > Math.max(remoteTime,started) + 120_000) throw broken();
    // The same response (including the deliberate checkpoint overlap) arrives at most once
    // per entity revision. SyncToken distinguishes updates within the same timestamp.
    const token = typeof record.SyncToken === 'string' && /^\d{1,32}$/.test(record.SyncToken) ? record.SyncToken : '';
    if (entity === 'Payment' && record.status !== 'Deleted' && record.SyncToken !== undefined && !token) throw broken();
    const initialRevision=token==='0' && milliseconds(record.MetaData.CreateTime)===at;
    const operation = record.status === 'Deleted' ? 'delete' : initialRevision ? 'create' : 'update';
    notices.push({ entity, entityId:record.Id, operation, at, key:`cdc:${entity}:${record.Id}:${at}:${operation}:${token}` });
  }
  return { through, complete:true, notices };
}
