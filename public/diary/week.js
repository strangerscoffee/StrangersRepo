// This week. The history calendar uses Today’s already loaded snapshots in records.js.
/* ---------- week ---------- */
const weekDayStatuses = {
  ok: { label: "Done", detail: "signed off", mark: "✓" },
  part: { label: "Partial", detail: "partly done", mark: "◐" },
  bad: { label: "Empty", detail: "nothing recorded", mark: "—" },
  closed: { label: "Closed", detail: "closed", mark: "×" },
  today: { label: "Today", detail: "today" },
  future: { label: "Later", detail: "upcoming" }
};
function renderWeek(){
  needHistory(S.week);
  const wk=S.week,w=S.weeks[wk]||{},list=checksOn(S.cfg.weekly||[],addDays(wk,6)),items=w.items||{},R=ro();
  $("#wkNext").disabled=wk>=monday(today());
  // the seven days, each with how complete it was
  const strip=$("#weekDays");strip.replaceChildren();
  const seen=new Set();
  for(let i=0;i<7;i++){
    const date=addDays(wk,i),day=parse(date),dd=S.days[date],st=dayStatus(dd,null,date),t=today();
    const cls=closure(dd)?"closed":date===t?"today":date>t?"future":dd&&dd.signed&&st.complete?"ok":st.any?"part":isClosed(date)?"closed":"bad";
    const lbl=day.toLocaleDateString("en-GB",{weekday:"short"});
    const status=weekDayStatuses[cls];
    if(status.mark)seen.add(cls);
    strip.append(el("button",{class:"wday "+cls,type:"button",disabled:date>t,title:status.detail,"aria-label":`${lbl} ${day.getDate()} ${status.label}, ${day.toLocaleDateString("en-GB",{month:"long",year:"numeric"})}`,"aria-current":date===t?"date":null,onclick:()=>goDay(date)},
      el("span",{text:lbl})," ",el("b",{text:String(day.getDate())})," ",el("span",{class:"day-status","aria-hidden":"true"},
        status.mark?el("span",{class:"day-mark",text:status.mark}):null,
        el("span",{class:status.mark?"day-word":"",text:status.label}))));
  }
  if(seen.size){
    strip.append(el("div",{class:"week-status-key","aria-hidden":"true"},
      ...Object.entries(weekDayStatuses).filter(([cls])=>seen.has(cls)).map(([cls,status])=>
        el("span",{},el("b",{class:cls,text:status.mark}),status.detail))));
  }
  const n=list.filter(c=>items[c.id]).length,all=n===list.length; // no end-of-week checks set up: the week can still be signed off
  checklist($("#wkList"),list,items,"wk",(cid,v)=>patchWeek(wk,{items:{[cid]:v},...stamp()}));roundChecks($("#wkList"));
  const version=D("weeks",wk).version()??0;
  checkFoot($("#wkFoot"),list,items,w,()=>{const set={},back={},viewed={};for(const c of list){set[c.id]=true;viewed[c.id]=!!items[c.id];if(!viewed[c.id])back[c.id]=false}
    void saveAllChecks("week",wk,"end-of-week checks",{version,items:viewed},options=>patchWeek(wk,{items:set,...stamp()},options),
      options=>patchWeek(wk,{items:back},options))});
  secCard($("#wkCard"),"weekly",all,all?badgeEl("done"):ringEl(n,list.length),"End-of-week checks",
    all?`${n} of ${n}${w.at?` · ${nameOf(w.by)}, ${when(w.at)}`:""}`:n?`${n} of ${list.length} ticked`:"Do these after the last shift of the week");
  const nt=$("#wkNotes"),ntx=(w.notes&&w.notes.text)||"";weeklyNote.render(ntx);
  nt.disabled=R;
  $("#wkNoteBy").textContent=w.notes&&w.notes.at?`Saved ${when(w.notes.at)} by ${nameOf(w.notes.by)}`:"";
  secCard($("#wkNoteCard"),"wknotes",true,badgeEl("acc","pen"),"Notes for the week",ntx?ntx.split("\n")[0]+(w.notes.by?` · ${nameOf(w.notes.by)}`:""):"Optional · pests, maintenance, anything to follow up");
  const sc=$("#wkSignCard");sc.replaceChildren();
  const review=weekNeedsReview(w);
  const sign=async()=>{
    if(await patchWeek(wk,{signed:{...stamp(),at:Math.max(Date.now(),w.checksAt||0),name:S.myName}}))
      toast("Week sign-off recorded on this device. Check the connection indicator for pending changes.");
  };
  if(w.signed){
    sc.className="scard glass signcard"+(review?"":" done");
    sc.append(...kids(el("span",{class:"big"},svgi(review?ICON.warn:ICON.check)),el("h2",{text:review?"Checks changed after week sign-off":"Week signed off"}),el("span",{class:"s",text:`By ${w.signed.name||nameOf(w.signed.by)} on ${when(w.signed.at)}`}),
      review?el("p",{class:"s",text:"Ask a manager to review the changes and reopen the week before signing it again."}):null,
      R||S.role==="staff"?null:el("button",{class:"btn ghost sm",type:"button",onclick:()=>patchWeek(wk,{signed:null})},"Undo sign-off")));
  }else{
    sc.className="scard glass signcard";
    sc.append(el("div",{class:"sec"},badgeEl(all?"acc":"",all?"pen":"lock"),el("span",{class:"t"},el("b",{text:"Sign off the week"}),
      el("span",{class:"s",text:all?`Signs as ${S.myName||"you"}.`:`Unlocks when the ${list.length-n===1?"last check is":`${list.length-n} checks are`} done`}))));
  }
  setFab($("#wkSignFab"),!w.signed&&all&&!R,`Sign off week as ${firstName(S.myName)}`,sign);
  updFab();
  resolveNames([w.by,w.signed&&w.signed.by,w.notes&&w.notes.by]);
}

export const week={render:renderWeek};
