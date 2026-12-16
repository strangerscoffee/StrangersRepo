// Loopback simulator. It exercises transport and state handling; it does not prove real Intuit VAT behaviour.
import {createServer} from 'node:http';

export function historyQuery(query, rowsByType, pageLimit) {
  const entity = /\bFROM (Invoice|SalesReceipt|CreditMemo|RefundReceipt|Payment)\b/i.exec(query)?.[1];
  if (!entity) return null;
  const name = Object.keys(rowsByType).find(type => type.toLowerCase() === entity.toLowerCase()) || entity;
  let rows = [...(rowsByType[name] || [])];
  rows = withDocumentNumber(query, rows);
  const idFilter=/\bId IN \(([^)]+)\)/i.exec(query);
  if(idFilter) {
    const ids=new Set([...idFilter[1].matchAll(/'(\d+)'/g)].map(match=>match[1]));
    rows=rows.filter(row=>ids.has(row.Id));
  }
  for (const [, field, op, expected] of query.matchAll(/(TxnDate|MetaData\.(?:LastUpdatedTime|CreateTime))\s*(<=|>=|<|>|=)\s*'([^']+)'/gi)) {
    const property = field.toLowerCase() === 'txndate' ? 'TxnDate' : field.toLowerCase().endsWith('createtime') ? 'CreateTime' : 'LastUpdatedTime';
    rows = rows.filter(row => {
      const value = property === 'TxnDate' ? row.TxnDate : row.MetaData?.[property];
      if (!value) return false;
      const comparison = Date.parse(value) - Date.parse(expected);
      return op === '<=' ? comparison <= 0 : op === '>=' ? comparison >= 0 : op === '<' ? comparison < 0 : op === '>' ? comparison > 0 : comparison === 0;
    });
  }
  if (/\bCOUNT\s*\(\s*\*\s*\)/i.test(query)) return { totalCount: rows.length };
  const order = /\bORDERBY (.+?)(?= STARTPOSITION| MAXRESULTS|$)/i.exec(query)?.[1];
  if (order) {
    const columns = order.split(',').map(column => column.trim().split(/\s+/, 2));
    const property = (row, key) => key.split('.').reduce((value, member) => value?.[member], row) || '';
    rows.sort((a, b) => {
      for (const [key, direction] of columns) {
        const difference = property(a, key).localeCompare(property(b, key));
        if (difference) return direction?.toUpperCase() === 'DESC' ? -difference : difference;
      }
      return 0;
    });
  }
  const position = Number(/\bSTARTPOSITION (\d+)/i.exec(query)?.[1] || 1);
  const size = Number(/\bMAXRESULTS (\d+)/i.exec(query)?.[1] || 100);
  const records = rows.slice(position - 1, position - 1 + Math.min(size, pageLimit ?? size));
  return { [name]: records, startPosition: position, maxResults: pageLimit ? size : records.length };
}

function withDocumentNumber(query, rows) {
  const exact = /DocNumber\s*=\s*'([^']*)'/i.exec(query)?.[1];
  if (exact !== undefined) return rows.filter(row => row.DocNumber === exact);
  const list = /DocNumber\s+IN\s*\(([^)]+)\)/i.exec(query)?.[1];
  if (list === undefined) return rows;
  const numbers = new Set(Array.from(list.matchAll(/'(\d+)'/g), match => match[1]));
  return rows.filter(row => numbers.has(row.DocNumber));
}

export async function startQuickBooksProvider(){
  const state={calls:[],country:'GB',currency:'GBP',expires:3600,refreshes:0,sequence:0,refreshGate:null,readGate:null,fail:null,code:'test-code',customNumbers:true,serviceDates:true,invoices:{sandbox:new Map(),production:new Map()},payments:{sandbox:new Map(),production:new Map()},requests:{sandbox:new Map(),production:new Map()},dropCreateResponse:false,createTransform:null,rateLimitNext:false};
  const tokenEnvironment=new Map(),revoked=new Set();
  const customers=Array.from({length:101},(_,i)=>({Id:String(i+1),DisplayName:'Example customer '+(i+1),Active:true,CurrencyRef:{value:i===99?'EUR':'GBP'},PrivateNotes:'DO-NOT-RETURN',PrimaryEmailAddr:{Address:'private@example.test'}}));
  state.customers=customers;
  state.reminderEmails=[];
  const items=[{Id:'50',Name:'Wholesale coffee',Type:'Service',Active:true,IncomeAccountRef:{value:'1'}},{Id:'51',Name:'Delivery',Type:'NonInventory',Active:true,IncomeAccountRef:{value:'1'}},{Id:'52',Name:'Inventory coffee',Type:'Inventory',Active:true,IncomeAccountRef:{value:'1'}}];
  const taxes=[{Id:'3',Name:'Standard sales VAT',Active:true,Taxable:true,SalesTaxRateList:{TaxRateDetail:[{TaxRateRef:{value:'7'}}]}},{Id:'4',Name:'Zero-rated sales',Active:true,Taxable:true,SalesTaxRateList:{TaxRateDetail:[{TaxRateRef:{value:'8'}}]}},{Id:'5',Name:'Exempt',Active:true,Taxable:false}];
  const terms=[{Id:'30',Name:'Net 30',Active:true,Type:'STANDARD',DueDays:30},{Id:'14',Name:'Net 14',Active:true,Type:'STANDARD',DueDays:14}];
  state.pay=(environment,id,balance)=>{const invoice=state.invoices[environment].get(id);invoice.Balance=balance;invoice.SyncToken=String(Number(invoice.SyncToken)+1);invoice.MetaData={LastUpdatedTime:new Date().toISOString()};return invoice;};
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1');let body='';for await(const chunk of req)body+=chunk;
    state.calls.push({method:req.method,path:url.pathname,query:url.search,body,authorization:req.headers.authorization||''});
    const reply=(code,data)=>{res.writeHead(code,{'content-type':'application/json'});res.end(JSON.stringify(data));};
    if(url.pathname==='/resend'&&req.method==='POST'){
      const message=JSON.parse(body);
      if(message.subject.startsWith('Payment reminder'))state.reminderEmails.push({message,key:req.headers['idempotency-key']});
      reply(state.resendStatus||200,{id:'test-mail-'+state.calls.length});return;
    }
    if(state.fail&&url.pathname.includes(state.fail.path)){if(state.fail.location)res.setHeader('location',state.fail.location);if(state.fail.retryAfter)res.setHeader('retry-after',state.fail.retryAfter);if(state.fail.tid)res.setHeader('intuit_tid',state.fail.tid);reply(state.fail.status,state.fail.faultCode?{Fault:{Error:[{code:state.fail.faultCode,Message:'FAKE-PROVIDER-SECRET-DO-NOT-EXPOSE'}]}}:{secret:'FAKE-PROVIDER-SECRET-DO-NOT-EXPOSE'});return;}
    if(url.pathname==='/authorize'){const target=new URL(url.searchParams.get('redirect_uri'));target.searchParams.set('state',url.searchParams.get('state'));target.searchParams.set('code',state.code);target.searchParams.set('realmId',state.realmId||'1234567890');res.writeHead(302,{location:target.href});res.end();return;}
    if(url.pathname==='/token'){
      const client=Buffer.from((req.headers.authorization||'').slice(6),'base64').toString(),environment=client.startsWith('test-production-client:')?'production':'sandbox';
      const form=new URLSearchParams(body);if(form.get('grant_type')==='refresh_token'){state.refreshes++;if(tokenEnvironment.get(form.get('refresh_token'))!==environment){reply(400,{error:'invalid_grant'});return;}if(state.refreshGate)await state.refreshGate;}
      state.sequence++;const access='fake-access-'+state.sequence,refresh='fake-refresh-'+state.sequence;tokenEnvironment.set(access,environment);tokenEnvironment.set(refresh,environment);
      reply(200,{access_token:access,refresh_token:refresh,expires_in:form.get('grant_type')==='refresh_token'?3600:state.expires,x_refresh_token_expires_in:8640000});return;
    }
    if(url.pathname==='/revoke'){const value=JSON.parse(body).token;revoked.add(value);reply(200,{});return;}
    const environment=url.pathname.startsWith('/production/')?'production':'sandbox',access=(req.headers.authorization||'').replace(/^Bearer /,'');
    if(!/^fake-access-\d+$/.test(access)||tokenEnvironment.get(access)!==environment||revoked.has(access)){reply(401,{});return;}
    const gate=state.readGate,queryText=url.searchParams.get('query');
    const atGate=gate&&url.pathname.includes(gate.path)&&(!gate.query||queryText?.includes(gate.query));
    if(atGate&&gate.skip>0)gate.skip--;
    else if(atGate){if(gate.once)state.readGate=null;await gate.wait;if(gate.response){reply(200,gate.response);return;}}
    const realmId=state.realmId||'1234567890';
    if(url.pathname.endsWith('/companyinfo/'+realmId)){reply(200,{CompanyInfo:{Id:realmId,CompanyName:'Example UK '+environment,LegalName:state.companyName||(environment==='sandbox'?'Example UK Sandbox Ltd':'Example UK Live Ltd'),Country:state.country}});return;}
    if(url.pathname.endsWith('/preferences')){reply(200,{Preferences:{CurrencyPrefs:{HomeCurrency:{value:state.currency}},SalesFormsPrefs:{CustomTxnNumbers:state.customNumbers,AllowServiceDate:state.serviceDates}}});return;}
    if(req.method==='GET'&&url.pathname.endsWith('/cdc')&&state.historyCdc?.[environment]){
      const requested=(url.searchParams.get('entities')||'').split(',');
      const since=Date.parse(url.searchParams.get('changedSince'));
      if(!Number.isFinite(since)){reply(400,{Fault:{Error:[{code:'2010'}]}});return;}
      const query=[];
      for(const kind of requested){
        const changed=(state.historyCdc[environment][kind]||[]).filter(row=>Date.parse(row.MetaData.LastUpdatedTime)>=since);
        if(changed.length)query.push({[kind]:changed.slice(0,1000),startPosition:1,maxResults:Math.min(changed.length,1000)});
      }
      reply(200,{CDCResponse:[{QueryResponse:query.length?query:[{}]}],time:new Date().toISOString()});return;
    }
    if(url.pathname.endsWith('/cdc') && url.searchParams.get('entities')==='Payment'){
      const since=Date.parse(url.searchParams.get('changedSince'));
      const rows=[...state.payments[environment].values()].filter(payment=>Date.parse(payment.MetaData?.LastUpdatedTime)>=since);
      reply(200,{CDCResponse:[{QueryResponse:[rows.length ? {Payment:rows} : {}]}],time:new Date().toISOString()});return;
    }
    if(url.pathname.endsWith('/cdc')){reply(200,{CDCResponse:[{QueryResponse:[{Invoice:[...state.invoices[environment].values()]}]}],time:new Date().toISOString()});return;}
    const reportName=/\/reports\/(CustomerSales|CustomerBalance|CustomerBalanceDetail|AgedReceivables)$/.exec(url.pathname)?.[1];
    if(req.method==='GET'&&reportName&&state.historyReports?.[environment]){
      const build=state.historyReports[environment][reportName];
      if(build)reply(200,build(url.searchParams));
      else reply(404,{Fault:{Error:[{code:'610'}]}});
      return;
    }
    const historyForm=/\/(invoice|salesreceipt|creditmemo|refundreceipt)\/(\d+)$/.exec(url.pathname);
    if(req.method==='GET'&&historyForm&&state.historyCdc?.[environment]){
      const kind={invoice:'Invoice',salesreceipt:'SalesReceipt',creditmemo:'CreditMemo',refundreceipt:'RefundReceipt'}[historyForm[1]];
      const current=state.historyCurrent?.[environment]||state.historyTransactions?.[environment];
      const row=(current?.[kind]||[]).find(item=>item.Id===historyForm[2]);
      if(row)reply(200,{[kind]:row});
      else reply(400,{Fault:{type:'ValidationFault',Error:[{code:'610',Message:'Object Not Found'}]}});
      return;
    }
    if(req.method==='POST'&&url.pathname.endsWith('/payment')&&state.paymentUpdate){
      const update=await state.paymentUpdate(environment,JSON.parse(body),url.searchParams.get('requestid'));
      if(update.drop){req.socket.destroy();return;}
      reply(update.status??200,update.data??{});return;
    }
    const payment=/\/payment\/(\d+)$/.exec(url.pathname);if(payment){const row=state.payments[environment].get(payment[1]);reply(row?200:404,row?{Payment:row}:{});return;}
    if(url.pathname.endsWith('/query')){
      const query=url.searchParams.get('query')||'';
      if (/\bFROM Payment\b/i.test(query)) {
        const page=historyQuery(query,{Payment:[...state.payments[environment].values()]});
        reply(200,{QueryResponse:state.paymentQuery ? state.paymentQuery(query,page) : page});return;
      }
      const imported=state.historyTransactions?.[environment]&&historyQuery(query,state.historyTransactions[environment],state.historyPageLimit);
      if(imported){reply(200,{QueryResponse:imported});return;}
      const name=/FROM (Customer|Item|TaxCode|Term|Invoice|SalesReceipt|CreditMemo)\b/.exec(query)?.[1],position=Number(/STARTPOSITION (\d+)/.exec(query)?.[1]||1);
      const named=/WHERE (DisplayName|Name) = '((?:[^'\\]|\\.)*)'/.exec(query),wanted=named?named[2].replace(/\\(.)/g,'$1').toLowerCase():null;
      let rows=name==='Customer'?customers:name==='Item'?items:name==='TaxCode'?taxes:name==='Term'?terms:name==='SalesReceipt'||name==='CreditMemo'?(state.otherForms?.[environment]?.[name]||[]):[...state.invoices[environment].values()];
      rows=withDocumentNumber(query,rows);
      if(name==='Customer' && query.includes('Active IN (true, false)')) {
        const changed=/MetaData\.LastUpdatedTime > '([^']+)'/.exec(query);
        const created=/MetaData\.CreateTime <= '([^']+)'/.exec(query);
        if(created)rows=rows.filter(row=>!row.MetaData?.CreateTime || Date.parse(row.MetaData.CreateTime)<=Date.parse(created[1]));
        if(changed)rows=rows.filter(row=>Date.parse(row.MetaData?.LastUpdatedTime)>Date.parse(changed[1]));
        if(/COUNT\(\*\)/i.test(query)){reply(200,{QueryResponse:{totalCount:rows.length}});return;}
        rows=[...rows].sort((a,b)=>a.DisplayName.localeCompare(b.DisplayName));
      }
      if(named)rows=rows.filter(row=>String(row[named[1]]||'').toLowerCase()===wanted);
      const like=/WHERE DisplayName LIKE '%((?:[^'\\]|\\.)*)%'/.exec(query);
      if(like){const part=like[1].replace(/\\(.)/g,'$1').toLowerCase();rows=rows.filter(row=>String(row.DisplayName||'').toLowerCase().includes(part)).sort((a,b)=>a.DisplayName.localeCompare(b.DisplayName));}
      const from=/TxnDate >= '(\d{4}-\d{2}-\d{2})'/.exec(query)?.[1],to=/TxnDate <= '(\d{4}-\d{2}-\d{2})'/.exec(query)?.[1];
      if(from)rows=rows.filter(row=>row.TxnDate>=from);
      if(to)rows=rows.filter(row=>row.TxnDate<=to);
      if(/ORDERBY Id\b/.test(query))rows=[...rows].sort((a,b)=>a.Id.localeCompare(b.Id));
      if(/ORDERBY MetaData\.CreateTime DESC/.test(query))rows=[...rows].reverse();
      if(state.unreachable){reply(503,{Fault:{Error:[{code:'500',Message:'Service unavailable'}]}});return;}
      const size=Number(/MAXRESULTS (\d+)/.exec(query)?.[1]||100);
      reply(200,{QueryResponse:{[name]:rows.slice(position-1,position-1+size)}});return;
    }
    if(url.pathname.endsWith('/invoice')&&req.method==='POST'){
      if(state.rejectNextInvoiceToken){state.rejectNextInvoiceToken=false;reply(401,{});return;}
      if(state.rateLimitNext){state.rateLimitNext=false;res.setHeader('retry-after','1');reply(429,{});return;}
      const value=JSON.parse(body),request=url.searchParams.get('requestid'),known=state.requests[environment].get(request);
      if(known){if(state.dropCreateResponse){req.socket.destroy();return;}reply(200,{Invoice:state.invoices[environment].get(known)});return;}
      if([...state.invoices[environment].values()].some(row=>row.DocNumber===value.DocNumber)){reply(400,{Fault:{Error:[{code:'6140'}]}});return;}
      if(!state.customNumbers||!state.serviceDates||!request||request.length>50||value.DocNumber.length>21){reply(400,{Fault:{Error:[{code:'2010'}]}});return;}
      const invoice={...value,Id:String(1000+state.invoices[environment].size),SyncToken:'0',MetaData:{LastUpdatedTime:new Date().toISOString()},TotalAmt:Math.round((value.Line.reduce((sum,line)=>sum+line.Amount,0)+value.TxnTaxDetail.TotalTax)*100)/100};invoice.Balance=invoice.TotalAmt;
      if(state.createTransform)state.createTransform(invoice,environment);state.invoices[environment].set(invoice.Id,invoice);state.requests[environment].set(request,invoice.Id);
      if(state.dropCreateResponse){req.socket.destroy();return;}reply(200,{Invoice:invoice});return;
    }
    const create=/\/(customer|item)$/.exec(url.pathname);
    if(create&&req.method==='POST'){
      const value=JSON.parse(body),request=url.searchParams.get('requestid'),list=create[1]==='customer'?customers:items,field=create[1]==='customer'?'DisplayName':'Name',key=create[1]==='customer'?'Customer':'Item';
      state.created=state.created||[];const known=state.requests[environment].get(create[1]+':'+request);
      if(known){reply(200,{[key]:list.find(row=>row.Id===known)});return;}
      if(list.some(row=>String(row[field]).toLowerCase()===String(value[field]).toLowerCase())||
        (create[1]==='customer'&&state.takenNames?.includes(value.DisplayName))||
        (create[1]==='item'&&state.takenItemNames?.includes(value.Name))){reply(400,{Fault:{Error:[{code:'6240'}]}});return;}
      const row={...value,Id:String((create[1]==='customer'?7000:8000)+list.length),Active:true,SyncToken:'0'};list.push(row);state.created.push({kind:create[1],environment,row});state.requests[environment].set(create[1]+':'+request,row.Id);reply(200,{[key]:row});return;
    }
    const sending=/\/invoice\/(\d+)\/send$/.exec(url.pathname);
    if(sending&&req.method==='POST'){
      const row=state.invoices[environment].get(sending[1]);if(!row){reply(404,{});return;}
      if(state.failSend){reply(500,{});return;}
      row.EmailStatus='EmailSent';row.BillEmail={Address:url.searchParams.get('sendTo')};state.sent=state.sent||[];state.sent.push({environment,id:row.Id,to:url.searchParams.get('sendTo'),contentType:req.headers['content-type']});
      if(state.dropSendResponse){req.socket.destroy();return;}
      reply(200,{Invoice:row});return;
    }
    const invoice=/\/invoice\/(\d+)$/.exec(url.pathname);if(invoice){const row=state.invoices[environment].get(invoice[1]);reply(row?200:404,row?{Invoice:row}:{});return;}
    const salesForm=/\/(salesreceipt|creditmemo)\/(\d+)$/.exec(url.pathname);if(salesForm){const key=salesForm[1]==='salesreceipt'?'SalesReceipt':'CreditMemo',row=state.otherForms?.[environment]?.[key]?.find(form=>form.Id===salesForm[2]);reply(row?200:404,row?{[key]:row}:{});return;}
    const found=/\/(customer|item|taxcode|taxrate|account|term)\/(\d+)$/.exec(url.pathname);
    if(found){const [_,kind,id]=found,key={customer:'Customer',item:'Item',taxcode:'TaxCode',taxrate:'TaxRate',account:'Account',term:'Term'}[kind],rows=kind==='customer'?customers:kind==='item'?items:kind==='taxcode'?taxes:kind==='term'?terms:kind==='account'?[{Id:'1',Active:true,AccountType:'Income'}]:[{Id:'7',Active:true,RateValue:20},{Id:'8',Active:true,RateValue:0}],row=rows.find(row=>row.Id===id);reply(row?200:404,row?{[key]:row}:{});return;}
    reply(404,{});
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return{state,origin:'http://127.0.0.1:'+server.address().port,async stop(){await new Promise(resolve=>server.close(resolve));}};
}
export const quickBooksVars=origin=>({QUICKBOOKS_CLIENT_ID:'test-client',QUICKBOOKS_CLIENT_SECRET:'test-secret',QUICKBOOKS_PRODUCTION_CLIENT_ID:'test-production-client',QUICKBOOKS_PRODUCTION_CLIENT_SECRET:'test-production-secret',QUICKBOOKS_TOKEN_KEY:Buffer.from('01234567890123456789012345678901').toString('base64'),QUICKBOOKS_TEST_ORIGIN:origin});
