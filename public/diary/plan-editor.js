import { PL_COLS, PL_META, PL_NAME, rowsKey, RISK_L, RISK_S, riskOf, riskKeyEl } from './plan-format.js';

const HAZ_TYPES=["","Biological","Chemical","Physical","Allergen"];
const pendingPlanSaves=new Map();
const planPath=P=>D("plans",P.id).path;
function blankRow(k){return k==="haccp"?{step:"",hazard:"",hazardType:"",control:"",ccp:false,criticalLimit:"",monitoring:"",correctiveAction:"",verification:"",records:""}
  :{hazard:"",whoHarmed:"",existingControls:"",likelihood:0,severity:0,furtherAction:"",actionBy:"",dueDate:"",done:false}}
let createRequest = 0;
async function newPlan(k){
  if(mro())return;
  const now=Date.now();
  const steps=["Purchasing & delivery","Chilled storage","Dry storage","Preparation","Cooking & reheating","Hot holding","Chilled display","Service","Cleaning"];
  const d={type:k,title:k==="haccp"?"HACCP plan":"Risk assessment",notes:"",source:"",createdBy:S.me,createdAt:now,updatedBy:S.me,updatedAt:now,history:[{by:S.me,at:now,what:"Created from template"}]};
  for(const[f]of PL_META[k])d[f]="";
  d.date=today();
  d[rowsKey(k)]=k==="haccp"?steps.map(s=>({...blankRow(k),step:s})):[blankRow(k),blankRow(k),blankRow(k)];
  const route=diaryRouteGeneration, user=S.myUserId, request=++createRequest;
  const current=()=>!diarySessionEnded && !mro() && user===S.myUserId && route===diaryRouteGeneration && request===createRequest && !S.plan;
  try{
    const ref=await C("plans").add(d);
    if(current())openPlan(ref.id,d);
  }catch(error){if(current())fail(error)}
}
function renderPlansList(){
  const box=$("#plList");box.replaceChildren();const ids=[];
  const list=[...S.plans].sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0));
  if(!list.length)box.append(el("div",{class:"empty",text:`No HACCP plans or risk assessments yet.${mro()?"":" Tap Add to start one from a template."}`}));
  for(const d of list){
    const rows=d[rowsKey(d.type)]||[];ids.push(d.updatedBy);
    const summary=d.type==="haccp"
      ?`${rows.length} step${rows.length===1?"":"s"} · ${rows.filter(r=>r.ccp).length} CCP${rows.filter(r=>r.ccp).length===1?"":"s"}`
      :`${rows.length} hazard${rows.length===1?"":"s"} · ${rows.filter(r=>riskOf(r).cls==="bad").length} high risk`;
    const rs=reviewState(d);
    box.append(el("button",{class:"lrow",type:"button",onclick:()=>openPlan(d.id)},el("span",{class:"tile "+(d.type==="haccp"?"purple":"orange")},svgi(ICON.plans)),
      el("span",{class:"t"},el("b",{text:d.title||PL_NAME[d.type]||"HACCP plan"}),el("span",{class:"s",text:[PL_NAME[d.type]||"HACCP plan",summary,d.updatedAt?`updated ${when(d.updatedAt)}, ${nameOf(d.updatedBy)}`:""].filter(Boolean).join(" · ")})),
      el("span",{class:"pill "+rs.cls,text:rs.text}),el("span",{class:"chev"},svgi(ICON.chevR))));
  }
  renderAddBtn();resolveNames(ids);
}
function openPlan(id,data){
  const p=data||S.plans.find(x=>x.id===id);if(!p)return;
  const pending=pendingPlanSaves.get(planPath({id}));
  S.plan={id,doc:clone(pending?.draft||p),baseAt:p.updatedAt,dirty:false,remote:false,pending};
  $("#planListView").hidden=true;$("#planEditView").hidden=false;
  renderEditor();window.scrollTo({top:0});renderAddBtn();
}
function closePlan(){S.plan=null;$("#planEditView").hidden=true;$("#planEditView").replaceChildren();$("#planListView").hidden=false;renderPlansList()}
function markDirty(){
  const P=S.plan;if(!P)return;
  if(pendingPlanSaves.has(planPath(P)))P.editedWhileSaving=true;
  if(!P.dirty){P.dirty=true;updateSaveBar()}
}
function updateSaveBar(){
  const P=S.plan;if(!P)return;
  const saving=pendingPlanSaves.has(planPath(P));
  const st=$("#plSaveState"),btn=$("#plSaveBtn"),back=$("#plBack");
  if(st){st.textContent=saving?"Saving…":P.dirty?"Unsaved changes":`Saved ${when(P.doc.updatedAt)}`;st.className="pill "+(saving||P.dirty?"warn":"ok")}
  if(btn)btn.disabled=saving||!P.dirty||mro();
  if(back&&back.dataset.armed!=="1")back.textContent="← All documents";
  const rb=$("#plRemote");if(rb)rb.hidden=!P.remote;
}
function renderPlanHistory(history){
  const hist=(history||[]).slice(0,10);
  $("#plHistory").replaceChildren(...(hist.length
    ?hist.map(h=>el("div",{class:"by",text:`${when(h.at)} · ${h.what} · ${nameOf(h.by)}`}))
    :[el("div",{class:"by",text:"No history yet."})]));
  resolveNames(hist.map(h=>h.by));
}
function renderEditor(){
  const P=S.plan,d=P.doc,R=mro(),box=$("#planEditView");
  if(!PL_META[d.type])d.type="haccp"; // an older document with no type opens as a HACCP plan
  const k=d.type;
  const rk=rowsKey(k);d[rk]=d[rk]||[];
  const back=el("button",{class:"btn ghost sm",id:"plBack"},"← All documents");
  back.addEventListener("click",()=>{
    if(!P.dirty)return closePlan();
    if(back.dataset.armed!=="1"){back.dataset.armed="1";back.textContent="Discard unsaved changes?";setTimeout(()=>{back.dataset.armed="";updateSaveBar()},3500);return}
    closePlan();
  });
  const remote=el("div",{class:"banner",id:"plRemote",hidden:!P.remote},
    el("span",{text:"Someone else saved this document while you were editing. Saving now will replace their changes. "}),
    el("button",{class:"linkbtn",onclick:()=>{const p=S.plans.find(x=>x.id===P.id);if(p){S.plan={id:P.id,doc:clone(p),baseAt:p.updatedAt,dirty:false,remote:false};renderEditor()}}},"Load their version"));
  // header
  const title=el("input",{type:"text",class:"title-in",id:"pl_title",value:d.title||"","aria-label":"Title",disabled:R});
  title.addEventListener("input",()=>{d.title=title.value;markDirty()});
  const meta=el("div",{class:"fields"});
  for(const[f,lbl,t]of PL_META[k]){
    const id="pl_"+f;const inp=el("input",{type:t==="date"?"date":"text",id,value:d[f]||"",disabled:R});
    inp.addEventListener("input",()=>{d[f]=inp.value;markDirty()});
    meta.append(el("div",{class:"field"+(f==="scope"||f==="area"?" wide":"")},el("label",{class:"label",for:id,text:lbl}),inp));
  }
  // table
  const cols=PL_COLS[k];
  const tbody=el("tbody");
  const buildRows=()=>{
    tbody.replaceChildren();
    d[rk].forEach((r,i)=>{
      const tr=el("tr",{class:r.ccp?"ccp":""});let rateSpan=null;
      for(const[f,lbl,t]of cols){
        const td=el("td",{class:t.startsWith("w-")?t:"w-x"});
        const aria=`${lbl}, row ${i+1}`;
        if(t.startsWith("w-")){
          const ta=el("textarea",{class:"cell",rows:1,value:r[f]||"","aria-label":aria,disabled:R});
          ta.addEventListener("input",()=>{r[f]=ta.value;grow(ta);markDirty()});
          td.append(ta);
        }else if(t==="sel"){
          const s=el("select",{"aria-label":aria,disabled:R});for(const h of HAZ_TYPES)s.append(el("option",{value:h},h||"–"));s.value=r[f]||"";
          s.addEventListener("change",()=>{r[f]=s.value;markDirty()});td.append(s);
        }else if(t==="chk"){
          td.className="ctr";const cb=el("input",{type:"checkbox","aria-label":aria,disabled:R});cb.checked=!!r[f];
          cb.addEventListener("change",()=>{r[f]=cb.checked;if(f==="ccp")tr.classList.toggle("ccp",cb.checked);markDirty()});td.append(el("label",{class:"plan-check"},cb));
        }else if(t==="num"){
          const lab=f==="likelihood"?RISK_L:RISK_S;
          const s=el("select",{"aria-label":aria,disabled:R});for(let n=0;n<=5;n++)s.append(el("option",{value:String(n)},n?`${n} ${lab[n-1][0]}`:"–"));s.value=String(r[f]||0);
          s.addEventListener("change",()=>{r[f]=Number(s.value);const q=riskOf(r);rateSpan.textContent=q.text;rateSpan.className="rate "+q.cls;markDirty()});td.append(s);
        }else if(t==="rate"){
          td.className="ctr";const q=riskOf(r);rateSpan=el("span",{class:"rate "+q.cls,text:q.text});td.append(rateSpan);
        }else if(t==="date"){
          const inp=el("input",{type:"date",value:r[f]||"","aria-label":aria,disabled:R});
          inp.addEventListener("input",()=>{r[f]=inp.value;markDirty()});td.append(inp);
        }
        tr.append(td);
      }
      if(!R){
        const add=el("button",{type:"button","aria-label":`Add a row below row ${i+1}`,title:"Add a row below",onclick:()=>{d[rk].splice(i+1,0,k==="haccp"?{...blankRow(k),step:r.step}:blankRow(k));markDirty();buildRows();focusRow(i+1)}},"+");
        const deleteLabel=`Delete row ${i+1}`;
        const del=el("button",{type:"button","aria-label":deleteLabel,title:"Delete row"},"✕");
        del.addEventListener("click",()=>{
          if(!del.classList.contains("armed")){
            del.classList.add("armed");del.textContent="Delete?";del.setAttribute("aria-label",`Confirm delete row ${i+1}`);
            setTimeout(()=>{del.classList.remove("armed");del.textContent="✕";del.setAttribute("aria-label",deleteLabel)},3000);return
          }
          d[rk].splice(i,1);markDirty();buildRows();focusRow(Math.min(i,d[rk].length-1));
        });
        tr.append(el("td",{},el("div",{class:"rowact"},add,del)));
      }
      tbody.append(tr);
    });
    if(!d[rk].length)tbody.append(el("tr",{},el("td",{colspan:cols.length+1,class:"by",text:"No rows yet."})));
    requestAnimationFrame(()=>tbody.querySelectorAll("textarea.cell").forEach(grow));
  };
  function focusRow(index) {
    const field=tbody.rows[index]?.querySelector("textarea, select, input");
    (field || $("#plAddRow")).focus();
  }
  buildRows();
  const table=el("table",{class:"doc-table"},el("thead",{},el("tr",{},...cols.map(([,l,t])=>el("th",{class:t.startsWith("w-")?t:"",text:l})),R?null:el("th",{scope:"col",text:"Actions"}))),tbody);
  const notes=el("textarea",{id:"pl_notes",value:d.notes||"",disabled:R,style:"min-height:110px"});
  notes.addEventListener("input",()=>{d.notes=notes.value;markDirty()});
  const legend=k==="haccp"
    ?("Rows ticked as CCP are critical control points." + (R ? "" : " Select a cell to edit it, then save."))
    :null;
  const del=el("button",{class:"btn ghost danger",hidden:R},"Delete document");
  armDelete(del,"Delete document",async()=>{if(await save(()=>D("plans",P.id).delete())){closePlan();toast("Document deleted")}});
  const pick=sitePicker("pl_sites");pick.set(d.sites);pick.onChange=()=>{d.sites=pick.get();markDirty()};P.pick=pick;
  box.replaceChildren(...kids(
    el("div",{class:"row spread"},back,el("div",{class:"row",style:"gap:8px"},el("span",{class:"pill",text:PL_NAME[k]}),(()=>{const rs=reviewState(d);return el("span",{class:"pill "+rs.cls,text:rs.text})})())),
    remote,
    el("section",{class:"panel"},title,d.source?el("div",{class:"by",text:"Converted from "+d.source}):null,meta),
    el("section",{class:"panel"},
      el("div",{class:"row spread"},el("h2",{id:"plHazardsTitle",text:k==="haccp"?"Hazards and controls":"Hazards and actions"}),R?null:el("button",{type:"button",class:"btn ghost sm",id:"plAddRow",onclick:()=>{d[rk].push(blankRow(k));markDirty();buildRows();focusRow(d[rk].length-1)}},"Add row")),
      legend?el("p",{class:"note",text:legend}):riskKeyEl(),
      el("div",{class:"scroll plan-table-scroll",tabindex:"0",role:"region","aria-labelledby":"plHazardsTitle"},table)),
    el("section",{class:"panel"},el("label",{class:"label",for:"pl_notes",text:"Notes"}),notes),
    R?null:el("section",{class:"panel"},pick.el),
    el("section",{class:"panel"},el("h3",{text:"History"}),el("div",{id:"plHistory"})),
    R?el("div",{class:"note",text:"You can view this document but not edit it."})
     :el("div",{class:"savebar"},el("span",{class:"pill",id:"plSaveState"}),el("div",{class:"row",style:"gap:8px"},del,el("button",{class:"btn",id:"plSaveBtn",onclick:savePlan},"Save changes")))));
  updateSaveBar();
  renderPlanHistory(d.history);
}
async function savePlan(){
  const P=S.plan;if(!P||!P.dirty||mro())return;
  const path=planPath(P);if(pendingPlanSaves.has(path))return;
  const now=Math.max(Date.now(),(P.baseAt||0)+1),draft=clone(P.doc);
  draft.linkId=draft.linkId||newLinkId();draft.sites=P.pick?P.pick.get():[S.site];
  const body={...draft,updatedBy:S.me,updatedAt:now,
    history:[{by:S.me,at:now,what:"Edited"},...(draft.history||[])].slice(0,20)};
  if(JSON.stringify(body).length>250000){toast("This document is too large to save. Split it into two documents.");return}
  const pending={at:now,draft};
  pendingPlanSaves.set(path,pending);
  P.editedWhileSaving=false;
  updateSaveBar();
  try{
    const r=await multiSave("plans",body.sites,body,{editId:P.id,old:S.plans.find(x=>x.id===P.id),match:false});
    const active=S.plan;if(!active||(active!==P&&active.pending!==pending))return;
    active.pending=null;
    if(!r){active.dirty=true;return}
    const newerEdits=active===P?P.editedWhileSaving:active.dirty;
    Object.assign(active.doc,{updatedBy:body.updatedBy,updatedAt:now,history:body.history,linkId:r.linkId});
    if(!newerEdits)active.doc.sites=body.sites;
    active.baseAt=now;
    active.dirty=newerEdits||r.fails.length>0;
    active.remote=false;
    renderPlanHistory(body.history);
    if(!active.dirty)toast(`Saved${r.where}.`);
    else if(r.warn)toast(r.warn.trim());
  }finally{
    pendingPlanSaves.delete(path);
    if(S.plan&&planPath(S.plan)===path)updateSaveBar();
  }
}
function onPlansSnapshot(){
  renderPlansList();
  const P=S.plan;if(!P)return;
  const pending=pendingPlanSaves.get(planPath(P));
  const p=S.plans.find(x=>x.id===P.id);
  if(!p){if(!P.dirty&&!pending){closePlan();toast("That document was deleted.")}return}
  if(p.updatedAt!==P.baseAt&&p.updatedAt!==pending?.at){
    if(!P.dirty&&!pending){S.plan={id:P.id,doc:clone(p),baseAt:p.updatedAt,dirty:false,remote:false};renderEditor()}
    else{P.remote=true;updateSaveBar()}
  }
}

export { newPlan as create, renderPlansList as render, closePlan as close, onPlansSnapshot as snapshot };
