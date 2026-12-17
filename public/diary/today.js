// Today: the day's checks, who's on shift (the rota), needs attention per site, and closures.

/* ---------- today ---------- */
const dayStages={
  Temps:{id:"tempsCard",key:"temps"}, Opening:{id:"openCard",key:"opening"},
  Closing:{id:"closeCard",key:"closing"}, "Sign off":{id:"signCard"}
};
// Keep one instance of each control, including its form association, writes and focus.
const dayHomes=new Map();
for(const {id} of Object.values(dayStages)){
  const card=document.getElementById(id),home=document.createComment(id);
  card.before(home);dayHomes.set(card,home);
}
function featureDayStage(card,focus){
  const work=$("#dayTask"),old=work.firstElementChild,advance=old!==card;
  if(advance){
    // Tab may already have reached the next card by the time the previous save arrives.
    const entering=card.contains(document.activeElement)?document.activeElement:null;
    if(old)dayHomes.get(old).after(old);
    work.append(card);
    if(entering){entering.focus({preventScroll:true});return}
  }
  if(!focus||(!advance&&document.activeElement!==document.body&&!focus.hidden))return;
  const sign=$("#signFab");
  const bulk=!advance&&focus.classList.contains("btn")&&card.querySelector(".secfoot button");
  const target=!sign.hidden?sign:bulk||card.querySelector(".sec")||card;
  if(!target.matches("button"))target.tabIndex=-1;
  target.focus({preventScroll:true});
}
function renderDay(){
  const active=document.activeElement;
  const focus=$("#dayTask").contains(active)||active===$("#signFab")?active:null;
  const reminder=active.closest("#dayUrgent [data-notice-id], #dayAlerts [data-notice-id]");
  renderDayInner(focus);
  if(reminder&&document.activeElement===document.body){
    const replacement=document.querySelector(`[data-notice-id="${CSS.escape(reminder.dataset.noticeId)}"]`);
    (replacement?.matches("button")?replacement:replacement?.querySelector("button"))?.focus({preventScroll:true});
  }
  updFab();
}

function paintTemperature(row,kind){
  const value=row.querySelector("input").value;
  const state=tempState(kind,value===""?null:Number(value));
  row.className="tf "+state;
  row.querySelector(".st").replaceChildren(...(state==="ok"?[svgi(ICON.check)]:
    state==="bad"||state==="warn"?[svgi(ICON.warn)]:[]));
}
function temperatureRow(u,date,site){
  const id=`t_${u.id}`;
  const inp=el("input",{type:"number",step:"0.1",id,placeholder:"°C","aria-label":`${u.name} temperature °C`});
  const row=el("div",{class:"tf"},el("label",{class:"n",for:id,text:u.name}),el("span",{class:"lim"}),
    el("span",{class:"v"},withMinus(inp),el("span",{class:"st","aria-hidden":"true"})));
  inp.addEventListener("input",()=>paintTemperature(row,u.kind));
  if(date!==today()){
    let expected=null;
    const begin=()=>expected??={reading:tlReading(S.days[date],u),ver:D("days",date,site).version()};
    inp.addEventListener("focus",begin);inp.addEventListener("input",begin);
    const reason=el("input",{type:"text","aria-label":"Reason for changing "+u.name+" reading",placeholder:"Reason for change"});
    const submit=el("button",{type:"button",class:"btn sm",onclick:async()=>{
      if(S.site!==site||S.date!==date||ro())return;
      const source=begin(),r=source.reading,value=inp.value.trim();
      if((r?.v!=null||r?.was)&&value!==String(r?.v??"")&&!reason.value.trim()){
        toast("Say why the reading is being changed");reason.focus();return;
      }
      submit.disabled=true;
      const write=saveReading(date,u,value,reason.value.trim(),source);
      inp._pendingWrite=write;
      if(await write){reason.value="";expected=null;toast("Reading recorded. Check the connection indicator for pending changes.")}
      inp._pendingWrite=null;submit.disabled=ro();
    }},"Save reading");
    reason.addEventListener("focus",begin);
    row.resetAmendment=()=>{expected=null;};
    row.append(el("div",{class:"temp-amend-controls"},reason,submit));
  }else inp.addEventListener("change",()=>{
    if(S.site!==site||S.date!==date||ro())return;
    const raw=inp.value.trim(),val=raw===""?null:Math.round(Number(raw)*10)/10;
    if((raw!==""&&!isFinite(val))||inp.dataset.sent===String(val))return;
    inp.dataset.sent=String(val);
    const write=patchDay(date,{temps:{[u.id]:{am:val==null?null:{v:val,...stamp()}}}});
    inp._pendingWrite=write;
    write.then(saved=>{
      if(inp._pendingWrite!==write)return;
      inp._pendingWrite=null;
      if(!saved)delete inp.dataset.sent;
    });
  });
  return row;
}
const stepsOf=(st,temps)=>[["Temps",temps?st.temps==="y":true],["Opening",st.open==="y"],["Closing",st.close==="y"],["Sign off",!!st.signed]];
/* ---------- the rota (rota.staffstrangerscoffee.com): who's on shift today ----------
 * When the site's week is published on the rota, Today lists today's shifts and says who opens and who closes.
 * Nothing changes on Today when there's no published rota. Data from use("rota") in claude-shim.js. */
S.rota=null;S.rotaUrl="/rota/";
let rotaRequest=null;
async function loadRota(){
  const site=S.site;
  if(!S.db||rotaRequest?.site===site)return;
  const request={site};rotaRequest=request;
  try{
    const svc=await window.claude?.use?.("rota");if(!svc||rotaRequest!==request)return;
    const r=await svc.today(site).catch(()=>null);
    if(rotaRequest!==request||site!==S.site)return;
    if(r){S.rota=r;if(r.rotaUrl)S.rotaUrl=r.rotaUrl}
    if(S.tab==="day")renderActiveDiaryPanel();else renderOnShift();
  }finally{if(rotaRequest===request)rotaRequest=null}
}
const rotaToday=()=>S.rota&&S.rota.site===S.site&&S.rota.day===today()&&S.date===today()&&S.rota.published?{...S.rota,shifts:S.rota.shifts.filter(x=>S.role==="admin"||x.me||x.open)}:null;
// "You're opening", "Priya closes", "Alex and Priya open".
function rotaWho(job){
  const r=rotaToday();if(!r)return "";
  const list=r.shifts.filter(x=>x.job===job&&!x.open);if(!list.length)return "";
  if(list.some(x=>x.me)&&list.length===1)return job==="opens"?"You're opening":"You're closing";
  const names=list.map(x=>x.me?"you":firstName(x.name));
  return names.length===1?`${names[0]} ${job==="opens"?"opens":"closes"}`:`${names.slice(0,-1).join(", ")} and ${names[names.length-1]} ${job==="opens"?"open":"close"}`;
}
// Folded by default (a tap on the heading opens it); S.onShiftOpen stays as chosen until the page is reloaded.
S.onShiftOpen=false;
function renderOnShift(){
  const box=$("#onShift"),r=rotaToday();
  box.hidden=!r||!r.shifts.length;if(box.hidden)return;
  const jobText={opens:"opening checks",closes:"closing checks and sign-off"},open=!!S.onShiftOpen;
  const shifts=[...r.shifts].sort((a,b)=>a.start.localeCompare(b.start)),mine=shifts.find(x=>x.me),people=shifts.filter(x=>!x.open).length,openN=shifts.length-people;
  const summary=S.role==="admin"?[`${people} on shift`,openN?`${openN} open shift${openN===1?"":"s"}`:""].filter(Boolean).join(" · "):mine?`You · ${mine.actualEnd?`${mine.actualStart}–${mine.actualEnd}`:`${mine.start}–${mine.end}`}`:`${shifts.length} open shift${shifts.length===1?"":"s"}`;
  box.classList.toggle("shut",!open);
  box.replaceChildren(el("div",{class:"row spread"},
      el("button",{type:"button",class:"onshift-toggle","aria-expanded":String(open),"aria-controls":"onShiftList",onclick:()=>{S.onShiftOpen=!open;renderOnShift()}},
        el("span",{class:"t"},el("h3",{id:"onShiftTitle",text:S.role==="admin"?"On shift today":"Your rota today"}),el("span",{class:"s",text:summary})),
        el("span",{class:"chev"},svgi(ICON.chevD))),
      el("a",{class:"linkbtn",href:S.rotaUrl},"Rota")),
    el("div",{class:"list",id:"onShiftList",hidden:!open},...shifts.map(x=>el("div",{class:"lrow"},
      el("span",{class:"avatar sm",text:x.open?"?":initials(x.name),"aria-hidden":"true"}),
      el("span",{class:"t"},el("b",{text:x.open?"Open shift":x.me?"You":x.name}),el("span",{class:"s",text:[(S.role==="admin"||x.me)&&x.actualEnd?`${x.actualStart}–${x.actualEnd} (was ${x.start}–${x.end})`:`${x.start}–${x.end}`,jobText[x.job]].filter(Boolean).join(" · ")})),
      x.job?el("span",{class:"pill "+(x.job==="opens"?"acc":""),text:x.job==="opens"?"Opens":"Closes"}):null))));
}
setInterval(()=>{if(!document.hidden)loadRota()},5*60*1000);
document.addEventListener("visibilitychange",()=>{if(!document.hidden)loadRota()});

function renderDayInner(focus){
  needHistory(S.date);
  const d=S.days[S.date]||{},s=S.cfg,st=dayStatus(d,s,S.date),R=ro(),isToday=S.date===today();
  renderOnShift();
  $("#todayBtn").hidden=isToday;
  const ids=[];
  // progress
  const steps=stepsOf(st,s.units.length),nDone=steps.filter(x=>x[1]).length,next=steps.find(x=>!x[1]);
  const stage=dayStages[d.signed?"Sign off":next?.[0]||"Sign off"];
  const activeCard=document.getElementById(stage.id);
  if(stage.key&&activeCard.parentElement!==$("#dayTask"))delete secOpen[stage.key+":"+S.date];
  const progress=$("#daySteps");
  if(!progress.firstElementChild){
    progress.append(el("div",{class:"head"},el("b"),el("span",{class:"pill acc",role:"status"})),
      el("div",{class:"steprow"},...steps.map(([t])=>el("button",{type:"button",class:"step",
        onclick:()=>goStep(t)},el("i"),el("span",{text:t})))));
  }
  progress.querySelector(".head b").textContent=isToday?"Today’s checks":"Daily checks";
  progress.querySelector(".pill").textContent=st.needsReview?"Review sign-off":d.signed?"Signed off":`${nDone} of 4 done`;
  const buttons=progress.querySelectorAll(".step");
  steps.forEach(([t,ok],i)=>{
    const current=!d.signed&&next?.[0]===t;
    buttons[i].className="step"+(ok?" on":current?" now":"");
    buttons[i].setAttribute("aria-label",`${t}: ${ok?"done":"to do"}. Go to it`);
    if(current)buttons[i].setAttribute("aria-current","step");else buttons[i].removeAttribute("aria-current");
  });
  // anything overdue at this site (today only)
  const al=$("#dayAlerts"),urgent=$("#dayUrgent");al.replaceChildren();urgent.replaceChildren();
  // New maintenance notifications for this person (two at most; the bell has the rest).
  if(isToday&&S.db){const nn=unreadNotifs();
    // Coloured by what it is: done (green), assigned to you (blue), new or overdue (amber, red when urgent).
    const priorities=nn.filter(x=>x.urgent||x.cls==="bad"),routine=nn.filter(x=>!x.urgent&&x.cls!=="bad");
    for(const x of [...priorities,...routine].slice(0,2)){
      const priority=x.urgent||x.cls==="bad";
      const detail=x.urgent&&!x.text.startsWith("Urgent")?"Urgent · "+x.text:x.text;
      (priority?urgent:al).append(alertEl(x.key,x.title,detail,["Open",()=>openMaintJob(x)],"notif "+(priority?"bad":x.cls),x.ic));
    }
    if(nn.length>2)al.append(el("button",{type:"button",class:"alertmore","data-notice-id":"notifications",onclick:openNotifs},svgi(ICON.bell),el("span",{text:`${nn.length-2} more notification${nn.length-2===1?"":"s"}`}),el("span",{class:"go",text:"Show"})));
  }
  const a=isToday&&S.db?siteAttention(S.site):null;
  if(a&&a.unused){
    al.append(alertEl("setup","Not in use yet",`Nothing is counted as missing at the ${curSite().name} until it starts.`,canTab("setup")?["Set up",()=>show("setup")]:null,""));
  }else if(a){
    const alerts=[]; // gathered, then shown below
    if(a.prevDue){const ps=a.pst,gaps=[];if(ps.open!=="y")gaps.push("opening");if(ps.tN<ps.tTot)gaps.push("temps");if(ps.close!=="y")gaps.push("closing");
      alerts.push(alertEl("unsigned:"+a.prev,ps.needsReview?nice(a.prev)+" needs sign-off review":`${nice(a.prev)} wasn't signed off`,ps.needsReview?"Checks were edited after signing.":gaps.length?"Still to do: "+gaps.join(", "):"Everything was ticked; it just needs signing",["Open",()=>goDay(a.prev)]))}
    if(tabOn("review")&&S.db&&!S.reviewsLoading){const{due}=reviewPeriod();
      if(due<today())alerts.push(alertEl("review","4-weekly review overdue",`It was due ${nice(due)}. Look back over the last four weeks and answer the questions.`,R?null:["Do it now",()=>show("review")]))}
    for(const{kind,t,ts}of a.tasks)
      alerts.push(alertEl(kind+":"+t.id,t.name,`${kind==="cleaning"?"Cleaning":kind==="fire"?"Fire safety":"Extra check"} · ${(t.freq||"").replace(/^./,c=>c.toUpperCase())} · ${ts.text.toLowerCase()}`,R?null:["Done",()=>completeTask(kind,t,a.id,"")]));
    // Two reminders at most, so today's checks stay near the top; the rest fold under one row.
    const more=alerts.length-2;
    if(more>1&&!S.alertsAll){
      al.append(...alerts.slice(0,2),el("button",{type:"button",class:"alertmore","data-notice-id":"overdue",onclick:()=>{S.alertsAll=true;renderDay()}},
        svgi(ICON.warn),el("span",{text:`${more} more overdue`}),el("span",{class:"go",text:"Show"})));
    }else al.append(...alerts);
  }
  const cl=closure(d);
  const cn=$("#closedNote");cn.hidden=!cl&&!isClosed(S.date);
  cn.textContent=cl?`Closed: ${cl.reason}. Marked by ${nameOf(cl.by)}, ${when(cl.at)}. This day isn't counted as incomplete.`:`${curSite().name} is set as closed on ${parse(S.date).toLocaleDateString("en-GB",{weekday:"long"})}s. You can still record checks if it opened.`;
  cn.classList.toggle("closedday",!!cl);
  renderCloseDay(d);
  const info=S.settings.info||{};
  $("#siteNotePanel").hidden=!info.note;$("#siteNoteTitle").textContent=`${curSite().name} notes`;
  $("#siteNote").replaceChildren(renderBody(info.note||""));
  // temperatures
  const tc=$("#tempsCard");tc.hidden=!s.units.length&&!S.settings.fresh;
  const units=$("#units"),bad=[],chips=[];let last=null;
  const scope=JSON.stringify([S.site,S.date,s.units.map(u=>[u.id,u.kind,u.name])]);
  if(units.dataset.scope!==scope){
    units.dataset.scope=scope;
    units.replaceChildren(...s.units.map(u=>temperatureRow(u,S.date,S.site)));
    if(!s.units.length)units.append(el("div",{class:"empty",text:"No fridges or freezers set up yet. Add them in Setup."}));
  }
  for(const [index,u] of s.units.entries()){
    const r=d.temps?.[u.id]?.am,v=r?.v??"",cls=tempState(u.kind,v);
    if(r){ids.push(r.by);if(!last||r.at>last.at)last=r}
    if(cls==="bad")bad.push([u,v]);
    if(v!=="")chips.push(el("span",{class:"chip "+cls,text:`${u.name} ${v}°`}));
    const row=units.children[index],inp=row.querySelector("input");
    inp.disabled=R;row.querySelector(".minus").disabled=R;
    for(const control of row.querySelectorAll(".temp-amend-controls input,.temp-amend-controls button"))control.disabled=R||control.matches("button")&&!!inp._pendingWrite;
    if(document.activeElement!==inp&&!row.querySelector(".temp-amend-controls")?.contains(document.activeElement)&&!inp._pendingWrite){
      row.resetAmendment?.();
      inp.value=String(v);
      inp.dataset.sent=String(v===""?null:v);
    }
    row.querySelector(".lim").textContent=(u.kind==="freezer"?"−18°C or colder":"5°C or below")+(r?` · ${time(r.at)}, ${nameOf(r.by)}`:"");
    paintTemperature(row,u.kind);
  }
  const adv=$("#tempAdvice");adv.replaceChildren();
  if(bad.length){
    const[u,v]=bad[0];
    adv.append(el("div",{class:"advice"},el("b",{text:bad.length>1?`${bad.length} readings out of range`:`${u.name} is out of range (${v}°C)`}),
      el("span",{text:`Move high-risk food to a unit that's in range, check the door seal and setting, then take the reading again in 30 minutes. If it's still ${u.kind==="freezer"?"above −15°C":"above 8°C"}, call the engineer and decide what to throw away.`}),
      R?null:el("button",{class:"btn ghost sm",type:"button",onclick:()=>{openSec($("#probCard"),"problems");renderDay();const pb=$("#problems");if(!pb.value)problemsNote.edit(`${u.name} read ${v}°C at ${time(Date.now())}. `);pb.focus();pb.scrollIntoView({block:"center",behavior:diaryScroll()})}},"Write down what you did")));
  }
  const tDone=st.tN>=st.tTot&&st.tTot>0;
  secCard(tc,"temps",tDone&&!bad.length,bad.length?badgeEl("bad"):tDone?badgeEl("done"):ringEl(st.tN,st.tTot),"Temperatures",
    bad.length?"Out of range: needs action":tDone?`All in range${last?` · ${time(last.at)}, ${nameOf(last.by)}`:""}`:s.units.length?`${st.tN} of ${st.tTot} readings recorded`:"");
  const tch=$("#tempChips");tch.replaceChildren(...chips);tch.hidden=!tc.classList.contains("shut")||!chips.length;
  // opening and closing
  let openDone=false;
  for(const[key,list,card,box,foot,title]of[["opening",checksOn(s.opening,S.date),"#openCard","#openList","#openFoot","Opening checks"],["closing",checksOn(s.closing,S.date),"#closeCard","#closeList","#closeFoot","Closing checks"]]){
    const part=d[key]||{};const items=part.items||{};
    checklist($(box),list,items,key,(cid,v)=>patchDay(S.date,{[key]:{items:{[cid]:v},...stamp(),...(v?{}:{allDone:null})}}));roundChecks($(box));
    if(part.by)ids.push(part.by);if(part.allDone&&part.allDone.by)ids.push(part.allDone.by);
    const n=list.filter(c=>items[c.id]).length,all=list.length>0&&n===list.length;
    const date=S.date,version=D("days",date).version()??0;
    checkFoot($(foot),list,items,part,()=>{const set={},back={},viewed={};for(const c of list){set[c.id]=true;viewed[c.id]=!!items[c.id];if(!viewed[c.id])back[c.id]=false}
      void saveAllChecks("day",date,`${key} checks`,{version,part:key,items:viewed},
        options=>patchDay(date,{[key]:{items:set,...stamp(),allDone:stamp()}},options),
        options=>patchDay(date,{[key]:{items:back,allDone:null}},options))});
    const who=rotaWho(key==="opening"?"opens":"closes");
    // On a phone, closing checks wait folded while the opening checks are still to do in the morning.
    const later=key==="closing"&&!n&&S.date===today()&&ukHour()<14&&!openDone&&matchMedia("(max-width:1023px)").matches;
    if(key==="opening")openDone=all;
    secCard($(card),key,all,all?badgeEl("done"):ringEl(n,list.length),title,
      (who?who+" · ":"")+(all?`${n} of ${n}${part.allDone||part.at?` · ${nameOf((part.allDone||part).by)}, ${time((part.allDone||part).at)}`:""}`:n?`${n} of ${list.length} ticked`:key==="closing"?`After close · ${list.length} checks`:`${list.length} checks`),later);
  }
  // problems
  const pb=$("#problems"),pt=(d.problems&&d.problems.text)||"";problemsNote.render(pt);
  pb.disabled=R;
  if(d.problems&&d.problems.by)ids.push(d.problems.by);
  $("#probBy").textContent=d.problems&&d.problems.at?`Saved ${time(d.problems.at)} by ${nameOf(d.problems.by)}`:"";
  secCard($("#probCard"),"problems",true,badgeEl("acc","pen"),"Problems & changes (Corrective actions)",pt?pt.split("\n")[0]:bad.length?"Note what you did about the reading":"Optional · nothing noted");
  renderHandover(R,ids);
  // sign off
  const sc=$("#signCard");sc.replaceChildren();
  const missing=steps.slice(0,3).filter(x=>!x[1]).map(x=>x[0].toLowerCase().replace("temps","temperatures")+(x[0]==="Temps"?"":" checks"));
  const sign=async()=>{
    if(await patchDay(S.date,{signed:{...stamp(),at:Math.max(Date.now(),d.checksAt||0),name:S.myName}}))
      toast("Sign-off recorded on this device. Check the connection indicator for pending changes.");
  };

  if(d.signed){
    ids.push(d.signed.by);
    const who=d.signed.name||nameOf(d.signed.by),on=d.signed.at&&dayOf(d.signed.at)!==S.date?" on "+short(dayOf(d.signed.at)):"";
    sc.className="scard glass signcard"+(st.needsReview?"":" done");
    sc.append(...kids(el("span",{class:"big"},svgi(st.needsReview?ICON.warn:ICON.check)),el("h2",{text:st.needsReview?"Checks changed after sign-off":"Day signed off"}),el("span",{class:"s",text:`By ${who} at ${time(d.signed.at)}${on}`}),
      st.needsReview?el("p",{class:"s",text:"Ask a manager to review the changes and reopen the day before signing it again."}):null,
      R||S.role==="staff"?null:el("button",{class:"btn ghost sm",type:"button",onclick:()=>patchDay(S.date,{signed:null})},"Undo sign-off")));
  }else{
    sc.className="scard glass signcard";
    sc.append(el("div",{class:"sec"},badgeEl(missing.length?"":"acc",missing.length?"lock":"pen"),el("span",{class:"t"},el("b",{text:"Sign off"}),
      el("span",{class:"s",text:missing.length?"Still to do: "+missing.join(", "):`Confirms the day's checks were done. Signs as ${S.myName||"you"}.`}))));
    if(missing.length&&!R)sc.append(el("div",{class:"secfoot"},el("span",{class:"s",text:"Couldn't do everything? Say why under Problems, then sign off."}),
      el("button",{class:"btn ghost sm",type:"button",onclick:()=>{
        if(!pt.trim()){openSec($("#probCard"),"problems");renderDay();$("#problems").focus();toast("Write what was missed under Problems first.");return}
        sign();
      }},"Sign off anyway")));
  }
  setFab($("#signFab"),!d.signed&&!missing.length&&!R,`Sign off as ${firstName(S.myName)}`,sign);
  featureDayStage(activeCard,focus);
  resolveNames(ids);
}
// From the progress bar: open that part of the day and bring it into view.
function goStep(t){
  const {id,key}=dayStages[t],card=document.getElementById(id);
  if(key)openSec(card,key);
  renderDay();
  const pending=key==="temps"?[...card.querySelectorAll(".tf input:not(:disabled)")].find(i=>!i.value||i.closest(".tf.bad")):
    card.querySelector("input:not(:checked):not(:disabled)");
  const target=pending||(t==="Sign off"&&!$("#signFab").hidden?$("#signFab"):card.querySelector("button.sec")||card);
  if(card.parentElement!==$("#dayTask"))card.scrollIntoView({behavior:diaryScroll(),block:"start"});
  else target.scrollIntoView({behavior:diaryScroll(),block:"nearest"});
  if(!target.matches("input,button"))target.tabIndex=-1;
  target.focus({preventScroll:true});
}
function alertEl(noticeId,title,sub,action,cls,ic){
  return el("div",{class:"alert "+(cls==null?"":cls),"data-notice-id":noticeId},el("span",{class:"ic"},svgi(ICON[ic||"warn"])),el("span",{class:"t"},el("b",{text:title}),el("span",{class:"s",text:sub})),
    action?el("button",{class:"btn sm",type:"button",onclick:action[1]},action[0]):null);
}

/* ---------- needs attention (per site) ---------- */
function prevTradingDay(s,days){
  for(let i=1;i<=7;i++){const d=addDays(today(),-i);if(closure(days[d]))continue;if(!isClosed(d,s)||(days[d]&&dayStatus(days[d],activeCfg(s),d).any))return d}
  return null;
}
function siteAttention(id){
  const sm=S.sum[id];if(!sm||!sm.ready)return null;
  // This site's own lists are already here in full (and include this device's own changes): use them. Other sites
  // come from the summary (src/summary.ts): their recent days and their checks and cleaning without logs.
  const live=id===S.site&&!!S.settings;
  const s=live?S.settings:sm.settings,days=live?S.days:sm.days,cfg=activeCfg(s),t=today();
  const st=dayStatus(days[t],cfg,t),closedToday=!!closure(days[t])||isClosed(t,s)&&!st.any;
  const prev=prevTradingDay(s,days),pd=prev?days[prev]:null,pst=prev?dayStatus(pd,cfg,prev):null;
  const tasks=[];
  for(const kind of["cleaning","extras","fire"]){
    if(!tabOn(kind,s))continue;
    for(const x of (live?S[kind]:sm[kind])||[]){const ts=taskState(x);if(ts.overdue)tasks.push({kind,t:x,ts})}
  }
  tasks.sort((a,b)=>(a.t.lastAt||0)-(b.t.lastAt||0));
  let openDue=!closedToday&&st.oT>0&&st.open!=="y";
  const first=[sm.firstDay,...Object.keys(days)].filter(Boolean).sort()[0]||null;
  const start=s.startDate||first;
  const unused=s.fresh&&!first;
  const prevDue=!unused&&!!prev&&!!start&&prev>=start&&(!pd?.signed||pst.needsReview);
  if(unused)openDue=false;
  return{id,s,cfg,t,st,closedToday,prev,pd,pst,tasks,openDue,prevDue,unused,start,count:(openDue?1:0)+(prevDue?1:0)+tasks.length};
}
// Today → "Closed today?": mark the day shown as closed with a reason, or reopen it.
// Setup → Closures & holidays: plan closures ahead (one day or a run of days, here or at all four sites), and see
// and remove the ones from the last two months onwards.
function closureForm(){
  for(const r of CLOSE_REASONS)$("#clChips").append(el("button",{type:"button",class:"fchip",onclick:()=>{$("#clReason").value=r}},r));
  $("#clAdd").addEventListener("click",async()=>{
    const from=$("#clFrom").value,to=$("#clTo").value||from,reason=$("#clReason").value.trim(),msg=$("#clMsg");
    if(!from){msg.textContent="Choose the date it's closed.";return}
    if(!reason){msg.textContent="Write why it's closed.";$("#clReason").focus();return}
    if(to<from){msg.textContent="The end date is before the start.";return}
    const dates=[];for(let d=from;d<=to;d=addDays(d,1))dates.push(d);
    if(dates.length>31){msg.textContent="Add up to 31 days at a time.";return}
    const sites=$("#clAll").checked?SITES.map(x=>x.id):[S.site],closed={reason,...stamp()};
    msg.textContent="Saving…";const fails=new Set();
    for(const site of sites)for(const date of dates){
      try{
        if(site===S.site){if(!(await patchDay(date,{closed})))throw new Error("refused")}
        else{const ref=D("days",date,site);try{await ref.update({closed})}catch(e){if(e&&e.code==="not_found")await ref.set({date,closed});else throw e}}
      }catch(e){fails.add(siteOf(site).name)}
    }
    msg.textContent=fails.size?`Couldn't save at the ${[...fails].join(", ")}. Try again.`:"";
    if(!fails.size){$("#clFrom").value="";$("#clTo").value="";$("#clReason").value="";$("#clAll").checked=false;
      toast(`Closed ${dates.length===1?nice(from):`${nice(from)} to ${nice(to)}`}${sites.length>1?" at all four sites":""}`)}
  });
}
function renderClosures(){
  const box=$("#clList");if(!box)return;box.replaceChildren();
  const R=ro(),from=addDays(today(),-60);
  const list=Object.entries(S.days).filter(([date,d])=>date>=from&&closure(d)).sort(([a],[b])=>a.localeCompare(b));
  if(!list.length)box.append(el("div",{class:"empty",text:"No closures in the last two months or coming up."}));
  for(const[date,d]of list){const cl=closure(d);
    const del=R?null:el("button",{class:"btn ghost sm danger",type:"button"},"Remove");
    if(del)armDelete(del,"Remove",async()=>{if(await save(()=>patchDay(date,{closed:null})))toast(`${nice(date)} is no longer closed`)});
    box.append(el("div",{class:"lrow"},el("span",{class:"t"},el("b",{text:date===today()?"Today":`${nice(date)} ${parse(date).getFullYear()}`}),
      el("span",{class:"s",text:`${cl.reason} · ${nameOf(cl.by)}`})),date>=today()?el("span",{class:"pill acc",text:"Coming up"}):null,del));
  }
  for(const x of["#clFrom","#clTo","#clReason","#clAll","#clAdd"])$(x).disabled=R;
}
function renderCloseDay(d){
  const box=$("#closeDay");if(!box)return;box.replaceChildren();
  // Staff can mark only today closed; reopening a day, or closing an earlier one, is for managers and admins (the Worker checks too).
  const cl=closure(d),R=ro(),staff=S.role==="staff";box.hidden=R||S.date>today()||(staff&&!cl&&S.date!==today());if(box.hidden)return;
  const date=S.date,label=date===today()?"today":nice(date);
  if(cl){box.append(staff?el("p",{class:"note",text:"Only a manager or admin can reopen a closed day."}):el("button",{class:"btn ghost sm",type:"button",onclick:async()=>{if(await save(()=>patchDay(date,{closed:null})))toast(`${nice(date)} reopened`)}},"Reopen this day"));return}
  const det=el("details",{class:"closeday"},el("summary",{},`Shop closed ${label}? Mark it closed`));
  const txt=el("input",{type:"text",id:"cdReason",placeholder:"Why it was closed, e.g. Boiler broken, engineer booked","aria-label":"Why it was closed"});
  const chips=el("div",{class:"chiprow wrap"},...CLOSE_REASONS.map(r=>el("button",{type:"button",class:"fchip",onclick:()=>{txt.value=r;txt.focus()}},r)));
  const go=el("button",{class:"btn sm",type:"button",onclick:async()=>{const reason=txt.value.trim();if(!reason){toast("Write why it was closed");txt.focus();return}
    if(await save(()=>patchDay(date,{closed:{reason,...stamp()}})))toast(`${nice(date)} marked closed`)}},"Mark as closed");
  det.append(chips,el("div",{class:"row"},txt,go));
  box.append(det);
}
function dueDate(t){const n=FREQ[t.freq],b=t.lastAt||t.importedAt;if(!b||!n)return"";return addDays(dayOf(b),n)}
function goDay(date){S.date=date;show("day");renderDay();renderHead()}

/* ---------- Shop notes & handover (the owner's request, 3 Dec 2026) ----------
   Notes for the next shift or tomorrow at this shop (handover/<id>: text, day, by, at, cleared). A note shows on its day
   and every day after until someone clears it; looking back at an earlier day shows the notes that were open then.
   Only a few show at first so the card never takes over the page ("Show n more").
   Checklists (the owner's request, 3 Dec 2026): kind "checklist", text = the title, items = {<id>: {t, n, done}}
   (done null or {by, at}; a removed item is null). Each item is ticked, edited or removed on its own (a merge of just
   that item, so two devices never overwrite each other), progress carries over day to day, and the checklist can be
   cleared by anyone, ticked or not. */
const HAND_SHOWN=3,HAND_ITEMS=40;
const byName=by=>{const n=nameOf(by);return n==="you"?"You":n};
let handMore=false,handMoreKey="",handEdit=null;
const handDrafts=new Map(), handSaves=new Map();
// A clear freezes the saved items. Keep it unavailable until every tick on that note
// has been saved or accepted by the offline queue, including repeated taps on one item.
const handPending=new Map();
const handNoteKey=note=>JSON.stringify([S.site,S.me,note]);
const handItemKey=(note,item)=>JSON.stringify([S.site,S.me,note,item]);
function handCarried(n,date){
  return dayOf(n.at)<date || (S.rota?.site===S.site&&S.rota.day===date&&S.rota.carriedHandovers?.includes(n.id));
}
function handoverOn(date){
  return (S.handover||[]).filter(n=>n&&n.text&&n.at&&dayOf(n.at)<=date&&(!n.cleared||!n.cleared.at||(date!==today()&&dayOf(n.cleared.at)>date)))
    .sort((a,b)=>{
      const priority=n=>Number(handCarried(n,date)&&(n.kind!=="checklist"||checkItems(n,date).some(it=>!it.done)));
      return priority(b)-priority(a)||b.at-a.at;
    });
}
function checkItems(n,date=S.date){
  const ticks=date===today()?handPending.get(handNoteKey(n.id)):null;
  return Object.entries(n.items&&typeof n.items==="object"?n.items:{}).filter(([,it])=>it&&typeof it.t==="string")
    .map(([id,it])=>{
      const pending=ticks?.items.get(id);
      const done=pending?pending.done:it.done||null;
      return {id,t:it.t,n:+it.n||0,done:done?.at&&dayOf(done.at)>date?null:done};
    })
    .sort((a,b)=>a.n-b.n||a.id.localeCompare(b.id));
}
const handId=()=>Date.now().toString(36).slice(-5)+Math.random().toString(36).slice(2,6);
const handKey=()=>S.site+":"+S.date+":"+S.me;
const handVisible=key=>!diarySessionEnded&&S.tab==="day"&&S.date===today()&&handKey()===key;
function currentHandChecklist(edit,notes=handoverOn(S.date)){
  if(!edit||edit!==handEdit||edit.key!==handKey()||edit.route!==diaryRouteGeneration||S.tab!=="day"||S.date!==today()||ro()||diarySessionEnded)return null;
  return notes.find(n=>n.id===edit.id&&n.kind==="checklist");
}
function renderHandover(R,ids){
  const card=$("#handCard"),list=$("#handList"),isToday=S.date===today(),notes=handoverOn(S.date),key=handKey();
  if(handMoreKey!==key){handMore=false;handMoreKey=key;handEdit=null}
  const live=isToday&&!R;
  const when=ts=>(dayOf(ts)===today()?"Today":dayOf(ts)===addDays(today(),-1)?"Yesterday":short(dayOf(ts)))+", "+time(ts);
  const sameRoute=handEdit?.route===diaryRouteGeneration&&S.tab==="day";
  const editorSelector=sameRoute?`.hand-check[data-note="${CSS.escape(handEdit.id)}"]`:null;
  const editor=editorSelector&&list.querySelector(editorSelector);
  if(!currentHandChecklist(handEdit,notes))handEdit=null;
  const edit=handEdit,act=document.activeElement,editorFocused=editor?.contains(act);
  const moreFocused=act.matches("#handList > .hand-more button");
  const tickFocus=list.contains(act)?act.dataset.handItem:null;
  // Someone renaming an item keeps their input until it commits on blur.
  const typing=edit&&editorFocused&&act.matches(".hand-item.editing input");
  const draft=editor?.querySelector(".hand-newitem input");
  const focusSelector=[".hand-newitem input",".hand-newitem button",'.hand-head button[aria-pressed="true"]']
    .find(selector=>editor?.querySelector(selector)===act);
  // Keep the latest notes visible and make room for the active checklist until editing ends.
  const compact=notes.filter((n,index)=>index<HAND_SHOWN||n.id===edit?.id);
  for(const n of notes)ids.push(n.by);
  const rows=(handMore?notes:compact).map(n=>{
    const meta=carried=>el("span",{class:"s",text:`${byName(n.by)} · ${when(n.at)}${carried?" · Carried forward":""}`});
    if(n.kind!=="checklist")return el("li",{class:"hand-note","data-note":n.id},
      el("span",{class:"t"},el("span",{class:"hand-text",text:n.text}),
        meta(handCarried(n,S.date))),
      live?el("button",{class:"btn ghost sm",type:"button","aria-label":"Clear note: "+n.text,onclick:()=>clearHandover(n)},svgi(ICON.check),"Clear"):null);
    const items=checkItems(n),done=items.filter(it=>it.done).length,all=items.length&&done===items.length,editing=edit?.id===n.id;
    const itemRow=it=>{
      if(editing)return el("li",{class:"hand-item editing"},
        el("input",{type:"text",value:it.t,maxlength:120,"aria-label":"Item",onchange:e=>{
          if(currentHandChecklist(edit)?.items?.[it.id])editItem(n,it,e.target.value);
        },
          onkeydown:e=>{if(e.key==="Enter"){e.preventDefault();e.target.blur()}}}),
        el("button",{class:"btn ghost sm",type:"button","aria-label":"Remove "+it.t,onclick:()=>{
          if(currentHandChecklist(edit)?.items?.[it.id])removeItem(n,it);
        }},"Remove"));
      return el("li",{class:"hand-item"+(it.done?" done":"")},el("label",{},
        el("input",{type:"checkbox",class:"rc ok",checked:!!it.done,disabled:!live,"data-hand-item":handItemKey(n.id,it.id),onchange:e=>tickItem(n,it,e.target.checked)}),
        el("span",{text:it.t})));
    };
    return el("li",{class:"hand-note hand-check","data-note":n.id},
      el("div",{class:"hand-head"},
        el("span",{class:"t"},el("b",{class:"hand-text",text:n.text}),meta(!all&&handCarried(n,S.date))),
        live?el("button",{class:"btn ghost sm",type:"button","aria-pressed":String(editing),onclick:e=>{
          const focused=document.activeElement===e.currentTarget;
          handEdit=editing?null:{id:n.id,key,route:diaryRouteGeneration};
          renderDay();
          if(focused){
            const toggle=list.querySelector(`[data-note="${CSS.escape(n.id)}"] .hand-head button`);
            (toggle||list.querySelector(".hand-more button")||card.querySelector(".sec")).focus({preventScroll:true});
          }
        }},editing?"Done":"Edit"):null),
      el("div",{class:"hand-prog"},el("span",{class:"s",role:"status",text:`${done} of ${items.length} complete`}),
        el("div",{class:"progress",role:"progressbar","aria-label":n.text+" progress","aria-valuemin":"0","aria-valuemax":String(items.length),"aria-valuenow":String(done)},
          el("i",{style:`width:${items.length?Math.round(100*done/items.length):0}%`}))),
      el("ul",{class:"hand-items"},...items.map(itemRow)),
      editing&&items.length<HAND_ITEMS?el("form",{class:"hand-row hand-newitem",onsubmit:e=>{
        e.preventDefault();
        if(!currentHandChecklist(edit))return;
        const box=e.target.querySelector("input"),v=box.value;box.value="";
        addItem(n,v,items).then(ok=>{
          if(ok||!currentHandChecklist(edit))return;
          const b=list.querySelector(`[data-note="${CSS.escape(n.id)}"] .hand-newitem input`);
          if(b&&!b.value)b.value=v;
        });
      }},
        el("input",{type:"text",maxlength:120,autocomplete:"off","aria-label":"New item for "+n.text,placeholder:"Add an item"}),
        el("button",{class:"btn ghost sm",type:"submit"},"Add item")):null,
      live?el("div",{class:"hand-foot"},
        el("button",{class:"btn ghost sm",type:"button","aria-label":"Clear checklist: "+n.text,onclick:()=>clearHandover(n)},svgi(ICON.check),"Clear checklist"),
        all?null:el("span",{class:"s",text:"Not every item is ticked yet"})):null);
  });
  let moreButton;
  if(!typing){
    const hidden=notes.length-compact.length;
    list.replaceChildren(...rows);
    if(hidden){
      moreButton=el("button",{class:"btn ghost sm",type:"button","aria-expanded":String(handMore),
        onclick:()=>{handMore=!handMore;renderDay()}},handMore?"Show fewer":`Show ${hidden} more`);
      list.append(el("li",{class:"hand-more"},moreButton));
    }
    if(!rows.length)list.append(el("li",{class:"hand-empty s",text:isToday?"Nothing to pass on.":"No notes were open on this day."}));
  }
  // A focused item editor can keep the existing rows in place while a tick settles.
  for(const clear of list.querySelectorAll(".hand-check .hand-foot button"))
    clear.disabled=handPending.has(handNoteKey(clear.closest("[data-note]").dataset.note));
  placeHandover(isToday&&notes.length>0);
  const nextEditor=edit&&editor&&!typing&&list.querySelector(editorSelector);
  const box=nextEditor&&nextEditor.querySelector(".hand-newitem input");
  if(box&&draft){
    box.value=draft.value;
    box.setSelectionRange(draft.selectionStart,draft.selectionEnd,draft.selectionDirection);
  }
  const form=$("#handForm");form.hidden=!live;
  renderHandoverForm();
  const n=notes.length;
  secCard(card,"handover",!n,badgeEl(n?"acc":"","pen"),"Shop notes & handover",
    n?`${n} note${n===1?"":"s"} to pass on · ${notes[0].text}`:isToday?"Nothing to pass on · Add a note":"No notes open");
  if(tickFocus&&!typing)([...list.querySelectorAll("[data-hand-item]")].find(input=>input.dataset.handItem===tickFocus)||card.querySelector(".sec"))?.focus({preventScroll:true});
  else if(nextEditor&&focusSelector)(nextEditor.querySelector(focusSelector)||nextEditor.querySelector(".hand-head button")).focus({preventScroll:true});
  else if(!typing&&(moreFocused||editorFocused&&!nextEditor))(moreButton||card.querySelector(".sec")).focus({preventScroll:true});
}
/* Mornings (the owner's request, 4 Dec 2026): until midday UK time, today's open notes sit between Temperatures and
   the opening/closing checks, where the morning shift will see them; from 12:00, and with nothing open, the card is back
   in its usual place under Problems & changes. */
const HAND_MORNING_UNTIL="12:00";
const handMorning=()=>SC.londonNow()<HAND_MORNING_UNTIL;
let handWasMorning=null;
function placeHandover(hasNotes){
  const card=$("#handCard"),up=hasNotes&&handMorning();
  const anchor=up?$("#checksRow"):$("#probCard");
  if(!anchor)return;
  if(up){if(card.nextElementSibling!==anchor)anchor.before(card)}
  else if(anchor.nextElementSibling!==card)anchor.after(card);
  card.classList.toggle("hand-up",up);
}
// Move it back down at midday without waiting for something else to redraw the page.
setInterval(()=>{const m=handMorning();if(handWasMorning!==null&&m!==handWasMorning&&S.db&&S.date===today())renderDay();handWasMorning=m},60000);
function renderHandoverForm(){
  const key=handKey(),draft=handDrafts.get(key),saving=handSaves.get(key);
  const kind=draft?.kind??"note",list=kind==="checklist";
  const box=$("#handText"),items=$("#handItems"),add=$("#handAdd");
  if(box.value!==(draft?.text??""))box.value=draft?.text??"";
  if(items.value!==(draft?.items??""))items.value=draft?.items??"";
  for(const b of document.querySelectorAll("[data-hand-kind]"))b.setAttribute("aria-pressed",String(b.dataset.handKind===kind));
  items.hidden=!list;
  add.disabled=!!saving;
  add.textContent=saving?(saving==="checklist"?"Adding checklist…":"Adding note…"):(list?"Add checklist":"Add note");
  box.placeholder=list?"Checklist title, e.g. Stock run needed":"e.g. Running low on takeaway cups";
  box.setAttribute("aria-label",list?"Checklist title":"New note for the next shift");
}
function editHandoverDraft(kind=handDrafts.get(handKey())?.kind??"note"){
  const key=handKey(),prev=handDrafts.get(key),text=$("#handText").value,items=$("#handItems").value;
  if(prev?.kind===kind&&prev.text===text&&prev.items===items)return;
  handDrafts.set(key,{kind,text,items});
  renderHandoverForm();
}
async function addHandover(){
  const site=S.site,date=S.date,key=handKey();
  if(handSaves.has(key)||ro()||!handVisible(key))return;
  const draft=handDrafts.get(key),kind=draft?.kind??"note";
  const text=draft?.text.replace(/\s+/g," ").trim().slice(0,300);
  if(!text){$("#handText").focus();return}
  let items;
  if(kind==="checklist"){
    const lines=draft.items.split("\n").map(l=>l.replace(/\s+/g," ").replace(/^[-*•☐\[\] ]+/,"").trim().slice(0,120)).filter(Boolean).slice(0,HAND_ITEMS);
    if(!lines.length){$("#handItems").focus();toast("Add at least one item, one per line");return}
    items=Object.fromEntries(lines.map((t,n)=>[handId(),{t,n,done:null}]));
  }
  const data={...(items?{kind,items}:{}),text,day:date,...stamp(),cleared:null};
  handSaves.set(key,kind);renderHandoverForm();
  try{
    await C("handover",site).add(data);
    // Retire the submitted text even if the person navigated away before it finished.
    if(handDrafts.get(key)===draft)handDrafts.set(key,{kind,text:"",items:items?"":draft.items});
    if(handVisible(key))toast(items?"Checklist added":"Note added");
  }catch(e){if(handVisible(key))fail(e)}
  finally{handSaves.delete(key);if(handVisible(key))renderHandoverForm()}
}
async function tickItem(n,it,on){
  const ref=D("handover",n.id),me=S.me,key=handKey(),route=diaryRouteGeneration,k=handNoteKey(n.id),done=on?stamp():null;
  const ticks=handPending.get(k)||{count:0,items:new Map()};
  // Serialize taps on the same item so a slow tick cannot overtake its
  // untick. Different items still save independently.
  const previous=ticks.items.get(it.id)?.write;
  const current=()=>handVisible(key)&&diaryRouteGeneration===route;
  const write=Promise.resolve(previous).then(()=>!diarySessionEnded&&S.me===me&&
    save(()=>ref.update({items:{[it.id]:{done}}}),e=>{if(current())fail(e)}));
  const pending={done,write};
  ticks.count++;ticks.items.set(it.id,pending);handPending.set(k,ticks);renderDay();
  try{
    await write;
  }finally{
    if(ticks.items.get(it.id)===pending)ticks.items.delete(it.id);
    if(--ticks.count===0)handPending.delete(k);
    if(handVisible(key)&&$("#handList").querySelector(`[data-note="${CSS.escape(n.id)}"]`))renderDay();
  }
}
async function editItem(n,it,value){
  const t=value.replace(/\s+/g," ").trim().slice(0,120);
  if(!t||t===it.t){renderDay();return}
  await save(()=>D("handover",n.id).update({items:{[it.id]:{t}}}));
}
async function removeItem(n,it){
  await undoableHandoverUpdate(n,{items:{[it.id]:null}},{items:{[it.id]:{t:it.t,n:it.n,done:it.done}}},"Item removed");
}
async function addItem(n,value,items){
  const t=value.replace(/\s+/g," ").trim().slice(0,120);
  if(!t)return false;
  return !!await save(()=>D("handover",n.id).update({items:{[handId()]:{t,n:Math.max(-1,...items.map(i=>i.n))+1,done:null}}}));
}
async function clearHandover(n){
  if(handPending.has(handNoteKey(n.id)))return;
  const what=n.kind==="checklist"?"Checklist":"Note";
  await undoableHandoverUpdate(n,{cleared:stamp()},{cleared:null},what+" cleared");
}
async function undoableHandoverUpdate(n,patch,undo,message){
  const key=handKey(),route=diaryRouteGeneration,ref=D("handover",n.id);
  const current=()=>handVisible(key)&&diaryRouteGeneration===route;
  const onError=e=>{if(current())fail(e)};
  if(await save(()=>ref.update(patch),onError)&&current())
    toast(message,["Undo",()=>{if(current())return save(()=>ref.update(undo),onError)}]);
}
