import { ApiError } from '../http';
import { ProviderError } from './connection';
import type { HistoryFeedEntity } from './historyFeedTypes';

export async function currentHistoryObject(read:(path:string)=>Promise<any>,entity:HistoryFeedEntity,id:string) {
  try{
    const reply=await read('/'+entity.toLowerCase()+'/'+id+'?minorversion=75');
    const row=reply?.[entity];
    if(reply?.Fault||!row||typeof row!=='object'||Array.isArray(row)||row.Id!==id||!(!('sparse' in row)||row.sparse===false||row.sparse==='false'))throw new ApiError(503,'quickbooks_history_incomplete','QuickBooks did not confirm the requested historical record.');
    return row;
  }catch(error){
    // Intuit fault 610 is the confirmed object-not-found response. Plain 404s, permissions
    // errors, missing bodies and oversized payloads do not prove a financial document was deleted.
    if(error instanceof ProviderError&&[400,404].includes(error.providerStatus)&&error.faultCode==='610')return null;
    throw error;
  }
}
