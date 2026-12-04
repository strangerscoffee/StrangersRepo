// The Reports API returns a tree of customer sections, transaction rows and repeated totals.
// Read source IDs only from structured cells. Display names, invoice numbers and drill-down URLs
// are unsuitable identifiers for a financial comparison.
export type ReportMonth = { from: string; to: string };
export type ReportName = 'CustomerSales' | 'CustomerBalance' | 'AgedReceivables' | 'CustomerBalanceDetail';
export type ReportMetric = 'sales' | 'receivables' | 'receivablesControl';
export type Difference = {customerRef: string; metric: ReportMetric; differencePence: number};
type Row = {type?: string; group?: string; ColData?: Cell[]; Header?: {ColData?: Cell[]};
  Summary?: {ColData?: Cell[]}; Rows?: {Row?: Row[]}};
type Cell = {value?: unknown; id?: unknown};
type Column = {ColType?: string; ColTitle?: string; MetaData?: {Name?:string; Value?:string}[]};
export type OpenItem = {customer: string; kind: string; id: string; day: string; original: number; open: number};
export type ReportLedger = {total: number; customers: Map<string,number>; unidentified: number; items: OpenItem[]};
export type SourceSale = {customer:string; included:number; excluded:number; unknown:number};
export type SourceItem = {kind:string; id:string; customer:string; day:string; gross:number|null; disposition:string};

export interface Comparison {
  status:'balanced'|'difference'|'incomplete';
  providerPence:number|null; comparedPence:number|null; excludedPence:number|null;
  differencePence:number|null; absoluteDifferencePence:number|null; differenceCustomers:number; unknownDocuments:number;
  explanation:string;
  providerControl?:{status:'balanced'|'difference';comparedPence:number;differencePence:number;
    absoluteDifferencePence:number;differenceCustomers:number};
}
export const incomplete = (explanation:string, providerPence:number|null=null):Comparison => ({
  status:'incomplete',providerPence,comparedPence:null,excludedPence:null,differencePence:null,
  absoluteDifferencePence:null,differenceCustomers:0,unknownDocuments:0,explanation
});
export const numericId = (v:unknown):v is string => typeof v==='string' && /^\d{1,32}$/.test(v);
const canon = (v:unknown) => typeof v==='string' ? v.trim().toLowerCase() : '';
function fail():never { throw new Error('A QuickBooks report could not be verified.'); }
const sum = (a:number,b:number) => Number.isSafeInteger(a+b) ? a+b : fail();
const date = (v:unknown):v is string => typeof v==='string' && /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  Number.isFinite(Date.parse(v+'T00:00:00Z')) && new Date(v+'T00:00:00Z').toISOString().slice(0,10)===v;
function pennies(v:unknown):number {
  if(typeof v!=='string' && typeof v!=='number')return fail();
  const m=/^(-?)(0|[1-9]\d{0,12})(?:\.(\d{1,2}))?$/.exec(String(v));
  if(!m)return fail();
  const n=Number(m[2])*100+Number((m[3]||'').padEnd(2,'0'));
  return m[1] && n ? -n : n;
}
function key(column:Column) {
  return canon(column.MetaData?.find(m=>m?.Name==='ColKey')?.Value) || canon(column.ColType);
}
function at(columns:Column[],test:(c:Column)=>boolean) {
  const indexes=columns.flatMap((c,i)=>test(c)?[i]:[]);
  return indexes.length===1 ? indexes[0] : -1;
}
function reportOptions(header:any):Map<string,string> {
  const result=new Map<string,string>();
  if(header.Option!==undefined && !Array.isArray(header.Option))fail();
  for(const entry of header.Option || []) {
    const option=canon(entry?.Name);
    if(!option || result.has(option) || typeof entry?.Value!=='string')fail();
    result.set(option, entry.Value);
  }
  return result;
}
export function parseHistoryReport(name:ReportName, raw:any, month:ReportMonth, singleCurrency:boolean):ReportLedger {
  const h=raw?.Header, opts=reportOptions(h || {}), detailed=name==='CustomerBalanceDetail';
  if(!h || raw.Fault || h.ReportName!==name || h.Currency!=='GBP' ||
    ['Customer','Department','Class','Vendor','Item','Employee'].some(k=>h[k] && canon(h[k])!=='all'))fail();
  if(name==='CustomerSales') {
    if(h.ReportBasis!=='Accrual' || h.StartPeriod!==month.from || h.EndPeriod!==month.to ||
      (h.SummarizeColumnsBy && h.SummarizeColumnsBy!=='Total') ||
      [...opts].some(([k,v])=>/tax.*inclusive|vat.*inclusive|include.*tax/.test(k) && canon(v)!=='false'))fail();
  } else {
    const dates=[opts.get('report_date'),h.EndPeriod].filter(v=>v!==undefined && v!=='');
    if(!dates.length || dates.some(v=>v!==month.to) || (h.ReportBasis && h.ReportBasis!=='Accrual') ||
      (opts.has('aging_method') && canon(opts.get('aging_method'))!=='report_date'))fail();
  }
  const columns:Column[]=raw.Columns?.Column;
  const root=raw.Rows?.Row;
  const empty=opts.get('noreportdata')==='true';
  if(!Array.isArray(columns) || columns.length>80 || !raw.Rows || Array.isArray(raw.Rows) ||
    (root!==undefined && !Array.isArray(root)) || (root===undefined && !empty))fail();
  const ledger:ReportLedger={total:0,customers:new Map(),unidentified:0,items:[]};
  if(empty && !root?.length)return ledger;
  if(!columns.length || root.length>10000)fail();
  const customerCol=at(columns,c=>['customer','cust_name','customer_name','name'].includes(key(c)) || canon(c.ColType)==='customer');
  const totalCol=at(columns,c=>['total','total_amt','total_amount'].includes(key(c)) ||
    (canon(c.ColTitle)==='total' && ['money','amount','decimal'].includes(canon(c.ColType))));
  const onlyMoney=at(columns,c=>['money','amount','decimal'].includes(canon(c.ColType)) || ['amount','balance','total'].includes(key(c)));
  const monetary=totalCol>=0 ? totalCol : onlyMoney;
  const dayCol=at(columns,c=>key(c)==='tx_date');
  const typeCol=at(columns,c=>key(c)==='txn_type');
  // Intuit exposes native amounts or home amounts depending on company currency preferences.
  // Never compare native amounts from a multicurrency ledger with a GBP report total.
  const amountCol=at(columns,c=>['home_amount','subt_home_amount','subt_home_amt'].includes(key(c)));
  const openCol=at(columns,c=>['home_open_bal','subt_home_open_bal','rbal_home_open_bal'].includes(key(c)));
  const face=amountCol>=0 ? amountCol : singleCurrency ? at(columns,c=>['subt_amount','subt_nat_amount','amount'].includes(key(c)) || canon(c.ColTitle)==='amount') : -1;
  const balance=openCol>=0 ? openCol : singleCurrency ? at(columns,c=>['open_bal','nat_open_bal','subt_open_bal','subt_nat_open_bal','rbal_open_bal','rbal_nat_open_bal'].includes(key(c)) || canon(c.ColTitle)==='open balance') : -1;
  if(detailed ? [dayCol,typeCol,face,balance].some(i=>i<0) : customerCol<0 || monetary<0)fail();
  const amountIndex=detailed ? balance : monetary;
  const accumulated=new Set<string>();
  let visited=0, grand:number|null=null;
  function collect(rows:Row[], parent:string, level:number):number {
    if(level>12 || !Array.isArray(rows))return fail();
    let subtotal=0;
    for(const row of rows) {
      if(!row || ++visited>10000)fail();
      const section=row.Header?.ColData, values=row.ColData, summary=row.Summary?.ColData;
      const label=canon((summary||values)?.[0]?.value);
      const isGrand=level===0 && (row.group==='GrandTotal' ||
        (!row.Rows && !section && !row.group && !numericId((summary||values)?.[0]?.id) && label==='total'));
      if(isGrand) {
        if(grand!==null || row.Rows || section)fail();
        grand=pennies((summary||values)?.[amountIndex]?.value);
        continue;
      }
      if(row.Rows || section || summary) {
        if(values || !row.Rows || !Array.isArray(row.Rows.Row) || !Array.isArray(summary))fail();
        const rawRef=section?.[0]?.id;
        if(rawRef!==undefined && !numericId(rawRef))fail();
        const ref=numericId(rawRef)?rawRef:parent;
        let subtotalChildren=collect(row.Rows.Row,ref,level+1);
        // A summary may put the parent's own sales on its header and the branch rows underneath.
        const headerAmount=section?.[amountIndex]?.value;
        if(!detailed && headerAmount!==undefined && headerAmount!=='') {
          const own=pennies(headerAmount);
          // Some renderers repeat the section's full subtotal in the heading. An ambiguous
          // non-zero header is never apportioned to a branch by guessing.
          if(own!==0) {
            if(!numericId(rawRef) || accumulated.has(rawRef))fail();
            accumulated.add(rawRef);ledger.customers.set(rawRef,own);subtotalChildren=sum(subtotalChildren,own);
          }
        }
        if(pennies(summary![amountIndex]?.value)!==subtotalChildren)fail();
        subtotal=sum(subtotal,subtotalChildren);
        continue;
      }
      if(!Array.isArray(values) || values.length!==columns.length || (row.type && row.type!=='Data'))fail();
      const n=pennies(values![amountIndex]?.value);
      subtotal=sum(subtotal,n);
      if(!detailed) {
        const cell=values![customerCol];
        const ref=cell?.id;
        if(!numericId(ref)) {ledger.unidentified++; continue;}
        if(accumulated.has(ref))fail();
        accumulated.add(ref);ledger.customers.set(ref,n);
      } else {
        const rowRef=customerCol>=0 ? values![customerCol]?.id : undefined;
        if(rowRef!==undefined && (!numericId(rowRef) || (parent && rowRef!==parent)))fail();
        const customer=numericId(rowRef)?rowRef:parent;
        const kind=canon(values![typeCol]?.value).replaceAll(' ','');
        const id=values![typeCol]?.id, txnDay=values![dayCol]?.value;
        if(!numericId(customer) || !numericId(id) || !kind || !date(txnDay) || txnDay>month.to) {
          ledger.unidentified++;continue;
        }
        const identity=(kindForItem(kind) || kind)+':'+id;
        if(accumulated.has(identity))fail();
        accumulated.add(identity);
        ledger.customers.set(customer,sum(ledger.customers.get(customer)??0,n));
        ledger.items.push({customer,kind,id,day:txnDay,original:pennies(values![face]?.value),open:n});
      }
    }
    return subtotal;
  }
  const calculated=collect(root,'',0);
  if(grand===null || grand!==calculated || (empty && (calculated!==0 || accumulated.size || ledger.unidentified)))fail();
  ledger.total=calculated;
  return ledger;
}

function finish(primary:ReportLedger, rows:SourceSale[], metric:ReportMetric, explanation:string, globalUnknown=0) {
  const differences:Difference[]=[];
  const expected=new Map<string,number>();
  const unknown=new Set<string>();
  let included=0, excluded=0, unknowns=primary.unidentified+globalUnknown, knownGap=0;
  for(const row of rows) {
    if(![row.included,row.excluded,row.unknown].every(Number.isSafeInteger) || row.unknown<0)fail();
    const n=sum(row.included,row.excluded);
    included=sum(included,row.included);excluded=sum(excluded,row.excluded);unknowns+=row.unknown;
    if(!numericId(row.customer)) {unknowns+=row.unknown?0:1;globalUnknown++;continue;}
    expected.set(row.customer,sum(expected.get(row.customer)??0,n));
    if(row.unknown)unknown.add(row.customer);
  }
  if(!primary.unidentified && !globalUnknown)for(const ref of new Set([...expected.keys(),...primary.customers.keys()])) {
    if(unknown.has(ref))continue;
    const gap=sum(primary.customers.get(ref)??0,-(expected.get(ref)??0));
    if(gap) {differences.push({customerRef:ref,metric,differencePence:gap});knownGap=sum(knownGap,Math.abs(gap));}
  }
  const status=unknowns?'incomplete':differences.length?'difference':'balanced';
  const result:Comparison={status,providerPence:primary.total,comparedPence:included,excludedPence:excluded,
    differencePence:unknowns?null:sum(primary.total,-sum(included,excluded)),
    absoluteDifferencePence:unknowns?null:knownGap,differenceCustomers:differences.length,unknownDocuments:unknowns,explanation};
  return {result,differences};
}
export function compareSales(control:ReportLedger, rows:SourceSale[]) {
  return finish(control,rows,'sales','Accrual sales in GBP, after discounts and before VAT. Captured credits and refunds reduce sales. Exclusions cover known amounts on withheld and previously recorded sales.');
}
function kindForItem(kind:string) {
  if(kind==='invoice')return 'Invoice';
  if(['creditmemo','creditnote','credit'].includes(kind))return 'CreditMemo';
  return null;
}
export function reportDocumentKeys(ledger:ReportLedger) {
  return ledger.items.flatMap(item=>{
    const k=kindForItem(item.kind);
    return k?[{kind:k,id:item.id}]:[];
  });
}
export function compareReceivables(primary:ReportLedger, other:ReportLedger|null, detail:ReportLedger|null,
  source:SourceItem[], coverageStart:string, periodStart=coverageStart) {
  const differences:Difference[]=[];
  const localRows:SourceSale[]=[];
  let result=incomplete('QuickBooks supplied a closing balance. Verified dated open-item detail is needed to compare it with Strangers.',primary.total);
  const recheck=new Map<string,string[]>();
  function request(ref:string, detail:string) {
    const reasons=recheck.get(ref)??[];
    reasons.push(detail);
    recheck.set(ref,reasons);
  }
  if(detail) {
    const documents=new Map(source.map(d=>[d.kind+':'+d.id,d]));
    let mismatchedFaces=0, eligibleOpenItems=0;
    for(const item of detail.items) {
      const row={customer:item.customer,included:0,excluded:0,unknown:0};
      const kind=kindForItem(item.kind);
      const matched=kind?documents.get(kind+':'+item.id):null;
      const validSigns=kind==='Invoice' ? item.original>=0 && item.open>=0 && item.open<=item.original :
        kind==='CreditMemo' || item.kind==='payment' ? item.original<=0 && item.open<=0 && item.open>=item.original : true;
      if(!validSigns)row.unknown=1;
      else if(item.day<coverageStart || ['payment','journalentry','deposit','openingbalance','baddebt'].includes(item.kind))row.excluded=item.open;
      else if(!matched || matched.day!==item.day || matched.customer!==item.customer || !kind)row.unknown=1;
      else if(matched.disposition==='matched' && matched.gross!==null && Number.isSafeInteger(matched.gross) &&
        (kind==='Invoice'?matched.gross>=0:matched.gross<=0)) {
        // Gross comes from Strangers' captured document. The applications must be dated
        // at the close: today's invoice.Balance may include a payment in a later month.
        if(item.open!==0)eligibleOpenItems++;
        row.included=sum(matched.gross,-sum(item.original,-item.open));
        if(matched.gross!==item.original) {
          mismatchedFaces++;
          if(item.day>=periodStart)request(item.customer,[kind,item.id,matched.gross,item.original].join('/'));
        }
      } else if(matched.disposition==='matched')row.unknown=1;
      else row.excluded=item.open;
      if(row.unknown && kind && item.day>=periodStart)request(item.customer,[kind,item.id,item.original,item.open,'unknown'].join('/'));
      localRows.push(row);
    }
    const detailControl=finish(primary,[...detail.customers].map(([customer,amount])=>({customer,included:amount,excluded:0,unknown:0})),
      'receivables','',detail.unidentified);
    const check=finish(primary,localRows,'receivables',
      'Captured gross values for matched open invoices and credits, less applications in the dated QuickBooks detail. Earlier balances, withheld sales and identified adjustments are shown as exclusions.',detail.unidentified);
    result=check.result;differences.push(...check.differences);
    if(detailControl.result.status==='difference') {
      for(const entry of detailControl.differences)request(entry.customerRef,'detail/'+entry.differencePence);
      result.status='incomplete';
      result.explanation+=' The open-item detail disagrees with the QuickBooks summary.';
    }
    if(eligibleOpenItems===0) {
      result.status='incomplete';
      result.comparedPence=null;
      result.differencePence=null;
      result.absoluteDifferencePence=null;
      result.explanation+=' No independently matched open invoice or credit establishes a local closing balance for this month.';
    }
    if(mismatchedFaces) {
      if(result.status==='balanced')result.status='difference';
      result.explanation+=' '+mismatchedFaces+' captured document value'+(mismatchedFaces===1?' differs':'s differ')+' from the dated QuickBooks detail.';
    }
  }
  if(other) {
    const observations=[...other.customers].map(([customer,amount])=>({customer,included:amount,excluded:0,unknown:0}));
    const independent=finish(primary,observations,'receivablesControl','',other.unidentified);
    const comparison=independent.result;
    if(comparison.status!=='incomplete') {
      result.providerControl={status:comparison.status,comparedPence:other.total,differencePence:comparison.differencePence!,
        absoluteDifferencePence:comparison.absoluteDifferencePence!,differenceCustomers:comparison.differenceCustomers};
      differences.push(...independent.differences);
      if(comparison.status==='difference' && result.status==='balanced') {
        result.status='incomplete';
        result.explanation+=' The two QuickBooks summaries disagree on customer balances.';
      }
    }
  }
  return {result,differences,recheck};
}
