/* ---------- onboarding documents ---------- */
const ONB_CATS=["Induction checklist","Staff handbook","Policy","Procedure","Job description","Training guide","Form or template","Other"];
const ONB_META=[["category","Type","cat"],["audience","Who it's for","text"],["owner","Owner","text"],["date","Dated","date"],["reviewDate","Next review","date"]];
async function newOnb(template){
  if(mro()||!employeeAdmin())return;
  const now=Date.now();
  const d={category:template?"Induction checklist":"Other",title:template?"New starter induction":"Untitled document",audience:template?"All new staff":"",owner:"",date:today(),reviewDate:"",
    summary:template?"What every new member of staff needs to be shown, told and signed off on before and during their first weeks.":"",
    sections:template?[
      {heading:"Before the first shift",body:"[ ] Contract and right-to-work check completed\n[ ] Bank and payroll details collected (kept off this diary)\n[ ] Emergency contact recorded\n[ ] Uniform or apron given\n[ ] Rota and start time confirmed"},
      {heading:"First day",body:"[ ] Tour of the café, kitchen, stores and toilets\n[ ] Fire exits, fire alarm and assembly point\n[ ] First aid kit and accident book\n[ ] Handwashing and personal hygiene\n[ ] Reporting illness: stay off work until 48 hours after sickness or diarrhoea have stopped\n[ ] Where to find this diary, and how to fill in opening and closing checks"},
      {heading:"Food safety (Safer Food, Better Business)",body:"[ ] Cross-contamination\n[ ] Cleaning and the cleaning schedule\n[ ] Chilling and fridge temperatures\n[ ] Cooking and reheating\n[ ] Allergens: the 14 allergens and how to answer customer questions\n[ ] Recorded on the Staff training tab"},
      {heading:"First week",body:"[ ] Coffee machine and grinder: use and cleaning\n[ ] Till and card machine\n[ ] Opening routine\n[ ] Closing routine\n[ ] Deliveries: checking dates and temperatures"},
      {heading:"Sign-off",body:"Signed by the new starter and their manager once everything above is complete."}]
      :[{heading:"",body:""}],
    notes:"",source:"",createdBy:S.me,createdAt:now,updatedBy:S.me,updatedAt:now,history:[{by:S.me,at:now,what:template?"Created from induction template":"Created"}]};
  // Choose visibility before creating a document; unreviewed content never becomes shared by default.
  openOnb(null,d,"edit");S.onb.dirty=true;obSaveBar();
}
function renderOnbList(){
  const box=$("#obList");box.replaceChildren();const ids=[];
  const list=[...S.onboarding].sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0));
  if(!list.length)box.append(el("div",{class:"empty",text:employeeAdmin()?"No onboarding documents yet. Tap Add to start a document and choose its visibility.":"No shared business documents or private documents linked to your account."}));
  for(const d of list){
    ids.push(d.updatedBy);const rs=reviewState(d);
    box.append(el("button",{class:"lrow",type:"button",onclick:()=>openOnb(d.id,null,"view")},el("span",{class:"tile indigo"},svgi(ICON.onboarding)),
      el("span",{class:"t"},el("b",{text:d.title||"Untitled document"}),el("span",{class:"s",text:[d.category,privacyLabel(d),d.audience?"for "+d.audience:"",d.updatedAt?`updated ${when(d.updatedAt)}, ${nameOf(d.updatedBy)}`:""].filter(Boolean).join(" · ")})),
      d.reviewDate?el("span",{class:"pill "+rs.cls,text:rs.text}):null,el("span",{class:"chev"},svgi(ICON.chevR))));
  }
  renderAddBtn();resolveNames(ids);
}
function openOnb(id,data,mode){
  const p=data||S.onboarding.find(x=>x.id===id);if(!p)return;
  beginEdit("onboarding",id);S.onb={id,doc:clone(p),baseAt:p.updatedAt,dirty:false,remote:false,mode:!privateRecordEditable(p)?"view":(mode||"view")};
  $("#obListView").hidden=true;$("#obEditView").hidden=false;renderOnbEditor();window.scrollTo({top:0});renderAddBtn();
}
function closeOnb(){S.onb=null;BASE.onboarding=null;$("#obEditView").hidden=true;$("#obEditView").replaceChildren();$("#obListView").hidden=false;renderOnbList()}
function obDirty(){if(S.onb&&!S.onb.dirty){S.onb.dirty=true;obSaveBar()}}
function obSaveBar(){
  const P=S.onb;if(!P)return;
  const st=$("#obSaveState"),btn=$("#obSaveBtn"),back=$("#obBack");
  if(st){st.textContent=P.dirty?"Unsaved changes":`Saved ${when(P.doc.updatedAt)}`;st.className="pill "+(P.dirty?"warn":"ok")}
  if(btn)btn.disabled=!P.dirty||!privateRecordEditable(P.doc);
  if(back&&back.dataset.armed!=="1")back.textContent="← All documents";
  const rb=$("#obRemote");if(rb)rb.hidden=!P.remote;
}
function renderOnbEditor(){
  const P=S.onb,d=P.doc,R=!privateRecordEditable(d),edit=P.mode==="edit"&&!R,box=$("#obEditView");
  d.sections=d.sections||[];
  const back=el("button",{class:"btn ghost sm",id:"obBack"},"← All documents");
  back.addEventListener("click",()=>{
    if(!P.dirty)return closeOnb();
    if(back.dataset.armed!=="1"){back.dataset.armed="1";back.textContent="Discard unsaved changes?";setTimeout(()=>{back.dataset.armed="";obSaveBar()},3500);return}
    closeOnb();
  });
  const toggle=R?null:el("div",{class:"seg",role:"group","aria-label":"Mode"},
    el("button",{type:"button","aria-pressed":String(!edit),onclick:()=>{P.mode="view";renderOnbEditor()}},"View"),
    el("button",{type:"button","aria-pressed":String(edit),onclick:()=>{P.mode="edit";renderOnbEditor()}},"Edit"));
  const remote=el("div",{class:"banner",id:"obRemote",hidden:!P.remote},
    el("span",{text:"Someone else saved this document while you were editing. Saving now will replace their changes. "}),
    el("button",{class:"linkbtn",onclick:()=>{const p=S.onboarding.find(x=>x.id===P.id);if(p){S.onb={id:P.id,doc:clone(p),baseAt:p.updatedAt,dirty:false,remote:false,mode:P.mode};renderOnbEditor()}}},"Load their version"));
  let main;
  if(edit){
    const title=el("input",{type:"text",class:"title-in",id:"ob_title",value:d.title||"","aria-label":"Title"});
    title.addEventListener("input",()=>{d.title=title.value;obDirty()});
    const meta=el("div",{class:"fields"});
    for(const[f,lbl,t]of ONB_META){
      const id="ob_"+f;let inp;
      if(t==="cat"){inp=el("select",{id});for(const c of ONB_CATS)inp.append(el("option",{value:c},c));inp.value=d.category||"Other";inp.addEventListener("change",()=>{d.category=inp.value;obDirty()})}
      else{inp=el("input",{type:t==="date"?"date":"text",id,value:d[f]||""});inp.addEventListener("input",()=>{d[f]=inp.value;obDirty()})}
      meta.append(el("div",{class:"field"},el("label",{class:"label",for:id,text:lbl}),inp));
    }
    const summary=el("textarea",{id:"ob_summary",value:d.summary||"",style:"min-height:60px"});
    summary.addEventListener("input",()=>{d.summary=summary.value;obDirty()});
    const secs=el("div",{style:"display:grid;gap:12px"});
    d.sections.forEach((s,i)=>{
      const h=el("input",{type:"text",class:"sec-h",id:"ob_h"+i,value:s.heading||"",placeholder:"Section heading","aria-label":`Section ${i+1} heading`});
      h.addEventListener("input",()=>{s.heading=h.value;obDirty()});
      const b=el("textarea",{id:"ob_b"+i,value:s.body||"","aria-label":`Section ${i+1} text`});
      b.addEventListener("input",()=>{s.body=b.value;grow(b);obDirty()});
      const mv=(dir)=>{const j=i+dir;if(j<0||j>=d.sections.length)return;[d.sections[i],d.sections[j]]=[d.sections[j],d.sections[i]];obDirty();renderOnbEditor();const n=document.getElementById("ob_h"+j);if(n)n.scrollIntoView({block:"center"})};
      const del=el("button",{class:"btn ghost sm danger"},"Delete section");
      armDelete(del,"Delete section",()=>{d.sections.splice(i,1);obDirty();renderOnbEditor()});
      secs.append(el("div",{class:"sec-edit"},h,b,el("div",{class:"row",style:"gap:6px"},
        el("button",{class:"btn ghost sm",disabled:i===0,onclick:()=>mv(-1)},"Move up"),
        el("button",{class:"btn ghost sm",disabled:i===d.sections.length-1,onclick:()=>mv(1)},"Move down"),
        el("button",{class:"btn ghost sm",onclick:()=>{d.sections.splice(i+1,0,{heading:"",body:""});obDirty();renderOnbEditor();const n=document.getElementById("ob_h"+(i+1));if(n){n.scrollIntoView({block:"center"});n.focus()}}},"Add section below"),del)));
    });
    const notes=el("textarea",{id:"ob_notes",value:d.notes||"",style:"min-height:80px"});
    notes.addEventListener("input",()=>{d.notes=notes.value;obDirty()});
    main=[
      ...(employeeAdmin()?[recordPrivacyFields("ob",d,obDirty)]:[]),
      el("section",{class:"panel"},title,d.source?el("div",{class:"by",text:"Converted from "+d.source}):null,meta,
        el("div",{class:"field"},el("label",{class:"label",for:"ob_summary",text:"Summary"}),summary)),
      el("section",{class:"panel"},el("div",{class:"row spread"},el("h2",{text:"Sections"}),el("button",{class:"btn ghost sm",onclick:()=>{d.sections.push({heading:"",body:""});obDirty();renderOnbEditor()}},"Add section")),
        el("p",{class:"note",text:"Start a line with - for a bullet point, 1. for a numbered step, or [ ] for a tick box. Leave a blank line between paragraphs."}),secs),
      el("section",{class:"panel"},el("label",{class:"label",for:"ob_notes",text:"Notes and sign-off"}),notes)];
    requestAnimationFrame(()=>secs.querySelectorAll("textarea").forEach(grow));
  }else{
    const view=el("div",{class:"docview"});
    view.append(el("div",{class:"label",text:[d.category||"Document",privacyLabel(d)].join(" · ")}),el("h2",{text:d.title||"Untitled document"}));
    const ml=[d.audience?"For: "+d.audience:"",d.owner?"Owner: "+d.owner:"",d.date?"Dated "+short(d.date):"",d.reviewDate?"Review "+short(d.reviewDate):""].filter(Boolean);
    if(ml.length)view.append(el("div",{class:"metaline"},...ml.map(t=>el("span",{text:t}))));
    if(d.summary)view.append(el("p",{class:"lead",text:d.summary}));
    const named=d.sections.map((s,i)=>[s,i]).filter(([s])=>s.heading);
    if(named.length>3)view.append(el("div",{class:"toc"},...named.map(([s,i])=>el("button",{type:"button",onclick:()=>{const n=document.getElementById("obs"+i);if(n)n.scrollIntoView({behavior:diaryScroll(),block:"start"})}},s.heading))));
    d.sections.forEach((s,i)=>{if(s.heading)view.append(el("h3",{id:"obs"+i,text:s.heading}));if(s.body)view.append(renderBody(s.body))});
    if(!d.sections.some(s=>s.heading||s.body))view.append(el("p",{class:"note",text:R?"This document is empty.":"This document is empty. Switch to Edit to add content."}));
    if(d.notes){view.append(el("h3",{text:"Notes"}));view.append(renderBody(d.notes))}
    main=[el("section",{class:"panel"},d.source?el("div",{class:"by",text:"Converted from "+d.source}):null,view)];
  }
  const del=el("button",{class:"btn ghost danger"},"Delete document");
  del.hidden=!employeeAdmin()&&d.visibility!=="shared-business";
  armDelete(del,"Delete document",async()=>{if(await save(()=>D("onboarding",P.id).delete())){closeOnb();toast("Document deleted")}});
  const hist=(d.history||[]).slice(0,10);
  const pick=sitePicker("ob_sites");pick.set(d.sites);pick.onChange=()=>{d.sites=pick.get();obDirty()};P.pick=pick;
  box.replaceChildren(...kids(
    el("div",{class:"row spread"},back,el("div",{class:"row",style:"gap:8px"},el("span",{class:"pill",text:d.category||"Document"}),toggle)),
    remote,...main,
    R||!employeeAdmin()?null:el("section",{class:"panel"},pick.el),
    el("section",{class:"panel"},el("h3",{text:"History"}),
      hist.length?el("div",{},...hist.map(h=>el("div",{class:"by",text:`${when(h.at)} · ${h.what} · ${nameOf(h.by)}`}))):el("div",{class:"by",text:"No history yet."})),
    R?el("div",{class:"note",text:"You can read this document but not edit it."})
     :el("div",{class:"savebar"},el("span",{class:"pill",id:"obSaveState"}),el("div",{class:"row",style:"gap:8px"},del,el("button",{class:"btn",id:"obSaveBtn",onclick:saveOnb},"Save changes")))));
  obSaveBar();
  resolveNames(hist.map(h=>h.by));
}
async function saveOnb(){
  const P=S.onb;if(!P||!P.dirty||!privateRecordEditable(P.doc))return;
  const d=P.doc,now=Date.now();
  if(employeeAdmin()){const error=validateRecordPrivacy(d);if(error){toast(error);return}}
  d.sections=(d.sections||[]).filter(s=>(s.heading||"").trim()||(s.body||"").trim());
  d.updatedBy=S.me;d.updatedAt=now;
  d.history=[{by:S.me,at:now,what:"Edited"},...(d.history||[])].slice(0,20);
  d.linkId=d.linkId||newLinkId();d.sites=P.pick?P.pick.get():[S.site];
  const body=clone(d);
  if(JSON.stringify(body).length>250000){toast("This document is too large to save. Split it into two documents.");return}
  P.baseAt=now;
  const r=employeeAdmin()?await multiSave("onboarding",d.sites,body,{editId:P.id,old:S.onboarding.find(x=>x.id===P.id),match:false}):await save(()=>saveEdited("onboarding",D("onboarding",P.id),body));
  if(r){const isNew=!P.id;P.dirty=false;P.remote=false;obSaveBar();toast(employeeAdmin()?`Saved${r.where}.${r.warn}`:"Saved");if(isNew)closeOnb()}
}
function onOnbSnapshot(){
  renderOnbList();
  const P=S.onb;if(!P)return;
  if(!P.id)return;
  const p=S.onboarding.find(x=>x.id===P.id);
  if(!p){if(!P.dirty||!employeeAdmin()){closeOnb();toast(employeeAdmin()?"That document was deleted.":"This document is no longer available to your account.")}return}
  if(p.updatedAt!==P.baseAt){
    if(!P.dirty){S.onb={id:P.id,doc:clone(p),baseAt:p.updatedAt,dirty:false,remote:false,mode:P.mode};renderOnbEditor()}
    else{P.remote=true;obSaveBar()}
  }
}

export { newOnb as create, renderOnbList as render, closeOnb as close, onOnbSnapshot as snapshot };
