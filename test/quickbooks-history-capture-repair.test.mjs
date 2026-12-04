import assert from 'node:assert/strict';
import {test} from 'node:test';
import {build} from 'esbuild';
import {historyQuery} from './quickbooks-provider.mjs';

const bundle=await build({stdin:{contents:`export * from './src/quickbooks/historyCaptureRepair';export {ProviderError} from './src/quickbooks/connection';`,resolveDir:process.cwd()},bundle:true,write:false,platform:'node',format:'esm'});
const {confirmedCaptureEdits,ProviderError}=await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
const today=Date.now(),cutoff=today-60_000,updated=new Date(cutoff+5_000).toISOString(),created=new Date(cutoff-86_400_000).toISOString();
const doc=(Id,extra={})=>({Id,SyncToken:'1',DocNumber:'A-'+Id,TxnDate:'2025-02-10',CurrencyRef:{value:'GBP'},CustomerRef:{value:'2'},TotalAmt:5,Balance:0,
  TxnTaxDetail:{TotalTax:0},Line:[{Amount:5,DetailType:'SalesItemLineDetail',SalesItemLineDetail:{ItemRef:{value:'3'},Qty:1}}],
  MetaData:{CreateTime:created,LastUpdatedTime:updated},...extra});
function fixture() {
  const row=doc('100'),forms={Invoice:[row],SalesReceipt:[],CreditMemo:[],RefundReceipt:[]};
  const f={forms,cdc:{Invoice:[row]},current:{},staged:new Set(['Invoice:100']),calls:[],counts:{Invoice:1,SalesReceipt:0,CreditMemo:0,RefundReceipt:0},
    from:'2025-01-01',to:'2025-12-31',cutoff,clock:today,beforeRead:()=>{}};
  f.read=async path=>{
    const url=new URL(path,'https://simulator.example');
    f.calls.push(url);
    f.beforeRead(url);
    if(url.pathname==='/cdc') {
      const kind=url.searchParams.get('entities'),list=f.cdc[kind]??[];
      return {time:new Date(f.clock).toISOString(),CDCResponse:[{QueryResponse:[list.length?{[kind]:list,startPosition:1,maxResults:list.length}:{}]}]};
    }
    if(url.pathname==='/query')return {QueryResponse:historyQuery(url.searchParams.get('query'),forms)};
    const [,name,id]=url.pathname.split('/');
    const type=Object.keys(forms).find(kind=>kind.toLowerCase()===name);
    assert.ok(type,'unexpected provider request');
    return {[type]:f.current[type+':'+id]??forms[type].find(value=>value.Id===id)};
  };
  f.check=()=>confirmedCaptureEdits(f.read,{counts:JSON.stringify(f.counts),created_at:f.cutoff,from_day:f.from,to_day:f.to},async()=>f.staged,today);
  return f;
}

test('bounded repair distinguishes identical IDs on different sales forms and keeps the original creation scope',async()=>{
  const f=fixture();
  f.forms.CreditMemo=[doc('100')]; f.cdc.CreditMemo=f.forms.CreditMemo; f.counts.CreditMemo=1;f.staged.add('CreditMemo:100');
  const fresh=doc('101',{MetaData:{CreateTime:updated,LastUpdatedTime:updated}});
  f.forms.Invoice.push(fresh);f.cdc.Invoice.push(fresh);
  const result=await f.check();
  assert.equal(result.through,Math.floor(today/1000)*1000-1);
  assert.deepEqual(result.edits.map(edit=>[edit.kind,edit.document.id,edit.document.net,edit.document.balance]),[['Invoice','100',500,0],['CreditMemo','100',-500,null]]);
  assert.ok(f.calls.length<45);
});

test('repair requires fresh inventory for tombstones, moved dates, unknown staged membership, missed CDC, changed controls, or a gap',async()=>{
  const cases={
    'deleted':f=>{f.cdc.Invoice[0]={Id:'100',status:'Deleted',MetaData:{LastUpdatedTime:updated}};},
    'moved out':f=>{f.forms.Invoice[0].TxnDate='2024-10-03';},
    'moved into an equal-sized cohort':f=>{f.staged=new Set(['Invoice:101']);},
    'CDC omitted an ID in the query':f=>{f.forms.Invoice.push(doc('102'));f.staged.add('Invoice:102');f.counts.Invoice=2;},
    'provider returned duplicate IDs':f=>{f.forms.Invoice.push(doc('100'));f.counts.Invoice=2;},
    'cardinality changed':f=>{f.counts.Invoice=2;},
    'point balance disagrees with query':f=>{f.current['Invoice:100']=doc('100',{Balance:4});},
    'point revision differs from CDC':f=>{f.current['Invoice:100']=doc('100',{SyncToken:'2'});},
    'saturated or oversized batch':f=>{f.cdc.Invoice=Array.from({length:1000},(_,i)=>doc(String(1000+i)));},
    'too many point reads':f=>{f.cdc.Invoice=Array.from({length:13},(_,i)=>doc(String(1000+i)));},
    'outside the CDC retention window':f=>{f.cutoff=today-31*86_400_000;},
  };
  for(const [name,change] of Object.entries(cases)) {
    const f=fixture();change(f);
    await assert.rejects(f.check(),error=>error.code==='quickbooks_history_source_changed',name);
  }
});

test('equal company and local counts cannot hide an omitted tombstone or a sale moving out during offset pagination',async()=>{
  for(const missing of ['deleted','moved out of period']) {
    const f=fixture();
    const historic=doc('101',{MetaData:{CreateTime:created,LastUpdatedTime:created}});
    f.forms.Invoice=[historic,{...historic,Id:'102'},doc('103')];
    // Initially 100/101/102 were in scope. After the first page, 100 leaves,
    // 103 moves into the window, and the offset skips untouched invoice 101.
    if(missing==='moved out of period')f.forms.Invoice.push(doc('100',{TxnDate:'2024-01-01'}));
    f.staged=new Set(['Invoice:100','Invoice:102','Invoice:103']);
    f.cdc.Invoice=[doc('103')];
    f.counts.Invoice=3;
    await assert.rejects(f.check(),error=>error.code==='quickbooks_history_source_changed',missing);
    assert.ok(f.calls.some(url=>url.searchParams.get('query')?.includes('Id IN (')),'direct membership control ran');
  }
});

test('1,500 staged mixed-length IDs are all proven with bounded count-only requests',async()=>{
  const f=fixture(), rows=Array.from({length:1499},(_,i)=>{
    const length=i<1400?8:i<1494?18:32;
    return doc('7'+String(i).padStart(length-1,'0'),{MetaData:{CreateTime:created,LastUpdatedTime:created}});
  });
  f.forms.Invoice.push(...rows); f.counts.Invoice+=rows.length;
  for(const row of rows)f.staged.add('Invoice:'+row.Id);
  const result=await f.check();
  assert.equal(result.edits.length,1);
  const ids=f.calls.flatMap(url=>{
    const query=url.searchParams.get('query')||'', group=query.match(/Id IN \(([^)]+)\)/);
    if(!group)return [];
    assert.ok(query.startsWith('SELECT COUNT(*)'));
    return [...group[1].matchAll(/'(\d+)'/g)].map(match=>match[1]);
  });
  assert.equal(ids.length,1500);
  assert.deepEqual(new Set(ids),new Set(f.forms.Invoice.map(row=>row.Id)));
  assert.ok(f.calls.length<=42);
  assert.ok(f.calls.every(url=>('https://quickbooks.api.intuit.com/v3/company/'+ '9'.repeat(32)+url.pathname+url.search).length<=1800));
});

test('proof checks remain bounded for wide IDs and fall back before exceeding the provider request ceiling',async()=>{
  const f=fixture();
  const rows=Array.from({length:2100},(_,i)=>doc('9'+String(i).padStart(30,'0'),{
    MetaData:{CreateTime:created,LastUpdatedTime:created},
  }));
  f.forms.Invoice.push(...rows); f.counts.Invoice+=rows.length;
  for(const row of rows)f.staged.add('Invoice:'+row.Id);
  await assert.rejects(f.check(),error=>error.code==='quickbooks_history_source_changed');
  assert.ok(f.calls.length<45);
  assert.ok(f.calls.every(url=>url.pathname.length+url.search.length<=1800));
});

test('provider outages, rate limits and a newer revision do not certify or discard a repair',async()=>{
  for(const status of [429,503]){
    const f=fixture(),error=new ProviderError(status,'',today+600_000);
    f.beforeRead=url=>{if(url.pathname==='/invoice/100')throw error;};
    await assert.rejects(f.check(),got=>got===error);
  }
  const f=fixture();
  f.current['Invoice:100']=doc('100',{MetaData:{CreateTime:created,LastUpdatedTime:new Date(today+500).toISOString()}});
  await assert.rejects(f.check(),error=>error.code==='quickbooks_history_repair_race');
  f.clock=cutoff;
  await assert.rejects(f.check(),error=>error.code==='quickbooks_history_repair_race');
});
