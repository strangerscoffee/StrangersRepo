// Reporting, assigning and completing maintenance jobs. Loaded when this section opens.
let editMt=null;
function maintForm(){
  const pr=$("#mPri");pr.replaceChildren();
  for(const[k,l,h]of MT_PRI)pr.append(el("button",{type:"button",role:"radio","data-pri":k,onclick:()=>setMtPri(k)},el("b",{text:l}),el("span",{text:h})));
  $("#mSave").addEventListener("click",saveMaint);
  $("#mWho").dataset.v="";
  armDelete($("#mDelete"),"Remove job",async()=>{if(await save(()=>D("maintenance",editMt).delete())){editMaint(null);toast("Job removed")}});
  for(const b of document.querySelectorAll("#mScope button"))b.addEventListener("click",()=>{maintAll=b.dataset.scope==="all";renderMaint()});
  editMaint(null);
}
// "Assigned to": one tap on a name (everyone with an account), or Not assigned. Stored as their record id and name.
function renderMtWho(){
  const box=$("#mWho");if(!box)return;const cur=box.dataset.v||"",focused=box.contains(document.activeElement);box.replaceChildren();
  const people=[...S.team];if(cur&&!people.some(p=>p.id===cur))people.push({id:cur,name:box.dataset.name||nameOf(cur)});
  for(const[id,label]of[["","Not assigned"],...people.map(p=>[p.id,p.id===S.me?`${p.name} (you)`:p.name])])
    box.append(el("button",{type:"button",role:"radio","data-assignee":id,onclick:()=>{box.dataset.v=id;box.dataset.name=label.replace(/ \(you\)$/,"");renderMtWho()}},label));
  selectDiaryRadio(box,button=>button.dataset.assignee===cur,focused);
}
function setMtPri(k){const box=$("#mPri");box.dataset.v=k;selectDiaryRadio(box,button=>button.dataset.pri===k)}
function editMaint(m){
  editMt=m?m.id:null;beginEdit("maintenance",editMt);
  $("#mFormTitle").textContent=m?"Edit "+m.title:"Report a maintenance job";
  $("#mTitle").value=m?m.title:"";$("#mArea").value=m?(m.area||""):"";$("#mDetails").value=m?(m.details||""):"";
  setMtPri(m?m.priority:"soon");$("#mDelete").hidden=!m;$("#mMsg").textContent="";
  $("#mWho").dataset.v=m&&m.assignee||"";$("#mWho").dataset.name=m&&m.assigneeName||"";renderMtWho();
  setForm("maintenance",!!m);
}
async function saveMaint(){
  const title=$("#mTitle").value.trim();if(!title){$("#mMsg").textContent="Say what needs doing first.";return}
  const who=$("#mWho").dataset.v||"";
  const v={title,area:$("#mArea").value.trim(),details:$("#mDetails").value.trim(),priority:$("#mPri").dataset.v||"soon",
    assignee:who||null,assigneeName:who?($("#mWho").dataset.name||nameOf(who)):null,at:Date.now()};
  const ok=editMt?await save(()=>saveEdited("maintenance",D("maintenance",editMt),v,"update")):await save(()=>C("maintenance").add({...v,status:"open",reportedBy:S.me,reportedAt:Date.now(),log:[]}));
  if(ok){toast(`${editMt?"Saved":"Reported"}: ${title}`);editMaint(null)}
}
// Change who a job is assigned to straight from the list.
async function assignMaint(m,site,id){
  const p=S.team.find(x=>x.id===id),name=id?(p?p.name:nameOf(id)):null;
  const log=logAdd({at:Date.now(),by:S.me,what:id?`Assigned to ${name}`:"Unassigned",note:""});
  if(await save(()=>D("maintenance",m.id,site).update({assignee:id||null,assigneeName:name,log})))toast(id?`${m.title}: assigned to ${id===S.me?"you":name}`:`${m.title}: not assigned`);
}
async function setMaintDone(m,site,done,note){
  const log=logAdd({at:Date.now(),by:S.me,what:done?"Done":"Reopened",note:note||""});
  const v=done?{status:"done",doneBy:S.me,doneAt:Date.now(),fixNote:note||"",log}:{status:"open",doneBy:null,doneAt:null,log};
  if(await save(()=>D("maintenance",m.id,site).update(v)))toast(`${m.title}: ${done?"done":"reopened"}${site!==S.site?" at the "+siteOf(site).name:""}`);
}

function renderMaint(){
  const box=$("#mList");if(!box)return;
  // Reuse each visible job's input: live/name/team refreshes must not erase a note being typed.
  // Keep drafts only in the current DOM, keyed by site and job, with the normal session clearing.
  const notes=new Map([...box.querySelectorAll("input[data-maint-note]")].map(n=>[n.dataset.maintNote,n])),focused=document.activeElement;
  const focusedJob=box.contains(focused)&&focused.matches(".xmain")?focused.closest("[data-maint-job]")?.dataset.maintJob:null;
  box.replaceChildren();const ids=[],R=ro();
  if(S.tab==="maintenance"&&!document.hidden)setTimeout(markNotifsSeen,0); // looking at Maintenance counts as seeing them
  for(const b of document.querySelectorAll("#mScope button"))b.setAttribute("aria-pressed",String((b.dataset.scope==="all")===maintAll));
  if(maintAll)subscribeMaintAll();
  const items=maintAll?SITES.flatMap(x=>(x.id===S.site?S.maintenance:(S.maintFull&&S.maintFull[x.id])||(S.sum[x.id]&&S.sum[x.id].maintenance)||[]).map(m=>({m,site:x.id})))
    :S.maintenance.map(m=>({m,site:S.site}));
  const rank={urgent:0,soon:1,later:2};
  const open=items.filter(x=>x.m.status!=="done").sort((a,b)=>(rank[a.m.priority]??1)-(rank[b.m.priority]??1)||(a.m.reportedAt||0)-(b.m.reportedAt||0));
  const done=items.filter(x=>x.m.status==="done").sort((a,b)=>(b.m.doneAt||0)-(a.m.doneAt||0)).slice(0,30);
  const row=({m,site})=>{
    ids.push(m.reportedBy,m.doneBy);const pr=mtPri(m.priority),isDone=m.status==="done";
    const noteKey=site+"/"+m.id,note=notes.get(noteKey)||el("input",{type:"text",placeholder:"What was done (optional)","data-maint-note":noteKey});
    note.setAttribute("aria-label","What was done for "+m.title);
    const hist=(m.log||[]).slice(0,5).map(e=>{ids.push(e.by);return el("li",{},el("span",{text:when(e.at)}),el("span",{class:"s",text:`${e.what} · ${nameOf(e.by)}${e.note?" · "+e.note:""}`}))});
    const record=xrow("m"+site+m.id,{
      title:m.title,
      sub:[maintAll?siteOf(site).name:"",m.area,!isDone&&m.assignee?`→ ${m.assignee===S.me?"you":m.assigneeName||nameOf(m.assignee)}`:"",isDone?(m.doneAt?`done ${short(dayOf(m.doneAt))}, ${nameOf(m.doneBy)}`:"done"):`reported ${short(dayOf(m.reportedAt||m.at||Date.now()))}, ${nameOf(m.reportedBy)}`].filter(Boolean).join(" · "),
      right:[el("span",{class:"pill "+(isDone?"ok":pr[3]),text:isDone?"Done":pr[1]})],
      details:[m.details?el("p",{class:"how",text:m.details}):null,
        isDone&&m.fixNote?xfacts([["What was done",m.fixNote]]):null,
        !isDone?(R?xfacts([["Assigned to",m.assignee?m.assigneeName||nameOf(m.assignee):"Not assigned"]]):(()=>{
          const sel=el("select",{"aria-label":"Assigned to, for "+m.title});
          const people=[...S.team];if(m.assignee&&!people.some(p=>p.id===m.assignee))people.push({id:m.assignee,name:m.assigneeName||nameOf(m.assignee)});
          sel.append(el("option",{value:""},"Not assigned"),...people.map(p=>el("option",{value:p.id},p.id===S.me?`${p.name} (you)`:p.name)));
          sel.value=m.assignee||"";sel.addEventListener("change",()=>assignMaint(m,site,sel.value));
          const meBtn=m.assignee===S.me?null:el("button",{class:"btn ghost sm",type:"button",onclick:()=>assignMaint(m,site,S.me)},"Assign to me");
          return el("div",{class:"row assign"},el("span",{class:"label",text:"Assigned to"}),sel,meBtn);
        })()):null,
        R?null:isDone?el("div",{class:"row"},el("button",{class:"btn ghost sm",type:"button",onclick:()=>setMaintDone(m,site,false)},"Reopen"))
          :el("div",{class:"row maint-complete"},note,el("button",{class:"btn sm",type:"button",onclick:()=>setMaintDone(m,site,true,note.value.trim())},"Mark as done")),
        hist.length?el("ul",{class:"hist"},...hist):null,
        R||site!==S.site?null:el("div",{class:"row"},el("button",{class:"btn ghost sm",type:"button",onclick:()=>editMaint(m)},"Edit job"))]});
    record.dataset.maintJob=noteKey;
    return record;
  };
  if(!items.length)box.append(el("div",{class:"empty glass",text:maintAll?"Nothing reported at any site.":`Nothing reported at the ${curSite().name}.${R?"":" Tap Report a job when something needs fixing."}`}));
  if(open.length)box.append(el("div",{class:"label"+(open.some(x=>x.m.priority==="urgent")?" bad":""),text:`Open · ${open.length}`}),el("div",{class:"list glass"},...open.map(row)));
  if(done.length)box.append(el("div",{class:"label",text:`Done · ${done.length}`}),el("div",{class:"list glass"},...done.map(row)));
  $("#mFormPanel").hidden=R||!formOpen.maintenance;
  renderMtWho();
  if(focused?.matches("input[data-maint-note]")&&box.contains(focused))focused.focus({preventScroll:true});
  if(focusedJob)maintJobButton(focusedJob)?.focus({preventScroll:true});
  focusPendingMaintJob();
  resolveNames(ids.filter(Boolean));
}

export { maintForm as init, renderMaint as render };
export function clear(){editMaint(null);}
