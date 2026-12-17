/* ---------- EHO inspections ---------- */
const pendingInspectionSaves=new Map();
const acknowledgedInspections=new Map();
const EHO_AREAS=["Hygienic food handling","Cleanliness and structure","Management of food safety","Allergens","Other"];
const EHO_PRI=[["must","Must do","bad"],["should","Should do","warn"],["advice","Advice","ok"]];
const priOf=k=>EHO_PRI.find(p=>p[0]===k)||EHO_PRI[1];
const ratingCls=r=>r==null||r===""?"":r>=4?"ok":r===3?"warn":"bad";
const newIssueId=()=>"i"+Date.now().toString(36)+Math.random().toString(36).slice(2,6);
function deadlineState(i){
  if(i.done||!i.deadline)return null;
  const left=Math.round((parse(i.deadline)-parse(today()))/864e5);
  if(left<0)return{cls:"bad",text:"Overdue since "+short(i.deadline)};
  if(left<=7)return{cls:"warn",text:"Due "+short(i.deadline)};
  return{cls:"",text:"Due "+short(i.deadline)};
}
async function tickIssue(inspId,issueId,patch){
  if(mro())return;
  const cur=S.inspections.find(x=>x.id===inspId);if(!cur)return;
  const issues=(cur.issues||[]).map(i=>i.id===issueId?{...i,...patch}:i);
  await save(()=>D("inspections",inspId).update({issues,updatedBy:S.me,updatedAt:Date.now()}));
}
function inspHero(d,big){
  const n=(d.issues||[]).length,fixed=(d.issues||[]).filter(i=>i.done).length;
  const ago=d.inspectionDate?Math.round((parse(today())-parse(d.inspectionDate))/864e5):null;
  const rc=ratingCls(d.rating);
  const sec=el("section",{class:"panel"});
  sec.append(el("div",{class:"hero"},
    el("div",{style:"display:grid;gap:6px;min-width:0"},
      el("div",{class:"label",text:big?`${curSite().name}: last EHO inspection`:"Inspection date"}),
      el("div",{class:"bigdate",text:d.inspectionDate?longDate(d.inspectionDate):"Date not recorded"}),
      el("div",{class:"metaline",style:"display:flex;flex-wrap:wrap;gap:4px 14px;font-size:13px;color:var(--muted)"},
        ...[ago!=null?(ago===0?"Today":ago>0?`${ago} day${ago===1?"":"s"} ago`:`in ${-ago} days`):"",d.visitType,d.inspector?"Inspector: "+d.inspector:"",d.authority].filter(Boolean).map(t=>el("span",{text:t})))),
    el("div",{class:"ratingbadge "+rc,title:"Food hygiene rating"},el("b",{text:d.rating==null?"–":String(d.rating)}),el("span",{text:"Hygiene rating"}))));
  const sc=d.scores||{};
  if(sc.hygiene||sc.structure||sc.management)sec.append(el("div",{class:"scores"},
    ...[["Food handling",sc.hygiene],["Cleanliness & structure",sc.structure],["Management",sc.management]].filter(x=>x[1]).map(([l,v])=>el("div",{},el("span",{class:"by",text:l}),el("b",{text:v})))));
  if(d.revisitDate)sec.append(el("div",{class:"chips"},el("span",{class:"pill "+(d.revisitDate>=today()?"warn":""),text:"Revisit: "+longDate(d.revisitDate)})));
  if(d.summary)sec.append(el("p",{class:"note",style:"font-size:14px;color:var(--fg)",text:d.summary}));
  if(n){
    sec.append(el("div",{style:"display:grid;gap:6px"},
      el("div",{class:"row spread"},el("strong",{text:`${fixed} of ${n} issue${n===1?"":"s"} addressed`}),el("span",{class:"pill "+(fixed===n?"ok":(d.issues.some(i=>!i.done&&i.priority==="must")?"bad":"warn")),text:fixed===n?"All done":`${n-fixed} still to do`})),
      el("div",{class:"progress",role:"progressbar","aria-valuemin":"0","aria-valuemax":String(n),"aria-valuenow":String(fixed)},el("i",{style:`width:${Math.round(100*fixed/n)}%`}))));
  }
  return sec;
}
function issueList(d){
  const box=el("div",{});const R=mro();const ids=[];
  const order={must:0,should:1,advice:2};
  const list=[...(d.issues||[])].sort((a,b)=>(a.done-b.done)||(order[a.priority]-order[b.priority])||(a.deadline||"9").localeCompare(b.deadline||"9"));
  if(!list.length)box.append(el("div",{class:"empty",text:"No issues recorded for this inspection."}));
  for(const i of list){
    const id="iss_"+d.id+"_"+i.id;if(i.doneBy)ids.push(i.doneBy);
    const cb=el("input",{type:"checkbox",id,disabled:R,"aria-label":"Addressed: "+i.issue});cb.checked=!!i.done;
    cb.addEventListener("change",async()=>{
      await tickIssue(d.id,i.id,cb.checked?{done:true,doneBy:S.me,doneAt:Date.now()}:{done:false,doneBy:null,doneAt:null});
      if(cb.checked)toast("Marked as addressed");
    });
    const p=priOf(i.priority);const dl=deadlineState(i);
    const body=el("div",{class:"body"},
      el("label",{for:id,class:"itext",text:i.issue||i.action}),
      i.action&&i.issue?el("div",{text:"Action: "+i.action}):null,
      el("div",{class:"chips"},el("span",{class:"pill "+p[2],text:p[1]}),el("span",{class:"pill",text:i.area}),dl?el("span",{class:"pill "+dl.cls,text:dl.text}):null,i.ref?el("span",{class:"by",text:i.ref}):null),
      i.done?el("div",{class:"by",text:`Addressed by ${nameOf(i.doneBy)} on ${when(i.doneAt)}`}):null);
    if(i.done&&!R){
      const fx=el("input",{type:"text",id:"fx_"+d.id+"_"+i.id,value:i.fixNote||"",placeholder:"What did you do? (optional)","aria-label":"What was done"});
      fx.addEventListener("change",()=>tickIssue(d.id,i.id,{fixNote:fx.value.trim()}));
      body.append(el("div",{class:"fix"},fx));
    }else if(i.done&&i.fixNote)body.append(el("div",{class:"by",text:"What we did: "+i.fixNote}));
    box.append(el("div",{class:"issue"+(i.done?" done":"")},cb,body));
  }
  resolveNames(ids);
  return box;
}
function renderInspList(){
  const R=mro();const list=inspSorted();const latest=list[0];
  for(const record of list)acknowledgedInspection(record);
  // header pill
  const hd=$("#ehoHead");hd.replaceChildren();
  if(latest&&latest.inspectionDate){
    const open=(latest.issues||[]).filter(i=>!i.done).length;
    hd.append(el("button",{class:"ehohead",onclick:()=>show("eho")},el("span",{text:`${curSite().name}: last EHO inspection`}),el("strong",{text:longDate(latest.inspectionDate)}),
      latest.rating!=null?el("span",{class:"pill "+ratingCls(latest.rating),text:"Rated "+latest.rating}):null,
      open?el("span",{class:"pill bad",text:`${open} issue${open===1?"":"s"} open`}):null));
  }
  if(S.insp)return;
  const box=$("#ehoLatest");box.replaceChildren();
  if(!latest){
    box.append(el("section",{class:"panel"},el("div",{class:"empty",text:`No inspection recorded for the ${curSite().name} yet. Enter the last inspection below: the date, rating, scores and anything the inspector asked you to fix.`})));
  }else{
    box.append(inspHero(latest,true));
    box.append(el("section",{class:"panel"},
      el("div",{class:"row spread"},el("h2",{text:"Issues to address"}),R?null:el("button",{class:"btn ghost sm",onclick:()=>openInsp(latest.id)},"Edit inspection")),
      el("p",{class:"note",text:"Tick each issue once it's been put right. Must-do items are legal requirements; the inspector may check them at a revisit or your next inspection."}),
      issueList(latest)));
    if(latest.goodPoints&&latest.goodPoints.length)box.append(el("section",{class:"panel"},el("h3",{text:"What the inspector said was good"}),el("ul",{style:"margin:0;padding-left:20px;display:grid;gap:4px"},...latest.goodPoints.map(g=>el("li",{text:g})))));
    if(latest.notes)box.append(el("section",{class:"panel"},el("h3",{text:"Notes"}),el("div",{class:"docview"},renderBody(latest.notes))));
  }
  const past=list.slice(1);const pb=$("#ehoPast");pb.replaceChildren();
  $("#ehoPastPanel").hidden=!past.length;
  for(const d of past){
    const n=(d.issues||[]).length,f=(d.issues||[]).filter(i=>i.done).length;
    pb.append(el("div",{class:"plan-card"},
      el("div",{},el("button",{class:"open",onclick:()=>openInsp(d.id)},d.inspectionDate?longDate(d.inspectionDate):"Date not recorded"),
        el("div",{class:"by",text:[d.visitType,d.authority,n?`${f} of ${n} issues addressed`:"No issues"].filter(Boolean).join(" · ")})),
      el("span",{class:"pill "+ratingCls(d.rating),text:d.rating==null?"No rating":"Rated "+d.rating})));
  }
  $("#ehoUploadPanel").hidden=R||!!latest;
  renderAddBtn();
}
function acknowledgedInspection(record){
  const path=D("inspections",record.id).path, entry=acknowledgedInspections.get(path);
  if(!entry)return null;
  if(entry.stale.has(record.updatedAt))return entry.doc;
  // This snapshot has observed the acknowledgement or a different device's write.
  acknowledgedInspections.delete(path);
  return null;
}
function openInsp(id,data){
  const record=data||S.inspections.find(x=>x.id===id);if(!record)return;
  const p=acknowledgedInspection(record)||record;
  S.insp={id,doc:clone(p),baseAt:p.updatedAt,dirty:false,remote:false};
  $("#ehoListView").hidden=true;$("#ehoEditView").hidden=false;renderInspEditor();window.scrollTo({top:0});renderAddBtn();
}
function closeInsp(){S.insp=null;$("#ehoEditView").hidden=true;$("#ehoEditView").replaceChildren();$("#ehoListView").hidden=false;renderInspList()}
function ehoDirty(){
  const P=S.insp;if(!P)return;
  P.editRevision=(P.editRevision||0)+1;
  if(!P.dirty){P.dirty=true;ehoSaveBar()}
}
function ehoSaveBar(){
  const P=S.insp;if(!P)return;
  const st=$("#ehoSaveState"),btn=$("#ehoSaveBtn"),back=$("#ehoBack");
  const saving=pendingInspectionSaves.has(D("inspections",P.id).path);
  if(st){st.textContent=saving?"Saving…":P.dirty?"Unsaved changes":`Saved ${when(P.doc.updatedAt)}`;st.className="pill "+(P.dirty||saving?"warn":"ok")}
  if(btn)btn.disabled=!P.dirty||saving||mro();
  if(back&&back.dataset.armed!=="1")back.textContent="← Back";
  const rb=$("#ehoRemote");if(rb)rb.hidden=!P.remote;
}
function renderInspEditor(){
  const P=S.insp,d=P.doc,box=$("#ehoEditView");
  d.issues=d.issues||[];d.scores=d.scores||{};d.goodPoints=d.goodPoints||[];
  P.baseDoc??=clone(d);
  const back=el("button",{class:"btn ghost sm",id:"ehoBack"},"← Back");
  back.addEventListener("click",()=>{
    if(!P.dirty)return closeInsp();
    if(back.dataset.armed!=="1"){back.dataset.armed="1";back.textContent="Discard unsaved changes?";setTimeout(()=>{back.dataset.armed="";ehoSaveBar()},3500);return}
    closeInsp();
  });
  const remote=el("div",{class:"banner",id:"ehoRemote",hidden:!P.remote},
    el("span",{text:"Someone else changed this inspection while you were editing (for example, ticked an issue). Saving now will replace their changes. "}),
    el("button",{class:"linkbtn",onclick:()=>{const p=S.inspections.find(x=>x.id===P.id);if(p){S.insp={id:P.id,doc:clone(p),baseAt:p.updatedAt,dirty:false,remote:false};renderInspEditor()}}},"Load their version"));
  const fld=(id,lbl,inp,wide)=>el("div",{class:"field"+(wide?" wide":"")},el("label",{class:"label",for:id,text:lbl}),inp);
  const txt=(key,obj,type)=>{const i=el("input",{type:type||"text",id:"eh_"+key,value:(obj||d)[key]||""});i.addEventListener("input",()=>{(obj||d)[key]=i.value;ehoDirty()});return i};
  const rating=el("select",{id:"eh_rating"});rating.append(el("option",{value:""},"Not given"));for(let n=5;n>=0;n--)rating.append(el("option",{value:String(n)},String(n)));
  rating.value=d.rating==null?"":String(d.rating);rating.addEventListener("change",()=>{d.rating=rating.value===""?null:Number(rating.value);ehoDirty()});
  const dateIn=txt("inspectionDate",null,"date");dateIn.style.fontWeight="700";
  const summary=el("textarea",{id:"eh_summary",value:d.summary||"",style:"min-height:70px"});summary.addEventListener("input",()=>{d.summary=summary.value;ehoDirty()});
  const good=el("textarea",{id:"eh_good",value:d.goodPoints.join("\n"),style:"min-height:70px"});good.addEventListener("input",()=>{d.goodPoints=good.value.split("\n").map(s=>s.trim()).filter(Boolean);ehoDirty()});
  const notes=el("textarea",{id:"eh_notes",value:d.notes||"",style:"min-height:70px"});notes.addEventListener("input",()=>{d.notes=notes.value;ehoDirty()});
  const iss=el("div",{style:"display:grid;gap:12px"});
  d.issues.forEach((i,k)=>{
    const ta=(key,lbl)=>{const t=el("textarea",{id:`eh_${key}_${k}`,value:i[key]||""});t.addEventListener("input",()=>{i[key]=t.value;grow(t);ehoDirty()});return fld(`eh_${key}_${k}`,lbl,t,true)};
    const area=el("select",{id:"eh_area_"+k});for(const a of EHO_AREAS)area.append(el("option",{value:a},a));area.value=i.area||"Other";area.addEventListener("change",()=>{i.area=area.value;ehoDirty()});
    const pri=el("select",{id:"eh_pri_"+k});for(const[v,l]of EHO_PRI)pri.append(el("option",{value:v},l));pri.value=i.priority||"should";pri.addEventListener("change",()=>{i.priority=pri.value;ehoDirty()});
    const dl=el("input",{type:"date",id:"eh_dl_"+k,value:i.deadline||""});dl.addEventListener("input",()=>{i.deadline=dl.value;ehoDirty()});
    const ref=el("input",{type:"text",id:"eh_ref_"+k,value:i.ref||""});ref.addEventListener("input",()=>{i.ref=ref.value;ehoDirty()});
    const dn=el("input",{type:"checkbox",id:"eh_done_"+k});dn.checked=!!i.done;
    dn.addEventListener("change",()=>{i.done=dn.checked;i.doneBy=dn.checked?S.me:null;i.doneAt=dn.checked?Date.now():null;ehoDirty()});
    const del=el("button",{class:"btn ghost sm danger"},"Delete issue");
    armDelete(del,"Delete issue",()=>{d.issues.splice(k,1);ehoDirty();renderInspEditor()});
    iss.append(el("div",{class:"iss-edit"},el("div",{class:"row spread"},el("strong",{text:`Issue ${k+1}`}),el("label",{class:"row",style:"gap:6px",for:"eh_done_"+k},dn,"Addressed")),
      el("div",{class:"fields"},ta("issue","What the inspector found"),ta("action","Action needed"),fld("eh_area_"+k,"Area",area),fld("eh_pri_"+k,"Priority",pri),fld("eh_dl_"+k,"Deadline",dl),fld("eh_ref_"+k,"Legal reference",ref)),
      el("div",{class:"row"},del)));
  });
  requestAnimationFrame(()=>iss.querySelectorAll("textarea").forEach(grow));
  const delDoc=el("button",{class:"btn ghost danger"},"Delete inspection");
  armDelete(delDoc,"Delete inspection",async()=>{if(await save(()=>D("inspections",P.id).delete())){closeInsp();toast("Inspection deleted")}});
  box.replaceChildren(
    el("div",{class:"row spread"},back,el("span",{class:"pill",text:"Editing inspection"})),
    remote,
    el("section",{class:"panel"},el("h2",{text:"Inspection details"}),d.source?el("div",{class:"by",text:"Read from "+d.source}):null,
      el("div",{class:"fields"},fld("eh_inspectionDate","Inspection date",dateIn),fld("eh_rating","Food hygiene rating",rating),fld("eh_visitType","Type of visit",txt("visitType")),
        fld("eh_inspector","Inspector",txt("inspector")),fld("eh_authority","Local authority",txt("authority")),fld("eh_revisitDate","Revisit date",txt("revisitDate",null,"date")),
        fld("eh_hygiene","Score: food handling",txt("hygiene",d.scores)),fld("eh_structure","Score: cleanliness & structure",txt("structure",d.scores)),fld("eh_management","Score: management",txt("management",d.scores)),
        fld("eh_summary","Summary",summary,true),fld("eh_good","Good points (one per line)",good,true))),
    el("section",{class:"panel"},el("div",{class:"row spread"},el("h2",{text:"Issues"}),el("button",{class:"btn ghost sm",onclick:()=>{d.issues.push({id:newIssueId(),issue:"",area:"Other",priority:"should",action:"",deadline:"",ref:"",done:false,doneBy:null,doneAt:null,fixNote:""});ehoDirty();renderInspEditor()}},"Add issue")),
      d.issues.length?iss:el("div",{class:"empty",text:"No issues. Add one if the inspector raised anything."})),
    el("section",{class:"panel"},fld("eh_notes","Notes",notes,true)),
    el("div",{class:"savebar"},el("span",{class:"pill",id:"ehoSaveState"}),el("div",{class:"row",style:"gap:8px"},delDoc,el("button",{class:"btn",id:"ehoSaveBtn",onclick:saveInsp},"Save changes"))));
  ehoSaveBar();
}
// Reapply only the edits made since the inspection was opened. If both saves edited the
// same field, the value from the reopened draft is the manager's later edit.
function mergeInspectionDraft(base,draft,saved){
  if(JSON.stringify(draft)===JSON.stringify(base))return saved;
  if(!base||!draft||!saved||[base,draft,saved].some(value=>typeof value!=="object"||Array.isArray(value)))return draft;
  const merged={...saved};
  for(const key of Object.keys(draft)){
    merged[key]=mergeInspectionDraft(base[key],draft[key],saved[key]);
  }
  return merged;
}
function mergeInspectionIssues(base,draft,saved){
  if(JSON.stringify(draft)===JSON.stringify(base))return saved;
  if(JSON.stringify(saved)===JSON.stringify(base))return draft;
  const identifiable=list=>list.every(issue=>issue.id)&&new Set(list.map(issue=>issue.id)).size===list.length;
  if(![base,draft,saved].every(identifiable)){
    // Legacy rows may have missing or repeated IDs. Positional matching is safe only
    // while neither edit changes the number of rows.
    if(base.length!==draft.length||base.length!==saved.length)return draft;
    return draft.map((issue,index)=>mergeInspectionDraft(base[index],issue,saved[index]));
  }
  const idMap=list=>new Map(list.map(issue=>[issue.id,issue]));
  const before=idMap(base),mine=idMap(draft),written=idMap(saved);
  return [...new Set([...written.keys(),...mine.keys()])]
    .map(id=>mergeInspectionDraft(before.get(id),mine.get(id),written.get(id)))
    .filter(Boolean);
}
function rebaseReopenedInspection(P,saved){
  const focused=document.activeElement;
  const field=$("#ehoEditView").contains(focused)&&focused.id;
  const selection=field&&typeof focused.selectionStart==="number"&&[focused.selectionStart,focused.selectionEnd,focused.selectionDirection];
  // A preceding save can move a row. Keep focus on the same issue rather than its old index.
  const issueField=field&&/^(eh_(?:issue|action|area|pri|dl|ref|done)_)(\d+)$/.exec(field);
  const focusedIssue=issueField&&P.doc.issues[Number(issueField[2])]?.id;
  const merged=mergeInspectionDraft(P.baseDoc,P.doc,saved);
  merged.issues=mergeInspectionIssues(P.baseDoc.issues,P.doc.issues,saved.issues);
  P.baseAt=saved.updatedAt;
  P.baseDoc=clone(saved);
  P.doc=merged;
  P.remote=false;
  renderInspEditor();
  const row=focusedIssue&&P.doc.issues.findIndex(issue=>issue.id===focusedIssue);
  const nextField=focusedIssue ? (row>=0 ? issueField[1]+row : "ehoBack") : field;
  const next=nextField&&document.getElementById(nextField);
  if(next){next.focus({preventScroll:true});if(selection&&next.setSelectionRange)next.setSelectionRange(...selection)}
}
async function saveInsp(){
  const P=S.insp;if(!P||!P.dirty||mro())return;
  const ref=D("inspections",P.id);
  if(pendingInspectionSaves.has(ref.path))return;
  const user=S.myUserId,submittedRevision=P.editRevision,previousBase=P.baseAt,d=clone(P.doc),now=Math.max(Date.now(),(P.baseAt||0)+1);
  d.issues=d.issues.filter(i=>(i.issue||"").trim()||(i.action||"").trim());
  d.updatedBy=S.me;d.updatedAt=now;
  d.history=[{by:S.me,at:now,what:"Edited"},...(d.history||[])].slice(0,20);
  P.baseAt=now;
  pendingInspectionSaves.set(ref.path,now);
  ehoSaveBar();
  let saved=false;
  try{saved=(await ref.set(d))!==false}
  catch(error){if(S.insp===P)fail(error)}
  finally{pendingInspectionSaves.delete(ref.path)}
  if(diarySessionEnded||user!==S.myUserId)return;
  let acknowledged;
  if(saved){
    const stale=acknowledgedInspections.get(ref.path)?.stale||new Set();
    stale.add(previousBase);
    acknowledged={doc:d,stale};
    acknowledgedInspections.set(ref.path,acknowledged);
  }
  if(S.insp!==P){
    const reopened=S.insp;
    if(reopened&&D("inspections",reopened.id).path===ref.path){
      if(acknowledged?.stale.has(reopened.baseAt)){
        rebaseReopenedInspection(reopened,d);
      }
      ehoSaveBar();
    }
    return;
  }
  if(!saved){P.baseAt=previousBase;ehoSaveBar();return}
  Object.assign(P.doc,{updatedBy:d.updatedBy,updatedAt:d.updatedAt,history:d.history});
  if(P.editRevision!==submittedRevision){ehoSaveBar();return}
  toast("Saved");
  closeInsp();
}
function onInspSnapshot(){
  renderInspList();
  const P=S.insp;if(!P)return;
  const record=S.inspections.find(x=>x.id===P.id);
  if(!record){if(!P.dirty){closeInsp();toast("That inspection was deleted.")}return}
  // The subscription can deliver our confirmed write before saveInsp resumes.
  // Let that save rebase a reopened draft without losing focus or newer edits.
  if(record.updatedAt && pendingInspectionSaves.get(D("inspections",P.id).path)===record.updatedAt)return;
  const p=acknowledgedInspection(record)||record;
  if(p.updatedAt!==P.baseAt){
    if(!P.dirty){S.insp={id:P.id,doc:clone(p),baseAt:p.updatedAt,dirty:false,remote:false};renderInspEditor()}
    else{P.remote=true;ehoSaveBar()}
  }
}
let createRequest = 0;
async function manualInsp(){
  if(mro())return;const now=Date.now();
  const d={inspectionDate:"",inspector:"",authority:"",visitType:"Routine inspection",rating:null,scores:{hygiene:"",structure:"",management:""},revisitDate:"",summary:"",goodPoints:[],
    issues:[],notes:"",source:"",createdBy:S.me,createdAt:now,updatedBy:S.me,updatedAt:now,history:[{by:S.me,at:now,what:"Entered by hand"}]};
  const route=diaryRouteGeneration, user=S.myUserId, request=++createRequest;
  const current=()=>!diarySessionEnded && !mro() && user===S.myUserId && route===diaryRouteGeneration && request===createRequest && !S.insp;
  try{
    const ref=await C("inspections").add(d);
    if(current())openInsp(ref.id,{...d,id:ref.id});
  }catch(error){if(current())fail(error)}
}

export function init(){ $("#ehoManual").addEventListener("click",manualInsp); }
export { manualInsp as create, renderInspList as render, closeInsp as close, onInspSnapshot as snapshot };
