// Records that ask for their own snapshots when staff open them.

/* ---------- prove it ---------- */
function fillProve(){
  const sel=$("#pMethod"),cur=sel.value;sel.replaceChildren();
  for(const[k,r]of Object.entries(PROVE))if(!S.settings.proveOff.includes(k))sel.append(el("option",{value:k},r.label));
  if(!sel.options.length)sel.append(el("option",{value:"other"},PROVE.other.label));
  if([...sel.options].some(o=>o.value===cur))sel.value=cur;
  const box=$("#pMethods"),focused=box.contains(document.activeElement);box.replaceChildren();
  for(const o of sel.options)box.append(el("button",{type:"button",role:"radio","data-method":o.value,
    onclick:()=>{sel.value=o.value;fillProve()}},o.textContent));
  selectDiaryRadio(box,button=>button.dataset.method===sel.value,focused);
  sel.dispatchEvent(new Event("change"));
}
function proveReadingError(rule,value){
  if(value==null)return rule.manual?"":"Enter the reading.";
  if(!Number.isFinite(value))return "Enter a number for the reading.";
  if(rule.unit==="min"&&value<0)return "Enter a cooling time of zero minutes or more.";
  return "";
}
// The pass/fail result, worked out as the reading is typed.
function proveLive(){
  const m=$("#pMethod").value,r=PROVE[m],box=$("#pResult");if(!r)return;
  const reading=$("#pReading"),raw=reading.value.trim(),v=raw===""?null:Number(raw);
  const error=proveReadingError(r,v);
  if(reading.hasAttribute("aria-invalid")){
    $("#pMsg").textContent=error;
    if(!error){reading.removeAttribute("aria-invalid");reading.removeAttribute("aria-describedby")}
  }
  const pass=error?null:proveResult(m,v,$("#pManual").value);
  box.hidden=pass==null||(r.manual&&raw===""&&!$("#pAction").value);
  if(box.hidden)return;
  box.className="result "+(pass?"ok":"bad");
  box.replaceChildren(el("span",{class:"badge "+(pass?"done":"bad")},svgi(ICON[pass?"check":"warn"])),
    el("span",{text:pass?"Pass":r.manual?"Fail: say what you did about it":`Fail: ${r.hint.replace(/^Pass /,"needs to be ").replace(/\..*$/,"")}. Say what you did about it.`}));
}
function proveForm(){
  const sel=$("#pMethod"),button=$("#pSave"),msg=$("#pMsg");
  msg.setAttribute("role","status");
  const fields=["#pFood","#pReading","#pAction"];
  let saving=false,edited=0,lastMethod=sel.value;
  for(const field of [...fields,"#pDate","#pManual"])$(field).addEventListener("input",()=>{edited++});
  sel.addEventListener("change",()=>{if(sel.value!==lastMethod){lastMethod=sel.value;edited++}});
  $("#pDate").value=today();
  const upd=()=>{const r=PROVE[sel.value];if(!r)return;$("#pReadLbl").textContent=r.unit==="min"?"Minutes":`Reading (${r.unit||"°C"})`;$("#pHint").textContent=r.hint;$("#pManualWrap").hidden=!r.manual;proveLive()};
  sel.addEventListener("change",upd);fillProve();
  for(const x of["#pReading","#pManual"])$(x).addEventListener("input",proveLive);
  button.addEventListener("click",async()=>{
    if(saving||ro())return;
    const m=sel.value,raw=$("#pReading").value.trim(),v=raw===""?null:Number(raw);
    const food=$("#pFood").value.trim();
    if(!food){msg.textContent="Say what food or equipment you checked.";$("#pFood").focus();return}
    const error=proveReadingError(PROVE[m],v);
    if(error){
      const reading=$("#pReading");msg.textContent=error;
      reading.setAttribute("aria-invalid","true");reading.setAttribute("aria-describedby",msg.id);
      reading.focus();return;
    }
    const pass=proveResult(m,v,$("#pManual").value);
    if(pass===false&&!$("#pAction").value.trim()){msg.textContent="It failed: write what you did about it before saving.";$("#pAction").focus();return}
    const rec={date:$("#pDate").value||today(),method:m,food,reading:v,unit:PROVE[m].unit||"°C",pass,action:$("#pAction").value.trim(),by:S.me,at:Date.now()};
    const site=S.site,state=diaryLoading,route=diaryRouteGeneration,submitted=edited,label=button.textContent;
    const current=()=>!diarySessionEnded&&S.me===rec.by&&S.site===site&&diaryLoading===state;
    const visible=()=>current()&&S.tab==="prove"&&diaryRouteGeneration===route;
    saving=true;button.disabled=true;button.textContent="Saving…";msg.textContent="";
    try{
      const ref=await C("proveit",site).add(rec);
      if(current()&&edited===submitted){
        for(const field of fields)$(field).value="";
        proveLive();
      }
      if(visible())toast(pass?`Saved: ${food} passed`:`Saved: ${food} failed, action recorded`,ref?["Undo",async()=>{
        if(!visible()||ro())return;
        try{await ref.delete();if(visible())toast("Record removed")}catch(e){if(visible())fail(e)}
      }]:null);
    }catch(e){if(visible())fail(e)}
    finally{saving=false;if(!diarySessionEnded){button.disabled=false;button.textContent=label}}
  });
}
function resetProve(){
  for(const field of ["#pFood","#pReading","#pAction"])$(field).value="";
  $("#pMsg").textContent="";
  const reading=$("#pReading");reading.removeAttribute("aria-invalid");reading.removeAttribute("aria-describedby");
  $("#pDate").value=today();$("#pManual").value="pass";$("#pMethod").selectedIndex=-1;
  fillProve();
}
// A record as loaded (with its id) back into the shape that's saved, for Undo after a delete.
const storableRec=r=>{const o={...r};delete o.id;return o};
// Keep long logs quick to open, and let staff reach every record returned for this site.
function renderRecordHistory(box,records,moreLabel,empty,appendRecord){
  const batch=50,visit=String(diaryRouteGeneration);
  const limit=box.dataset.visit===visit?Number(box.dataset.limit):batch;
  const focused=box.contains(document.activeElement)?document.activeElement:null;
  const focusId=focused?.closest("[data-record-id]")?.dataset.recordId;
  const focusIndex=focusId?records.findIndex(record=>record.id===focusId):-1;
  const focusedMore=focused?.hasAttribute("data-earlier-records");
  box.dataset.visit=visit;box.replaceChildren();
  if(!records.length){box.dataset.limit=batch;box.append(empty);return}
  let shown=0;
  const more=el("button",{type:"button",class:"btn ghost","data-earlier-records":"",onclick:()=>{
    if(!more.isConnected||diarySessionEnded||visit!==String(diaryRouteGeneration))return;
    appendUntil(shown+batch)?.querySelector(".xmain").focus({preventScroll:true});
  }},moreLabel);
  const count=el("span",{class:"by"});
  const footer=el("div",{class:"row spread record-history-paging"},count,more);
  function appendUntil(limit){
    box.dataset.limit=limit;
    footer.remove();
    let first=null;
    const ids=[];
    for(const end=Math.min(limit,records.length);shown<end;shown++){
      const record=records[shown],row=appendRecord(record);
      row.dataset.recordId=record.id;
      first??=row;
      ids.push(record.by);
    }
    if(shown<records.length){
      count.textContent=`Showing ${shown} of ${records.length}`;
      box.append(footer);
    }
    resolveNames(ids);
    return first;
  }
  appendUntil(Math.max(limit,focusIndex+1));
  // Live updates rebuild summaries. Keep keyboard users on the same record or paging control.
  if(focusId){
    const row=box.querySelector(`[data-record-id="${CSS.escape(focusId)}"]`);
    const action=focused.matches(".danger")&&row?.querySelector(".danger");
    (action||row?.querySelector(".xmain"))?.focus({preventScroll:true});
  }else if(focusedMore){
    const last=box.querySelectorAll(".xmain");
    (more.isConnected?more:last[last.length-1])?.focus({preventScroll:true});
  }
}

function renderProve(){
  const box=$("#pList");
  const recs=[...S.prove].sort((a,b)=>(b.date||"").localeCompare(a.date||"")||(b.at||0)-(a.at||0));
  const fails=recs.filter(r=>r.pass===false).length;
  const p=$("#pPill");p.textContent=`${recs.length} record${recs.length===1?"":"s"}${fails?` · ${fails} failed`:""}`;p.className="pill "+(fails?"warn":recs.length?"ok":"");
  renderRecordHistory(box,recs,"Show earlier checks",el("div",{class:"empty",text:"No records yet. Start with a probe thermometer check and the core temperature of something you cook or reheat."}),r=>{
    const rule=PROVE[r.method]||{label:r.method};
    const row=xrow("p"+r.id,{
      title:r.food,sub:`${rule.label} · ${short(r.date)}`,
      right:[el("span",{class:"res",text:r.reading==null?"":`${r.reading}${r.unit==="min"?" min":"°"}`}),el("span",{class:"pill "+(r.pass?"ok":"bad"),text:r.pass?"Pass":"Fail"})],
      details:()=>{
        const facts=xfacts([["Action",r.action],["Recorded by",nameOf(r.by)+(r.at?", "+when(r.at):"")],["Rule",rule.hint]]);
        if(ro())return [facts];
        const del=el("button",{class:"btn ghost sm danger",type:"button"},"Delete this record");
        armDelete(del,"Delete this record",async()=>{
          const ref=D("proveit",r.id),visit=diaryRouteGeneration;
          const current=()=>!diarySessionEnded&&S.tab==="prove"&&visit===diaryRouteGeneration;
          const onError=e=>{if(current())fail(e)};
          del.disabled=true;
          if(await save(()=>ref.delete(),onError)&&current())
            toast(`Deleted: ${r.food}, ${short(r.date)}`,["Undo",()=>{if(current())return save(()=>ref.set(storableRec(r)),onError)}]);
          else if(del.isConnected)del.disabled=false;
        });
        return [facts,el("div",{class:"row"},del)];
      }});
    box.append(row);return row;
  });
  $("#pFormPanel").hidden=ro();
}

/* ---------- fire safety records (admins) ----------
   Every site's fire safety checks in one place, like the temperature log: what's overdue now at each site, and every
   time a check was done (each check keeps its last 30 entries), newest first, for one site or all of them. Read from
   each site's fire collection (subscribeFireAll in start.js); ticking checks off stays on each site's Fire safety log. */
const FL_RANGES=[["28","Last 4 weeks"],["91","Last 3 months"],["365","Last 12 months"],["all","Everything"]];
let FL={site:"all",range:(()=>{try{return localStorage.getItem("sfbb.flRange")||"91"}catch(e){return"91"}})()};
function fireLogForm(){
  const sites=$("#flSites"),chips=$("#flChips");if(!sites||!chips)return;
  for(const[k,l]of[["all","All sites"],...SITES.map(x=>[x.id,x.name])])sites.append(el("button",{type:"button",role:"radio","data-s":k,onclick:()=>{FL.site=k;renderFireLog()}},l));
  for(const[k,l]of FL_RANGES)chips.append(el("button",{type:"button",role:"radio","data-r":k,onclick:()=>{FL.range=k;try{localStorage.setItem("sfbb.flRange",k)}catch(e){}renderFireLog()}},l));
}
function renderFireLog(){
  const box=$("#flList");if(!box||S.tab!=="firelog")return;
  subscribeFireAll();
  selectDiaryRadio($("#flSites"),button=>button.dataset.s===FL.site);
  selectDiaryRadio($("#flChips"),button=>button.dataset.r===FL.range);
  const sites=SITES.filter(x=>FL.site==="all"||x.id===FL.site),waiting=sites.filter(x=>!S.fireAll?.[x.id]);
  // A subtotal while one site is still loading can make overdue checks disappear.
  if(waiting.length){
    const names=waiting.map(x=>x.name).join(", ");
    $("#flStats").replaceChildren();
    box.replaceChildren(el("div",{class:"empty glass",role:"status",text:diaryOffline||waiting.some(x=>S.fireFailed?.has(x.id))?
      `Couldn't load fire safety checks for ${names}. Check your connection or select a different site.`:
      `Loading fire safety checks for ${names}…`}));
    return;
  }
  const t=today(),from=FL.range==="all"?"":addDays(t,-(Number(FL.range)-1)),ids=[];
  const checks=sites.flatMap(x=>(S.fireAll&&S.fireAll[x.id]||[]).map(f=>({f,site:x.id})));
  const overdue=checks.map(c=>({...c,st:taskState(c.f)})).filter(c=>c.st.overdue).sort((a,b)=>(a.f.lastAt||0)-(b.f.lastAt||0));
  const entries=checks.flatMap(c=>(c.f.log||[]).map(e=>({e,f:c.f,site:c.site,day:dayOf(e.at)}))).filter(x=>!from||x.day>=from).sort((a,b)=>b.e.at-a.e.at);
  box.replaceChildren();
  const stat=(n,l,c)=>el("div",{class:"stat glass"},el("b",{class:c||"",text:n}),el("span",{text:l}));
  $("#flStats").replaceChildren(stat(String(entries.length),entries.length===1?"check done":"checks done"),stat(String(overdue.length),"overdue now",overdue.length?"bad":"ok"),stat(String(checks.length),checks.length===1?"check set up":"checks set up"));
  const where=x=>FL.site==="all"?siteOf(x).name:"";
  if(overdue.length){
    box.append(el("div",{class:"label bad",text:`Overdue now · ${overdue.length}`}));
    box.append(el("div",{class:"list glass"},...overdue.map(({f,site,st})=>{if(f.lastBy)ids.push(f.lastBy);
      return xrow("fl"+site+f.id,{title:f.name,sub:[where(site),(f.freq||"").replace(/^./,c=>c.toUpperCase()),f.lastAt?`last ${lastWhen(f.lastAt,f.lastSet)}, ${fullName(f.lastBy)}`:"never done"].filter(Boolean).join(" · "),
        right:[el("span",{class:"pill bad",text:st.overdue?st.text.replace(/^Not done yet · /,"").replace(/^Overdue by (\d+) days?$/,"$1d late"):st.text}),
          el("button",{class:"btn ghost sm",type:"button","aria-label":`Open the ${siteOf(site).name}'s fire safety log`,onclick:()=>{if(site!==S.site)switchSite(site);if(S.site===site)show("fire")}},"Open")]})})));
  }
  box.append(el("div",{class:"label",text:`Checks done · ${entries.length}`}));
  if(!entries.length){box.append(el("div",{class:"empty glass",text:checks.length?"No fire safety checks were recorded as done in this period.":`No fire safety checks are set up${FL.site==="all"?" at any site":` at the ${siteOf(FL.site).name}`}. Add them in each site's Fire safety log.`}));resolveNames(ids);return}
  let day="",list=null;
  for(const x of entries.slice(0,600)){
    if(x.day!==day){day=x.day;list=el("div",{class:"list glass"});box.append(el("div",{class:"label",text:day===t?"Today":day===addDays(t,-1)?"Yesterday":nice(day)}),list)}
    ids.push(x.e.by);
    list.append(xrow("fle"+x.site+x.f.id+x.e.at,{title:x.f.name,sub:[where(x.site),fullName(x.e.by),x.e.note].filter(Boolean).join(" · "),
      right:[el("span",{class:"pill",text:x.e.set?"Date entered":time(x.e.at)})]}));
  }
  if(entries.length>600)box.append(el("p",{class:"note",text:`Showing the latest 600 of ${entries.length}. Choose a shorter period or one site to see the rest.`}));
  resolveNames(ids);
}

/* ---------- deliveries ----------
   SFBB "Delivery" safe method: chilled food 8°C or below (ideally 5°C), frozen −15°C or below (ideally −18°C),
   packaging undamaged, and what you ordered. Today's date and the time are added automatically. */
const DV={supplier:"",other:false,packaging:"",order:""};
let deliverySave=null;
function deliveryFormPending(pending){
  for(const id of ["#dvAccept","#dvReject"]){const b=$(id);if(b)b.disabled=pending}
  // Keep the in-flight draft identical to the submitted one without changing individual
  // disabled states (in particular the chilled/frozen inputs) or blocking the status and site controls.
  for(const group of document.querySelectorAll("#dvFormPanel > :is(#dvSup,#dvOtherWrap,.fields,.toggles,.qa)"))group.inert=pending;
}
function delivForm(){
  // The saved value is always "ok" (fine) or "no" (a problem). "Any damage to packaging?" is asked the other way
  // round, so its Yes records a problem.
  const yn=(key,box)=>{box.replaceChildren();
    for(const[v,l]of key==="packaging"?[["no","Yes"],["ok","No"]]:[["ok","Yes"],["no","No"]]){
      const b=el("button",{type:"button","aria-pressed":String(DV[key]===v),onclick:()=>{
        DV[key]=v;
        for(const option of box.querySelectorAll("button"))option.setAttribute("aria-pressed",String(option===b));
        dlvVerdict();
      }},l);box.append(b)
    }};
  yn("packaging",$("#dvPack"));yn("order",$("#dvOrder"));
  for(const k of["chilled","frozen"])$("#dv_"+k).addEventListener("input",dlvVerdict);
  $("#dvNoTemp").addEventListener("change",()=>{for(const k of["chilled","frozen"]){$("#dv_"+k).disabled=$("#dvNoTemp").checked;if($("#dvNoTemp").checked)$("#dv_"+k).value=""}dlvVerdict()});
  $("#dvAccept").addEventListener("click",()=>saveDelivery("accepted"));
  $("#dvReject").addEventListener("click",()=>saveDelivery("rejected"));
  resetDelivery();
}
function resetDelivery(){
  deliverySave=null;deliveryFormPending(false);
  Object.assign(DV,{supplier:"",other:false,packaging:"",order:""});
  for(const x of["#dvOther","#dvItems","#dvNote","#dv_chilled","#dv_frozen"]){const n=$(x);if(n){n.value="";n.disabled=false}}
  if($("#dvNoTemp"))$("#dvNoTemp").checked=false;
  if($("#dvDate"))$("#dvDate").value=today();
  if($("#dvMsg"))$("#dvMsg").textContent="";
  if($("#dvPack")){for(const b of document.querySelectorAll("#dvPack button,#dvOrder button"))b.setAttribute("aria-pressed","false");renderDvSuppliers();dlvVerdict()}
}
function renderDvSuppliers(){
  const box=$("#dvSup");if(!box)return;const focused=box.contains(document.activeElement);box.replaceChildren();
  const names=[...new Set(S.suppliers.map(s=>s.name).filter(Boolean))].sort((a,b)=>a.localeCompare(b));
  for(const nm of names)box.append(el("button",{type:"button",role:"radio","data-supplier":nm,
    onclick:()=>{DV.supplier=nm;DV.other=false;renderDvSuppliers()}},nm));
  box.append(el("button",{type:"button",role:"radio",onclick:()=>{DV.other=true;DV.supplier="";renderDvSuppliers();$("#dvOther").focus()}},names.length?"Other supplier":"Type a supplier"));
  selectDiaryRadio(box,button=>DV.other?!button.hasAttribute("data-supplier"):button.dataset.supplier===DV.supplier,focused);
  $("#dvOtherWrap").hidden=!DV.other;
  $("#dvSupNote").hidden=names.length>0;
}
function dlvProblems(){
  const p=[];
  for(const k of["chilled","frozen"]){const s=dlvTempState(k,$("#dv_"+k).value);if(s&&s.cls==="bad")p.push(DLV_TEMP[k].label.toLowerCase()+" too warm")}
  if(DV.packaging==="no")p.push("packaging damaged");
  if(DV.order==="no")p.push("not what was ordered");
  return p;
}
function dlvVerdict(){
  for(const k of["chilled","frozen"]){const s=dlvTempState(k,$("#dv_"+k).value),o=$("#dv_"+k+"_st");o.hidden=!s;if(s){o.className="pill "+s.cls;o.textContent=s.text}}
  const p=dlvProblems(),r=$("#dvResult");
  r.hidden=!p.length;if(p.length){r.className="result bad";r.replaceChildren(svgi(ICON.warn),el("span",{text:`Reject, or write what you did: ${p.join(", ")}.`}))}
}
async function saveDelivery(outcome){
  if(ro()||deliverySave)return;
  const msg=$("#dvMsg");
  const supplier=(DV.other?$("#dvOther").value:DV.supplier).trim();
  if(!supplier){msg.textContent="Choose the supplier first.";return}
  const num=k=>{const v=$("#dv_"+k).value;return v===""?null:Number(v)};
  const chilled=num("chilled"),frozen=num("frozen"),noTemp=$("#dvNoTemp").checked;
  if([chilled,frozen].some(v=>v!=null&&!isFinite(v))){msg.textContent="Check the temperature: use numbers only, with − for below zero.";return}
  if(!noTemp&&chilled==null&&frozen==null){msg.textContent="Enter the chilled or frozen temperature, or tick “No chilled or frozen food”.";return}
  if(!DV.packaging||!DV.order){msg.textContent="Answer both questions: damage to packaging, and whether it's what you ordered.";return}
  const note=$("#dvNote").value.trim(),p=dlvProblems();
  if(outcome==="rejected"&&!note){msg.textContent="Write why it was rejected and what happens next.";$("#dvNote").focus();return}
  if(outcome==="accepted"&&p.length&&!note){msg.textContent=`Something failed (${p.join(", ")}). Reject it, or write why you accepted it.`;$("#dvNote").focus();return}
  const sup=S.suppliers.find(s=>s.name===supplier);
  const now=Date.now(),date=$("#dvDate").value||today();
  const v={date,at:now,supplier,supplierId:sup?sup.id:null,items:$("#dvItems").value.trim(),chilled,frozen,noTemp,
    packaging:DV.packaging,order:DV.order,outcome,note,by:S.me};
  // Both choices create a new record, so neither may fire twice for the same draft.
  // A site change resets the form; the old acknowledgement then belongs to that site only.
  const button=$(outcome==="accepted"?"#dvAccept":"#dvReject");
  const pending={site:S.site,by:S.me,route:diaryRouteGeneration,hadFocus:document.activeElement===button};
  deliverySave=pending;deliveryFormPending(true);msg.textContent="Saving delivery…";
  const current=()=>deliverySave===pending&&!diarySessionEnded&&S.me===pending.by&&S.site===pending.site;
  const visible=()=>S.tab==="deliveries"&&diaryRouteGeneration===pending.route;
  let refused=false;
  try{
    await C("deliveries",pending.site).add(v);
    if(current()){
      resetDelivery();
      if(visible())toast(`${supplier}: delivery ${outcome}`);
    }
  }catch(e){
    refused=true;
    if(current()){
      msg.textContent="Couldn't save the delivery. Try again.";
      if(visible())fail(e);
    }
  }finally{
    if(current()){
      deliverySave=null;deliveryFormPending(false);
      if(refused&&pending.hadFocus&&visible()&&!ro()&&document.activeElement===document.body)button.focus({preventScroll:true});
    }
  }
}
function renderDeliveries(){
  const box=$("#dvList");if(!box)return;
  renderDvSuppliers();
  const recs=[...S.deliveries].sort((a,b)=>(b.date||"").localeCompare(a.date||"")||(b.at||0)-(a.at||0));
  const rj=recs.filter(r=>r.outcome==="rejected").length;
  const p=$("#dvPill");p.textContent=`${recs.length} recorded${rj?` · ${rj} rejected`:""}`;p.className="pill "+(rj?"warn":recs.length?"ok":"");
  let cur=null,grp=null;
  renderRecordHistory(box,recs,"Show earlier deliveries",el("div",{class:"empty glass",text:"No deliveries recorded yet. Check each one as it arrives, then Accept or Reject it above."}),r=>{
    if(r.date!==cur){cur=r.date;grp=el("div",{class:"list glass"});box.append(el("div",{class:"label",text:r.date===today()?"Today":longDate(r.date)}),grp)}
    const temps=[r.chilled!=null?`chilled ${r.chilled}°C`:"",r.frozen!=null?`frozen ${r.frozen}°C`:"",r.noTemp?"no chilled or frozen":""].filter(Boolean).join(", ");
    const row=xrow("d"+r.id,{
      title:r.supplier,sub:[r.at?time(r.at):"",r.items,temps].filter(Boolean).join(" · "),
      right:[el("span",{class:"pill "+(r.outcome==="rejected"?"bad":"ok"),text:r.outcome==="rejected"?"Rejected":"Accepted"})],
      details:()=>{
        const facts=xfacts([["Delivered",r.items],["Chilled",r.chilled!=null?dlvTempState("chilled",r.chilled).text:""],["Frozen",r.frozen!=null?dlvTempState("frozen",r.frozen).text:""],
        ["Temperatures",r.noTemp?"No chilled or frozen food":""],["Packaging",r.packaging==="ok"?"Not damaged":"Damaged"],["Order",r.order==="ok"?"What we ordered":"Not what we ordered"],
        [r.outcome==="rejected"?"Why rejected":"Note",r.note],["Checked by",nameOf(r.by)+(r.at?", "+when(r.at):"")]]);
        if(ro())return [facts];
        const del=el("button",{class:"btn ghost sm danger",type:"button"},"Remove record");
        armDelete(del,"Remove record",()=>save(()=>D("deliveries",r.id).delete()));
        return [facts,el("div",{class:"row"},del)];
      }});
    grp.append(row);return row;
  });
  $("#dvFormPanel").hidden=ro();
}

export const prove={init:()=>{minusIn("#pReading");proveForm();fillProve()},render:renderProve,refreshFields:fillProve,clear:resetProve};
export const deliveries={init:()=>{minusIn("#dv_chilled");minusIn("#dv_frozen");delivForm()},render:renderDeliveries,clear:resetDelivery};
export const firelog={init:fireLogForm,render:renderFireLog};
