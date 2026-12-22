import { PL_COLS, PL_META, PL_NAME, rowsKey, RISK_L, RISK_S, RISK_BANDS, riskBand, riskKeyEl, riskOf } from './plan-format.js';
import { pdfColours as colours } from '../shared/pdf-colours.js';
import { longNow, pdfDate, pdfHeader, pdfTable, allergenItems, ALG_SECTIONS, algKind, algFoodNote, algSummary,
  ALG_COLS, algRows, ALG_KEY } from './allergen-report.js';

// The risk key in a PDF: the formula, both numbered scales, the three bands and the 5×5 grid of scores.
function riskKeyPdf(f){
  f.need(310); // keep the whole key on one page
  f.para("Risk = likelihood × severity: score each from 1 to 5, then multiply.",{size:9.5,bold:true,color:colours.text}).gap(4);
  pdfTable(f,[{l:"Score",w:40,align:"center"},{l:"Likelihood",flex:1},{l:"Severity",flex:1}],
    [0,1,2,3,4].map(i=>[{t:String(i+1),b:true},`${RISK_L[i][0]}: ${RISK_L[i][1].toLowerCase()}`,`${RISK_S[i][0]}: ${RISK_S[i][1].toLowerCase()}`]),{size:8,head:8});
  f.gap(8);
  const fillOf=v=>riskBand(v)[0]+"fill";
  pdfTable(f,[{l:"Risk score",w:90},{l:"Band",w:70},{l:"What to do",flex:1}],RISK_BANDS.map(([c,l,r,a])=>[{t:r,cls:c+"fill",b:true},{t:l,cls:c+"fill",b:true},a]),{size:8,head:8});
  f.gap(8);f.need(120);
  pdfTable(f,[{l:"Likelihood (down) × Severity (across)",w:130},...[1,2,3,4,5].map(s=>({l:`${s} ${RISK_S[s-1][0]}`,w:80,align:"center"}))],
    [5,4,3,2,1].map(l=>[{t:`${l} ${RISK_L[l-1][0]}`,b:true},...[1,2,3,4,5].map(s=>({t:`${l*s} ${riskBand(l*s)[1]}`,cls:fillOf(l*s),b:true}))]),{size:8,head:8,zebra:null});
}

/* ---------- EHO inspection mode ----------
   Everything an Environmental Health Officer usually asks to see, for one site and a chosen period, in one view
   that can be exported as a PDF. Read-only, and open to everyone signed in, so whoever is on shift can show it. */
const IN_RANGES=[["1","Last month"],["2","Last 2 months"],["3","Last 3 months"],["6","Last 6 months"],["12","Last 12 months"],["custom","Choose dates"]];
let IN={range:(()=>{try{return localStorage.getItem("sfbb.inRange")||"1"}catch(e){return"1"}})(),from:"",to:"",data:null,key:"",loading:null,err:""};
function inPeriod(){
  if(IN.range==="custom"){
    const a=$("#inFrom").value,b=$("#inTo").value;
    if(![a,b].every(day=>/^\d{4}-\d{2}-\d{2}$/.test(day)&&day<=today()))return null;
    return a<=b?{from:a,to:b}:{from:b,to:a};
  }
  // N months back to the same day (or the month's last day: a month back from 31 March is 28 or 29 February, not
  // 3 March), then the day after, so the period is exactly the last N months.
  const t=parse(today()),y=t.getFullYear(),mo=t.getMonth()-Number(IN.range),last=new Date(y,mo+1,0).getDate();
  const d=new Date(y,mo,Math.min(t.getDate(),last),12);d.setDate(d.getDate()+1);
  return{from:iso(d),to:today()};
}
function inspectForm(){
  const box=$("#inChips");
  for(const[k,l]of IN_RANGES)box.append(el("button",{type:"button",role:"radio","data-r":k,onclick:()=>{IN.range=k;try{localStorage.setItem("sfbb.inRange",k)}catch(e){}renderInspect()}},l));
  $("#inFrom").value=addDays(today(),-27);$("#inTo").value=today();
  for(const x of["#inFrom","#inTo"]){$(x).max=today();$(x).addEventListener("change",()=>renderInspect())}
  $("#inPdf").addEventListener("click",inspectPdf);
  $("#inMsg").after(el("button",{type:"button",id:"inRetry",class:"btn ghost sm",hidden:true,
    "aria-describedby":"inMsg",onclick:retryInspect},"Retry report"));
  window.addEventListener("online",retryInspect);
  $("#inSection").addEventListener("change", event => {
    const heading = document.getElementById(event.target.value)?.querySelector("h2");
    if (!heading) return;
    heading.focus({preventScroll: true});
    heading.parentElement.scrollIntoView({behavior: diaryScroll(), block: "start"});
    event.target.selectedIndex = 0;
  });
}
function retryInspect(){
  if(!IN.err||IN.errCode==="inspection_large"||S.tab!=="inspect"||diarySessionEnded)return;
  if(document.activeElement===$("#inRetry"))$("#inChips [aria-checked=true]")?.focus({preventScroll:true});
  IN.err="";IN.stale=true;
  renderInspect();
}
async function loadInspect(site,p){
  const key=`${site}|${p.from}|${p.to}`;
  // The same period is kept unless the site's records have changed since (IN.stale): then it's fetched again,
  // still showing what's loaded until the new copy arrives.
  if(IN.key===key&&(IN.loading||IN.err||(IN.data&&!IN.stale)))return;
  if(IN.key!==key)IN.data=null;
  IN.controller?.abort();
  const controller=IN.controller=new AbortController();
  IN.key=key;IN.stale=false;IN.err="";IN.errCode="";
  const get=async(col,from=p.from)=>(await C(col,site).inspectionPeriod(from,p.to,controller.signal)).docs.map(d=>({...d.data(),id:d.id}));
  const job=IN.loading=Promise.all([get("days"),get("weeks",addDays(p.from,-6)),get("reviews"),get("proveit"),get("deliveries")]).then(([days,weeks,reviews,prove,deliveries])=>{
    if(IN.loading!==job)return;
    const inR=d=>d&&d>=p.from&&d<=p.to;
    IN.data={site,from:p.from,to:p.to,days:Object.fromEntries(days.map(d=>[d.id,d])),weeks:weeks.map(w=>({...w,week:w.id})),
      reviews:reviews.filter(r=>inR(r.date)),prove:prove.filter(r=>inR(r.date)),deliveries:deliveries.filter(r=>inR(r.date))};
    IN.loading=null;
    const ids=[];for(const d of days){if(d.signed)ids.push(d.signed.by);if(d.problems)ids.push(d.problems.by);if(d.opening)ids.push(d.opening.by);if(d.closing)ids.push(d.closing.by)}
    resolveNames(ids);
    if(S.tab==="inspect")renderInspect();
  },error=>{
    if(IN.loading!==job)return;
    controller.abort();IN.loading=null;IN.errCode=error?.code;
    IN.err=["inspection_changed","inspection_pending","inspection_large"].includes(error?.code)?error.message:"The report could not be refreshed. Check your connection and retry.";
    if(S.tab==="inspect")renderInspect();
  });
}
// Every section of the report, built once and drawn both on screen and in the PDF.
// A cell is text or {t, cls:"ok"|"warn"|"bad"|"muted", b:bold, tick}.
function inspectSections(R){
  const s=S.settings,cfg=S.cfg,site=curSite(),out=[];
  const inR=d=>d&&d>=R.from&&d<=R.to,atIn=ts=>ts&&inR(dayOf(ts));
  const keys=Object.keys(R.days).sort(),earliest=S.sum[S.site]?.firstDay||keys[0],start=s.startDate||earliest||R.to;
  const first=hardStart(s)||[start,earliest].filter(Boolean).sort()[0];
  const dates=[];for(let d=R.to;d>=R.from&&d>=first;d=addDays(d,-1))dates.push(d);
  const units=[...s.units];
  for(const d of Object.values(R.days))for(const id of Object.keys(d.temps||{}))if(!units.some(u=>u.id===id))units.push({id,name:"Unit "+id,kind:"fridge"});
  const tval=(d,u)=>{const r=d&&d.temps&&d.temps[u.id]&&d.temps[u.id].am;return r&&r.v!=null?Number(r.v):null};

  // Daily diary
  let open=0,complete=0,partial=0,missing=0,readings=0,outOfRange=0;
  const dayRows=[],tempRows=[],actions=[];
  for(const date of dates){
    const d=R.days[date],st=dayStatus(d,cfg,date),cl=closure(d),closed=!!cl||isClosed(date,s)&&!(st.any),before=date<start;
    if(before&&(hardStart(s)||!d))continue;
    if(closed){dayRows.push([pdfDate(date),{t:cl?"Closed: "+cl.reason:"Closed",cls:"muted"},"","","",cl?`Marked by ${fullName(cl.by)}, ${when(cl.at)}`:""]);continue}
    open++;
    if(!d||!st.any){
      if(date===today()){open--;dayRows.push([pdfDate(date),{t:"Today: not started yet",cls:"warn"},"","","",""]);continue}
      missing++;dayRows.push([pdfDate(date),{t:"Not recorded",cls:"bad"},"","","",""]);continue}
    if(st.complete)complete++;else partial++;
    const part=(n,t,by)=>({t:`${n}/${t}${by&&n?" · "+fullName(by):""}`,cls:n>=t?"ok":n?"warn":"bad"});
    const temps=units.map(u=>{const v=tval(d,u);if(v==null)return null;readings++;const c=tempState(u.kind,v);if(c==="bad")outOfRange++;return{u,v,c}}).filter(Boolean);
    dayRows.push([pdfDate(date),part(st.oN,st.oT,d.opening&&d.opening.by),
      {t:temps.length?temps.map(x=>`${x.u.name} ${x.v}°C`).join(", "):"None",cls:temps.some(x=>x.c==="bad")?"bad":temps.length<units.length?"warn":"ok"},
      part(st.cN,st.cT,d.closing&&d.closing.by),
      d.signed?{t:st.needsReview?"Review: "+(d.signed.name||fullName(d.signed.by)):(d.signed.name||fullName(d.signed.by)),cls:st.needsReview?"warn":"ok"}:{t:"Not signed",cls:"bad"},
      d.problems&&d.problems.text?d.problems.text:""]);
    if(units.length)tempRows.push([pdfDate(date),...units.map(u=>{const v=tval(d,u),rr=tlReading(d,u),ch=rr&&(rr.was||rr.amended||rr.late)?" *":"";
      return v==null?{t:"–"+(rr&&rr.was?" *":""),cls:"muted"}:{t:v+"°C"+ch,cls:tempState(u.kind,v)==="bad"?"bad":tempState(u.kind,v)==="warn"?"warn":""}})]);
    for(const x of temps.filter(x=>x.c==="bad"))actions.push({date,area:"Temperature",what:`${x.u.name} read ${x.v}°C (${x.u.kind==="freezer"?"should be −18°C or below":"should be 5°C or below"})`,
      did:d.problems&&d.problems.text?d.problems.text:{t:"No action noted",cls:"bad"},by:d.problems?fullName(d.problems.by):""});
    if(d.problems&&d.problems.text&&!temps.some(x=>x.c==="bad"))actions.push({date,area:"Daily diary",what:"Problem or change noted",did:d.problems.text,by:fullName(d.problems.by)});
  }
  for(const w of R.weeks)if(w.notes&&w.notes.text&&addDays(w.week,6)>=(hardStart(s)||""))actions.push({date:w.week,area:"Week",what:"Weekly note",did:w.notes.text,by:fullName(w.notes.by)});
  for(const r of R.prove.filter(r=>r.pass===false))actions.push({date:r.date,area:"Prove it",what:`${(PROVE[r.method]||{label:r.method}).label}: ${r.food}${r.reading!=null?" "+r.reading+(r.unit==="min"?" min":"°C"):""} failed`,did:r.action||{t:"No action noted",cls:"bad"},by:fullName(r.by)});
  for(const r of R.deliveries){const p=[r.chilled!=null&&r.chilled>8?`chilled ${r.chilled}°C`:"",r.frozen!=null&&r.frozen>-15?`frozen ${r.frozen}°C`:"",r.packaging==="no"?"packaging damaged":"",r.order==="no"?"not what was ordered":""].filter(Boolean);
    if(r.outcome==="rejected"||p.length)actions.push({date:r.date,area:"Delivery",what:`${r.supplier}: ${p.join(", ")||"rejected"}`,did:`${r.outcome==="rejected"?"Rejected":"Accepted"}${r.note?": "+r.note:""}`,by:fullName(r.by)})}
  const maintAll=S.maintenance;
  for(const m of maintAll)if(m.status==="done"&&atIn(m.doneAt))actions.push({date:dayOf(m.doneAt),area:"Maintenance",what:m.title+(m.area?` (${m.area})`:""),did:m.fixNote||"Done",by:fullName(m.doneBy)});
  const inspections=inspSorted(),insp=inspections[0];
  // Corrections belong to the completion period, regardless of which visit found the issue.
  // The separate Last EHO inspection section still shows only the latest visit.
  for(const inspection of inspections)for(const i of(inspection.issues||[])){
    const at=i?.doneAt;
    if(!i?.done)continue;
    if(typeof at==="string"){
      // Keep explicit historical dates/instants, but do not assign a zone to an ambiguous timestamp.
      if(!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(at))continue;
      const day=new Date(at.slice(0,10));
      if(!Number.isFinite(+day)||day.toISOString().slice(0,10)!==at.slice(0,10))continue;
    }else if(typeof at!=="number"||at<=0)continue;
    if(!Number.isFinite(+new Date(at)))continue;
    const date=dayOf(at);
    if(inR(date))actions.push({date,area:"EHO issue",what:i.issue,did:i.fixNote||"Fixed",by:fullName(i.doneBy)});
  }
  actions.sort((a,b)=>b.date.localeCompare(a.date));

  // Cleaning and extra checks
  const taskRows=kind=>S[kind].slice().sort((a,b)=>(a.name||"").localeCompare(b.name||"")).map(t=>{const ts=taskState(t),n=(t.log||[]).filter(e=>atIn(e.at)).length;
    return[t.name,t.how||"",(t.freq||"").replace(/^./,c=>c.toUpperCase()),t.who||"",t.lastAt?lastWhen(t.lastAt,t.lastSet)+", "+fullName(t.lastBy):{t:"Never",cls:"bad"},String(n),{t:ts.overdue?ts.text:"Up to date",cls:ts.overdue?"bad":"ok"}]});
  const overdue=["cleaning","extras"].reduce((k,kind)=>k+S[kind].filter(t=>taskState(t).overdue).length,0);
  // The server scopes training reads by stable account ownership. Filter again for cached data on shared
  // devices, and never describe one person's private records as the full workforce's training status.
  const fullTraining=S.role==="admin",training=S.staff.filter(p=>fullTraining||(S.myUserId&&p.ownerUserId===S.myUserId));
  const onboarding=S.onboarding.filter(p=>fullTraining||p.visibility==="shared-business"||(p.visibility==="employee"&&S.myUserId&&p.ownerUserId===S.myUserId));
  const topics=siteTopics(),trained=training.filter(p=>topics.every(([k])=>p.topics&&p.topics[k])).length;
  const openM=maintAll.filter(m=>m.status!=="done"),urgent=openM.filter(m=>m.priority==="urgent").length;
  const rej=R.deliveries.filter(r=>r.outcome==="rejected").length,pf=R.prove.filter(r=>r.pass===false).length;
  const plansDue=S.plans.filter(d=>reviewState(d).overdue).length;
  const period=`${pdfDate(R.from)} to ${pdfDate(R.to)}`;

  out.push({id:"summary",title:"At a glance",
    stats:[[`${complete}/${open}`,"days fully recorded",missing?"bad":partial?"warn":"ok"],[String(outOfRange),"temperatures out of range",outOfRange?"warn":"ok"],[String(actions.length),"corrective actions"],
      ...(fullTraining?[[`${trained}/${training.length}`,"staff fully trained",trained<training.length?"warn":"ok"]]:[]),[String(R.deliveries.length),`deliveries checked${rej?`, ${rej} rejected`:""}`],[String(overdue),"cleaning & checks overdue now",overdue?"bad":"ok"]],
    facts:[["Site",`Strangers Coffee ${site.name}`],["Address",siteAddr(S.site,s)],["Manager",(s.info&&s.info.manager)||""],["Period",period],
      ["Opening days",WEEKDAYS.filter(([k])=>!s.closedDays.includes(k)).map(([,l])=>l).join(", ")],
      ["Daily diary",`${open} open days: ${complete} complete, ${partial} partly recorded, ${missing} not recorded`],
      ["Temperatures",`${readings} readings, ${outOfRange} out of range · ${units.map(u=>u.name).join(", ")||"no fridges or freezers"}`],
      ["Prove it checks",`${R.prove.length} in the period${pf?`, ${pf} failed`:""}`],
      ["Maintenance",`${openM.length} open${urgent?`, ${urgent} urgent`:""}`],
      ["HACCP & risk",`${S.plans.length} document${S.plans.length===1?"":"s"}${plansDue?`, ${plansDue} due for review`:""}`],
      ["Last EHO inspection",insp?`${pdfDate(insp.inspectionDate)}${insp.rating!=null&&insp.rating!==""?" · rating "+insp.rating:""}`:"None recorded"],
      ...(!fullTraining?[["Training scope","Your own training records only. Admins can access the complete staff training record."]]:[]),
      ["Prepared",`${longNow()} by ${S.myName||"a team member"}`]]});
  out.push({id:"documents",title:"Food safety documents",
    cols:[{l:"Document",flex:2,bold:true},{l:"Type",w:110},{l:"Dated",w:80},{l:"Next review",w:80},{l:"Status",w:110}],
    rows:[...S.plans.slice().sort((a,b)=>(a.title||"").localeCompare(b.title||"")).map(d=>{const rs=reviewState(d);return[d.title||PL_NAME[d.type],PL_NAME[d.type],pdfDate(d.date),pdfDate(d.reviewDate),{t:rs.text,cls:rs.cls}]}),
      ["Allergen matrix","Allergens","","",{t:`${S.allergens.length} menu items`,cls:S.allergens.length?"ok":"bad"}],
      ["Cleaning schedule","Cleaning","","",{t:`${S.cleaning.length} jobs`,cls:S.cleaning.length?"ok":"bad"}],
      ["Supplier list","Suppliers","","",{t:`${S.suppliers.length} suppliers`,cls:S.suppliers.length?"ok":"warn"}],
      [fullTraining?"Staff training records":"Your training records","Training","","",{t:fullTraining?`${training.length} people`:"Your own records only",cls:training.length?"ok":"warn"}],
      ...onboarding.map(d=>[d.title||"Onboarding document",d.category||"Onboarding",pdfDate(d.date),pdfDate(d.reviewDate),""])],
    empty:""});
  out.push({id:"daily",title:"Daily diary",intro:`Opening checks, temperatures, closing checks and sign-off for each day the ${site.name} was open.`,
    cols:[{l:"Date",w:80},{l:"Opening checks",w:120},{l:"Temperatures",flex:1.2},{l:"Closing checks",w:120},{l:"Signed off by",w:100},{l:"Problems & changes",flex:1.5}],rows:dayRows,empty:"No days in this period."});
  if(units.length)out.push({id:"temps",title:"Temperature log",intro:"Fridges 5°C or below (8°C legal maximum). Freezers −18°C or below. * added later, or changed: the original reading, who changed it and why are kept in Records → Temperature log.",
    cols:[{l:"Date",w:80},...units.map(u=>({l:u.name,flex:1,align:"center"}))],rows:tempRows,empty:"No readings in this period."});
  out.push({id:"actions",title:"Corrective actions",intro:"Problems found and what was done about them: diary notes, temperatures out of range, failed Prove it checks, deliveries, maintenance and inspection issues.",
    cols:[{l:"Date",w:80},{l:"Area",w:80},{l:"What happened",flex:1.2},{l:"What was done",flex:1.5},{l:"By",w:90}],
    rows:actions.map(a=>[pdfDate(a.date),a.area,a.what,a.did,a.by]),empty:"No problems recorded in this period."});
  if(cfg.weekly.length)out.push({id:"weekly",title:"End-of-week checks",
    cols:[{l:"Week starting",w:90},{l:"Checks done",w:90},{l:"Signed off by",w:110},{l:"Notes",flex:1}],
    rows:R.weeks.filter(w=>addDays(w.week,6)>=(hardStart(s)||"")).sort((a,b)=>b.week.localeCompare(a.week)).map(w=>{const wl=checksOn(cfg.weekly,addDays(w.week,6)),n=wl.filter(c=>w.items&&w.items[c.id]).length;
      return[pdfDate(w.week),{t:`${n}/${wl.length}`,cls:n>=wl.length?"ok":n?"warn":"bad"},w.signed?{t:(weekNeedsReview(w)?"Review: ":"")+(w.signed.name||fullName(w.signed.by)),cls:weekNeedsReview(w)?"warn":"ok"}:{t:"Not signed",cls:"bad"},w.notes&&w.notes.text||""]}),empty:"No weeks recorded in this period."});
  const tcols=[{l:"Task",flex:1.2,bold:true},{l:"Method",flex:1.6},{l:"How often",w:70},{l:"Who",w:80},{l:"Last done",w:110},{l:"Done in period",w:60,align:"center"},{l:"Status",w:95}];
  out.push({id:"cleaning",title:"Cleaning schedule",cols:tcols,rows:taskRows("cleaning"),empty:"No cleaning jobs listed."});
  if(S.extras.length)out.push({id:"extras",title:"Extra checks",cols:tcols,rows:taskRows("extras"),empty:""});
  out.push({id:"prove",title:"Prove it checks",intro:"Probe checks of cooking, reheating, cooling and hot holding, and thermometer accuracy.",
    cols:[{l:"Date",w:80},{l:"Check",w:120},{l:"Food or equipment",flex:1},{l:"Reading",w:60,align:"center"},{l:"Result",w:55,align:"center"},{l:"Action",flex:1.2},{l:"By",w:90}],
    rows:R.prove.slice().sort((a,b)=>(b.date||"").localeCompare(a.date||"")).map(r=>[pdfDate(r.date),(PROVE[r.method]||{label:r.method}).label,r.food,r.reading==null?"":`${r.reading}${r.unit==="min"?" min":"°C"}`,{t:r.pass?"Pass":"Fail",cls:r.pass?"ok":"bad"},r.action||"",fullName(r.by)]),
    empty:"No Prove it checks in this period."});
  out.push({id:"deliveries",title:"Deliveries",intro:"Chilled 8°C or below (ideally 5°C), frozen −15°C or below (ideally −18°C), packaging undamaged and what was ordered.",
    cols:[{l:"Date",w:72},{l:"Supplier",flex:1,bold:true},{l:"Delivered",flex:1},{l:"Chilled",w:46,align:"center"},{l:"Frozen",w:46,align:"center"},{l:"Packaging",w:58,align:"center"},{l:"Order",w:50,align:"center"},{l:"Outcome",w:60,align:"center"},{l:"Notes",flex:1.3},{l:"By",w:78}],
    rows:R.deliveries.slice().sort((a,b)=>(b.at||0)-(a.at||0)).map(r=>{const tc=(k,v)=>{const x=dlvTempState(k,v);return x?{t:v+"°C",cls:x.cls==="ok"?"":x.cls}:r.noTemp?{t:"n/a",cls:"muted"}:""};
      return[pdfDate(r.date)+(r.at?" "+time(r.at):""),r.supplier,r.items||"",tc("chilled",r.chilled),tc("frozen",r.frozen),{t:r.packaging==="ok"?"OK":"Damaged",cls:r.packaging==="ok"?"":"bad"},{t:r.order==="ok"?"OK":"Wrong",cls:r.order==="ok"?"":"bad"},{t:r.outcome==="rejected"?"Rejected":"Accepted",cls:r.outcome==="rejected"?"bad":"ok"},r.note||"",fullName(r.by)]}),
    empty:"No deliveries recorded in this period."});
  out.push({id:"training",title:fullTraining?"Staff training":"Your training",intro:fullTraining?"The date each person was trained on each safe method.":"Your own training records only. Admins can access the complete staff training record.",
    cols:[{l:"Name",w:110,bold:true},{l:"Role",w:75},{l:"Started",w:65},...topics.map(([,l])=>({l,flex:1,align:"center"}))],
    rows:training.slice().sort((a,b)=>(a.name||"").localeCompare(b.name||"")).map(p=>[p.name,p.role||"",pdfDate(p.start),...topics.map(([k])=>{const t=p.topics&&p.topics[k];return t?{t:pdfDate(t.date),cls:"ok"}:{t:"Not yet",cls:"bad"}})]),
    empty:fullTraining?"No staff training records.":"No training records are linked to your account at this site."});
  out.push({id:"maintenance",title:"Maintenance",intro:"Equipment problems and maintenance jobs: everything still open, and anything reported or finished in the period.",
    cols:[{l:"Reported",w:72},{l:"Job",flex:1.2,bold:true},{l:"Equipment or area",w:95},{l:"Urgency",w:70},{l:"Status",w:110},{l:"What was done",flex:1.2}],
    rows:maintAll.filter(m=>m.status!=="done"||atIn(m.reportedAt)||atIn(m.doneAt)).sort((a,b)=>(b.reportedAt||0)-(a.reportedAt||0)).map(m=>{const pr=mtPri(m.priority);
      return[m.reportedAt?pdfDate(dayOf(m.reportedAt)):"",m.title,m.area||"",{t:pr[1],cls:pr[3]},m.status==="done"?{t:`Done ${m.doneAt?pdfDate(dayOf(m.doneAt)):""}`,cls:"ok"}:{t:"Open"+(m.assignee?` · ${m.assigneeName||fullName(m.assignee)}`:""),cls:pr[0]==="urgent"?"bad":"warn"},m.fixNote||m.details||""]}),
    empty:"No maintenance jobs."});
  out.push({id:"reviews",title:"4-weekly reviews",
    cols:[{l:"Date",w:80},{l:"Signed by",w:100},{l:"Changes and issues",flex:1.4},{l:"Actions taken",flex:1.4}],
    rows:R.reviews.slice().sort((a,b)=>b.date.localeCompare(a.date)).map(r=>[pdfDate(r.date),fullName(r.by),REVIEW_QS.filter(q=>revFlagged(q,r)).map(([k,q])=>`${q} ${r.answers[k].a}`+(r.answers[k].d?": "+r.answers[k].d:"")).join("\n")||"None",r.notes||""]),
    empty:"No 4-weekly reviews in this period."});
  if(algSectionsOn()){
    for(const[k,t]of ALG_SECTIONS){const list=allergenItems().filter(it=>algKind(it)===k),sm=algSummary(list);
      out.push({id:"allergens-"+k,title:`Allergen matrix: ${t}`,intro:(k==="food"?algFoodNote()+" ":"")+`In every item: ${sm.inAll.join(", ")||"none"}. Not used: ${sm.inNone.join(", ")||"none"}.`,
        cols:ALG_COLS(),rows:algRows(list),empty:`No ${t.toLowerCase()} listed.`,matrix:true,after:k==="food"?ALG_KEY:""});}
  }else out.push({id:"allergens",title:"Allergen matrix",intro:"The 14 allergens UK law requires you to declare.",cols:ALG_COLS(),rows:algRows(allergenItems()),empty:"No menu items listed.",matrix:true,after:ALG_KEY});
  out.push({id:"suppliers",title:"Suppliers",
    cols:[{l:"Supplier",flex:1,bold:true},{l:"Supplies",flex:1.2},{l:"Contact",w:90},{l:"Phone",w:85},{l:"Hygiene rating",w:80},{l:"Notes",flex:1.2}],
    rows:S.suppliers.slice().sort((a,b)=>(a.name||"").localeCompare(b.name||"")).map(x=>[x.name,x.supplies||"",x.contact||"",x.phone||"",x.rating||"",x.notes||""]),empty:"No suppliers listed."});
  if(insp)out.push({id:"inspection",title:"Last EHO inspection",
    facts:[["Date",pdfDate(insp.inspectionDate)],["Inspector",[insp.inspector,insp.authority].filter(Boolean).join(", ")],["Visit",insp.visitType],["Rating",insp.rating!=null?String(insp.rating):""],
      ["Scores",insp.scores?[["Food handling",insp.scores.hygiene],["Cleanliness & structure",insp.scores.structure],["Management",insp.scores.management]].filter(x=>x[1]!==""&&x[1]!=null).map(x=>x.join(" ")).join(" · "):""],
      ["Revisit",pdfDate(insp.revisitDate)],["Summary",insp.summary]],
    cols:[{l:"Issue",flex:1.4},{l:"Area",w:80},{l:"Action required",flex:1.4},{l:"Deadline",w:72},{l:"Status",w:120}],
    rows:(insp.issues||[]).map(i=>[i.issue,i.area||"",i.action||"",pdfDate(i.deadline),i.done?{t:`Done${i.doneAt?" "+pdfDate(dayOf(i.doneAt)):""}${i.fixNote?": "+i.fixNote:""}`,cls:"ok"}:{t:"Open",cls:"bad"}]),empty:"No issues recorded."});
  for(const d of S.plans.slice().sort((a,b)=>(a.type||"").localeCompare(b.type||"")||(a.title||"").localeCompare(b.title||""))){
    const k=d.type,cols=PL_COLS[k];if(!cols)continue;
    out.push({id:"plan-"+d.id,title:d.title||PL_NAME[k],plan:true,intro:PL_NAME[k],riskKey:k==="risk",
      facts:PL_META[k].map(([f,l,t])=>[l,t==="date"?pdfDate(d[f]):d[f]]).concat([["Notes",d.notes]]),
      cols:cols.map(([f,l,t])=>({l,flex:t==="w-l"?1.6:t==="w-m"?1.2:t==="w-s"?0.9:0.55,align:t==="chk"||t==="num"||t==="rate"?"center":undefined})),
      rows:(d[rowsKey(k)]||[]).map(r=>cols.map(([f,,t])=>t==="chk"?(r[f]?{t:"Yes",b:true}:""):t==="rate"?(()=>{const x=riskOf(r);return{t:x.text,cls:x.cls}})():t==="date"?pdfDate(r[f]):(r[f]==null||r[f]===0?"":String(r[f])))),
      empty:"No rows."});
  }
  return out;
}
const inCls=c=>c&&typeof c==="object"?c:{t:c==null?"":String(c)};
// Section subscriptions return at most 2,000 visible documents. At that boundary the
// snapshot cannot prove it holds the whole list, including for the signed-in staff member.
const inspectionLists={
  maintenance:"maintenance records",cleaning:"cleaning schedules",extras:"extra checks",allergens:"allergen records",
  suppliers:"suppliers",plans:"HACCP and risk plans",inspections:"inspection records",staff:"training records",onboarding:"onboarding records",
};
function unverifiedInspectionList(){
  return Object.keys(inspectionLists).find(key=>S[key].length>=2000);
}
function renderInspect(){
  const box=$("#inReport");if(!box||S.tab!=="inspect"||diarySessionEnded)return;
  if(!DIARY_DATA.inspect.every(key=>diaryLoading.ready.has(key))){
    $("#inPdf").disabled=true;$("#inRetry").hidden=true;box.replaceChildren();$("#inJump").hidden=true;return;
  }
  selectDiaryRadio($("#inChips"),button=>button.dataset.r===IN.range);
  $("#inCustom").hidden=IN.range!=="custom";
  const p=inPeriod();
  $("#inSub").textContent=p?`${pdfDate(p.from)} to ${pdfDate(p.to)} · ${curSite().name}`:"Choose a start and end date up to today.";
  if(!p||!S.db){box.replaceChildren();box.setAttribute("aria-busy","false");$("#inMsg").textContent="";$("#inRetry").hidden=true;$("#inJump").hidden=true;$("#inPdf").disabled=true;return}
  const limited=unverifiedInspectionList();
  if(limited){
    clear();box.replaceChildren();box.setAttribute("aria-busy","false");
    $("#inMsg").textContent=`The site list for ${inspectionLists[limited]} reached 2,000 entries. Its full contents cannot be verified for this report. PDF export is unavailable.`;
    $("#inRetry").hidden=true;$("#inJump").hidden=true;$("#inPdf").disabled=true;return;
  }
  loadInspect(S.site,p);
  const R=IN.data&&IN.key===`${S.site}|${p.from}|${p.to}`?IN.data:null;
  $("#inPdf").disabled=!R||!!IN.err||!!IN.loading;
  $("#inMsg").textContent=IN.err?(R?"Showing the last loaded report. ":"")+IN.err:IN.loading?(R?"Updating the report…":"Gathering the records…"):"";
  $("#inRetry").hidden=!IN.err||IN.errCode==="inspection_large";
  box.setAttribute("aria-busy",String(!R&&!IN.err));
  if(!R){box.replaceChildren(...(IN.err?[]:[SC.skeleton({label:"Gathering the records…"})]));$("#inJump").hidden=true;return}
  const secs=inspectSections(R);
  const picker = $("#inSection");
  const sections = secs.filter(section => !section.plan);
  const firstPlan = secs.find(section => section.plan);
  if (firstPlan) sections.push({id: firstPlan.id, title: "HACCP & risk"});
  if (sections.length !== picker.options.length - 1 || sections.some((section, i) =>
    picker.options[i + 1]?.value !== "in-" + section.id || picker.options[i + 1]?.text !== section.title)) {
    picker.replaceChildren(new Option("Jump to a section…", ""),
      ...sections.map(section => new Option(section.title, "in-" + section.id)));
  }
  $("#inJump").hidden = !sections.length;
  box.replaceChildren(...secs.map(x=>{
    const sec=el("section",{class:"panel inrep",id:"in-"+x.id});
    sec.append(el("h2",{text:x.title,tabindex:"-1"}));
    if(x.intro)sec.append(el("p",{class:"note",text:x.intro}));
    if(x.stats)sec.append(el("div",{class:"instats"},...x.stats.map(([n,l,c])=>el("div",{class:"stat glass"},el("b",{class:c||"",text:n}),el("span",{text:l})))));
    if(x.facts)sec.append(xfacts(x.facts.filter(f=>f[1]))); 
    if(x.cols){
      if(!x.rows.length){if(x.empty)sec.append(el("p",{class:"by",text:x.empty}))}
      else{
        const actions=x.id==="actions";
        const role=name=>actions?{role:name}:{};
        const head=el("tr",role("row"),...x.cols.map(c=>el("th",{...role("columnheader"),class:(c.rotate?"al ":"")+(c.align==="center"?"c":""),text:c.l})));
        const tb=el("tbody",role("rowgroup"),...x.rows.map(r=>el("tr",role("row"),...r.map((c,i)=>{c=inCls(c);
          const col=x.cols[i],value=c.tick?el("span",{class:"y",title:col.l,text:"●"}):c.t;
          const attrs={...role("cell"),class:[col.align==="center"?"c":"",c.cls?"is-"+c.cls:"",c.b||col.bold?"b":""].filter(Boolean).join(" ")};
          return actions?el("td",attrs,el("span",{class:"in-action-label","aria-hidden":"true",text:col.l}),el("span",{class:"in-action-value"},value)):el("td",attrs,value);
        }))));
        sec.append(el("div",{class:"scroll"},el("table",{...role("table"),class:"rep"+(x.matrix?" matrix":"")},el("thead",role("rowgroup"),head),tb)));
      }
    }
    if(x.riskKey)sec.append(riskKeyEl());
    if(x.after)sec.append(el("p",{class:"note",text:x.after}));
    return sec;
  }));
}
function inspectPdf(){
  const p=inPeriod(),R=IN.data;if(!p||!R||IN.err||IN.loading||unverifiedInspectionList())return;
  const P=window.DiaryPDF,site=curSite(),secs=inspectSections(R);
  const doc=P.create({landscape:true,title:`EHO inspection records - Strangers Coffee ${site.name}`,author:S.myName});
  const f=new P.Flow(doc,{footer:`Strangers Coffee ${site.name} · EHO inspection records ${pdfDate(R.from)} to ${pdfDate(R.to)} · made ${longNow()}`,
    header:pdfHeader("Food safety records",[`Strangers Coffee ${site.name} · ${siteAddr(S.site,S.settings)}`,`Period: ${pdfDate(R.from)} to ${pdfDate(R.to)} · Safer Food, Better Business diary and records`])});
  // Contents
  f.heading("Contents",{size:13}).para(secs.map((x,i)=>`${i+1}. ${x.title}${x.plan?` (${x.intro})`:""}`).join("\n"),{size:9});
  f.gap(6);
  secs.forEach((x,i)=>{
    if(x.plan||x.id==="allergens"||x.id==="allergens-drink"||x.id==="allergens-food")f.startPage(false);
    f.heading(`${i+1}. ${x.title}`,{size:13});
    if(x.intro)f.para(x.intro,{size:8.5,color:colours.quiet}).gap(4);
    if(x.stats)f.facts(x.stats.map(([n,l])=>[n,l]),{labelW:70,size:10});
    if(x.facts){if(x.stats)f.gap(6);f.facts(x.facts.filter(r=>r[1]),{size:9})}
    if(x.cols){if(x.facts||x.stats)f.gap(6);
      if(x.rows.length)pdfTable(f,x.cols,x.rows,x.matrix?{rotateHead:true,headH:96,size:8}:{size:7.8,head:7.5});
      else if(x.empty)f.para(x.empty,{size:9,color:colours.quiet});
    }
    if(x.riskKey)riskKeyPdf(f.gap(8));
    if(x.after)f.gap(6).para(x.after,{size:8,color:colours.quiet});
    f.gap(14);
  });
  P.save(f.finish(),`EHO inspection records - Strangers ${site.name} - ${R.from} to ${R.to}.pdf`);
}

export function clear() {
  IN.controller?.abort();
  IN.key=""; IN.data=null; IN.loading=null; IN.err="";
}
export function markStale() {
  IN.stale=true;
  if (S.tab==="inspect") renderDiaryFeature();
}
export { inspectForm as init, renderInspect as render };
