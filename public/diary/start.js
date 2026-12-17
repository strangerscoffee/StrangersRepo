// Tabs, site switching and subscriptions, events, and start-up. Loaded last.

/* ---------- tabs ---------- */
const TABS=["day","week","history","inspect","extras","cleaning","prove","allergens","templog","deliveries","maintenance","fire","firelog","accidents","eho","plans","suppliers","contacts","staff","onboarding","review","setup","records","more"];

// These sections share the current page's verified data. Only public code is retained by the browser.
const loadWeek = () => import('./week.js');
const loadLogs = () => import('./logs.js');
const loadManagement = () => import('./management.js');
const diaryImports = {
  week: loadWeek,
  firelog: loadLogs, prove: loadLogs, deliveries: loadLogs,
  suppliers: loadManagement, contacts: loadManagement, staff: loadManagement,
  accidents: loadManagement, review: loadManagement,
  maintenance: () => import('./maintenance-workspace.js'),
  inspect: () => import('./reports.js'),
  allergens: () => import('./allergens.js'),
  setup: () => import('./setup.js'),
  plans: () => import('./plan-editor.js'),
  eho: () => import('./inspection-editor.js'),
  onboarding: () => import('./onboarding-editor.js'),
};
// The startup script and its relative modules share the same release directory.
const diaryScript = document.currentScript.src;
const diaryFeatures = Object.create(null);
SCStaffNavigation.preloadOnPress(control => {
  const tab = control.dataset.diaryNav;
  if (!diaryReady || diarySessionEnded || diaryOffline || !Object.hasOwn(diaryImports, tab) ||
      diaryFeatures[tab] || diaryFeatureLoads.has(tab) || !canTab(tab)) return;
  const load = diaryImports[tab];
  const file = load === loadLogs ? "logs" : load === loadManagement ? "management" :
    ({ maintenance:"maintenance-workspace", inspect:"reports", plans:"plan-editor",
       eho:"inspection-editor", onboarding:"onboarding-editor" })[tab] || tab;
  return [new URL("./" + file + ".js", diaryScript)];
});
window.addEventListener("beforeunload",event=>{
  if(S.plan?.dirty||S.insp?.dirty||S.onb?.dirty){event.preventDefault();event.returnValue=""}
});
const diaryFeatureLoads = new Set();
const diaryFeatureErrors = new Set();
let diarySessionEnded = false, diaryRouteGeneration = 0;

function renderDiaryFeature() {
  if (!diarySessionEnded) diaryFeatures[S.tab]?.render();
}
function renderInspect() { if (S.tab === "inspect") renderDiaryFeature(); }

async function activateDiaryFeature(tab) {
  if (!Object.hasOwn(diaryImports, tab) || !diaryReady || diarySessionEnded || !canTab(tab)) return;
  if (diaryFeatures[tab]) { renderDiaryFeature(); return; }
  if (diaryFeatureLoads.has(tab)) return;
  diaryFeatureLoads.add(tab);
  try {
    const module = await diaryImports[tab]();
    if (diarySessionEnded || !canTab(tab)) return;
    const feature = module[tab] ?? module;
    feature.init?.();
    diaryFeatures[tab] = feature;
    if (S.tab === tab) renderDiaryFeature();
    diaryFeatureErrors.delete(tab);
  } catch (error) {
    diaryFeatureErrors.add(tab);
    window.SCReportError?.("Couldn't open the diary section " + tab, error.stack || "", {quiet:true});
  } finally {
    diaryFeatureLoads.delete(tab);
    if (!diarySessionEnded && S.tab === tab) updateDiaryLoading();
  }
}

// First snapshots, including a legitimate empty result, determine when a section is ready.
// Refreshes keep their current DOM, drafts and scroll. Nothing here caches employee data.
const DIARY_DATA = {
  day:["settings","days","extras","cleaning","fire","reviews","maintenance","handover"], week:["settings","days","weeks"], history:["days"], templog:["days"],
  deliveries:["deliveries","suppliers"], prove:["prove"], extras:["extras"], cleaning:["cleaning"], allergens:["allergens","allergenDocs"],
  maintenance:["maintenance"], fire:["fire"], accidents:["accidents"], eho:["inspections"], plans:["plans"], suppliers:["suppliers"],
  contacts:["contacts"], staff:["staff"], onboarding:["onboarding"], setup:["settings","shared"],
  review:["settings","reviews","days","extras","cleaning","prove","staff","plans","inspections"],
  inspect:["settings","maintenance","cleaning","extras","allergens","suppliers","plans","inspections","staff","onboarding"],
};
// These datasets have no bearing on Today's checks, site badges or notification bell.
const SECONDARY_RECORDS = new Set(["allergens","allergenDocs","accidents","suppliers","contacts","plans","onboarding","inspections","staff"]);
const HUB_RECORD = { prove:"prove", deliveries:"deliveries", allergens:"allergens", accidents:"accidents", suppliers:"suppliers", contacts:"contacts", plans:"plans", onboarding:"onboarding", eho:"inspections", staff:"staff" };
let subscribeRequestedRecords, diaryReady = false, sharedRequested = false, sharedReady = false;
// Keep the forms backed by Today's first snapshots usable without another network request.
const initializedForms = new Set();
const sectionForms = {
  extras: () => buildTaskForm("extras"), cleaning: () => buildTaskForm("cleaning"), fire: () => buildTaskForm("fire"),
  templog: tempLogForm, setup: closureForm,
};
function ensureSectionForm(tab){
  const build=sectionForms[tab];
  if(!build||initializedForms.has(tab))return true;
  if(!diaryReady||!canTab(tab)||diarySessionEnded)return false;
  build();initializedForms.add(tab);return true;
}
const queuedRenders = new Set();
function queueDiaryRender(...renders) {
  if (diarySessionEnded) return;
  if (!queuedRenders.size) queueMicrotask(() => {
    const work = [...queuedRenders];
    queuedRenders.clear();
    if (!diarySessionEnded) for (const render of work) render();
  });
  for (const render of renders) queuedRenders.add(render);
}
let diaryLoading={ready:new Set(),failed:new Set()},diaryLoadingKey="",diaryOffline=false;
function revealDiaryPanel(tab){
  const panel=document.querySelector(`[data-panel="${tab}"]`);
  if(panel&&!panel.hidden&&!panel.inert)SC.reveal(panel);
}
function updateDiaryLoading({animateReady=true}={}){
  const required=DIARY_DATA[S.tab]||[];
  const featurePending=Object.hasOwn(diaryImports,S.tab)&&!diaryFeatures[S.tab];
  const pending=featurePending||required.some(key=>!diaryLoading.ready.has(key));
  const failedAsset=diaryFeatureErrors.has(S.tab);
  const failed=failedAsset||diaryOffline||required.some(key=>diaryLoading.failed.has(key));
  const panel=document.querySelector(`[data-panel="${S.tab}"]`);if(!panel)return;
  const loadingKey=[S.site,S.tab,pending,failed,failedAsset].join("|");if(loadingKey===diaryLoadingKey)return;diaryLoadingKey=loadingKey;
  const wasPending=panel.classList.contains("sc-awaiting-data");
  for(const p of document.querySelectorAll("[data-panel]")){p.classList.toggle("sc-awaiting-data",p===panel&&pending);p.inert=p===panel&&pending;p.setAttribute("aria-busy",String(p===panel&&pending));}
  let loader=$("#diaryLoading");
  if(pending){
    if(!loader){loader=el("div",{id:"diaryLoading"});panel.before(loader)}
    const key=S.site+S.tab+String(failed)+String(failedAsset);
    if(loader.dataset.key!==key){
      loader.dataset.key=key;
      if(failedAsset){
        loader.replaceChildren(el("div",{class:"banner",role:"alert"},
          el("p",{text:"This section couldn’t load. Reconnect and reload the diary to try again."}),
          el("button",{class:"btn sm",type:"button",onclick:()=>{history.replaceState(null,"","#"+S.tab);location.reload()}},"Reload diary")));
      }else{
        loader.replaceChildren(failed?el("p",{class:"banner",role:"status",text:"Couldn't load this section. Check your connection and reload, or wait to reconnect."}):SC.skeleton({label:"Loading diary records…"}));
      }
    }
    loader.hidden=false;
  }else if(loader){loader.hidden=true;loader.replaceChildren();}
  $("#pageAction").inert=pending;
  if(wasPending&&!pending){
    if(animateReady)revealDiaryPanel(S.tab);
    if(S.tab==="maintenance")focusPendingMaintJob();
  }
}

function show(tab,opts){
  if(!TABS.includes(tab))tab="day";
  if(!canTab(tab)){if(S.role==="staff"&&MANAGER_TABS.has(tab)&&!(opts&&opts.quiet))toast("That section is for managers.");tab="day"}
  const changed=S.tab!==tab;
  if(changed){
    diaryRouteGeneration++;
    if(S.tab==="templog")$("#tlList").replaceChildren();
  }
  const focusTitle=changed&&!opts?.quiet&&document.activeElement?.matches("button:focus-visible,a:focus-visible");
  if(tab!=="maintenance")pendingMaintJob=null;
  S.tab=tab;
  document.querySelectorAll("[data-panel]").forEach(p=>p.hidden=p.dataset.panel!==tab);
  $("#dayCtl").hidden=tab!=="day";$("#weekCtl").hidden=tab!=="week";updFab();
  subscribeRequestedRecords?.();
  renderHead();
  if(diaryReady){renderNav();renderAddBtn()}
  updateDiaryLoading({animateReady:!changed});
  if(changed&&diaryReady&&!diaryFeatures[tab])renderActiveDiaryPanel();
  void activateDiaryFeature(tab);
  if(changed&&diaryReady)revealDiaryPanel(tab);
  if(changed&&S.myUserId&&usesTeamDirectory(tab))loadTeam();
  if(changed&&!(opts&&opts.keepScroll))window.scrollTo({top:0});
  if(focusTitle)$("#pageTitle").focus({preventScroll:true});
  try{localStorage.setItem("sfbb.tab",tab)}catch(e){}
}
const diaryDateFormat=new Intl.DateTimeFormat("en-GB",{day:"numeric",month:"short",year:"numeric"});
// The large title, its subtitle and (on phones) a back link to Records or More.
function renderHead(){
  const t=S.tab,n=navOf(t);
  const currentDay=today(),thisWk=S.week===monday(currentDay);
  if(t==="day"){
    const dateInput=$("#dayDate");dateInput.value=S.date;dateInput.max=currentDay;
    const dateLabel=$("#dayDateLabel");dateLabel.dateTime=S.date;
    dateLabel.textContent=diaryDateFormat.format(parse(S.date));
    $("#dayNext").disabled=S.date>=currentDay;
  }else if(t==="week"){
    const input=$("#weekDate");input.value=S.week;input.max=currentDay;
    $("#weekDateLabel").textContent=diaryDateFormat.formatRange(parse(S.week),parse(addDays(S.week,6)));
    $("#wkNext").disabled=S.week>=monday(currentDay);
  }
  const title=t==="records"?"Records":t==="more"?"More":t==="day"?(S.date===currentDay?"Today":S.date===addDays(currentDay,-1)?"Yesterday":"Diary"):t==="week"?(thisWk?"This week":"Week"):n?n.t:"";
  const sub=t==="day"?parse(S.date).toLocaleDateString("en-GB",{weekday:"long",day:"numeric",month:"long"}):t==="week"?"":t==="firelog"?"All sites":curSite().name;
  $("#pageTitle").textContent=title;$("#pageSub").textContent=sub;$("#pageSub").hidden=!sub;
  const back=n&&n.grp==="records"?["records","Records"]:n&&(n.grp==="manage"||n.grp==="admin")?["more","More"]:null;
  const bb=$("#backBtn");bb.hidden=!back;
  if(back){bb.replaceChildren(svgi(ICON.chevL),el("span",{text:back[1]}));bb.onclick=()=>show(back[0])}
  document.title="Strangers Coffee - Staff"; // the same tab name on every section
}
function applyTabs(){if(S.tab&&!canTab(S.tab))show("day",{quiet:true});else renderNav()}
for(const picker of document.querySelectorAll("[data-calendar-switcher]")){
  picker.firstElementChild.append(svgi(ICON.chevL));
  picker.querySelector("[data-calendar-display]").append(svgi(ICON.week));
  picker.lastElementChild.append(svgi(ICON.chevR));
}
window.addEventListener("hashchange",()=>{const h=location.hash.slice(1);if(TABS.includes(h))show(h)});
show((()=>{const h=location.hash.slice(1);if(TABS.includes(h))return h;try{const t=localStorage.getItem("sfbb.tab");return TABS.includes(t)?t:"day"}catch(e){return"day"}})(),{quiet:true});

/* ---------- site switching & subscriptions ---------- */
function switchSite(id){
  if(id===S.site)return;
  if((S.plan&&S.plan.dirty)||(S.insp&&S.insp.dirty)||(S.onb&&S.onb.dirty)||diaryFeatures.setup?.dirty){toast("Save or discard your changes before switching site.");return}
  diaryRouteGeneration++;
  if(S.plan)diaryFeatures.plans?.close();if(S.insp)diaryFeatures.eho?.close();if(S.onb)diaryFeatures.onboarding?.close();
  $("#toast").hidden=true; // an Undo still showing belongs to the site being left
  pendingMaintJob=null;
  subscribeRequestedRecords=undefined;queuedRenders.clear();
  S.site=id;S.rota=null;diaryLoading={ready:new Set(),failed:new Set()};updateDiaryLoading();try{localStorage.setItem("sfbb.site",id)}catch(e){}
  renderHandoverForm();
  Object.assign(S,{days:{},weeks:{},handover:[],allergens:[],allergenDocs:[],reviews:[],extras:[],cleaning:[],deliveries:[],maintenance:[],fire:[],accidents:[],suppliers:[],contacts:[],plans:[],onboarding:[],inspections:[],staff:[],prove:[],rev:{}});
  S.settings=S.sum[id]&&S.sum[id].ready?S.sum[id].settings:normSettings(null);S.cfg=activeCfg(S.settings);
  diaryFeatures.setup?.clear();
  for(const tab of ["extras","cleaning","fire"])if(initializedForms.has(tab))editTask(tab,null);
  for(const tab of ["accidents","deliveries","prove","suppliers","contacts","staff"])diaryFeatures[tab]?.clear();
  diaryFeatures.maintenance?.clear();diaryFeatures.allergens?.clear();
  diaryFeatures.inspect?.clear();
  // Drop private list text from hidden panels as well as active editors when a shared device changes site.
  // Empty the inspection jump list's options, never #inJump itself: its <select> is needed when the report comes back.
  for(const id of ["#pList","#pPill","#dvList","#dvPill","#tlList","#tlStats","#tlKey","#tList","#tMatrix","#cList","#obList","#aList","#inReport","#inSection"])$(id)?.replaceChildren();
  $("#inJump").hidden=true;
  for(const x of["#problems","#wkNotes","#revNotes"])$(x).value="";
  for(const x of["#pMsg","#algConfirm","#tMsg","#revMsg","#pubMsg","#inMsg"])$(x).textContent="";
  applyTabs();renderAll();
  if(diaryReady){subscribeSite();loadRota()}
  window.scrollTo({top:0});
}
// Current-site history grows throughout the year. Start with recent rows for a hub or inspection
// watch. A selected log asks for its own full range and leaves unrelated collections alone.
const HISTORY_LIMITS = { days:[90,400], weeks:[12,120], deliveries:[60,400], prove:[80,500] };
const historySubscriptions = new Map();
function needHistory(from){
  if(!diaryReady||diarySessionEnded||!S.db||from&&from>=addDays(today(),-55))return;
  const keys=S.tab==="week"?["days","weeks"]:S.tab==="review"?["days","prove"]:[S.tab==="deliveries"||S.tab==="prove"?S.tab:"days"];
  for(const key of keys)subscribeHistory(key,true);
}
function inspStale(){
  if(diaryFeatures.inspect)queueDiaryRender(diaryFeatures.inspect.markStale);
} // what inspection mode reports on changed
function siteSubs(){
  const site=S.site,state=diaryLoading,mine=()=>!diarySessionEnded&&site===S.site&&state===diaryLoading;
  const finished=(key,error)=>{if(!key||!mine()||state!==diaryLoading)return;if(error){if(!state.ready.has(key))state.failed.add(key)}else{state.ready.add(key);state.failed.delete(key)}updateDiaryLoading()};
  const sub=(arr,q,fn,key)=>arr.push(q.onSnapshot(x=>{if(mine()){fn(x);finished(key)}},e=>{if(mine()&&e&&e.code==="revoked"){S.canWrite=false;renderAll()}finished(key,true)}));
  const hub=()=>{if(S.tab==="records"||S.tab==="more")queueDiaryRender(renderNav)};
  const list=(arr,col,key,after,q)=>sub(arr,q||C(col,site),x=>{S[key]=x.docs.map(d=>({id:d.id,...d.data()}));after();hub()},key);
  return{site,sub,list};
}
function subscribeHistory(key,full=false){
  const limit=HISTORY_LIMITS[key][full?1:0], previous=historySubscriptions.get(key);
  if(previous && previous.limit>=limit)return;
  const {site,sub,list}=siteSubs(),subs=[];
  if(key==="days"||key==="weeks"){
    const dateKey=key==="days"?"date":"week";
    sub(subs,C(key,site).orderBy(dateKey,"desc").limit(limit),q=>{
      S[key]=Object.fromEntries(q.docs.map(doc=>{
        const data=doc.data();
        if(key==="days")temperatureDayVersions.set(data,doc.dataVersion??doc.ver);
        return [doc.id,data];
      }));
      if(key==="days")queueDiaryRender(renderSites,renderNav);
      if((DIARY_DATA[S.tab]||[]).includes(key)||(key==="days"&&S.tab==="setup"))queueDiaryRender(renderActiveDiaryPanel);
      inspStale();
    },key);
  }else{
    const collection=key==="prove"?"proveit":"deliveries";
    list(subs,collection,key,()=>{
      if((DIARY_DATA[S.tab]||[]).includes(key))queueDiaryRender(renderActiveDiaryPanel);
      inspStale();
    },C(collection,site).orderBy("at","desc").limit(limit));
  }
  // The shim seeds the larger subscription from the old one, including its acknowledged edits.
  historySubscriptions.set(key,{limit,unsubscribe:subs[0]});
  previous?.unsubscribe();
}
function subscribeSite(){
  for(const u of S.subs)try{u()}catch(e){}
  S.subs=[];
  for(const {unsubscribe} of historySubscriptions.values())unsubscribe();
  historySubscriptions.clear();
  const{site,sub:sub0,list:list0}=siteSubs(),sub=(q,fn,key)=>sub0(S.subs,q,fn,key),list=(...a)=>list0(S.subs,...a);
  const requested = new Set();
  subscribeRequestedRecords = () => {
    if (diarySessionEnded || !canTab(S.tab)) return;
    if(S.tab==="setup" && (S.role==="manager"||S.role==="admin"))subscribeShared();
    let keys = DIARY_DATA[S.tab] || [];
    if (S.tab==="records" || S.tab==="more") {
      const group=S.tab==="records"?"records":"manage";
      keys=NAV.filter(n=>n.grp===group && canTab(n.id)).map(n=>HUB_RECORD[n.id]);
    }
    // The inspection also watches the sources it reads over its independently selected period.
    if(S.tab==="inspect")keys=[...keys,"weeks","deliveries","prove"];
    for (const key of keys) {
      if(Object.hasOwn(HISTORY_LIMITS,key)){
        subscribeHistory(key,key===S.tab&&(key==="deliveries"||key==="prove"));
        continue;
      }
      if (!SECONDARY_RECORDS.has(key) || requested.has(key)) continue;
      requested.add(key);
      list(key,key,()=>{
        // Keep the original conflict and permission handling for an editor left open on another tab.
        if (key==="onboarding" && S.onb) diaryFeatures.onboarding?.snapshot();
        if (key==="plans" && S.plan) diaryFeatures.plans?.snapshot();
        if (key==="inspections" && S.insp) diaryFeatures.eho?.snapshot();
        if (key==="staff" && S.editStaff && S.tab!=="staff") diaryFeatures.staff?.render();
        if (key==="contacts" && diaryFeatures.contacts?.editing && S.tab!=="contacts") diaryFeatures.contacts.render();
        if ((DIARY_DATA[S.tab]||[]).includes(key)) queueDiaryRender(renderActiveDiaryPanel);
      });
    }
  };
  subscribeRequestedRecords();
  sub(D("settings","main",site),x=>{
    S.settings=normSettings(x.exists?x.data():null);S.cfg=activeCfg(S.settings);
    diaryFeatures.prove?.refreshFields();
    if(!canTab(S.tab))show("day",{quiet:true});
    subscribeRequestedRecords();
    queueDiaryRender(renderSites,renderNav,renderHead,renderAddBtn,refreshPickers,renderActiveDiaryPanel);
  },"settings");
  subscribeHistory("days"); // Site badges and the navigation review reminder use recent diary days.
  S.reviewsLoading=true;
  list("reviews","reviews",()=>{
    S.reviewsLoading=false;queueDiaryRender(renderNav);
    if(["day","review"].includes(S.tab))queueDiaryRender(renderActiveDiaryPanel);inspStale();
  },C("reviews",site).orderBy("date","desc").limit(50));
  // These current-site records feed the cross-page badges and maintenance notifications.
  for(const key of ["extras","cleaning","fire","maintenance","handover"]){
    list(key,key,()=>{
      queueDiaryRender(renderSites,renderNav);
      if(key==="maintenance")queueDiaryRender(renderNotifs);
      if((DIARY_DATA[S.tab]||[]).includes(key))queueDiaryRender(renderActiveDiaryPanel);
    });
  }

}
// Every site at a glance (the site switcher, Today's needs-attention, the maintenance bell, Setup's publish preview):
// one live summary of all four (src/summary.ts) rather than each site's lists. This site's own lists, already
// loaded in full, are used for this site (siteAttention, maintNotifs). Asked again at midnight for the new days.
function subscribeSummaries(){
  const upd=()=>{queueDiaryRender(renderSites,renderNav,renderNotifs);if(S.tab==="day"||S.tab==="setup")queueDiaryRender(renderActiveDiaryPanel)};
  for(const x of SITES)if(!S.sum[x.id])S.sum[x.id]={settings:normSettings(null),days:{},firstDay:null,extras:[],cleaning:[],fire:[],maintenance:[],ready:false};
  if(S.sumUnsub)try{S.sumUnsub()}catch(e){}
  const t=today();
  S.sumUnsub=S.db.summary(addDays(t,-8),t).onSnapshot(all=>{
    for(const x of SITES){const a=all[x.id]||{};S.sum[x.id]={settings:normSettings(a.settings||null),days:a.days||{},firstDay:a.firstDay||null,extras:a.extras||[],cleaning:a.cleaning||[],fire:a.fire||[],maintenance:a.maintenance||[],ready:true}}
    if(S.tab==="maintenance"&&maintAll)renderMaint();
    upd();
  },()=>{});
}
// Maintenance → All sites: every job at the other sites (the summary has only open ones and those done lately).
function subscribeMaintAll(){
  if(S.maintFull)return;
  S.maintFull={};
  for(const x of SITES)C("maintenance",x.id).onSnapshot(q=>{S.maintFull[x.id]=q.docs.map(d=>({id:d.id,...d.data()}));if(S.tab==="maintenance"&&maintAll)renderMaint()},()=>{});
}
// Fire safety records (admins): every site's fire checks with their logs.
function subscribeFireAll(){
  if(S.fireAll||S.role!=="admin"||!S.db)return;
  S.fireAll={};S.fireFailed=new Set();
  for(const x of SITES)C("fire",x.id).onSnapshot(q=>{
    S.fireFailed.delete(x.id);
    S.fireAll[x.id]=q.docs.map(d=>({id:d.id,...d.data()}));
    if(S.tab==="firelog")renderDiaryFeature();
    renderNav();
  },()=>{S.fireFailed.add(x.id);if(S.tab==="firelog")renderDiaryFeature()});
}
function subscribeShared(){
  if(sharedReady)diaryLoading.ready.add("shared");
  if(sharedRequested)return;
  sharedRequested=true;
  S.db.doc("config/shared").onSnapshot(snapshot=>{
    if(diarySessionEnded)return;
    S.shared=snapshot.exists?snapshot.data():null;
    sharedReady=true;diaryLoading.ready.add("shared");diaryLoading.failed.delete("shared");
    if(S.tab==="setup"){renderDiaryFeature();updateDiaryLoading()}
  },()=>{
    if(!diarySessionEnded&&!sharedReady){diaryLoading.failed.add("shared");updateDiaryLoading()}
  });
}

/* ---------- events ---------- */
// Subscription transport retries offline reads itself; display an error instead of an endless first-load sweep.
window.addEventListener("diary:connection",event=>{
  if(diarySessionEnded)return;
  diaryOffline=event.detail?.offline===true;updateDiaryLoading();
  if(S.tab==="firelog")queueDiaryRender(renderDiaryFeature);
  if(S.tab==="records"||S.tab==="more")queueDiaryRender(renderNav);
});
function chooseDiaryDate(tab,date){
  const key=tab==="day"?"date":"week";
  const changed=S[key]!==date;
  if(changed){
    S[key]=date;
    if(tab==="day")renderDay();else diaryFeatures.week?.render();
  }
  renderHead();
  if(changed&&S.tab===tab)revealDiaryPanel(tab);
}
$("#dayDate").addEventListener("change",e=>{
  if(e.target.value&&e.target.validity.valid)chooseDiaryDate("day",e.target.value);
  else renderHead();
});
$("#weekDate").addEventListener("change",e=>{
  if(e.target.value&&e.target.validity.valid)chooseDiaryDate("week",monday(e.target.value));
  else renderHead();
});
$("#todayBtn").addEventListener("click",()=>chooseDiaryDate("day",today()));
$("#dayPrev").addEventListener("click",()=>chooseDiaryDate("day",addDays(S.date,-1)));
$("#dayNext").addEventListener("click",()=>{if(S.date<today())chooseDiaryDate("day",addDays(S.date,1))});
$("#handForm").addEventListener("submit",e=>{e.preventDefault();addHandover()});
$("#handText").addEventListener("input",()=>editHandoverDraft());
$("#handItems").addEventListener("input",()=>editHandoverDraft());
for(const b of document.querySelectorAll("[data-hand-kind]"))b.addEventListener("click",()=>editHandoverDraft(b.dataset.handKind));
$("#wkPrev").addEventListener("click",()=>chooseDiaryDate("week",addDays(S.week,-7)));
$("#wkNext").addEventListener("click",()=>{if(S.week<monday(today()))chooseDiaryDate("week",addDays(S.week,7))});
$("#revSave").addEventListener("click",async()=>{
  if(ro())return;
  if(REVIEW_QS.some(([k])=>!(S.rev[k]&&S.rev[k].a))){$("#revMsg").textContent="Answer every question before signing.";return}
  const date=today();
  if(await save(()=>D("reviews",date).set({date,answers:S.rev,notes:$("#revNotes").value.trim(),by:S.me,at:Date.now()}))){S.rev={};$("#revNotes").value="";$("#revMsg").textContent="Review signed and saved."}
});

function renderActiveDiaryPanel(){
  if(diarySessionEnded||!ensureSectionForm(S.tab))return;
  // Today stays covered until its first complete snapshot. Rendering the empty cards
  // first would build the entire checklist again as soon as the same poll returns.
  if(S.tab==="day"&&DIARY_DATA.day.some(key=>!diaryLoading.ready.has(key)))return;
  switch(S.tab){
    case "day":return renderDay(); case "history":return renderHistory();
    case "extras":case "cleaning":case "fire":return renderTasks(S.tab);
    case "templog":return renderTempLog();
    default:return renderDiaryFeature();
  }
}
function renderAll(){
  if(diarySessionEnded)return;
  renderNotifs();refreshPickers();renderSites();renderNav();renderHead();renderAddBtn();renderActiveDiaryPanel();
}

/* ---------- boot ---------- */
// The shared session guard shields first, then clears the old person's private page before reloading.
window.addEventListener("sc:session-invalid",()=>{
  diarySessionEnded=true;diaryReady=false;subscribeRequestedRecords=undefined;queuedRenders.clear();rotaRequest=null;
  Object.assign(S,{staff:[],contacts:[],onboarding:[],accidents:[],deliveries:[],prove:[],team:[],days:{},weeks:{},reviews:[],plans:[],inspections:[],sum:{},names:{},plan:null,onb:null,insp:null,rota:null,editStaff:null,myUserId:"",myName:"",role:"",me:null,db:null,canWrite:false});
  diaryFeatures.contacts?.discard();diaryFeatures.inspect?.clear();diaryFeatures.setup?.clear();
  pendingMaintJob=null;
  problemsNote.clear();weeklyNote.clear();
  handDrafts.clear();handSaves.clear();
  for(const key of Object.keys(BASE))delete BASE[key];
  closeSheets();
  for(const field of document.querySelectorAll("[data-panel] input,[data-panel] textarea,[data-panel] select")){field.value="";if("checked"in field)field.checked=false;field.disabled=true}
  for(const id of ["#pList","#pPill","#dvList","#dvPill","#tlList","#tlStats","#tlKey","#tList","#tMatrix","#aList","#recordsHub","#moreHub","#cList","#cPrivacy","#obList","#obEditView","#inReport","#inSection","#onShift","#peopleList","#acctMenu","#snav","#tabbar","#avatarBtn"])$(id)?.replaceChildren();
  $("#inJump").hidden=true;
  SCStaffNavigation.clear();
  diaryLoading={ready:new Set(),failed:new Set()};diaryLoadingKey="";$("#diaryLoading")?.remove();
  for(const panel of document.querySelectorAll("[data-panel]"))panel.hidden=true;
});
(async()=>{
  const[db,user,assets]=await Promise.all([window.claude?.use?.("db"),window.claude?.use?.("user"),window.claude?.use?.("assets")]);
  if(diarySessionEnded)return;
  S.db=db||null;S.user=user||null;S.assets=assets||null;
  if(!S.db){$("#offline").hidden=false;S.canWrite=false;diaryLoading.failed=new Set(Object.values(DIARY_DATA).flat());updateDiaryLoading();renderAll();return}
  if(S.user){
    const me=await S.user.me();
    if(diarySessionEnded)return;
    const w=await S.user.can("data.write");
    if(diarySessionEnded)return;
    S.me=me.id;
    if(w===false){S.canWrite=false;$("#readonly").hidden=false}
    S.notifSeen=me.notifSeen||0;
    S.myUserId=me.userId||"";S.myName=me.name||"";S.role=me.role||"staff";S.quickPin=!!me.quickPin;S.quickSwitch=!!me.quickSwitch;renderMe();
    if(me.links?.rota)S.rotaUrl=me.links.rota;
    SCStaffNavigation.watch("diary",{userId:S.myUserId,role:S.role,links:me.links,ordersAccess:me.staffOrders});
    if(!canTab(S.tab))show("day",{quiet:true});
    if(usesTeamDirectory(S.tab))loadTeam();
  }
  diaryReady=true;
  subscribeSummaries();
  subscribeSite();
  renderAll();
  void activateDiaryFeature(S.tab);
  loadRota();
})();
