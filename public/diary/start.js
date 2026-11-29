// Tabs, site switching and subscriptions, events, and start-up. Loaded last.

/* ---------- tabs ---------- */
const TABS=["day","week","history","inspect","extras","cleaning","prove","allergens","templog","deliveries","maintenance","fire","firelog","accidents","eho","plans","suppliers","contacts","staff","onboarding","review","setup","records","more"];

// These sections share the current page's verified data. Only public code is retained by the browser.
const diaryImports = {
  maintenance: () => import('./maintenance-workspace.js'),
  inspect: () => import('./reports.js'),
  allergens: () => import('./allergens.js'),
  setup: () => import('./setup.js'),
};
const diaryFeatures = Object.create(null);
const diaryFeatureLoads = new Set();
const diaryFeatureErrors = new Set();
let diarySessionEnded = false;

function renderDiaryFeature() { if (!diarySessionEnded) diaryFeatures[S.tab]?.render(); }
function renderInspect() { if (S.tab === "inspect") renderDiaryFeature(); }

async function activateDiaryFeature(tab) {
  if (!Object.hasOwn(diaryImports, tab) || diarySessionEnded) return;
  if (!S.role && MANAGER_TABS.has(tab)) return;
  if (diaryFeatures[tab]) { renderDiaryFeature(); return; }
  if (diaryFeatureLoads.has(tab)) return;
  diaryFeatureLoads.add(tab);
  try {
    const feature = await diaryImports[tab]();
    if (diarySessionEnded) return;
    feature.init?.();
    if (S.tab === tab) feature.render();
    diaryFeatures[tab] = feature;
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
const DIARY_DATA={day:["settings","days","extras","cleaning","fire","reviews"],week:["settings","weeks"],history:["days"],templog:["days"],deliveries:["deliveries"],prove:["prove"],extras:["extras"],cleaning:["cleaning"],allergens:["allergens","allergenDocs"],maintenance:["maintenance"],fire:["fire"],firelog:[],accidents:["accidents"],eho:["inspections"],plans:["plans"],suppliers:["suppliers"],contacts:["contacts"],staff:["staff"],onboarding:["onboarding"],review:["reviews","days"],setup:["settings"]};
let diaryLoading={ready:new Set(),failed:new Set()},diaryLoadingKey="";
function updateDiaryLoading(){
  const required=DIARY_DATA[S.tab]||[];
  const featurePending=Object.hasOwn(diaryImports,S.tab)&&!diaryFeatures[S.tab];
  const pending=featurePending||required.some(key=>!diaryLoading.ready.has(key));
  const failedAsset=diaryFeatureErrors.has(S.tab);
  const failed=failedAsset||required.some(key=>diaryLoading.failed.has(key));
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
    SC.reveal(panel);
    if(S.tab==="maintenance")focusPendingMaintJob();
  }
}

function show(tab,opts){
  if(!TABS.includes(tab))tab="day";
  if(!canTab(tab)){if(S.role==="staff"&&MANAGER_TABS.has(tab)&&!(opts&&opts.quiet))toast("That section is for managers.");tab="day"}
  const changed=S.tab!==tab;
  const focusTitle=changed&&!opts?.quiet&&document.activeElement?.matches("button:focus-visible,a:focus-visible");
  if(tab!=="maintenance")pendingMaintJob=null;
  S.tab=tab;
  document.querySelectorAll("[data-panel]").forEach(p=>p.hidden=p.dataset.panel!==tab);
  if(changed)for(const n of[document.querySelector(`[data-panel="${tab}"]`),$("#pagehead")])SC.reveal(n);
  $("#dayCtl").hidden=tab!=="day";$("#weekCtl").hidden=tab!=="week";updFab();
  renderHead();renderNav();renderAddBtn();updateDiaryLoading();
  // Today's reminders follow changes made elsewhere (a cleaning job or fire check added or ticked on its own page).
  if(tab==="day"&&changed&&S.db)renderDay();
  void activateDiaryFeature(tab);
  if(tab==="templog")renderTempLog();
  if(tab==="firelog")renderFireLog();
  if(tab==="deliveries"||tab==="prove")needHistory(); // the full lists
  if(tab==="maintenance"||tab==="staff")loadTeam();
  if(changed&&!(opts&&opts.keepScroll))window.scrollTo({top:0});
  if(focusTitle)$("#pageTitle").focus({preventScroll:true});
  try{localStorage.setItem("sfbb.tab",tab)}catch(e){}
}
// The large title, its subtitle and (on phones) a back link to Records or More.
function renderHead(){
  const t=S.tab,n=navOf(t);
  const thisWk=S.week===monday(today());
  const title=t==="records"?"Records":t==="more"?"More":t==="day"?(S.date===today()?"Today":S.date===addDays(today(),-1)?"Yesterday":"Diary"):t==="week"?(thisWk?"This week":"Week"):n?n.t:"";
  const sub=t==="day"?parse(S.date).toLocaleDateString("en-GB",{weekday:"long",day:"numeric",month:"long"}):t==="week"?`${nice(S.week)} – ${nice(addDays(S.week,6))}`:t==="firelog"?"All sites":curSite().name;
  $("#pageTitle").textContent=title;$("#pageSub").textContent=sub;
  const back=n&&n.grp==="records"?["records","Records"]:n&&(n.grp==="manage"||n.grp==="admin")?["more","More"]:null;
  const bb=$("#backBtn");bb.hidden=!back;
  if(back){bb.replaceChildren(svgi(ICON.chevL),el("span",{text:back[1]}));bb.onclick=()=>show(back[0])}
  document.title="Strangers Coffee - Staff"; // the same tab name on every section
}
function applyTabs(){if(S.tab&&!canTab(S.tab))show("day",{quiet:true});else renderNav()}
window.addEventListener("hashchange",()=>{const h=location.hash.slice(1);if(TABS.includes(h))show(h)});
show((()=>{const h=location.hash.slice(1);if(TABS.includes(h))return h;try{const t=localStorage.getItem("sfbb.tab");return TABS.includes(t)?t:"day"}catch(e){return"day"}})(),{quiet:true});

/* ---------- site switching & subscriptions ---------- */
function switchSite(id){
  if(id===S.site)return;
  if((S.plan&&S.plan.dirty)||(S.insp&&S.insp.dirty)||(S.onb&&S.onb.dirty)||diaryFeatures.setup?.dirty){toast("Save or discard your changes before switching site.");return}
  if(S.plan)closePlan();if(S.insp)closeInsp();if(S.onb)closeOnb();
  $("#toast").hidden=true; // an Undo still showing belongs to the site being left
  pendingMaintJob=null;
  S.site=id;S.rota=null;diaryLoading={ready:new Set(),failed:new Set()};updateDiaryLoading();try{localStorage.setItem("sfbb.site",id)}catch(e){}
  Object.assign(S,{days:{},weeks:{},allergens:[],allergenDocs:[],reviews:[],extras:[],cleaning:[],deliveries:[],maintenance:[],fire:[],accidents:[],suppliers:[],contacts:[],plans:[],onboarding:[],inspections:[],staff:[],prove:[],rev:{}});
  S.settings=S.sum[id]&&S.sum[id].ready?S.sum[id].settings:normSettings(null);S.cfg=activeCfg(S.settings);
  diaryFeatures.setup?.clear();
  editTask("extras",null);editTask("cleaning",null);editTask("fire",null);editAccident(null);diaryFeatures.maintenance?.clear();resetDelivery();editSupplier(null);editContact(null);editStaff(null);diaryFeatures.allergens?.clear();
  diaryFeatures.inspect?.clear();
  for(const x of["#problems","#wkNotes","#revNotes"])$(x).value="";
  editStaff(null);
  for(const x of["#pMsg","#algConfirm","#tMsg","#revMsg","#pubMsg","#inMsg"])$(x).textContent="";
  fillProve();applyTabs();renderAll();
  if(S.db)subscribeSite();
  loadRota();
  window.scrollTo({top:0});
}
// The four lists that grow every day (days, weeks, deliveries, Prove it) load only their latest records when the
// diary opens: enough for Today, This week, Last 4 weeks, the review, closures and the menu's summaries. The rest
// loads the first time a screen needs it (needHistory: an older date or week, a longer temperature log, the full
// Deliveries or Prove it list, an overdue review), and stays loaded for that site.
const HIST={days:[90,400],weeks:[12,120],deliveries:[60,400],proveit:[80,500]};
const RECENT_DAYS=55; // what the short lists are sure to cover, days back from today
function needHistory(from){
  if(S.hist||!S.db||!S.site)return;
  if(from&&from>=addDays(today(),-RECENT_DAYS))return;
  S.hist=true;subscribeHistory();
}
const inspStale=()=>diaryFeatures.inspect?.markStale(); // what inspection mode reports on changed
function siteSubs(){
  const site=S.site,mine=()=>site===S.site;
  const state=diaryLoading;
  const finished=(key,error)=>{if(!key||!mine()||state!==diaryLoading)return;if(error){if(!state.ready.has(key))state.failed.add(key)}else{state.ready.add(key);state.failed.delete(key)}updateDiaryLoading()};
  const sub=(arr,q,fn,key)=>arr.push(q.onSnapshot(x=>{if(mine()){fn(x);finished(key)}},e=>{if(e&&e.code==="revoked"){S.canWrite=false;renderAll()}finished(key,true)}));
  const hub=()=>{if(S.tab==="records"||S.tab==="more")renderNav()};
  const list=(arr,col,key,after,q)=>sub(arr,q||C(col,site),x=>{S[key]=x.docs.map(d=>({id:d.id,...d.data()}));after();hub()},key);
  return{site,sub,list};
}
function subscribeHistory(){
  // The new lists open before the old ones close, so they start from what's already here (claude-shim.js), and a
  // change made offline meanwhile still shows.
  const old=S.histSubs||[];
  const subs=S.histSubs=[],{site,sub,list}=siteSubs(),n=k=>HIST[k][S.hist?1:0];
  sub(subs,C("days",site).orderBy("date","desc").limit(n("days")),q=>{const m={};for(const d of q.docs)m[d.id]=d.data();S.days=m;renderDay();renderHistory();renderReview();renderTempLog();renderClosures();renderSites();inspStale()},"days");
  sub(subs,C("weeks",site).orderBy("week","desc").limit(n("weeks")),q=>{const m={};for(const d of q.docs)m[d.id]=d.data();S.weeks=m;renderWeek();inspStale()},"weeks");
  list(subs,"deliveries","deliveries",()=>{renderDeliveries();inspStale()},C("deliveries",site).orderBy("at","desc").limit(n("deliveries")));
  list(subs,"proveit","prove",()=>{renderProve();renderReview();inspStale()},C("proveit",site).orderBy("at","desc").limit(n("proveit")));
  for(const u of old)try{u()}catch(e){}
}
function subscribeSite(){
  for(const u of S.subs)try{u()}catch(e){}
  S.subs=[];S.hist=false;
  const{site,sub:sub0,list:list0}=siteSubs(),sub=(q,fn,key)=>sub0(S.subs,q,fn,key),list=(...a)=>list0(S.subs,...a);
  sub(D("settings","main",site),x=>{S.settings=normSettings(x.exists?x.data():null);S.cfg=activeCfg(S.settings);fillProve();applyTabs();renderAll()},"settings");
  subscribeHistory();
  list("allergens","allergens",()=>{if(S.tab==="allergens")diaryFeatures.allergens?.renderItems()});
  list("allergenDocs","allergenDocs",()=>{if(S.tab==="allergens")diaryFeatures.allergens?.renderDocuments()});
  S.reviewsLoading=true;
  list("reviews","reviews",()=>{S.reviewsLoading=false;renderReview();renderDay();inspStale()},C("reviews",site).orderBy("date","desc").limit(50));
  // This site's checks, cleaning and jobs are also what Today's reminders, the bell and the site switcher show.
  const atGlance=()=>{renderSites();renderNav();if(S.tab==="day")renderDay()};
  list("extras","extras",()=>{renderTasks("extras");renderReview();atGlance()});
  list("cleaning","cleaning",()=>{renderTasks("cleaning");renderReview();atGlance()});
  list("fire","fire",()=>{renderTasks("fire");atGlance()});
  list("accidents","accidents",renderAccidents);
  list("suppliers","suppliers",()=>{renderSuppliers();renderDeliveries()});
  list("maintenance","maintenance",()=>{renderMaint();renderNotifs();atGlance()});
  list("contacts","contacts",renderContacts);
  list("plans","plans",()=>{onPlansSnapshot();renderReview()});
  list("onboarding","onboarding",onOnbSnapshot);
  list("inspections","inspections",()=>{onInspSnapshot();renderReview()});
  list("staff","staff",()=>{renderStaff();renderReview();inspStale()});
}
// Every site at a glance (the site switcher, Today's needs-attention, the maintenance bell, Setup's publish preview):
// one live summary of all four (src/summary.ts) rather than each site's lists. This site's own lists, already
// loaded in full, are used for this site (siteAttention, maintNotifs). Asked again at midnight for the new days.
function subscribeSummaries(){
  const upd=()=>{renderSites();renderNav();if(S.tab==="day")renderDay();if(S.tab==="setup")diaryFeatures.setup?.renderPublish()};
  for(const x of SITES)if(!S.sum[x.id])S.sum[x.id]={settings:normSettings(null),days:{},firstDay:null,extras:[],cleaning:[],fire:[],maintenance:[],ready:false};
  if(S.sumUnsub)try{S.sumUnsub()}catch(e){}
  const t=today();
  S.sumUnsub=S.db.summary(addDays(t,-8),t).onSnapshot(all=>{
    for(const x of SITES){const a=all[x.id]||{};S.sum[x.id]={settings:normSettings(a.settings||null),days:a.days||{},firstDay:a.firstDay||null,extras:a.extras||[],cleaning:a.cleaning||[],fire:a.fire||[],maintenance:a.maintenance||[],ready:true}}
    if(S.tab==="maintenance"&&maintAll)renderMaint();
    renderNotifs();upd();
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
  S.fireAll={};
  for(const x of SITES)C("fire",x.id).onSnapshot(q=>{S.fireAll[x.id]=q.docs.map(d=>({id:d.id,...d.data()}));if(S.tab==="firelog")renderFireLog();renderNav()},()=>{});
}
function subscribeShared(){
  S.db.doc("config/shared").onSnapshot(s=>{S.shared=s.exists?s.data():null;if(S.tab==="setup")diaryFeatures.setup?.render()},()=>{});
}

/* ---------- events ---------- */
// Subscription transport retries offline reads itself; display an error instead of an endless first-load sweep.
window.addEventListener("diary:connection",event=>{
  if(event.detail?.offline){for(const key of new Set(Object.values(DIARY_DATA).flat()))if(!diaryLoading.ready.has(key))diaryLoading.failed.add(key);updateDiaryLoading()}
});
$("#dayDate").addEventListener("change",e=>{if(e.target.value){S.date=e.target.value;renderDay();renderHead()}});
$("#todayBtn").addEventListener("click",()=>{S.date=today();renderDay();renderHead()});
$("#dayPrev").addEventListener("click",()=>{S.date=addDays(S.date,-1);renderDay();renderHead()});
$("#dayNext").addEventListener("click",()=>{if(S.date<today()){S.date=addDays(S.date,1);renderDay();renderHead()}});
$("#saveProb").addEventListener("click",async()=>{if(await patchDay(S.date,{problems:{text:$("#problems").value.trim(),...stamp()}}))toast("Note saved")});
$("#wkPrev").addEventListener("click",()=>{S.week=addDays(S.week,-7);renderWeek();renderHead()});
$("#wkNext").addEventListener("click",()=>{S.week=addDays(S.week,7);renderWeek();renderHead()});
$("#wkSaveNote").addEventListener("click",async()=>{if(await patchWeek(S.week,{notes:{text:$("#wkNotes").value.trim(),...stamp()}}))toast("Note saved")});
$("#revSave").addEventListener("click",async()=>{
  if(ro())return;
  if(REVIEW_QS.some(([k])=>!(S.rev[k]&&S.rev[k].a))){$("#revMsg").textContent="Answer every question before signing.";return}
  const date=today();
  if(await save(()=>D("reviews",date).set({date,answers:S.rev,notes:$("#revNotes").value.trim(),by:S.me,at:Date.now()}))){S.rev={};$("#revNotes").value="";$("#revMsg").textContent="Review signed and saved."}
});

function renderAll(){renderNotifs();refreshPickers();renderSites();renderNav();renderHead();renderAddBtn();renderDay();renderWeek();renderHistory();renderTasks("extras");renderTasks("cleaning");renderTasks("fire");renderAccidents();renderProve();renderTempLog();renderFireLog();renderDeliveries();renderPlansList();renderSuppliers();renderContacts();renderStaff();renderOnbList();renderInspList();renderReview();renderDiaryFeature()}

/* ---------- boot ---------- */
// The shared session guard shields first, then clears the old person's private page before reloading.
window.addEventListener("sc:session-invalid",()=>{
  diarySessionEnded=true;rotaRequest=null;
  Object.assign(S,{staff:[],contacts:[],onboarding:[],accidents:[],team:[],days:{},weeks:{},reviews:[],plans:[],inspections:[],sum:{},names:{},plan:null,onb:null,insp:null,rota:null,editStaff:null,myUserId:"",myName:"",role:"",me:null,db:null,canWrite:false});
  contactPrivacy={};editCon=null;diaryFeatures.inspect?.clear();diaryFeatures.setup?.clear();
  pendingMaintJob=null;
  for(const key of Object.keys(BASE))delete BASE[key];
  closeSheets();
  for(const field of document.querySelectorAll("[data-panel] input,[data-panel] textarea,[data-panel] select")){field.value="";if("checked"in field)field.checked=false;field.disabled=true}
  for(const id of ["#tList","#tMatrix","#cList","#cPrivacy","#obList","#obEditView","#inReport","#inJump","#onShift","#peopleList","#acctMenu","#snav","#tabbar","#avatarBtn"])$(id)?.replaceChildren();
  SCStaffNavigation.clear();
  diaryLoading={ready:new Set(),failed:new Set()};diaryLoadingKey="";$("#diaryLoading")?.remove();
  for(const panel of document.querySelectorAll("[data-panel]"))panel.hidden=true;
});
for(const x of["#dv_chilled","#dv_frozen","#pReading"])minusIn(x);
tempLogForm();closureForm();buildTaskForm("extras");buildTaskForm("cleaning");buildTaskForm("fire");fireLogForm();accidentForm();proveForm();delivForm();supForm();conForm();staffForm();editStaff(null);
applyTabs();renderAll();
(async()=>{
  const[db,user,assets]=await Promise.all([window.claude?.use?.("db"),window.claude?.use?.("user"),window.claude?.use?.("assets")]);
  S.db=db||null;S.user=user||null;S.assets=assets||null;
  if(!S.db){$("#offline").hidden=false;S.canWrite=false;diaryLoading.failed=new Set(Object.values(DIARY_DATA).flat());updateDiaryLoading();renderAll();return}
  if(S.user){
    const me=await S.user.me();S.me=me.id;
    const w=await S.user.can("data.write");if(w===false){S.canWrite=false;$("#readonly").hidden=false}
    S.notifSeen=me.notifSeen||0;
    S.myUserId=me.userId||"";S.myName=me.name||"";S.role=me.role||"staff";S.quickPin=!!me.quickPin;S.quickSwitch=!!me.quickSwitch;renderMe();
    if(me.links?.rota)S.rotaUrl=me.links.rota;
    SCStaffNavigation.watch("diary",{userId:S.myUserId,role:S.role,links:me.links,ordersAccess:me.staffOrders});
    if(!canTab(S.tab))show("day",{quiet:true});
    else {renderNav();if(MANAGER_TABS.has(S.tab))void activateDiaryFeature(S.tab)}
    loadTeam();
  }
  subscribeSummaries();
  subscribeShared();
  subscribeSite();
  renderAll();
  loadRota();
})();
