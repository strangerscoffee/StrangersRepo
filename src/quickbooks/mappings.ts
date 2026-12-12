import {ApiError,type Env,invalid} from '../http';
import {get,object,text,version} from '../wholesaleStore';
import type {InvoiceDocument} from '../wholesaleInvoices';
import type {Environment,QuickBooksMappings,InvoiceCandidate} from './preview';
import {connection,current,id,ProviderError,qbError,readResource,resourceReader,type Connection} from './connection';
import { historyIdentity } from './historyDirectory';
import { HISTORY_FROZEN_CUSTOMER_REF, historyNameKey } from './historyRouting';
import { internalShopReceipt } from './internalShopPayments';
import { receiptCustomerEvidenceConflict, receiptNameCandidate, receiptNameMatches, receiptNeedsVerifiedCreditOwner, receiptTradingCandidate } from './paymentReceiptMatches';
import { verifiedOwnerQuery } from './paymentReservations';
import { pendingPaymentEvidence } from './paymentReceipts';
export interface MappingData {customerLinks:Record<string,string>;coffeeItemId:string;deliveryItemId:string;taxMappings:{rateId:string;basisPoints:number;taxCodeId:string}[];termLinks:Record<string,string>}
export const changed=()=>new ApiError(409,'quickbooks_changed','The QuickBooks settings changed. Reopen them before saving.');
const empty=():MappingData=>({customerLinks:{},coffeeItemId:'',deliveryItemId:'',taxMappings:[],termLinks:{}});
export async function mapping(env:Env,mode:Environment,realm:string){
  const row=await env.DB.prepare('SELECT data,version FROM quickbooks_environment_mappings WHERE environment=? AND realm_id=?').bind(mode,realm).first<{data:string;version:number}>();
  return{data:row?{...empty(),...JSON.parse(row.data)} as MappingData:empty(),version:row?.version||0};
}
const entityNames={customer:'Customer',item:'Item',taxcode:'TaxCode',term:'Term'} as const;
export type Kind=keyof typeof entityNames;
type Read=(path:string)=>Promise<any>;
async function entity(read:Read,kind:Kind,ref:string){
  let data:any;try{data=await read('/'+kind+'/'+id(ref)+'?minorversion=75');}catch(error){if(error instanceof ProviderError&&error.providerStatus===404)throw invalid('Choose an active QuickBooks '+kind+'.');throw error;}
  const row=data[entityNames[kind]];if(!row||row.Id!==ref||row.Active!==true)throw invalid('Choose an active QuickBooks '+kind+'.');return row;
}
async function salesItem(read:Read,ref:string){
  const item=await entity(read,'item',ref);if(!['Service','NonInventory'].includes(item.Type)||!item.IncomeAccountRef?.value)throw invalid('Choose a service or non-inventory sales item with an income account.');
  const refId=id(item.IncomeAccountRef.value),account=(await read('/account/'+refId+'?minorversion=75')).Account;
  if(account?.Id!==refId||account.Active!==true||!['Income','OtherIncome'].includes(account.AccountType))throw invalid('The sales item needs an active income account.');return item;
}
async function salesTax(read:Read,ref:string,basisPoints:number){
  const code=await entity(read,'taxcode',ref),details=code.SalesTaxRateList?.TaxRateDetail,rows=details?(Array.isArray(details)?details:[details]):[];
  if(!rows.length&&code.Taxable===false&&basisPoints===0)return{taxable:false,taxRateRef:null};
  if(rows.length!==1||!rows[0].TaxRateRef?.value)throw invalid('Choose a simple sales VAT code. Compound VAT is not supported.');
  const rateRef=id(rows[0].TaxRateRef.value),rate=(await read('/taxrate/'+rateRef+'?minorversion=75')).TaxRate,value=Number(rate?.RateValue);
  if(rate?.Id!==rateRef||rate.Active!==true||!Number.isFinite(value)||Math.abs(value*100-Math.round(value*100))>0.00000001||value<0||value>100||Math.round(value*100)!==basisPoints)throw invalid('The QuickBooks VAT percentage does not match the saved invoice rate.');
  return{taxable:code.Taxable!==false,taxRateRef:rateRef};
}
async function term(read:Read,ref:string,localId:string){
  const value=await entity(read,'term',ref),days=/^net-(7|14|30|60)$/.exec(localId)?.[1];
  if(days&&(Number(value.DueDays)!==Number(days)||value.Type&&value.Type!=='STANDARD'))throw invalid('Choose payment terms with the same number of days as the saved invoice.');return value;
}
export async function browse(req:Request,env:Env,mode:Environment,url:URL){
  const kind=url.searchParams.get('kind') as Kind;if(!Object.hasOwn(entityNames,kind))throw invalid('Choose customers, sales items, VAT codes or payment terms.');
  const raw=url.searchParams.get('cursor')||'1',position=Number(raw);if(!/^\d+$/.test(raw)||!Number.isSafeInteger(position)||position<1||position>500000)throw invalid('Choose a valid reference page.');
  const name=entityNames[kind],data=await readResource(req,env,'/query?minorversion=75&query='+encodeURIComponent(`SELECT * FROM ${name} WHERE Active = true STARTPOSITION ${position} MAXRESULTS 100`),mode),rows=data.QueryResponse?.[name]||[];
  if(!Array.isArray(rows)||rows.length>100)throw qbError();
  return{items:rows.map(row=>({id:id(row.Id),name:typeof(row.DisplayName||row.Name)==='string'?(row.DisplayName||row.Name).slice(0,180):'Unnamed',active:row.Active===true,type:kind==='item'?String(row.Type||'').slice(0,40):'',currency:kind==='customer'?row.CurrencyRef?.value||null:null,...(kind==='term'?{days:Number.isInteger(row.DueDays)?row.DueDays:null}:{})})),nextCursor:rows.length===100?String(position+100):null};
}
export async function verifiedMapping(req:Request,env:Env,mode:Environment,invoice:InvoiceDocument,row?:Connection){
  row=row||await connection(env,mode);if(row.status!=='connected')throw changed();
  const resources=await resourceReader(req,env,row),saved=await mapping(env,mode,row.realm_id),data=saved.data,scope={environment:mode,realmId:row.realm_id},ref=(value:string)=>({...scope,id:value,active:true});
  const result:QuickBooksMappings={...scope,installationId:(await env.DB.prepare('SELECT namespace FROM quickbooks_installation WHERE id=1').first<{namespace:string}>())!.namespace,company:{country:row.country,currency:row.currency,vatNumber:row.vat_number,reviewed:true},items:{},taxCodes:{}};
  const customerRef=data.customerLinks[invoice.customerId];if(customerRef){const customer=await entity(resources.read,'customer',customerRef);if(customer.CurrencyRef?.value&&customer.CurrencyRef.value!=='GBP')throw invalid('Choose a customer using GBP.');result.customer={...ref(customerRef),localCustomerId:invoice.customerId};}
  if(data.coffeeItemId){await salesItem(resources.read,data.coffeeItemId);result.items.coffee=ref(data.coffeeItemId);}
  const keys=[...new Set(invoice.lines.filter(line=>line.kind==='coffee'&&line.productId&&line.pack).map(line=>line.productId+':'+line.pack))];
  if(keys.length){const links=await productLinks(env,mode,row.realm_id,keys);for(const [key,itemId] of links){await salesItem(resources.read,itemId);(result.productItems||={})[key]=ref(itemId);}}
  if(data.deliveryItemId){await salesItem(resources.read,data.deliveryItemId);result.items.delivery=ref(data.deliveryItemId);}
  for(const rate of new Map(invoice.lines.map(rate=>[rate.rateId+':'+rate.vatBasisPoints,rate])).values()){
    const found=data.taxMappings.find(item=>item.rateId===rate.rateId&&item.basisPoints===rate.vatBasisPoints);
    if(found){const details=await salesTax(resources.read,found.taxCodeId,found.basisPoints);result.taxCodes[rate.rateId]={...ref(found.taxCodeId),basisPoints:found.basisPoints,sales:true,reviewed:true,...details};}
  }
  const termId=data.termLinks[invoice.paymentTerms.id];if(termId){await term(resources.read,termId,invoice.paymentTerms.id);result.termRef=ref(termId);}
  const preferences=(await resources.read('/preferences?minorversion=75')).Preferences;result.company.customNumbers=preferences?.SalesFormsPrefs?.CustomTxnNumbers===true;result.company.serviceDates=preferences?.SalesFormsPrefs?.AllowServiceDate===true;
  await resources.check();return{mappings:result,mappingVersion:saved.version,connection:row,resources};
}
export async function saveMapping(req:Request,env:Env,mode:Environment,body:Record<string,any>){
  const row=await connection(env,mode),expected=version(body.ifVersion),old=await mapping(env,mode,row.realm_id);
  if(row.status!=='connected'||row.version!==version(body.connectionVersion)||old.version!==expected)throw changed();
  if(body.reviewed!==true)throw invalid('Review the customer, items, VAT and payment terms before saving.');
  const {read,check}=await resourceReader(req,env,row),data:MappingData={...old.data,customerLinks:{...old.data.customerLinks},termLinks:{...old.data.termLinks},coffeeItemId:id(body.coffeeItemId),deliveryItemId:body.deliveryItemId?id(body.deliveryItemId):'',taxMappings:[]};
  let changedCustomer: { localId: string; remoteId: string } | null = null;
  if(body.customer){
    const customer=object(body.customer),localId=text(customer.localId,'business',80,true);
    if(!/^[a-f0-9-]{36}$/.test(localId)||!await get(env,'customer',localId))throw invalid('Choose a saved wholesale business.');
    const remote=await entity(read,'customer',id(customer.quickbooksId));
    if(remote.CurrencyRef?.value&&remote.CurrencyRef.value!=='GBP')throw invalid('Choose a customer using GBP.');
    if (mode==='production' && data.customerLinks[localId]!==remote.Id) changedCustomer={localId,remoteId:remote.Id};
    data.customerLinks[localId]=remote.Id;
  }
  await salesItem(read,data.coffeeItemId);if(data.deliveryItemId)await salesItem(read,data.deliveryItemId);
  if(!Array.isArray(body.taxMappings)||body.taxMappings.length>100)throw invalid('Choose at most 100 VAT mappings.');
  const seen=new Set<string>();for(const entry of body.taxMappings){const value=object(entry),rateId=text(value.rateId,'VAT rate',40,true),basisPoints=value.basisPoints,code=id(value.taxCodeId),key=rateId+':'+basisPoints;if(!Number.isSafeInteger(basisPoints)||basisPoints<0||basisPoints>10000||seen.has(key))throw invalid('Choose unique, valid VAT mappings.');seen.add(key);await salesTax(read,code,basisPoints);data.taxMappings.push({rateId,basisPoints,taxCodeId:code});}
  if(body.term){const value=object(body.term),localId=text(value.localId,'payment terms',40,true);if(!/^[a-z][a-z0-9-]*$/.test(localId))throw invalid('Choose saved payment terms.');if(value.quickbooksId){const remote=await term(read,id(value.quickbooksId),localId);data.termLinks[localId]=remote.Id;}else delete data.termLinks[localId];}
  await check();const exists="EXISTS(SELECT 1 FROM quickbooks_connections WHERE environment=? AND generation=? AND version=? AND status='connected')";
  const save=expected===0?env.DB.prepare(`INSERT INTO quickbooks_environment_mappings(environment,realm_id,data,version,updated_at) SELECT ?,?,?,1,? WHERE ${exists} ON CONFLICT(environment,realm_id) DO NOTHING RETURNING version`).bind(mode,row.realm_id,JSON.stringify(data),Date.now(),mode,row.generation,row.version):env.DB.prepare(`UPDATE quickbooks_environment_mappings SET data=?,version=version+1,updated_at=? WHERE environment=? AND realm_id=? AND version=? AND ${exists} RETURNING version`).bind(JSON.stringify(data),Date.now(),mode,row.realm_id,expected,mode,row.generation,row.version);
  // A deliberate outbound reassignment invalidates contrary confirmations. A normal
  // save with the prefilled customer, and automatic links, cannot confer history authority.
  const saved=changedCustomer ? (await env.DB.batch([
    save,
    env.DB.prepare(`DELETE FROM qb_history_links WHERE realm=? AND generation=? AND changes()=1
      AND ((local_id=? AND remote_id<>?) OR (remote_id=? AND local_id<>?))`)
      .bind(row.realm_id,row.generation,changedCustomer.localId,changedCustomer.remoteId,changedCustomer.remoteId,changedCustomer.localId),
    env.DB.prepare(`UPDATE qb_history_link_versions SET version=version+1 WHERE realm=? AND generation=? AND changes()>0`)
      .bind(row.realm_id,row.generation),
  ]))[0].results[0] : await save.first();
  if(!saved)throw changed();return{...await mapping(env,mode,row.realm_id),connectionVersion:row.version,realmId:row.realm_id,environment:mode};
}

/** Confirm read-only history ownership without modifying outbound customer references. */
export async function confirmHistoryCustomerLink(req: Request, env: Env, body: Record<string, any>, adminId: string, followUp: D1PreparedStatement[] = []) {
  if (body.confirmed !== true || (body.suggestedByName !== undefined && typeof body.suggestedByName !== "boolean") ||
      (body.suggestedByEmail !== undefined && typeof body.suggestedByEmail !== "boolean") ||
      (body.suggestedByName === true && body.suggestedByEmail === true) ||
      (body.receiptOwnershipGroup !== undefined && typeof body.receiptOwnershipGroup !== "boolean") ||
      Object.keys(body).some(key => !["localId", "quickbooksId", "ifVersion", "linkVersion", "connectionVersion", "confirmed", "realmId", "receiptId", "receiptVersion", "suggestedByName", "suggestedByEmail", "receiptOwnershipGroup"].includes(key))) {
    throw invalid("Confirm the exact wholesale business and QuickBooks customer for this history link.");
  }
  const localId = text(body.localId, "wholesale business", 120, true);
  if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,119}$/.test(localId)) throw invalid("Choose a saved wholesale business.");
  const remoteId = id(body.quickbooksId), expected = version(body.ifVersion);
  const expectedLink = version(body.linkVersion), connectionVersion = version(body.connectionVersion);
  const row = await connection(env, "production");
  const receipt = body.receiptId === undefined && body.receiptVersion === undefined && body.realmId === undefined ? null
    : { id: id(body.receiptId), realm: id(body.realmId), version: version(body.receiptVersion) };
  const suggestedByName = body.suggestedByName === true, suggestedByEmail = body.suggestedByEmail === true;
  const suggested = suggestedByName || suggestedByEmail;
  const grouped = body.receiptOwnershipGroup === true;
  const manualReceipt = receipt && !suggestedByName;
  if (suggested && !receipt) throw invalid("Choose a receipt before confirming a suggested business.");
  if (grouped && (!receipt || suggestedByName)) throw invalid("Choose a wholesale business and confirm the grouped receipt evidence.");
  const suggestionChanged = () => new ApiError(409, "quickbooks_receipt_suggestion_changed", suggestedByEmail ? "The verified email match changed. Choose the wholesale business again before saving."
      : "The name match changed. Choose the wholesale business again before saving.");
  if (row.status !== "connected" || row.country !== "GB" || row.currency !== "GBP" || row.version !== connectionVersion || !row.realm_id ||
      receipt && receipt.realm !== row.realm_id) throw changed();
  const [old, customer, linksVersion] = await Promise.all([
    mapping(env, "production", row.realm_id), get(env, "customer", localId),
    env.DB.prepare("SELECT version FROM qb_history_link_versions WHERE realm=? AND generation=?")
      .bind(row.realm_id, row.generation).first<number>("version"),
  ]);
  if (!customer) throw suggested ? suggestionChanged() : invalid("Choose a saved wholesale business.");
  if (old.version !== expected || (linksVersion ?? 0) !== expectedLink) throw changed();
  const links = old.data.customerLinks || {};
  const savedLocal = Object.hasOwn(links, localId) ? links[localId] : null;
  if ((savedLocal && savedLocal !== remoteId) || Object.entries(links).some(([key, remote]) => key !== localId && remote === remoteId)) {
    if (suggested) throw suggestionChanged();
    throw new ApiError(409, "quickbooks_history_link_conflict", "This customer conflicts with an existing accounting link. Review QuickBooks Mappings first.");
  }
  const conflictingLink = `SELECT 1 FROM qb_history_links WHERE realm=? AND generation=? AND remote_id=? AND local_id<>?
    UNION ALL SELECT 1 FROM qb_history_aliases WHERE realm=? AND generation=? AND remote_id=? AND (local_id<>? OR enabled=0)`;
  const identity = [row.realm_id, row.generation, remoteId, localId] as const;
  if (await env.DB.prepare(conflictingLink).bind(...identity,...identity).first()) {
    if (suggested) throw suggestionChanged();
    throw new ApiError(409, "quickbooks_history_link_conflict", "This QuickBooks customer is already confirmed for a different wholesale business.");
  }
  const frozenConflict = `SELECT 1 FROM quickbooks_exports e JOIN wholesale_invoices i ON i.seq=e.invoice_id
    WHERE e.environment='production' AND e.realm_id=? AND e.state='linked' AND e.remote_id<>''
      AND ${HISTORY_FROZEN_CUSTOMER_REF}=? AND i.customer_id<>?`;
  const reviewedRef = [row.realm_id, remoteId, localId] as const;
  if (await env.DB.prepare(frozenConflict).bind(...reviewedRef).first()) {
    if (suggested) throw suggestionChanged();
    throw new ApiError(409, "quickbooks_history_link_conflict", "A linked invoice records this QuickBooks customer for another business. Review that link first.");
  }
  const { read, check } = await resourceReader(req, env, row);
  const remote = await entity(read, "customer", remoteId).catch(error => {
    if (suggested && error instanceof ApiError && error.code === 'invalid_argument') throw suggestionChanged();
    throw error;
  });
  // The point read can observe a customer change before the directory or feed does.
  const providerIdentity = suggested ? (() => {
    try {
      return historyIdentity(remote);
    } catch (error) {
      if (error instanceof ApiError && error.code === 'quickbooks_directory_changed') throw suggestionChanged();
      throw error;
    }
  })() : null;
  if (providerIdentity && (!providerIdentity.eligible || providerIdentity.child)) throw suggestionChanged();
  if (manualReceipt && (remote.Job === true || remote.ParentRef?.value)) throw invalid("Choose an active QuickBooks customer without a parent account.");
  if (remote.CurrencyRef?.value && remote.CurrencyRef.value !== "GBP") throw invalid("Choose a QuickBooks customer using GBP.");
  await check();
  const at = Date.now();
  // Reuse the Admin receipt predicates in the guarded write so a concurrent directory,
  // ownership or payment change cannot turn a prefill into financial ownership.
  const matchQuery = providerIdentity ? `WITH ${verifiedOwnerQuery()},
    ${suggestedByEmail ? receiptNameMatches('', '?6', true, true) : receiptNameMatches('')},
    receipt_point_identity(display_name,company_name,qualified_name,email) AS (VALUES(?,?,?,?))` : '';
  const matchScope = providerIdentity ? [row.environment, row.realm_id, row.generation, null, row.version,
    ...(suggestedByEmail ? [remoteId] : []), providerIdentity.display, providerIdentity.company, providerIdentity.qualified, providerIdentity.email] : [];
  // A receipt label can identify a candidate without a history directory. Require a
  // matching live name and check for independently verified email contradictions.
  const pointMatches = `CASE WHEN m.directory_id IS NOT NULL THEN EXISTS (
    SELECT 1 FROM qb_history_identities q WHERE q.run_id=m.directory_id AND q.remote_id=p.customer_id
      AND q.display_name=point.display_name AND q.company_name=point.company_name
      AND q.qualified_name=point.qualified_name AND q.email=point.email
    ) ELSE m.display_key IN (${historyNameKey('point.display_name')},${historyNameKey('point.company_name')},${historyNameKey('point.qualified_name')})
      AND NOT EXISTS(SELECT 1 FROM receipt_trusted_emails e WHERE e.email=point.email AND e.id<>m.local_id)
      AND (NOT EXISTS(SELECT 1 FROM receipt_trusted_emails e WHERE e.id=m.local_id)
        OR EXISTS(SELECT 1 FROM receipt_trusted_emails e WHERE e.email=point.email AND e.id=m.local_id)) END`;
  const groupConflict = `EXISTS(
    SELECT 1 FROM (SELECT ? AS local_id,? AS remote_id,? AS realm,? AS generation) m
    WHERE EXISTS(SELECT 1 FROM wholesale_accounts a WHERE a.customer_id=m.local_id AND a.approval_status<>'approved')
      OR EXISTS(SELECT 1 FROM qb_history_links h WHERE h.realm=m.realm AND h.generation=m.generation
        AND h.local_id=m.local_id AND h.remote_id<>m.remote_id)
      OR EXISTS(SELECT 1 FROM wholesale_invoiced_elsewhere x WHERE x.environment='production' AND x.realm_id=m.realm
        AND x.remote_customer_id=m.remote_id AND x.customer_id<>m.local_id)
      OR ${receiptCustomerEvidenceConflict("'production'", 'm.realm', 'm.generation', 'm.remote_id', suggestedByEmail)}
    )`;
  const available = `EXISTS(SELECT 1 FROM quickbooks_connections WHERE environment='production' AND realm_id=? AND generation=?
    AND version=? AND status='connected' AND country='GB' AND currency='GBP')
    AND EXISTS(SELECT 1 FROM wholesale_preview WHERE kind='customer' AND id=? AND version=?)
    AND COALESCE((SELECT version FROM quickbooks_environment_mappings WHERE environment='production' AND realm_id=?),0)=?
    AND EXISTS(SELECT 1 FROM users WHERE id=? AND role='admin' AND active=1 AND must_change=0)
    AND NOT EXISTS(${conflictingLink})
    AND NOT EXISTS(${frozenConflict})
    ${receipt ? `AND EXISTS(SELECT 1 FROM qb_payment_receipts p
      ${providerIdentity ? `JOIN ${suggestedByEmail ? 'receipt_email_matches' : 'receipt_name_matches'} m
        ON ${suggestedByEmail ? receiptTradingCandidate : receiptNameCandidate}
      CROSS JOIN receipt_point_identity point` : ''}
      WHERE p.environment='production' AND p.realm_id=? AND p.payment_id=?
      AND p.customer_id=? AND p.version=? AND p.connection_generation=? AND p.connection_version=? AND p.status NOT IN ('void','deleted')
      AND NOT ${internalShopReceipt('p')}
      ${manualReceipt ? `AND p.status IN ('available','applied') AND NOT ${pendingPaymentEvidence}` : ''}
      ${suggestedByName ? `AND ${receiptNeedsVerifiedCreditOwner}` : ''}
      ${providerIdentity ? `AND m.local_id=? AND (${pointMatches})` : ''})` : ""}
    ${manualReceipt ? `AND NOT ${groupConflict}` : ''}`;
  const scope = [row.realm_id, row.generation, row.version, localId, customer.version,
    row.realm_id, expected, adminId, ...identity, ...identity, ...reviewedRef,
    ...(receipt ? [receipt.realm, receipt.id, remoteId, receipt.version, row.generation, row.version] : []),
    ...(providerIdentity ? [localId] : []), ...(manualReceipt ? [localId, remoteId, row.realm_id, row.generation] : [])] as const;
  const [updated, linked] = await env.DB.batch([
    env.DB.prepare(`${matchQuery} INSERT INTO qb_history_link_versions(realm,generation,version)
      SELECT ?,?,? WHERE COALESCE((SELECT version FROM qb_history_link_versions WHERE realm=? AND generation=?),0)=?
        AND ${available}
      ON CONFLICT(realm,generation) DO UPDATE SET version=excluded.version WHERE version=? RETURNING version`)
      .bind(...matchScope, row.realm_id, row.generation, expectedLink + 1, row.realm_id, row.generation, expectedLink, ...scope, expectedLink),
    env.DB.prepare(`INSERT INTO qb_history_links(realm,generation,local_id,remote_id,confirmed_at)
      SELECT ?,?,?,?,? WHERE changes()=1
      ON CONFLICT(realm,generation,local_id) DO UPDATE SET remote_id=excluded.remote_id,confirmed_at=excluded.confirmed_at RETURNING local_id`)
      .bind(row.realm_id, row.generation, localId, remoteId, at),
    // A guarded review rebase can follow this successful proof in the same transaction.
    ...followUp,
  ]);
  if (updated.results.length !== 1 || linked.results.length !== 1) throw suggested ? suggestionChanged() : grouped
    ? new ApiError(409, "quickbooks_receipt_owner_changed", "The customer or receipt evidence changed or conflicts with this account. Review the affected receipts before saving.")
    : changed();
  return { localId, quickbooksId: remoteId, mappingVersion: expected, linkVersion: expectedLink + 1, connectionVersion: row.version };
}

/** The QuickBooks items saved for coffees and bag sizes in this company ("<productId>:<pack>" → item ID). */
export async function productLinks(env:Env,mode:Environment,realm:string,keys:string[]){
  if(!keys.length)return new Map<string,string>();
  const rows=(await env.DB.prepare('SELECT product_key,item_id FROM quickbooks_product_items WHERE environment=? AND realm_id=? AND product_key IN (SELECT value FROM json_each(?))').bind(mode,realm,JSON.stringify(keys)).all<{product_key:string;item_id:string}>()).results;
  return new Map(rows.map(row=>[row.product_key,row.item_id]));
}
export function mappingStillMatches(data:MappingData,value:InvoiceCandidate,products:Map<string,string>=new Map()){
  return data.customerLinks[value.localCustomerId]===value.customerRef&&(data.termLinks[value.paymentTerms.id]||null)===value.termRef&&value.lines.every(line=>(line.productKey?products.get(line.productKey):line.kind==='coffee'?data.coffeeItemId:data.deliveryItemId)===line.itemRef&&data.taxMappings.some(rate=>rate.rateId===line.localRateId&&rate.basisPoints===line.vatBasisPoints&&rate.taxCodeId===line.taxCodeRef));
}
export async function verifyFrozenCustomer(read:Read,value:InvoiceCandidate){
  const customer=await entity(read,'customer',value.customerRef!);if(customer.CurrencyRef?.value&&customer.CurrencyRef.value!=='GBP')throw invalid('The saved QuickBooks customer no longer uses GBP.');
  return customer;
}
export async function verifyFrozenReferences(read:Read,value:InvoiceCandidate){
  const customer=await verifyFrozenCustomer(read,value);
  for(const ref of new Set(value.lines.map(line=>line.itemRef!)))await salesItem(read,ref);
  for(const line of new Map(value.lines.map(line=>[line.taxCodeRef+':'+line.vatBasisPoints,line])).values()){const tax=await salesTax(read,line.taxCodeRef!,line.vatBasisPoints);if(tax.taxable!==line.taxable||tax.taxRateRef!==line.taxRateRef)throw invalid('A saved VAT treatment changed in QuickBooks. Review the original export.');}
  if(value.termRef)await term(read,value.termRef,value.paymentTerms.id);
  return customer;
}
