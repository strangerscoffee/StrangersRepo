// The team directory and maintenance notifications shown throughout the diary.

/* ---------- the team (everyone with an account) ---------- */
S.team=[];
let teamLoading=null;
// The directory supplies assignees and employee ownership selectors.
function usesTeamDirectory(tab){
  return tab==="maintenance"||tab==="staff"||(S.role==="admin"&&(tab==="contacts"||tab==="onboarding"));
}
function loadTeam(){
  if(!S.user?.team||!S.me||diarySessionEnded||teamLoading)return teamLoading;
  const user=S.me;
  teamLoading=S.user.team().then(team=>{
    if(diarySessionEnded||S.me!==user||!Array.isArray(team))return;
    S.team=team;
    if(S.tab==="maintenance")renderMaint();
    if(S.tab==="staff")diaryFeatures.staff?.render();
    for(const id of ["#c_ownerUserId","#ob_ownerUserId"]){const select=$(id);if(select)employeePicker(select)}
  }).catch(()=>{}).finally(()=>{teamLoading=null});
  return teamLoading;
}
const ROLE_NAME={staff:"Staff",manager:"Manager",admin:"Admin"};

/* ---------- maintenance ----------
   Equipment problems and general jobs, per site. All sites shows every site's open and finished jobs together. */
const MT_PRI=[["urgent","Urgent","Unsafe, or stops us working","bad"],["soon","Soon","Needs doing this week","warn"],["later","When possible","Not holding anything up",""]];
const mtPri=k=>MT_PRI.find(p=>p[0]===k)||MT_PRI[1];
let maintAll=false,pendingMaintJob=null,maintFocusQueued=false;
function renderMaint(){if(S.tab==="maintenance")renderDiaryFeature();}

/* ---------- notifications: maintenance jobs that need someone's attention ----------
   Worked out here from every site's maintenance jobs (already loaded for Maintenance → All sites), for this person:
   - a job assigned to them (until it's done);
   - managers and admins: every new job (urgent ones marked);
   - whoever reported a job, and managers: when it's done;
   - managers, and whoever it's assigned to: a job still open after a day (urgent) or a week.
   Shown by the bell (with a count), on Maintenance in the menu, and on Today. "Seen up to" is kept per person on
   the server (user.seenNotifications), so reading them on one device clears them on the others. */
const DAY_MS=864e5;
const isMgr=()=>S.role==="manager"||S.role==="admin";
function maintNotifs(){
  const out=[],now=Date.now(),since=now-14*DAY_MS,me=S.me,mgr=isMgr();
  if(!me)return out;
  for(const x of SITES){
    for(const m of (x.id===S.site?S.maintenance:S.sum[x.id]&&S.sum[x.id].maintenance)||[]){
      const open=m.status!=="done",rep=m.reportedAt||m.at||0,urgent=m.priority==="urgent";
      const add=(kind,at,text,cls,ic)=>{if(at&&at>=since&&at<=now)out.push({key:`${kind}:${x.id}:${m.id}`,kind,at,site:x.id,id:m.id,title:m.title||"Maintenance job",text,cls,ic,urgent:open&&urgent,ids:[m.reportedBy,m.doneBy]})};
      if(open&&m.assignee===me){
        const e=(m.log||[]).find(l=>/^Assigned to /.test(l.what||""));
        if(!e||e.by!==me)add("assigned",e?e.at:rep,`Assigned to you${e?" by "+nameOf(e.by):""} · ${x.name}`,"acc","maintenance");
      }
      if(open&&mgr&&m.reportedBy!==me)add("new",rep,`${urgent?"Urgent · ":""}Reported by ${nameOf(m.reportedBy)} · ${x.name}`,urgent?"bad":"warn","warn");
      if(!open&&m.doneBy!==me&&(m.reportedBy===me||mgr))add("done",m.doneAt,`Done by ${nameOf(m.doneBy)}${m.fixNote?": "+m.fixNote:""} · ${x.name}`,"ok","checkc");
      if(open&&(mgr||m.assignee===me)){const late=urgent?DAY_MS:7*DAY_MS;if(rep&&now-rep>late)add("late",rep+late,`${urgent?"Urgent and still open after a day":"Still open after a week"} · ${x.name}`,"bad","warn")}
    }
  }
  return out.sort((a,b)=>b.at-a.at);
}
const unreadNotifs=()=>maintNotifs().filter(n=>n.at>(S.notifSeen||0));
function renderNotifs(){
  const n=unreadNotifs().length,label=n?`Notifications, ${n} new`:"Notifications";
  const badge=()=>n?el("span",{class:"n",text:n>99?"99+":String(n)}):null;
  const bell=$("#bellBtn");if(bell){bell.replaceChildren(...kids(svgi(ICON.bell),badge()));bell.setAttribute("aria-label",label)}
  const sb=$("#sideBell");if(sb){sb.replaceChildren(...kids(svgi(ICON.bell),el("span",{text:"Notifications"}),badge()));sb.setAttribute("aria-label",label)}
  if(!$("#notifSheet").hidden)fillNotifs();
}
function fillNotifs(){
  const list=maintNotifs(),seen=S.notifSeen0||0,box=$("#notifList");
  const focused=box.contains(document.activeElement)?document.activeElement.dataset.notice:null;
  resolveNames(list.flatMap(x=>x.ids));
  box.replaceChildren(...(list.length?list.slice(0,40).map(x=>el("button",{class:"lrow",type:"button","data-notice":x.key,onclick:()=>{closeSheets(false);openMaintJob(x)}},
    el("span",{class:"nic "+x.cls},svgi(ICON[x.ic])),
    el("span",{class:"nt"},el("b",{text:x.title}),el("span",{class:"s",text:x.text}),el("span",{class:"w",text:when(x.at)})),
    x.at>seen?el("span",{class:"unread",role:"img","aria-label":"New"}):null)):[el("div",{class:"empty",text:"Nothing new. Maintenance jobs that need you show up here."})]));
  if(focused)([...box.children].find(n=>n.dataset.notice===focused)||$("#notifSheet [data-close-sheet]")).focus({preventScroll:true});
}
function openNotifs(e){
  // Show what's new with its dot, then count it as seen (here and on this person's other devices).
  S.notifSeen0=S.notifSeen||0;
  fillNotifs();
  openDiaryOverlay("#notifSheet",e?.currentTarget,$("#notifList button"));
  markNotifsSeen();
}
function markNotifsSeen(){
  const list=maintNotifs();if(!list.length)return;
  const at=Math.max(...list.map(x=>x.at));
  if(at<=(S.notifSeen||0))return;
  S.notifSeen=at;renderNotifs();renderNav();if(S.tab==="day")renderDay();
  if(S.user&&S.user.seenNotifications)S.user.seenNotifications(at).catch(()=>{});
}
// Open the job a notification is about: its site's list (or All sites), with the job opened.
function openMaintJob(x){
  if(x.site!==S.site)maintAll=true;
  xOpen["m"+x.site+x.id]=true;
  show("maintenance");
  $("#pageTitle").focus({preventScroll:true});
  if(S.tab!=="maintenance")return;
  pendingMaintJob=x.site+"/"+x.id;
  renderMaint();
}
const maintJobButton=key=>$(`#mList [data-maint-job="${CSS.escape(key)}"] .xmain`);
function focusPendingMaintJob(){
  if(maintFocusQueued||!pendingMaintJob||S.tab!=="maintenance"||$("#mList").closest("[inert]"))return;
  maintFocusQueued=true;
  requestAnimationFrame(async()=>{
    try{
      if(document.documentElement.hasAttribute("data-sc-session-locked")&&!(await SC.ensureSession()))return;
      if(!pendingMaintJob||S.tab!=="maintenance")return;
      const active=document.activeElement;
      if(active!==$("#pageTitle")&&active!==document.body){pendingMaintJob=null;return}
      const job=maintJobButton(pendingMaintJob);
      if(!job||job.closest("[inert]"))return;
      job.focus({preventScroll:true});
      if(document.activeElement!==job)return;
      pendingMaintJob=null;
      job.scrollIntoView({block:"center",behavior:diaryScroll()});
    }finally{maintFocusQueued=false}
  });
}
