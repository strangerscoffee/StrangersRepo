// Site task lists, temperature log and diary history available with the Today snapshots.
/* ---------- task lists (extra checks, cleaning, fire safety) ---------- */
const TASKS={
  extras:{list:"#xList",form:"#xForm",title:"#xFormTitle",panel:"#xFormPanel",noun:"extra check",
    fields:[["name","Check","text","e.g. Probe thermometer accuracy check"],["how","How to do it","text","e.g. Iced water and boiling water test; record in Prove it"],["freq","How often","freq"],["who","Who does it","text","e.g. Duty manager"]]},
  cleaning:{list:"#kList",form:"#kForm",title:"#kFormTitle",panel:"#kFormPanel",noun:"cleaning task",
    fields:[["name","Item or area","text","e.g. Coffee machine group heads"],["how","How to clean (method & product)","text","e.g. Backflush with cleaning tablet, rinse"],["freq","How often","freq"],["who","Who does it","text","e.g. Closing barista"]]},
  fire:{list:"#fList",form:"#fForm",title:"#fFormTitle",panel:"#fFormPanel",noun:"fire safety check",
    fields:[["name","Check","text","e.g. Fire alarm test"],["how","How to do it","text","e.g. Use a different call point each week"],["freq","How often","freq"],["who","Who does it","text","e.g. Duty manager"]]}};
const pendingTaskSaves=new Map();
const taskSaveKey=(kind,id,site=S.site)=>JSON.stringify([site,kind,id]);
/* The usual fire safety checks for a small UK food business (the Regulatory Reform (Fire Safety) Order 2005 asks the
   responsible person to keep fire equipment maintained and tested; the timings follow the British Standards fire
   services work to). Added once from the empty list; every site edits, removes or adds its own. */
const FIRE_DEFAULTS=[
  ["Fire alarm test","Set off a different call point each week (key or test tool); check the alarm is heard everywhere, then reset. Note which call point.","weekly","Duty manager"],
  ["Escape routes and fire doors","Fire exits unlocked and clear inside and out, exit signs in place, fire doors close fully and aren't wedged open.","weekly","Duty manager"],
  ["Emergency lighting test","Short test: switch the lights to battery (test key) and check every emergency light comes on; report any that don't.","monthly","Duty manager"],
  ["Fire extinguishers and fire blanket","Each one in its place and easy to reach, pin and seal intact, gauge in the green, no damage; blanket in place.","monthly","Duty manager"],
  ["Fire drill","Evacuate everyone to the assembly point; note how long it took, who took part and anything to improve.","six-monthly","Manager"],
  ["Fire alarm service","Serviced by a competent fire alarm engineer. Keep their certificate.","six-monthly","Manager (engineer)"],
  ["Emergency lighting full test","Full-duration test and service by a competent person. Keep their certificate.","yearly","Manager (engineer)"],
  ["Fire extinguisher service","Serviced by a competent engineer, who tags each one. Keep their certificate.","yearly","Manager (engineer)"],
  ["Fire risk assessment review","Review the written fire risk assessment, and sooner after any change to the building, layout or staff.","yearly","Manager"],
  ["Staff fire training","Everyone knows the alarm, the escape routes, the assembly point and how to use the extinguishers; new staff on their first day.","yearly","Manager"]];
const fireDefaultsPending=new Set(),fireDefaultsPaused=new Map();
async function addFireDefaults(btn,resuming){
  const site=S.site,me=S.me,route=diaryRouteGeneration;
  const signedIn=()=>!diarySessionEnded&&S.me===me;
  const visible=()=>signedIn()&&S.site===site&&S.tab==="fire"&&diaryRouteGeneration===route;
  const paused=fireDefaultsPaused.get(site);
  if(!me||!visible()||ro()||fireDefaultsPending.has(site)||(resuming?paused?.me!==me:paused?.me===me))return;
  const tasks=C("fire",site),now=Date.now();
  fireDefaultsPending.add(site);btn.disabled=true;
  let i=resuming?paused.next:0,n=0,confirmed=true,adding=false;
  try{
    // A colleague may have added one of the remaining names while this setup was paused.
    const names=resuming?await tasks.confirmedFireNames():S.fire.map(t=>t.name);
    if(resuming&&!visible())return;
    const have=new Set(names.map(normT));
    for(;i<FIRE_DEFAULTS.length;i++){
      if(!signedIn())return;
      const [name,how,freq,who]=FIRE_DEFAULTS[i];
      if(have.has(normT(name)))continue;
      const data={name,how,freq,who,createdAt:now,linkId:newLinkId(),sites:[site]};
      adding=true;
      if(resuming){
        await tasks.doc().set(data,{ifVersion:0,requireConfirmedFireAdd:true});
      }else{
        const ref=await tasks.add(data);
        // The usual add can resolve from the offline queue as well as a server reply.
        // An unconfirmed prefix must never become a resumable job.
        if(ref.version()<=0)confirmed=false;
      }
      adding=false;n++;
    }
    if(resuming)fireDefaultsPaused.delete(site);
    if(visible()){
      if(n)toast(`Added ${n} fire safety checks. Edit or remove any that don't apply here.`);
      else if(resuming)toast("The remaining fire safety checks are already listed.");
    }
  }catch(e){
    if(signedIn()&&adding){
      // This exact refusal occurs before writing. A time-out or other unconfirmed result
      // may have written the record; never offer to replay those requests.
      const rateLimited=e?.httpStatus===429&&e.code==="rate_limited";
      if((confirmed&&(resuming||n>0)&&rateLimited)||(resuming&&e?.code==="confirmation_blocked"))
        fireDefaultsPaused.set(site,{me,next:i});
      else if(resuming)fireDefaultsPaused.delete(site);
    }
    if(visible())fail(e);
  }finally{
    fireDefaultsPending.delete(site);
    if(signedIn()&&S.site===site&&S.tab==="fire"&&!ro()){
      if(resuming||fireDefaultsPaused.get(site)?.me===me)renderTasks("fire");
      else{
        const current=$("#fList [data-fire-defaults]");
        if(current)current.disabled=false;
      }
    }
  }
}
function buildTaskForm(kind){
  const cfg=TASKS[kind],box=$(cfg.form);box.replaceChildren();
  const f=el("div",{class:"fields"});
  for(const[k,lbl,type,ph]of cfg.fields){
    const id=`${kind}_f_${k}`;let inp;
    if(type==="freq"){inp=el("select",{id});for(const o of Object.keys(FREQ))inp.append(el("option",{value:o},o[0].toUpperCase()+o.slice(1)));inp.value="weekly"}
    else inp=el("input",{type:"text",id,placeholder:ph});
    f.append(el("div",{class:"field"},el("label",{class:"label",for:id,text:lbl}),inp));
  }
  const msg=el("span",{class:"by"});
  const cancel=el("button",{class:"btn ghost",hidden:true,onclick:()=>editTask(kind,null)},"Cancel edit");
  const del=el("button",{class:"btn ghost danger",hidden:true},"Remove");
  box._disarm=armDelete(del,"Remove",async()=>{
    const draft=box._draft;
    if(await save(()=>D(kind,draft.id).delete())){
      if(box._draft===draft)editTask(kind,null);
      toast("Removed");
    }
  });
  const pick=sitePicker(kind+"_sites");
  const fields=()=>Object.fromEntries(cfg.fields.map(([k])=>[k,$(`#${kind}_f_${k}`).value]));
  const saveBtn=el("button",{class:"btn",onclick:async()=>{
    const draft=box._draft,site=S.site,me=S.me,key=taskSaveKey(kind,draft.id,site);
    if(pendingTaskSaves.has(key)||ro())return;
    const values=fields(),sites=pick.get(),v=Object.fromEntries(Object.entries(values).map(([k,value])=>[k,value.trim()]));
    if(!v.name){msg.textContent="Give it a name first.";return}
    const visible=()=>!diarySessionEnded&&S.site===site&&S.me===me&&S.tab===kind;
    const focused=document.activeElement===saveBtn;
    const createId=draft.id?null:C(kind,site).doc().id;
    const newKey=createId&&taskSaveKey(kind,createId,site);
    const pending={v,sites,me};
    pendingTaskSaves.set(key,pending);
    if(newKey)pendingTaskSaves.set(newKey,pending);
    updateTaskButtons(kind);
    msg.textContent="";
    try{
      const r=await multiSave(kind,sites,v,{editId:draft.id,createId,old:draft.old,patch:true,
        onError:e=>{if(visible()&&box._draft===draft)fail(e)}});
      if(!r)return;
      if(visible())toast(`Saved ${v.name}${r.where}.${r.warn}`);
      const current=box._draft,id=draft.id||createId;
      if(diarySessionEnded||S.site!==site||S.me!==me||(current!==draft&&current.id!==id))return;
      current.id=id;
      current.old={name:r.fails.length?(draft.old?.name||v.name):v.name,linkId:r.linkId};
      if(current===draft&&visible()&&!r.fails.length&&JSON.stringify([values,sites])===JSON.stringify([fields(),pick.get()])){
        editTask(kind,null);
      }else{
        $(cfg.title).textContent="Edit "+v.name;
        del.hidden=false;
      }
    }finally{
      pendingTaskSaves.delete(key);
      if(newKey)pendingTaskSaves.delete(newKey);
      updateTaskButtons(kind);
      if(focused&&visible()&&box._draft===draft&&document.activeElement===document.body)saveBtn.focus({preventScroll:true});
    }
  }},"Save");
  box.append(f,pick.el,el("div",{class:"row"},saveBtn,cancel,del,msg));
  box._cancel=cancel;box._del=del;box._pick=pick;box._save=saveBtn;box._msg=msg;
  box._draft={id:null,old:null};
}
function updateTaskButtons(kind){
  const box=$(TASKS[kind].form);
  const pending=pendingTaskSaves.has(taskSaveKey(kind,box._draft.id));
  box._save.disabled=pending;box._del.disabled=pending;
}
function editTask(kind,t){
  const cfg=TASKS[kind],box=$(cfg.form),id=t?.id||null;
  const pending=id&&pendingTaskSaves.get(taskSaveKey(kind,id));
  const values=pending&&pending.me===S.me?{...pending.v,sites:pending.sites}:t;
  box._disarm();
  box._draft={id,old:t};
  $(cfg.title).textContent=t?"Edit "+values.name:"Add a "+cfg.noun;
  for(const[k,,type]of cfg.fields)$(`#${kind}_f_${k}`).value=values?.[k]||(type==="freq"?"weekly":"");
  box._cancel.hidden=true;box._del.hidden=!t;box._pick.set(values?.sites);box._msg.textContent="";
  updateTaskButtons(kind);
  setForm(kind,!!t);
}
function renderTasks(kind){
  const cfg=TASKS[kind],box=$(cfg.list),site=S.site,focused=document.activeElement;
  const notes=new Map([...box.querySelectorAll("input[data-task-note]")].map(input=>[input.dataset.taskNote,input]));
  box.replaceChildren();
  const R=ro(),ids=[];let over=0;
  const items=[...S[kind]].map(t=>({t,st:taskState(t),due:dueDate(t)}));
  if(!items.length)box.append(el("div",{class:"empty glass",text:`Nothing listed yet.${R?"":` Tap ${FORMS[kind].add} to add your first ${cfg.noun}.`}`}));
  const resume=kind==="fire"&&fireDefaultsPaused.get(S.site)?.me===S.me;
  if(kind==="fire"&&!R&&(resume||!items.length)){
    if(resume)box.append(el("p",{class:"s",text:"Some checks were saved. Wait a few minutes, then resume to add the remaining checks."}));
    box.append(el("div",{class:"row"},el("button",{class:"btn",type:"button","data-fire-defaults":"",disabled:fireDefaultsPending.has(S.site),onclick:e=>addFireDefaults(e.currentTarget,resume)},resume?"Resume fire safety setup":"Add the usual fire safety checks")));
  }
  const groups=[["Overdue",x=>x.st.overdue],["Due today",x=>!x.st.overdue&&x.st.cls==="warn"&&FREQ[x.t.freq]>0],["As needed",x=>!FREQ[x.t.freq]],["Coming up",()=>true]];
  const left=new Set(items);
  for(const[label,test]of groups){
    const g=[...left].filter(test);g.forEach(x=>left.delete(x));if(!g.length)continue;
    g.sort((a,b)=>(a.due||"9").localeCompare(b.due||"9")||a.t.name.localeCompare(b.t.name));
    if(label==="Overdue")over=g.length;
    const list=el("div",{class:"list glass"});
    for(const{t,st}of g){
      if(t.lastBy)ids.push(t.lastBy);
      const noteKey=taskSaveKey(kind,t.id,site);
      const note=notes.get(noteKey)||el("input",{type:"text",placeholder:"Note (optional)","data-task-note":noteKey});
      note.setAttribute("aria-label","Note for "+t.name);
      async function finish(withNote){
        if(note.pending)return;
        const value=note.value;
        note.pending=true;
        try{
          if(await completeTask(kind,t,site,withNote?value.trim():"")&&withNote&&note.value===value)note.value="";
        }finally{note.pending=false}
      }
      const hist=(t.log||[]).slice(0,10).map((e,i)=>{
        let del=null;
        if(!R){del=el("button",{class:"btn ghost sm danger",type:"button","aria-label":`Delete the entry for ${lastWhen(e.at,e.set)}`},"Delete");armDelete(del,"Delete",()=>deleteTaskEntry(kind,t,S.site,i))}
        return el("li",{},el("span",{text:lastWhen(e.at,e.set)}),el("span",{class:"s",text:nameOf(e.by)+(e.note?" · "+e.note:"")}),del)});
      const dateId=`${kind}_last_${t.id}`;
      const dateIn=el("input",{type:"date",id:dateId,max:today(),value:t.lastAt?dayOf(t.lastAt):""});
      for(const e of(t.log||[]).slice(0,10))ids.push(e.by);
      list.append(xrow(kind+t.id,{
        title:t.name,
        sub:[(t.freq||"").replace(/^./,c=>c.toUpperCase()),t.who,t.lastAt?`last ${lastWhen(t.lastAt,t.lastSet)}, ${nameOf(t.lastBy)}`:"never done"].filter(Boolean).join(" · "),
        right:[label==="Coming up"||label==="As needed"?el("span",{class:"pill "+(label==="As needed"?"":"ok"),text:label==="As needed"?"As needed":st.text.replace(/^Due /,"")}):el("span",{class:"pill "+st.cls,text:st.overdue?st.text.replace(/^Not done yet · /,"").replace(/^Overdue by (\d+) days?$/,"$1d late"):"Today"}),
          R?null:el("button",{class:"btn sm",type:"button",onclick:()=>finish(false)},"Done")],
        details:[t.how?el("p",{class:"how",text:t.how}):null,
          R?null:el("div",{class:"row"},note,el("button",{class:"btn ghost sm",type:"button",onclick:()=>finish(true)},"Done with note")),
          R?null:el("div",{class:"row lastdate"},el("label",{class:"label",for:dateId,text:"Last done on"}),dateIn,
            el("button",{class:"btn ghost sm",type:"button",onclick:()=>setTaskDate(kind,t,S.site,dateIn.value)},"Save date")),
          hist.length?el("ul",{class:"hist"},...hist):el("p",{class:"s",text:"Not recorded as done yet."}),
          R?null:el("div",{class:"row"},el("button",{class:"btn ghost sm",type:"button",onclick:()=>editTask(kind,t)},"Edit "+cfg.noun))]}));
    }
    box.append(el("div",{class:"label"+(label==="Overdue"?" bad":""),text:`${label} · ${g.length}`}),list);
  }
  $(cfg.panel).hidden=R||!formOpen[kind];
  if(focused?.matches("input[data-task-note]")&&box.contains(focused))focused.focus({preventScroll:true});
  resolveNames(ids);
  return over;
}

// Delete one entry from a task's history (ticked by mistake, or the wrong date). If it was the latest, the
// task's last-done date goes back to the entry before it, so the next due date is worked out from that.
async function deleteTaskEntry(kind,t,site,i){
  const log=[...(t.log||[])],[gone]=log.splice(i,1);if(!gone)return;
  const before={lastAt:t.lastAt||null,lastBy:t.lastBy||null,lastSet:!!t.lastSet};
  const patch={log:logDrop(gone.at)};
  if(t.lastAt===gone.at||!log.length){const prev=log[0];patch.lastAt=prev?prev.at:null;patch.lastBy=prev?prev.by:null;patch.lastSet=!!(prev&&prev.set);patch.taskIfLatest=t.lastAt??null}
  if(await save(()=>D(kind,t.id,site).update(patch)))
    toast(`${t.name}: entry for ${lastWhen(gone.at,gone.set)} deleted`,["Undo",()=>save(()=>D(kind,t.id,site).update({...(Object.hasOwn(patch,"lastAt")?{...before,taskIfLatest:patch.lastAt}:{}),log:logAdd(gone)}))]);
}
// Set the date a task was last carried out by hand, e.g. when it was done but not ticked off at the time.
// Stored at midday on that date (now, if it's today) and marked lastSet so it shows without a time.
async function setTaskDate(kind,t,site,value){
  const m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(value||"");
  if(!m){toast("Choose a date first");return}
  const d=new Date(Date.UTC(+m[1],+m[2]-1,+m[3],12)); // midday (UK time is UTC or an hour ahead: the same day)
  const isToday=today()===value;
  if(!isToday&&d>new Date()){toast("That date is in the future");return}
  const at=isToday?Date.now():d.getTime();
  const entry={at,by:S.me,note:"Date entered by hand",set:true};
  const before={lastAt:t.lastAt||null,lastBy:t.lastBy||null,lastSet:!!t.lastSet};
  // A date entered by hand is the task's last-done date, so it goes to the top of the history whatever its date.
  if(await save(()=>D(kind,t.id,site).update({lastAt:at,lastBy:S.me,lastSet:true,log:{$op:"prepend",items:[entry],key:"at",max:30}})))
    toast(`${t.name}: last done ${lastWhen(at,true)}`,["Undo",()=>save(()=>D(kind,t.id,site).update({...before,taskIfLatest:entry.at,log:logDrop(entry.at)}))]);
}

/* ---------- temperature log ----------
   Every fridge and freezer reading at this site, a day per row, newest first. Open a day to add a missed reading
   or amend one: the reading's first value is kept as `was` (with who took it and when), and the amendment is
   stamped with who changed it, when, and why. Removing a reading keeps it the same way (v: null). */
// A write response can advance a reference's version before the history query delivers the corresponding data.
const temperatureDayVersions=new WeakMap();
const TL_RANGES=[["7","Last 7 days"],["28","Last 4 weeks"],["91","Last 3 months"],["365","Last 12 months"]];
let TL={range:(()=>{try{return localStorage.getItem("sfbb.tlRange")||"28"}catch(e){return"28"}})()};
function tempLogForm(){
  const box=$("#tlChips");
  $("#tlList").addEventListener("input",event=>{
    const row=event.target.closest(".xrow");
    if(row)row.dataset.draft="true";
  });
  for(const[k,l]of TL_RANGES)box.append(el("button",{type:"button",role:"radio","data-r":k,onclick:()=>{TL.range=k;try{localStorage.setItem("sfbb.tlRange",k)}catch(e){}renderTempLog()}},l));
}
function readingAmendment(date,r,raw,note){
  const v=raw===""?null:Math.round(Number(raw)*10)/10;
  if(raw!==""&&!isFinite(v))throw Error("Enter a number, like 3.5 or -19");
  if(r&&r.v===v||!r&&v==null)return null;
  if((r?.v!=null||r?.was)&&date!==today()&&!note)throw Object.assign(Error("Say why the reading is being changed"),{field:"note"});
  const am={v,...stamp(),note:note||""};
  if(r?.was)am.was=r.was;
  else if(r?.v!=null)am.was={v:r.v,by:r.by,at:r.at};
  if(r?.v!=null&&(date!==today()||note)||r?.was)am.amended=true;
  if(r?.late||(!r||r.v==null)&&!r?.was&&date!==today())am.late=true;
  return am;
}
async function saveReading(date,u,raw,note,expected){
  try {
    const am=readingAmendment(date,expected.reading,raw,note);
    return !am||await patchDay(date,{temps:{[u.id]:{am}}},{ifVersion:expected.ver});
  }catch(e){toast(e.message);return false}
}

function temperatureRowDetails(date,cells,R,editingVersion){
  const details=[], fields=[];
  for(const c of cells){
    const id=`tl_${date}_${c.u.id}`;
    const inp=el("input",{type:"number",step:"0.1",inputmode:"decimal",id,value:c.v==null?"":String(c.v),placeholder:"°C",disabled:R,"aria-label":`${c.u.name} on ${nice(date)}, °C`});
    fields.push({input:inp,cell:c});
    const hist=[];
    if(c.r&&c.r.v!=null)hist.push(`${c.r.amended||c.r.was?"Changed":c.r.late?"Added later":"Taken"} ${when(c.r.at)}, ${fullName(c.r.by)}${c.r.note?" · "+c.r.note:""}`);
    if(c.r&&c.r.v==null&&c.r.was)hist.push(`Removed ${when(c.r.at)}, ${fullName(c.r.by)}${c.r.note?" · "+c.r.note:""}`);
    if(c.r&&c.r.was)hist.push(`First recorded as ${c.r.was.v}°C, ${when(c.r.was.at)}, ${fullName(c.r.was.by)}`);
    details.push(el("div",{class:"tlunit "+(c.c||"")},
      el("label",{class:"n",for:id},el("b",{text:c.u.name}),el("span",{class:"s",text:c.u.kind==="freezer"?" · −18°C or colder":" · 5°C or below"})),
      el("span",{class:"v"},withMinus(inp)),
      hist.length?el("div",{class:"s tlh",text:hist.join("\n")}):null));
  }
  if(!R){
    const note=el("input",{type:"text",placeholder:"Reason for the change (e.g. misread, probe recalibrated)","aria-label":`Reason for changing ${nice(date)}`});
    const refreshRow=()=>{
      const row=note.closest(".xrow");if(!row?.isConnected)return;
      const focused=row.contains(document.activeElement);
      row.remove();
      renderTempLog();
      if(focused)document.getElementById(fields[0].input.id)?.closest(".xrow")?.querySelector(".xmain").focus({preventScroll:true});
    };
    const saveBtn=el("button",{class:"btn sm",type:"button","data-save-reading":"",onclick:async()=>{
      if(saveBtn.disabled)return;
      const temps={};
      for(const {input,cell} of fields){
        try {
          const am=readingAmendment(date,cell.r,input.value.trim(),note.value.trim());
          if(am)temps[cell.u.id]={am};
        }catch(e){toast(e.message);(e.field==="note"?note:input).focus();return}
      }
      if(!Object.keys(temps).length){toast("Nothing changed");return}
      const row=note.closest(".xrow"), editor=note.closest(".xmore");
      const controls=Array.from(editor.querySelectorAll("input:enabled,button:enabled"));
      const focused=editor.contains(document.activeElement);
      row.dataset.saving="true";
      for(const control of controls)control.disabled=true;
      saveBtn.textContent="Saving…";
      const recorded=await patchDay(date,{temps},{ifVersion:editingVersion});
      if(!row.isConnected)return;
      delete row.dataset.saving;
      if(recorded){
        note.value="";delete row.dataset.draft;saveBtn.textContent="Recorded";
        // Keep the submitted values visible until the history query reflects the write (including an offline overlay).
        row.waitingForReadings=(version,cells)=>version===editingVersion&&cells.some(({u,r})=>temps[u.id]&&temps[u.id].am.at!==r?.at);
        if(focused&&document.activeElement===document.body)row.querySelector(".xmain").focus({preventScroll:true});
        renderTempLog();
        toast(nice(date)+": readings recorded");
        if(Object.entries(temps).some(([id,{am}])=>am.v!=null&&tempState(cells.find(c=>c.u.id===id).u.kind,am.v)==="bad"))
          toast(nice(date)+": a reading is out of range. Write what you did in Problems & changes.",["Open the day",()=>goDay(date)]);
      }else{
        for(const control of controls)control.disabled=false;
        saveBtn.textContent="Save changes";
        renderTempLog();
        if(focused&&document.activeElement===document.body)(saveBtn.disabled?row.querySelector("[data-reading-conflict] button"):saveBtn).focus({preventScroll:true});
      }
    }},"Save changes");
    details.push(el("div",{class:"note","data-reading-conflict":"",role:"status",hidden:true},
      "This day has changed. Reload its readings to start a new amendment. ",
      el("button",{class:"btn ghost sm",type:"button",onclick:refreshRow},"Reload readings")));
    details.push(el("div",{class:"row"},note,saveBtn,el("button",{class:"btn ghost sm",type:"button",onclick:()=>goDay(date)},"Open the day")));
  }
  return details;
}

function renderTempLog(){
  const box=$("#tlList");if(!box||S.tab!=="templog")return;
  selectDiaryRadio($("#tlChips"),button=>button.dataset.r===TL.range);
  const units=S.settings.units,R=ro(),t=today(),ids=[];
  if(!units.length){box.replaceChildren(el("div",{class:"empty glass",text:`No fridges or freezers are set up at the ${curSite().name}.${canTab("setup")?" Add them in Setup.":""}`}));$("#tlStats").replaceChildren();$("#tlKey").textContent="";return}
  const from=addDays(t,-(Number(TL.range)-1)),start=hardStart()||"";
  needHistory(from);
  let readings=0,out=0,missing=0;
  const scope=JSON.stringify([diaryRouteGeneration,S.site,S.myUserId,S.me,S.role,R,TL.range,units.map(u=>[u.id,u.kind,u.name])]);
  let list=box.firstElementChild;
  if(list?.dataset.scope!==scope){
    list=el("div",{class:"list glass"});list.dataset.scope=scope;box.replaceChildren(list);
  }
  const remaining=new Map(Array.from(list.children,row=>[row.dataset.date,row]));
  const active=document.activeElement;
  const focusedEditor=active?.closest("#tlList .xmore")?.parentElement;
  const focusedDisclosure=active?.closest("#tlList .xmain")?.closest(".xrow");
  let previous=null;
  for(let date=t;date>=from;date=addDays(date,-1)){
    if(start&&date<start)break;
    if(diaryStart()&&date<diaryStart()&&!S.days[date])continue;
    const d=S.days[date],closed=!!closure(d)||isClosed(date)&&!(d&&dayStatus(d,null,date).any);
    const cells=units.map(u=>{const r=tlReading(d,u),v=r&&r.v!=null?Number(r.v):null;
      if(v!=null){readings++;if(tempState(u.kind,v)==="bad")out++}else if(!closed&&date<t)missing++;
      if(r){ids.push(r.by);if(r.was)ids.push(r.was.by)}
      return{u,r,v,c:v==null?"":tempState(u.kind,v)}});
    const existing=remaining.get(date);
    const editing=existing&&!R&&!existing.waitingForReadings&&(existing.dataset.draft||existing.dataset.saving||existing===focusedEditor);
    if(closed&&!cells.some(c=>c.r)&&!editing&&!existing?.waitingForReadings)continue;
    remaining.delete(date);
    const pills=cells.map(c=>el("span",{class:"pill "+(c.v==null?(date<t&&!closed?"bad":""):c.c==="ok"?"ok":c.c),title:c.u.name},`${c.u.name}: ${c.v==null?"–":c.v+"°"}${c.r&&(c.r.was||c.r.amended||c.r.late)?" ✎":""}`));
    const latestVersion=R?null:D("days",date).version();
    const editingVersion=R?null:temperatureDayVersions.get(d)??0;
    if(existing?.waitingForReadings?.(editingVersion,cells)){previous=existing;continue}
    // Keep an in-progress editor attached so live updates cannot move its caret or dismiss a phone keyboard.
    if(editing){
      existing.querySelector(".tlpills").replaceChildren(...pills);
      if(existing.dataset.version!==String(latestVersion)){
        existing.querySelector("[data-reading-conflict]").hidden=false;
        existing.querySelector("[data-save-reading]").disabled=true;
        existing.querySelector("[data-reading-conflict] button").disabled=!!existing.dataset.saving||existing.dataset.version===String(editingVersion);
      }
      previous=existing;continue;
    }
    const details=()=>temperatureRowDetails(date,cells,R,editingVersion);
    const amended=cells.some(c=>c.r&&(c.r.was||c.r.amended||c.r.late));
    const row=xrow("tl"+date,{title:date===t?"Today":nice(date),sub:closed?(closure(d)?"Closed: "+closure(d).reason:"Closed"):amended?"Includes a changed or late reading":"",right:[el("span",{class:"tlpills"},...pills)],details});
    row.dataset.date=date;row.dataset.version=String(editingVersion);
    if(existing){
      existing.replaceWith(row);
      if(existing===focusedDisclosure)row.querySelector(".xmain").focus({preventScroll:true});
    }else list.insertBefore(row,previous?previous.nextElementSibling:list.firstElementChild);
    previous=row;
  }
  for(const row of remaining.values())row.remove();
  if(!list.children.length)box.replaceChildren(el("div",{class:"empty glass",text:"No days in this period."}));
  const stat=(n,l,c)=>el("div",{class:"stat glass"},el("b",{class:c||"",text:n}),el("span",{text:l}));
  $("#tlStats").replaceChildren(stat(String(readings),"readings"),stat(String(out),"out of range",out?"bad":"ok"),stat(String(missing),"missed",missing?"warn":"ok"));
  $("#tlKey").textContent=units.map(u=>`${u.name}: ${u.kind==="freezer"?"−18°C or colder":"5°C or below (8°C legal maximum)"}`).join(" · ");
  resolveNames(ids);
}

/* ---------- history ---------- */
function renderHistory(){
  const grid=$("#strip"),focusedDate=grid.contains(document.activeElement)?document.activeElement.dataset.date:null;
  const dateButtons=new Map();
  grid.replaceChildren();
  const end=today(),{first,days,complete,trading}=historyWindow(end),start=monday(first);
  let missed=0,hot=0;const exc=[];
  for(const h of["M","T","W","T","F","S","S"])grid.append(el("span",{class:"h",text:h}));
  for(let date=start;date<=addDays(monday(end),6);date=addDays(date,1)){
    const dd=parse(date);
    if(date<first||date>end){grid.append(el("span",{class:"cd out",text:String(dd.getDate())}));continue}
    if(!days.has(date)){grid.append(el("span",{class:"cd out",title:"Before the diary started",text:String(dd.getDate())}));continue}
    const{day:d,status:st,closed,shut}=days.get(date);
    if(closed)exc.push([date,"closed","Closed: "+closed.reason,""]);
    if(!shut&&!st.complete&&date<end&&!st.any)missed++;
    const cls=shut?"closed":st.complete||(d&&d.signed&&!st.needsReview)?"ok":st.any?"part":date<end?"bad":"";
    const button=el("button",{class:"cd "+cls+(date===end?" today":"")+(st.issue?" hot":""),type:"button",title:nice(date),"aria-label":nice(date),
      "data-date":date,"aria-current":date===end?"date":null,"aria-describedby":cls?`history-${cls}`:null,onclick:()=>goDay(date)},String(dd.getDate()));
    dateButtons.set(date,button);grid.append(button);
    if(d&&d.temps)for(const u of S.settings.units){const r=d.temps[u.id]&&d.temps[u.id].am;if(r&&tempState(u.kind,r.v)==="bad"){hot++;exc.push([date,"temperature:"+u.id,`${u.name} read ${r.v}°C`,"bad"])}}
    if(date<end&&!st.complete&&!shut)exc.push([date,"incomplete",st.any?"Diary not completed":"No diary entry",st.any?"warn":"bad"]);
    if(d&&d.problems&&d.problems.text)exc.push([date,"problem",d.problems.text,""]);
  }
  const stat=(n,l,c)=>el("div",{class:"stat glass"},el("b",{class:c||"",text:n}),el("span",{text:l}));
  $("#histStats").replaceChildren(stat(`${complete}/${trading}`,"days complete",complete>=trading-2?"ok":"warn"),stat(String(missed),"days missed",missed?"bad":"ok"),stat(String(hot),"readings out of range",hot?"bad":"ok"));
  if(focusedDate)(dateButtons.get(focusedDate)||$("#pageTitle")).focus({preventScroll:true});
  renderHistoryExceptions(exc.reverse(),dateButtons);
}

function renderHistoryExceptions(exceptions,dateButtons){
  const box=$("#excList");
  const focused=box.contains(document.activeElement)?document.activeElement:null;
  const keys=exceptions.map(([date,kind])=>JSON.stringify([S.site,date,kind]));
  const visibleKeys=new Set(keys);
  const rows=new Map();
  for(const row of [...box.children]){
    if(visibleKeys.has(row.dataset.exception))rows.set(row.dataset.exception,row);
    else row.remove();
  }
  let next=box.firstElementChild;
  for(const [index,[date,,text,c]] of exceptions.entries()){
    const key=keys[index];
    let row=rows.get(key);
    if(row){
      const label=row.querySelector("b"),dot=row.querySelector(".sdot");
      if(label.textContent!==text)label.textContent=text;
      dot.className="sdot "+c;
    }else row=el("button",{class:"lrow",type:"button","data-exception":key,"data-date":date,onclick:()=>goDay(date)},
      el("span",{class:"sdot "+c}),el("span",{class:"t"},el("b",{text}),el("span",{class:"s",text:nice(date)})),el("span",{class:"chev"},svgi(ICON.chevR)));
    if(row!==next)box.insertBefore(row,next);
    next=row.nextElementSibling;
  }
  if(!exceptions.length)box.append(el("div",{class:"empty",text:"Nothing to report in the last 4 weeks."}));
  if(focused&&document.activeElement===document.body){
    if(focused.isConnected)focused.focus({preventScroll:true});
    else (dateButtons.get(focused.dataset.date)||$("#pageTitle")).focus();
  }
}
