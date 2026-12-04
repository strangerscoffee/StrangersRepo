import {test} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';

const {outputFiles} = await build({entryPoints:['src/quickbooks/historyProvider.ts'],bundle:true,write:false,format:'esm',platform:'browser'});
const {HISTORY_TYPES,readHistoryPage,readHistoryCount} = await import('data:text/javascript;base64,'+Buffer.from(outputFiles[0].text).toString('base64'));
const window = ['2025-04-06','2026-04-05'], asOf = '2026-12-01T00:00:00.000Z';
const line = (value, qty = 2, incl) => ({DetailType:'SalesItemLineDetail', Amount:value,
  SalesItemLineDetail:{ItemRef:{value:'10',name:'Private item name'},Qty:qty,...(incl !== undefined && {TaxInclusiveAmt:incl})}});
const example = (extra={}) => ({Id:'1',TxnDate:'2026-04-05',MetaData:{CreateTime:'2026-04-05T11:00:00+01:00',LastUpdatedTime:'2026-04-07T11:00:00+01:00'},
  DocNumber:'INV-A10',CustomerRef:{value:'500',name:'Private customer'},CurrencyRef:{value:'GBP'},TotalAmt:12,
  TxnTaxDetail:{TotalTax:2,TaxLine:[{Amount:2}]},GlobalTaxCalculation:'TaxExcluded',Line:[line(10)],...extra});

function reader(kind, docs, calls=[], change = () => {}) {
  return async path => {
    assert.match(path,/^\/query\?minorversion=75&query=/);
    const sql = new URL(path,'https://fixture.invalid').searchParams.get('query');
    const [from,to] = window;
    assert.ok(sql.includes(`FROM ${kind} WHERE TxnDate >= '${from}' AND TxnDate <= '${to}' AND MetaData.CreateTime <= '${asOf}'`));
    calls.push(sql);
    const q = {};
    if(sql.startsWith('SELECT COUNT(*) ')) q.totalCount=sql.includes('LastUpdatedTime >')?0:docs.length;
    else {
      const page = sql.match(/ ORDERBY MetaData\.CreateTime ASC, TxnDate ASC, DocNumber ASC STARTPOSITION (\d+) MAXRESULTS (\d+)$/);
      assert.ok(page); assert.ok(+page[2]<=40);
      const rows=docs.slice(+page[1]-1,+page[1]-1+(+page[2]));
      if(rows.length) Object.assign(q,{[kind]:rows,startPosition:+page[1],maxResults:rows.length});
    }
    change(q,sql);
    return {QueryResponse:q};
  };
}
const page=(read,kind='Invoice',offset=1)=>readHistoryPage(read,kind,...window,offset,asOf);
const normalized=async(doc,kind='Invoice')=>(await page(reader(kind,[doc]),kind)).documents[0];

test('UK net from independently recorded header and line values; only reported invoice balances and whitelisted fields',async()=>{
  const result=await normalized(example({Balance:'6.01',PrivateNote:'Private note',BillEmail:{Address:'never@example.invalid'}}));
  assert.deepEqual(result,{id:'1',day:'2026-04-05',customerRef:'500',number:'INV-A10',net:1000,gross:1200,balance:601,issue:'',lines:[{item:'10',qty:2,net:1000}]});
  assert.equal((await normalized(example())).balance,null);
  assert.equal((await normalized(example({Balance:0}))).balance,0);
  for(const kind of HISTORY_TYPES.slice(1)){
    const r=await normalized(example({Balance:8}),kind), sign=kind==='SalesReceipt'?1:-1;
    assert.equal(r.issue,'');assert.equal(r.balance,null);assert.equal(r.gross,sign*1200);assert.equal(r.net,sign*1000);
    assert.deepEqual(r.lines,[{item:'10',qty:sign*2,net:sign*1000}]);
  }
});

test('inclusive mixed rates, recorded discounts, printed subtotals, fractional quantity and non-taxable sales',async()=>{
  const inclusive=await normalized(example({GlobalTaxCalculation:'TaxInclusive',TotalAmt:'17.00',
    Line:[line('10.00','1.125','12.00'),line(5,1,5),{DetailType:'SubTotalLineDetail',Amount:15},{DetailType:'DescriptionOnly',Description:'Not included'}]}));
  assert.equal(inclusive.issue,'');assert.deepEqual(inclusive.lines.map(l=>[l.qty,l.net]),[[1.125,1000],[1,500]]);
  const discounted=example({TotalAmt:'9.60',TxnTaxDetail:{TotalTax:1.60},Line:[line(10),
    {DetailType:'DiscountLineDetail',Amount:2,DiscountLineDetail:{PercentBased:true,DiscountPercent:20}}]});
  assert.deepEqual((await normalized(discounted)).lines,[{item:'10',qty:2,net:1000},{item:'',qty:0,net:-200}]);
  assert.deepEqual((await normalized(discounted,'CreditMemo')).lines,[{item:'10',qty:-2,net:-1000},{item:'',qty:0,net:200}]);
  const carriage={DetailType:'SalesItemLineDetail',Amount:'2.50',SalesItemLineDetail:{ItemRef:{value:'SHIPPING_ITEM_ID'}}};
  const shipping=await normalized(example({TotalAmt:14.50,Line:[line(10),carriage]}));
  assert.deepEqual(shipping.lines,[{item:'10',qty:2,net:1000},{item:'',qty:0,net:250}]);assert.equal(shipping.net,1250);
  const taxFree=await normalized(example({TotalAmt:10,TxnTaxDetail:undefined,GlobalTaxCalculation:'NotApplicable'}));
  assert.equal(taxFree.issue,'');assert.equal(taxFree.net,1000);
});

test('unconfirmed amounts, currencies, ownership, tax and ambiguous groups remain in review without purchasing evidence',async()=>{
  for(const input of [
    {CustomerRef:undefined},{CurrencyRef:undefined},{CurrencyRef:{value:'USD'},ExchangeRate:0.8},{TotalAmt:'10.125'},{Balance:15},
    {TxnTaxDetail:{}},{TxnTaxDetail:'bad'},{TxnTaxDetail:{TotalTax:2,TaxLine:[{Amount:3}]}},{TotalAmt:13},
    {TotalAmt:0,TxnStatus:'Voided',Balance:1},{TxnStatus:'Pending'},{status:'Deleted'},{GlobalTaxCalculation:'NotApplicable'},
    {GlobalTaxCalculation:'TaxInclusive',Line:[line(10,2,11.50)]},{Line:[line(10,0)]},{Line:[line(10),{DetailType:'DescriptionOnly',Amount:1}]},
    {Line:[{DetailType:'GroupLineDetail',Amount:10,GroupLineDetail:{Line:[line(10)]}}]},
    {Line:[{DetailType:'SalesItemLineDetail',Amount:10,SalesItemLineDetail:{ItemRef:{value:'not-an-item'}}}]},
    {TotalAmt:100000000.01},{Line:Array(101).fill(line(0.1))},
  ]){
    const r=await normalized(example(input));
    assert.ok(r.issue,JSON.stringify(input));assert.deepEqual([r.net,r.gross,r.balance,r.lines],[null,null,null,[]]);
  }
  const voided=await normalized(example({PrivateNote:'Voided. Old details',TotalAmt:0,Balance:0,TxnTaxDetail:{TotalTax:0}}));
  assert.equal(voided.voided,true);assert.equal(voided.issue,'Voided in QuickBooks');assert.deepEqual([voided.net,voided.gross,voided.balance,voided.lines],[0,0,0,[]]);
  assert.equal((await normalized(example({PrivateNote:'Voided by request',TotalAmt:12}))).issue,'');
  const marker='sc-qbo-invoice-v1\nStrangers request: sc-inv-'+'a'.repeat(40);
  assert.equal((await normalized(example({PrivateNote:marker+'\nPrivate instructions'}))).issue,'Strangers invoice reference needs review');
  assert.equal((await normalized(example({PrivateNote:'Someone mentioned '+marker}))).issue,'');
});

test('only invoices with omitted currency can use the same confirmed single-currency GBP company',async()=>{
  const confirmed={Preferences:{CurrencyPrefs:{MultiCurrencyEnabled:false,HomeCurrency:{value:'GBP'}}}};
  const historic=(extra={})=>{const doc=example();delete doc.CurrencyRef;return {...doc,...extra};};
  async function readWithPrefs(rows,prefs,kind='Invoice'){
    let preferenceReads=0;
    const provider=reader(kind,rows);
    const result=await page(async path=>{
      if(path==='/preferences?minorversion=75'){preferenceReads++;return prefs;}
      return provider(path);
    },kind);
    return {documents:result.documents,preferenceReads};
  }
  const aliases=Array.from({length:26},(_,i)=>historic({Id:String(i+1),ExchangeRate:'1.0000'}));
  const confirmedPage=await readWithPrefs(aliases,confirmed);
  assert.equal(confirmedPage.preferenceReads,1,'a second read window for a tie reuses the same company evidence');
  assert.equal(confirmedPage.documents.length,26);
  assert.ok(confirmedPage.documents.every(doc=>doc.gross===1200 && doc.issue===''));
  for(const prefs of [null,{}, {Fault:{},...confirmed},{Preferences:{CurrencyPrefs:{HomeCurrency:{value:'GBP'}}}},
    {Preferences:{CurrencyPrefs:{MultiCurrencyEnabled:'false',HomeCurrency:{value:'GBP'}}}},
    {Preferences:{CurrencyPrefs:{MultiCurrencyEnabled:true,HomeCurrency:{value:'GBP'}}}},
    {Preferences:{CurrencyPrefs:{MultiCurrencyEnabled:false,HomeCurrency:{value:'EUR'}}}}]){
    const {documents,preferenceReads}=await readWithPrefs([historic()],prefs);
    assert.equal(preferenceReads,1);assert.match(documents[0].issue,/Currency/);assert.equal(documents[0].gross,null);
  }
  for(const extra of [{CurrencyRef:null},{CurrencyRef:{}},{CurrencyRef:'GBP'},{CurrencyRef:{value:'USD'}},
    {ExchangeRate:1.4},{ExchangeRate:null},{ExchangeRate:'unknown'},{CurrencyRef:{value:'GBP'},ExchangeRate:1.4}]){
    const {documents,preferenceReads}=await readWithPrefs([historic(extra)],confirmed);
    assert.equal(preferenceReads,0);assert.equal(documents[0].gross,null);assert.match(documents[0].issue,/Currency/);
  }
  const mixed=await readWithPrefs([historic(),historic({Id:'2',CurrencyRef:null}),historic({Id:'3',CurrencyRef:{value:'EUR'}})],confirmed);
  assert.deepEqual(mixed.documents.map(doc=>doc.gross),[1200,null,null]);
  for(const kind of ['SalesReceipt','CreditMemo','RefundReceipt']){
    const r=await readWithPrefs([historic()],confirmed,kind);
    assert.equal(r.preferenceReads,0);assert.equal(r.documents[0].gross,null);
  }
  assert.equal((await readWithPrefs([example()],confirmed)).preferenceReads,0);
});

test('a confirmed item with no quantity is financial evidence only, including on credits and mixed invoices',async()=>{
  const unquantified=line(8);
  delete unquantified.SalesItemLineDetail.Qty;
  for(const kind of HISTORY_TYPES) {
    const sign=kind==='Invoice'||kind==='SalesReceipt'?1:-1;
    const doc=await normalized(example({Line:[unquantified,line(2,1)]}),kind);
    assert.equal(doc.issue,'');assert.equal(doc.net,sign*1000);assert.equal(doc.gross,sign*1200);
    assert.deepEqual(doc.lines,[{item:'',qty:0,net:sign*800},{item:'10',qty:sign,net:sign*200}]);
  }
  const alone=await normalized(example({TotalAmt:10,Line:[unquantified]}));assert.equal(alone.net,800);
  const mismatch=await normalized(example({Line:[unquantified]}));assert.ok(mismatch.issue);assert.deepEqual(mismatch.lines,[]);
  for(const qty of [-1,'-0.5',null,'',0,'2 cases',false,{},'1.0000001']){
    for(const item of ['10','SHIPPING_ITEM_ID']){
      const invalid=line(10,qty);invalid.SalesItemLineDetail.ItemRef.value=item;
      const d=await normalized(example({Line:[invalid]}));assert.ok(d.issue);assert.equal(d.net,null);assert.deepEqual(d.lines,[]);
    }
  }
});

test('counted pages, exact boundary, empty collection and final change detection',async()=>{
  const docs=Array.from({length:21},(_,i)=>example({Id:String(i+1),DocNumber:String(i+1).padStart(3,'0')})), calls=[], r=reader('Invoice',docs,calls);
  const first=await page(r),last=await page(r,'Invoice',first.nextOffset);
  assert.deepEqual([first.documents.length,first.done,first.totalCount,last.documents.length,last.done,last.nextOffset],[20,false,21,1,true,22]);
  assert.equal(calls.length,4);
  assert.equal((await page(reader('Invoice',docs.slice(0,20)))).done,true);
  assert.deepEqual(await page(reader('Invoice',[])),{documents:[],done:true,nextOffset:1,totalCount:0});
  assert.equal(await readHistoryCount(r,'Invoice',...window,asOf),21);assert.match(calls.at(-1),/LastUpdatedTime >/);
  const changed=reader('Invoice',docs,[],(q,s)=>{if(s.includes('LastUpdatedTime >'))q.totalCount=1;});
  await assert.rejects(readHistoryCount(changed,'Invoice',...window,asOf),/changed/);
});

test('equal provider sort keys stay on one page and use immutable IDs within the tie',async()=>{
  const docs=Array.from({length:24},(_,i)=>example({Id:String(i+1).padStart(2,'0'),DocNumber:i<18?String(i).padStart(2,'0'):'same'}));
  const read=reader('Invoice',docs),first=await page(read),next=await page(read,'Invoice',first.nextOffset);
  assert.equal(first.documents.length,18);assert.deepEqual(next.documents.map(row=>row.id),['19','20','21','22','23','24']);
  const tied=Array.from({length:27},(_,i)=>example({Id:String(27-i).padStart(2,'0')}));
  const whole=await page(reader('Invoice',tied));assert.equal(whole.documents.length,27);assert.equal(whole.documents[0].id,'01');assert.ok(whole.done);
});

test('dense bulk imports retain every immutable ID across short pages, up to a 1,000-document tie',async()=>{
  const bulk=Array.from({length:1000},(_,i)=>example({Id:String(1000-i),DocNumber:''}));
  const sentinel=example({Id:'1001',DocNumber:'NEXT'});
  const calls=[];
  const read=reader('Invoice',[...bulk,sentinel],calls,(q,sql)=>{
    if(!q.Invoice)return;
    q.Invoice=q.Invoice.slice(0,33);
    q.maxResults=Number(/MAXRESULTS (\d+)$/.exec(sql)[1]);
  });
  const first=await page(read);
  assert.equal(first.done,false);
  assert.equal(first.nextOffset,1001);
  assert.deepEqual(first.documents.map(d=>d.id),bulk.map(d=>d.Id).sort((a,b)=>a.localeCompare(b,'en')));
  assert.ok(calls.length<=45,'fits the company reader request budget');
  assert.deepEqual((await page(read,'Invoice',first.nextOffset)).documents.map(d=>d.id),[sentinel.Id]);
  const repeated=reader('Invoice',[...bulk,sentinel],[],(q,sql)=>{
    const offset=Number(/STARTPOSITION (\d+)/.exec(sql)?.[1]);
    if(q.Invoice && offset>120)q.Invoice[0]=bulk[0];
  });
  await assert.rejects(page(repeated),/repeated/);
  const oversized=reader('Invoice',[...bulk,sentinel],[],(q,sql)=>{
    const offset=Number(/STARTPOSITION (\d+)/.exec(sql)?.[1]);
    if(q.Invoice && offset>120 && q.Invoice.length===40) {
      q.Invoice.push(bulk[offset+39]);
      delete q.maxResults;
    }
  });
  await assert.rejects(page(oversized),/number of records returned/);
  await assert.rejects(page(reader('Invoice',[...bulk,{...sentinel,DocNumber:''}])),/stable page boundary/);
});

test('only allowed reads, no silent early termination on a malformed or unstable collection',async()=>{
  const reject=async docs=>assert.rejects(page(reader('Invoice',docs)));
  for(const docs of [[example({Id:'../../x'})],[example({TxnDate:'2026-02-30'})],[example({TxnDate:'2025-04-05'})],
    [example({MetaData:{CreateTime:asOf,LastUpdatedTime:'2026-12-02T00:00:00Z'}})],[example({MetaData:{}})],
    [example(),example()],[example({Id:'9'}),example({Id:'8',TxnDate:'2025-04-06'})]])await reject(docs);
  for(const corrupt of [
    (q,s)=>{if(s.startsWith('SELECT COUNT'))q.totalCount=undefined;},(q,s)=>{if(!s.startsWith('SELECT COUNT'))delete q.Invoice;},
    (q,s)=>{if(!s.startsWith('SELECT COUNT'))q.startPosition=9;},(q,s)=>{if(!s.startsWith('SELECT COUNT'))q.maxResults=0;},
    (q,s)=>{if(!s.startsWith('SELECT COUNT'))q.Invoice=[];},(q,s)=>{if(!s.startsWith('SELECT COUNT'))q.Customer=[];},
    (q,s)=>{if(!s.startsWith('SELECT COUNT'))q.totalCount=0;},q=>{q.Fault={Error:[]};},
  ])await assert.rejects(page(reader('Invoice',[example()],[],corrupt)));
  let reads=0;const noRead=async()=>{reads++;return {}};
  for(const [kind,start,end,offset,cutoff] of [['Invoice WHERE 1=1',...window,1,asOf],['Invoice','2026-02-30',window[1],1,asOf],
    ['Invoice',...window,1,asOf+"'"],['Invoice',...window,0,asOf],['Invoice',window[1],window[0],1,asOf]]){
    await assert.rejects(readHistoryPage(noRead,kind,start,end,offset,cutoff));
  }
  assert.equal(reads,0);
  await assert.rejects(page(reader('Invoice',[example()]),'Invoice',21),/count changed/);
  await assert.rejects(page(async()=>({Fault:{},QueryResponse:{}})));
});

test('short provider pages resume at the next unread row and reconcile against the independent count', async () => {
  const docs = Array.from({length:25}, (_,i) => example({ Id:String(i+1), DocNumber:String(i+1).padStart(3,'0') }));
  for (const kind of HISTORY_TYPES) {
    const calls = [];
    const read = reader(kind, docs, calls, (q,sql) => {
      if (sql.startsWith('SELECT COUNT')) { q.totalCount = String(q.totalCount); return; }
      const limit = Number(/MAXRESULTS (\d+)$/.exec(sql)[1]);
      q[kind] = q[kind].slice(0,6);
      q.startPosition = String(q.startPosition);
      q.maxResults = String(limit);
      q.totalCount = q[kind].length;
    });
    const first = await page(read, kind);
    const last = await page(read, kind, first.nextOffset);
    assert.equal(first.totalCount,25);
    assert.equal(first.done,false);
    assert.equal(last.done,true);
    assert.deepEqual([...first.documents,...last.documents].map(d=>d.id),docs.map(d=>d.Id));
    assert.match(calls.at(-1), /STARTPOSITION 21 MAXRESULTS 5$/);
  }
  const empty = reader('SalesReceipt',[],[],(q,sql) => {
    if (!sql.startsWith('SELECT COUNT')) Object.assign(q,{startPosition:0,maxResults:1,totalCount:0});
  });
  assert.equal((await page(empty,'SalesReceipt')).done,true);
});

test('a gap, a repeated ID across short pages or an incorrect position never advances a history page', async () => {
  const docs = [example(),example({Id:'2'}),example({Id:'3'})];
  for (const failure of ['empty','duplicate','position']) {
    const read = reader('Invoice', docs, [], (q,sql) => {
      if (!q.Invoice) return;
      q.Invoice = q.Invoice.slice(0,1);
      q.maxResults = q.Invoice.length;
      if (sql.includes('STARTPOSITION 2 ')) {
        if (failure === 'empty') q.Invoice=[];
        if (failure === 'duplicate') q.Invoice=[docs[0]];
        if (failure === 'position') q.startPosition=1;
      }
    });
    await assert.rejects(page(read), e => e.code === 'quickbooks_history_incomplete');
  }
});

test('oversized history pages shrink at the same offset and return every document once', async () => {
  const docs = Array.from({length:9}, (_, n) => example({Id:String(n+1),DocNumber:'INV-'+(n+1)}));
  const batch = reader('Invoice',docs);
  const attempts = [];
  const read = async path => {
    const sql = new URL(path,'https://fixture.invalid').searchParams.get('query');
    const range = /STARTPOSITION (\d+) MAXRESULTS (\d+)$/.exec(sql);
    if (range) {
      const [start,size] = range.slice(1).map(Number);
      attempts.push([start,size]);
      if (size>2) throw Object.assign(new Error('published GET response limit'),{code:'quickbooks_read_too_large'});
    }
    return batch(path);
  };
  const ids = [];
  for (let offset=1;;) {
    const result = await page(read,'Invoice',offset);
    assert.equal(result.totalCount,9);
    ids.push(...result.documents.map(row => row.id));
    if (result.done) break;
    assert.ok(result.nextOffset>offset);
    offset=result.nextOffset;
  }
  assert.deepEqual(ids, docs.map(row=>row.Id));
  assert.deepEqual(attempts.slice(0,3), [[1,9],[1,4],[1,2]]);
  let attemptsOnFailure=0;
  await assert.rejects(page(async path => {
    if(path.includes('STARTPOSITION')){attemptsOnFailure++;throw Object.assign(new Error('upstream outage'),{code:'quickbooks_unavailable'});}
    return batch(path);
  }), /upstream outage/);
  assert.equal(attemptsOnFailure,1,'only an explicit reader size limit permits another GET');
});

test('the transport distinguishes an oversized query from throttling and an uncertain send',async t=>{
  const compiled=await build({entryPoints:['src/quickbooks/connection.ts'],bundle:true,write:false,format:'esm',platform:'browser'});
  const {provider}=await import('data:text/javascript;base64,'+Buffer.from(compiled.outputFiles[0].text).toString('base64'));
  const tooLarge='x'.repeat(1024*1024+1), url='https://fixture.invalid/query';
  const fakeFetch=t.mock.method(globalThis,'fetch',async()=>new Response(tooLarge));
  await assert.rejects(()=>provider(url,{method:'GET'}),{code:'quickbooks_read_too_large'});
  await assert.rejects(()=>provider(url,{method:'POST'}),{code:'quickbooks_unavailable'});
  const now=Date.now();
  fakeFetch.mock.mockImplementation(async()=>new Response(tooLarge,{status:429,headers:{'Retry-After':'120'}}));
  await assert.rejects(()=>provider(url,{}),error=>error.code==='quickbooks_busy' && error.providerStatus===429 && error.retryAt>=now+120000);
  assert.equal(fakeFetch.mock.callCount(),3);
});
