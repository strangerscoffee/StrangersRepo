// The app's chrome: navigation, sites, the account menu, quick switching, the midnight roll-over, the connection
// label and sheets.

/* ---------- app chrome: sites, sections, account ---------- */

// Every section, in order. grp: where it lives (diary sections are tabs; records and manage are lists on phones).
const NAV=[
  {id:"day",t:"Today",grp:"diary",ic:"today"},{id:"week",t:"This week",grp:"diary",ic:"week"},{id:"history",t:"Last 4 weeks",grp:"manage",ic:"history",sub:"Days complete, gaps and problems"},
  {id:"inspect",t:"EHO inspection mode",grp:"manage",ic:"shield",tile:"green",sub:"Everything the inspector asks for, on screen or as a PDF"},
  {id:"extras",t:"Extra checks",grp:"records",ic:"extras",tile:"teal"},{id:"cleaning",t:"Cleaning",grp:"records",ic:"cleaning",tile:"blue"},
  {id:"prove",t:"Prove it",grp:"records",ic:"prove",tile:"orange"},{id:"allergens",t:"Allergens",grp:"records",ic:"allergens",tile:"red"},
  {id:"templog",t:"Temperature log",grp:"records",ic:"prove",tile:"blue"},
  {id:"review",t:"4-weekly review",grp:"records",ic:"review",tile:"red"},
  {id:"deliveries",t:"Deliveries",grp:"records",ic:"deliveries",tile:"indigo"},{id:"maintenance",t:"Maintenance",grp:"records",ic:"maintenance",tile:"purple"},
  {id:"fire",t:"Fire safety log",grp:"manage",ic:"fire",tile:"red",sub:"Alarm, lighting, extinguisher and drill checks"},{id:"firelog",t:"Fire safety records",grp:"manage",ic:"fire",tile:"red",sub:"Every site's fire checks in one log"},{id:"accidents",t:"Accident book",grp:"manage",ic:"accidents",tile:"orange",sub:"Record injuries and near misses"},
  {id:"eho",t:"Last EHO inspection report",grp:"manage",ic:"eho",tile:"green"},{id:"plans",t:"HACCP & risk",grp:"manage",ic:"plans",tile:"purple"},
  {id:"suppliers",t:"Suppliers",grp:"manage",ic:"suppliers",tile:"orange"},{id:"contacts",t:"Contacts",grp:"manage",ic:"contacts",tile:"green"},
  {id:"staff",t:"Staff training",grp:"records",ic:"staff",tile:"teal"},{id:"onboarding",t:"Onboarding",grp:"manage",ic:"onboarding",tile:"indigo"},
  {id:"setup",t:"Setup",grp:"admin",ic:"setup",tile:"grey",sub:"Checks, fridges, opening days and sections"},
];
const navOf=id=>NAV.find(n=>n.id===id);
// Sections only managers and admins use. The Worker enforces the same rule on saves (src/access.ts).
const MANAGER_TABS=new Set(["setup"]);
// Sections only admins see: Fire safety records (every site's fire checks together).
const ADMIN_TABS=new Set(["firelog"]);
const roleAllows=t=>ADMIN_TABS.has(t)?S.role==="admin"||!S.role:S.role!=="staff"||!MANAGER_TABS.has(t);
const canTab=t=>t==="records"||t==="more"||(tabOn(t)&&roleAllows(t));
function siteState(id){
  const a=siteAttention(id);
  if(!S.db||!a)return{cls:"",text:"…"};
  if(a.unused)return{cls:"",text:"Not in use"};
  return a.count?{cls:"bad",text:`${a.count} to do`}:{cls:"ok",text:"All clear"};
}
// Small status shown beside a section in lists ("1 overdue").
function navBadge(id){
  if(id==="cleaning"||id==="extras"||id==="fire"){const n=S[id].filter(x=>taskState(x).overdue).length;return n?{cls:"bad",text:`${n} overdue`}:null}
  if(id==="review"&&S.db&&!S.reviewsLoading&&reviewPeriod().due<today())return{cls:"bad",text:"Overdue"};
  if(id==="maintenance"){const u=unreadNotifs().length;if(u)return{cls:"bad",text:`${u} new`};const n=S.maintenance.filter(m=>m.status!=="done"&&m.priority==="urgent").length;return n?{cls:"bad",text:`${n} urgent`}:null}
  return null;
}
function renderSites(){
  const st=siteState(S.site);
  document.querySelectorAll("[data-sitebtn]").forEach(b=>{
    b.replaceChildren(el("span",{class:"sdot "+st.cls}),el("span",{class:"sname",text:curSite().name}),svgi(ICON.chevD));
    b.setAttribute("aria-label",`Site: ${curSite().name}. Change site`);
  });
  const box=$("#siteList"),active=document.activeElement,focused=box.contains(active)?active.dataset.site:null;
  const bounds=focused&&box.getBoundingClientRect(),previous=focused&&active.getBoundingClientRect();
  const keepInView=previous&&previous.top>=bounds.top-1&&previous.bottom<=bounds.bottom+1;
  let restored;
  box.replaceChildren();
  for(const x of SITES){
    const s=siteState(x.id),sm=S.sum[x.id];
    const row=el("button",{class:"lrow"+(x.id===S.site?" on":""),type:"button","data-site":x.id,"aria-current":x.id===S.site?"true":null,onclick:()=>{closeSheets();switchSite(x.id)}},
      el("span",{class:"sdot big "+s.cls}),el("span",{class:"t"},el("b",{text:x.name}),el("span",{class:"s",text:siteAddr(x.id,sm&&sm.settings)})),
      S.db?el("span",{class:"pill "+s.cls,text:s.text}):null);
    box.append(row);
    if(focused===x.id)restored=row;
  }
  restored?.focus({preventScroll:true});
  if(keepInView)restored?.scrollIntoView({block:"nearest"});
}
// One line of live status for a section in the Records and More lists, so you can see where to go.
function hubSub(id){
  if(!S.db)return "";
  const n=(k,w)=>`${k} ${w}${k===1?"":"s"}`;
  const t=today();
  switch(id){
    case "extras":case "cleaning":case "fire":{
      const xs=S[id].map(x=>({x,st:taskState(x),due:dueDate(x)}));if(!xs.length)return "Nothing listed yet";
      const over=xs.filter(a=>a.st.overdue),todayN=xs.filter(a=>!a.st.overdue&&a.st.cls==="warn"&&FREQ[a.x.freq]>0);
      if(over.length)return `Overdue: ${over.map(a=>a.x.name).slice(0,2).join(", ")}${over.length>2?` and ${over.length-2} more`:""}`;
      if(todayN.length)return `Due today: ${todayN.map(a=>a.x.name).slice(0,2).join(", ")}`;
      const next=xs.filter(a=>a.due).sort((a,b)=>a.due.localeCompare(b.due))[0];
      return next?`All up to date · next ${next.x.name}, ${nice(next.due)}`:`${n(xs.length,id==="cleaning"?"job":"check")}, all up to date`;
    }
    case "firelog":{
      if(SITES.some(x=>!S.sum[x.id]?.ready))return diaryOffline?"Waiting for connection":"Loading fire safety checks…";
      const xs=SITES.flatMap(x=>(S.sum[x.id].fire||[]).map(f=>({f,site:x.id}))).filter(c=>taskState(c.f).overdue);
      return xs.length?`Overdue: ${xs.slice(0,2).map(c=>`${c.f.name} (${siteOf(c.site).name})`).join(", ")}${xs.length>2?` and ${xs.length-2} more`:""}`:"All sites up to date"}
    case "accidents":{const l=[...S.accidents].sort((a,b)=>(b.date||"").localeCompare(a.date||"")||(b.at||0)-(a.at||0))[0];
      return l?`${n(S.accidents.length,"entry").replace("entrys","entries")}${S.role==="admin"?"":" you recorded"} · last ${short(l.date)}`:S.role==="admin"?"Nothing recorded":"Nothing you've recorded";
    }
    case "prove":{const r=[...S.prove].sort((a,b)=>(b.at||0)-(a.at||0))[0];return r?`Last: ${r.food}, ${r.pass?"pass":"fail"} · ${short(r.date)}`:"No checks recorded yet"}
    case "allergens":return S.allergens.length?`${n(S.allergens.length,"menu item")} · allergen matrix PDF`:"No menu items yet";
    case "history":{const{complete,trading}=historyWindow(t);return `${complete} of ${trading} days complete`}
    case "eho":{const l=inspSorted()[0];if(!l)return "No inspection recorded";const o=(l.issues||[]).filter(i=>!i.done).length;return `Rating ${l.rating??"–"} · ${o?n(o,"issue")+" open":"no open issues"}`}
    case "plans":{const due=S.plans.filter(d=>reviewState(d).overdue).length;return S.plans.length?`${n(S.plans.length,"document")}${due?` · ${due} due for review`:""}`:mro()?"None yet":"None yet: start from a template"}
    case "templog":{const d=S.days[t],us=S.settings.units;if(!us.length)return "No fridges or freezers set up";
      const rs=us.map(u=>{const r=d&&d.temps&&d.temps[u.id]&&d.temps[u.id].am;return r&&r.v!=null?`${u.name}: ${r.v}°`:null}).filter(Boolean);
      return rs.length?`Today: ${rs.join(" · ")}`:"No readings yet today"}
    case "deliveries":{const td=S.deliveries.filter(d=>d.date===t),rj=td.filter(d=>d.outcome==="rejected").length,l=[...S.deliveries].sort((a,b)=>(b.at||0)-(a.at||0))[0];
      return td.length?`Today: ${n(td.length,"delivery").replace("deliverys","deliveries")}${rj?` · ${rj} rejected`:""}`:l?`Last: ${l.supplier}, ${short(l.date)}`:"No deliveries recorded yet"}
    case "maintenance":{const o=S.maintenance.filter(m=>m.status!=="done"),u=o.filter(m=>m.priority==="urgent").length,mine=o.filter(m=>m.assignee===S.me).length;return o.length?`${n(o.length,"open job")}${u?` · ${u} urgent`:""}${mine?` · ${mine} assigned to you`:""}`:"Nothing reported"}
    case "suppliers":return S.suppliers.length?n(S.suppliers.length,"supplier"):"None listed yet";
    case "contacts":{const e=S.contacts.filter(c=>c.outOfHours).length;return S.contacts.length?`${n(S.contacts.length,"contact")}${e?` · ${e} out of hours`:""}`:"None listed yet"}
    case "staff":{const g=S.staff.filter(p=>siteTopics().some(([k])=>!(p.topics&&p.topics[k]))).length;return S.staff.length?(g?`${g} of ${S.staff.length} with training to do`:"Everyone trained"):"No one listed yet"}
    case "onboarding":return S.onboarding.length?n(S.onboarding.length,"document"):mro()?"None yet":"None yet: start from a template";
    case "review":{const{due}=reviewPeriod(),left=Math.round((parse(due)-parse(t))/864e5);return left<0?`Overdue since ${nice(due)}`:left===0?"Due today":`Next due ${nice(due)}`}
    case "setup":return "Checks, fridges, opening days and sections";
  }
  return "";
}
function navRow(n,onclick){
  const key=HUB_RECORD[n.id], pending=key&&!diaryLoading.ready.has(key);
  const b=navBadge(n.id),sub=pending?(diaryOffline||diaryLoading.failed.has(key)?"Details unavailable":"Loading…"):hubSub(n.id)||n.sub;
  return el("button",{class:"lrow",type:"button","data-diary-nav":n.id,onclick},el("span",{class:"tile "+(n.tile||"blue")},svgi(ICON[n.ic])),
    el("span",{class:"t"},el("b",{text:n.t}),sub?el("span",{class:"s",text:sub}):null),b?el("span",{class:"pill "+b.cls,text:b.text}):null,el("span",{class:"chev"},svgi(ICON.chevR)));
}
const diaryDirectoryGroups={
  records:[
    ["Checks and reviews",["extras","cleaning","prove","review"]],
    ["Food safety and deliveries",["allergens","templog","deliveries"]],
    ["Maintenance and training",["maintenance","staff"]],
  ],
  more:[
    ["Reports and inspections",["history","inspect","eho"]],
    ["Safety and site management",["fire","firelog","accidents","plans","suppliers","contacts","onboarding"]],
    ["Admin",["setup"]],
  ],
};
function renderDiaryDirectory(tab,vis,sickUrl){
  const hub=$(tab==="records"?"#recordsHub":"#moreHub");
  const query=$(`[data-diary-directory-search="${tab}"]`).value.trim().toLocaleLowerCase("en-GB");
  const terms=query?query.split(/\s+/):[];
  const matches=(...words)=>{
    const description=words.filter(Boolean).join(" ").toLocaleLowerCase("en-GB");
    return terms.every(term=>description.includes(term));
  };
  const allowed=new Map(vis.map(item=>[item.id,item]));
  const matching=diaryDirectoryGroups[tab].flatMap(([,ids])=>ids).flatMap(id=>{
    const item=allowed.get(id);
    if(!item)return [];
    return matches(item.t,item.sub,hubSub(id))?[item]:[];
  });
  const group=(label,rows)=>rows.length?el("section",{class:"diary-directory-group","aria-label":label},
    el("h2",{text:label}),el("div",{class:"list glass"},...rows)):null;
  const related=matching.filter(item=>navBadge(item.id));
  const ready=matching.filter(item=>!related.includes(item));
  const rows=items=>items.map(item=>navRow(item,()=>show(item.id)));
  const children=[group("Needs attention",rows(related)),...diaryDirectoryGroups[tab].map(([label,ids])=>group(label,rows(ready.filter(item=>ids.includes(item.id)))))];
  if(tab==="more"){
    if(matches("Report sickness","Off sick or went home early"))children.push(group("Shortcuts",[el("a",{class:"lrow",href:sickUrl,"data-diary-focus":"report-sickness"},el("span",{class:"tile red"},svgi(ICON.sick)),
      el("span",{class:"t"},el("b",{text:"Report sickness"}),el("span",{class:"s",text:"Off sick or went home early"})),el("span",{class:"chev"},svgi(ICON.chevR)))]));
    children.push(group("Account",accountItems().filter(([title])=>matches(title,"Account")).map(([t,ic,tile,fn,danger])=>
      el("button",{class:"lrow"+(danger?" danger":""),type:"button","data-diary-focus":"account-"+t,onclick:fn},el("span",{class:"tile "+tile},svgi(ICON[ic])),el("span",{class:"t"},el("b",{text:t}),danger&&S.myName?el("span",{class:"s",text:"Signed in as "+S.myName}):null)))));
  }
  const sections=children.filter(Boolean);
  if(!sections.length)sections.push(el("p",{class:"empty glass",role:"status",text:query?"No sections match your search.":"There are no sections available here."}));
  if(sections.length!==hub.children.length||sections.some((section,index)=>!section.isEqualNode(hub.children[index])))hub.replaceChildren(...sections);
}
for(const input of document.querySelectorAll("[data-diary-directory-search]"))input.addEventListener("input",renderNav);

function renderNav(){
  const active=document.activeElement,nav=active?.closest("#snav,#tabbar,#recordsHub,#moreHub");
  const focusKey=active?.dataset.diaryNav ?? active?.dataset.diaryFocus;
  const focusAttr=active?.dataset.diaryNav?"data-diary-nav":"data-diary-focus";
  // Until we know who is signed in, list only what every role can open.
  const vis=NAV.filter(n=>canTab(n.id)&&(S.role||!MANAGER_TABS.has(n.id)&&!ADMIN_TABS.has(n.id)));
  // sidebar
  const sn=$("#snav");sn.replaceChildren();
  const groups=[["diary",""],["records","Records"],["manage","Management"],["admin","Admin"]];
  for(const[g,label]of groups){
    const items=vis.filter(n=>n.grp===g||(g==="diary"&&(n.id==="history"||n.id==="inspect")));
    if(g==="manage")items.splice(0,items.length,...vis.filter(n=>n.grp==="manage"&&n.id!=="history"&&n.id!=="inspect"));
    if(!items.length)continue;
    if(label)sn.append(el("div",{class:"h",text:label}));
    if(g==="records"||g==="manage"){
      const page=g==="records"?"records":"more",name=g==="records"?"Browse records":"Management overview";
      sn.append(el("a",{href:"#"+page,class:S.tab===page?"on":"","data-diary-nav":page,"aria-current":S.tab===page?"page":null,onclick:e=>{e.preventDefault();show(page)}},svgi(ICON[g==="records"?"records":"more"]),el("span",{text:name})));
    }
    for(const n of items){const b=navBadge(n.id);
      sn.append(el("a",{href:"#"+n.id,class:S.tab===n.id?"on":"","data-diary-nav":n.id,"aria-current":S.tab===n.id?"page":null,onclick:e=>{e.preventDefault();show(n.id)}},svgi(ICON[n.ic]),el("span",{text:n.t}),b?el("span",{class:"n pill "+b.cls,text:b.text.split(" ")[0]}):null));}
  }
  // Report sickness is a shortcut into the form for the person signed in.
  const sickUrl=String(S.rotaUrl||"/rota/").replace(/#.*$/,"")+"#sick";
  sn.append(el("div",{class:"h",text:"Shortcuts"}),el("a",{href:sickUrl,"data-diary-focus":"report-sickness"},svgi(ICON.sick),el("span",{text:"Report sickness"})));
  // tab bar
  const grpOf=t=>t==="records"||(navOf(t)||{}).grp==="records"?"records":t==="more"||(navOf(t)||{}).grp==="manage"||(navOf(t)||{}).grp==="admin"?"more":t;
  const cur=grpOf(S.tab);
  const recCount=vis.filter(n=>n.grp==="records").reduce((k,n)=>k+(navBadge(n.id)?1:0),0);
  const tb=$("#tabbar");tb.replaceChildren();
  for(const[t,label,ic]of[["day","Today","today"],["week","Week","week"],["records","Records","records"],["more","More","more"]]){
    if(!canTab(t))continue;
    tb.append(el("button",{type:"button",class:"tab"+(cur===t?" on":""),"data-diary-nav":t,"aria-current":cur===t?"page":null,onclick:()=>show(t)},svgi(ICON[ic]),el("span",{text:label}),t==="records"&&recCount?el("span",{class:"n",text:String(recCount)}):null));
  }
  // Records and More pages
  const rh=$("#recordsHub"),mh=$("#moreHub");
  if(S.tab==="records"||S.tab==="more")renderDiaryDirectory(S.tab,vis,sickUrl);
  if(S.tab!=="records"&&rh.childElementCount)rh.replaceChildren();
  if(S.tab!=="more"&&mh.childElementCount)mh.replaceChildren();
  if(nav&&focusKey&&document.activeElement===document.body&&!active.isConnected){
    const replacement=$(`[${focusAttr}=${CSS.escape(focusKey)}]`,nav);
    if(replacement?.getClientRects().length)replacement.focus({preventScroll:true});
    else if((nav===rh&&S.tab==="records")||(nav===mh&&S.tab==="more"))$("#pageTitle").focus({preventScroll:true});
  }
}
function accountItems(){
  return[...(S.quickSwitch?[["Switch person","staff","teal",openPeopleSheet]]:[]),
    ...(S.role&&S.role!=="admin"?[[S.quickPin?"Change quick PIN":"Set a quick PIN","key","indigo",setQuickPin]]:[]),
    ["Change password","key","grey",()=>{location.href="/signin#change"}],
    ["Passkeys","key","grey",()=>{location.href="/signin#passkeys"}],
    ...(S.role==="admin"?[["Admin","shield","blue",()=>{location.href="/admin"}]]:[]),
    ["Sign out","out","red",signOut,true]];
}

/* ---------- quick switching (shared devices) ----------
 * On a device someone has signed in on with a password, staff and managers switch to themselves with a
 * 4-digit quick PIN (pinpad.js) instead of signing out and in. */
async function authPost(route,body,signal){
  let r;try{r=await fetch("/api/auth/"+route,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),signal})}
  catch(e){return{ok:false,message:"Couldn't reach the diary. Check your connection."}}
  const j=await r.json().catch(()=>({}));return r.ok&&!signal.aborted?{ok:true,...j}:{ok:false,message:j.message||"Something went wrong."};
}
function setQuickPin(){
  PinPad.open({title:"Choose a quick PIN",sub:"4 digits, to switch to yourself on shared devices",onPin:async first=>{
    setTimeout(()=>PinPad.open({title:"Enter it again",sub:"To check it",onPin:async(again,signal)=>{
      if(again!==first)return "Those didn't match. Start again by choosing a PIN.";
      const r=await authPost("pin",{pin:first},signal);if(!r.ok||signal.aborted)return r.message;
      S.quickPin=true;renderNav();toast("Quick PIN set. Use Switch person on a shared device.");return null;
    }}),250);
    return null;
  }});
}
async function openPeopleSheet(e){
  const box=$("#peopleList"),note=$("#peopleNote");
  const retrying=box.contains(document.activeElement);
  box.setAttribute("aria-busy","true");
  box.replaceChildren(SC.skeleton({label:"Loading people…"}));
  note.replaceChildren("Not listed? ",el("a",{href:"#",onclick:e=>{e.preventDefault();signOut()}},"Sign in with your password"),".");
  if(diaryOverlay?.panel.id!=="peopleSheet")openDiaryOverlay("#peopleSheet",e?.currentTarget||document.activeElement);
  else if(retrying)$("#peopleSheet [data-close-sheet]").focus({preventScroll:true});
  const request=++peopleRequest;
  let people;
  try{
    const response=await fetch("/api/auth/people");
    if(!response.ok)throw new Error("Could not load people");
    ({people}=await response.json());
    if(!Array.isArray(people))throw new Error("Could not load people");
  }catch(e){
    if(request!==peopleRequest)return;
    box.setAttribute("aria-busy","false");
    box.replaceChildren(el("div",{class:"empty",role:"status"},el("p",{text:"Couldn't load people. Check the connection and try again."}),
      el("button",{class:"btn ghost",type:"button",onclick:openPeopleSheet},"Try again")));
    return;
  }
  if(request!==peopleRequest)return;
  box.setAttribute("aria-busy","false");
  box.replaceChildren(...people.map(p=>el("button",{class:"lrow"+(p.name===S.myName?" on":""),type:"button","aria-current":p.name===S.myName?"true":null,onclick:()=>{
      if(p.name===S.myName){closeSheets();return}
      closeSheets();
      PinPad.open({title:`Hi ${firstName(p.name)}`,sub:"Enter your quick PIN",onPin:async(pin,signal)=>{
        const r=await authPost("switch",{id:p.id,pin},signal);if(!r.ok||signal.aborted)return r.message;
        location.reload();return null;
      }});
    }},el("span",{class:"avatar sm",text:initials(p.name)}),el("span",{class:"t"},el("b",{text:p.name}),p.name===S.myName?el("span",{class:"s",text:"Recording now"}):null))));
  if(!people.length)box.replaceChildren(el("div",{class:"empty",text:"No one has a quick PIN yet. Each person sets one from this menu."}));
}

/* ---------- midnight: a kitchen iPad left open overnight moves on to the new day ---------- */
// The date the page started on (core.js): if the server's clock (learned since) says otherwise, rollDay moves it.
S.lastToday=S.date;
function rollDay(){
  const t=today();if(t===S.lastToday)return;
  const was=S.lastToday;S.lastToday=t;
  // Only if it was showing today (or this week): someone looking back at an earlier day stays there.
  if(S.date===was)S.date=t;
  if(S.week===monday(was))S.week=monday(t);
  if(S.db){subscribeSummaries();renderAll()}
}
setInterval(rollDay,60000);
// The first reading of the server's clock on a device that was out (public/shared/core.js): the date may have moved.
addEventListener("sc-clock",()=>{rollDay();if(S.db)renderAll()});
rollDay();
document.addEventListener("visibilitychange",()=>{if(!document.hidden)rollDay()});
// Safari brings a tab back from memory without always saying it became visible.
addEventListener("pageshow",rollDay);addEventListener("focus",rollDay);

/* ---------- connection: changes made offline wait on this device (claude-shim.js) ---------- */
let recoveringDiaryConnection=false,diaryPeerSettled=false;
window.addEventListener("diary:connection",e=>{
  const{offline,pending,volatile,recovering,retrying,peerSettled}=e.detail,c=$("#conn");
  if(offline)recoveringDiaryConnection=true;
  if(peerSettled)diaryPeerSettled=true;
  const changes=`${pending} change${pending===1?"":"s"}`;
  let text="",title="";
  if(volatile){
    text="Changes may be lost if you close this tab. Keep it open to sync.";
    title="This browser could not store pending changes.";
  }else if(offline){
    text=pending?`Offline · ${changes} waiting`:"Offline";
    title="No connection. Changes are kept on this device and save when it's back.";
  }else if(pending&&retrying){
    text=`Sync delayed · ${changes} waiting`;
  }else if(pending&&(recovering||recoveringDiaryConnection)){
    text=`Saving ${changes}…`;
  }
  c.hidden=!text;
  if(c.textContent!==text){c.textContent=text;$("#connStatus").textContent=text}
  c.title=title;
  if(!offline&&!pending){
    if(recoveringDiaryConnection&&!S.droppedSince)toast(diaryPeerSettled?"Back online.":"Back online. All changes saved.");
    recoveringDiaryConnection=false;diaryPeerSettled=false;S.droppedSince=0;
  }
});
window.addEventListener("diary:dropped",e=>{S.droppedSince=(S.droppedSince||0)+1;toast("A change couldn't be saved: "+(e.detail.message||"refused by the diary"))});
function renderMe(){ $("#avatarBtn").replaceChildren(el("span",{class:"sc-sr-only",text:"Account "}),initials(S.myName)); }
/* Sheets and menus keep interaction inside the window and restore the invoking control. */
let diaryOverlay=null,peopleRequest=0;
const overlayTabstops=panel=>[...panel.querySelectorAll("button:not(:disabled),a[href],[tabindex]:not([tabindex='-1'])")].filter(n=>n.getClientRects().length);
function closeSheets(restore=true){
  const overlay=diaryOverlay;
  diaryOverlay=null;peopleRequest++;
  $("#sheetVeil").hidden=true;
  for(const id of ["#siteSheet","#peopleSheet","#notifSheet","#acctMenu"])$(id).hidden=true;
  if(!overlay)return;
  overlay.panel.inert=true;
  for(const [node,inert] of overlay.background)node.inert=inert;
  overlay.opener?.setAttribute("aria-expanded","false");
  if(restore&&!document.documentElement.hasAttribute("data-sc-session-locked")){
    const opener=overlay.opener;
    const counterpart=opener?.matches("[data-sitebtn]")?"[data-sitebtn]":opener?.matches("#bellBtn,#sideBell")?"#bellBtn,#sideBell":null;
    const candidates=counterpart?[opener,...document.querySelectorAll(counterpart)]:[opener];
    (candidates.find(button=>button?.getClientRects().length&&!button.disabled)||$("#pageTitle")).focus({preventScroll:true});
  }
}
function placeDiaryMenu(){
  const {panel:m,opener}=diaryOverlay||{};
  if(m?.id!=="acctMenu"||!opener?.getClientRects().length)return;
  const r=opener.getBoundingClientRect(),view=window.visualViewport;
  const vx=view?.offsetLeft||0,vy=view?.offsetTop||0;
  const leftEdge=vx+12,rightEdge=vx+(view?.width||innerWidth)-12;
  const topEdge=vy+12,bottomEdge=vy+(view?.height||innerHeight)-12;
  m.style.maxWidth=Math.max(0,rightEdge-leftEdge)+"px";
  m.style.maxHeight="";
  const below=bottomEdge-r.bottom-8,above=r.top-topEdge-8;
  const placeAbove=below<m.offsetHeight&&above>below;
  const room=Math.max(0,placeAbove?above:below);
  m.style.maxHeight=room+"px";
  const left=Math.max(leftEdge,Math.min(r.right-m.offsetWidth,rightEdge-m.offsetWidth));
  m.style.right=Math.max(12,document.documentElement.clientWidth-left-m.offsetWidth)+"px";
  m.style.top=Math.max(topEdge,placeAbove?r.top-m.offsetHeight-8:r.bottom+8)+"px";
  m.style.transformOrigin=`${r.left+r.width/2-left}px ${placeAbove?"bottom":"top"}`;
}
function openDiaryOverlay(selector,opener=document.activeElement,focus){
  closeSheets(false);
  const panel=$(selector),anchor=opener instanceof HTMLElement&&opener.matches("button,a[href]")?opener:null;
  diaryOverlay={panel,opener:anchor,background:[...document.querySelectorAll("#appbar,#sidebar,.staff-workspaces-dock,#main,#toast")].map(node=>[node,node.inert])};
  if(anchor){anchor.setAttribute("aria-controls",panel.id);anchor.setAttribute("aria-expanded","true")}
  $("#sheetVeil").hidden=false;panel.hidden=false;panel.inert=false;
  for(const [node] of diaryOverlay.background)node.inert=true;
  if(panel.id==="acctMenu")placeDiaryMenu();
  const initial=focus||overlayTabstops(panel)[0];
  initial?.focus({preventScroll:true});
  initial?.scrollIntoView({block:"nearest"});
}
for(const id of ["#bellBtn","#sideBell"])$(id).addEventListener("click",openNotifs);
function openSiteSheet(e){
  renderSites();
  openDiaryOverlay("#siteSheet",e.currentTarget,$("#siteList .on")||$("#siteList button"));
}
function openAcctMenu(anchor){
  const m=$("#acctMenu");
  m.setAttribute("aria-label","Account");
  m.replaceChildren(el("div",{class:"who"},el("b",{text:S.myName||""}),el("span",{class:"s",text:{admin:"Admin",manager:"Manager",staff:"Staff"}[S.role]||""})),
    ...accountItems().map(([t,ic,,fn,danger])=>el("button",{class:"m"+(danger?" danger":""),type:"button",role:"menuitem",onclick:()=>{closeSheets();fn()}},svgi(ICON[ic]),el("span",{text:t}))));
  openDiaryOverlay("#acctMenu",anchor);
}
document.querySelectorAll("[data-sitebtn]").forEach(b=>b.addEventListener("click",openSiteSheet));
$("#avatarBtn").addEventListener("click",e=>openAcctMenu(e.currentTarget));
$("#sheetVeil").addEventListener("click",()=>closeSheets());
document.querySelectorAll("[data-close-sheet]").forEach(b=>b.addEventListener("click",()=>closeSheets()));
window.addEventListener("resize",placeDiaryMenu);
window.visualViewport?.addEventListener("resize",placeDiaryMenu);
window.visualViewport?.addEventListener("scroll",placeDiaryMenu);
document.addEventListener("keydown",e=>{
  const panel=diaryOverlay?.panel;if(!panel)return;
  if(e.key==="Escape"){e.preventDefault();closeSheets();return}
  const items=overlayTabstops(panel),index=items.indexOf(document.activeElement);
  if(panel.id==="acctMenu"){
    if(e.key==="Tab"){closeSheets();return}
    if(!["ArrowDown","ArrowUp","Home","End"].includes(e.key)||!items.length)return;
    e.preventDefault();
    const next=e.key==="Home"?0:e.key==="End"?items.length-1:(index+(e.key==="ArrowDown"?1:items.length-1))%items.length;
    items[next].focus();
  }else if(e.key==="Tab"&&items.length&&(index<0||e.shiftKey&&index===0||!e.shiftKey&&index===items.length-1)){
    e.preventDefault();items[e.shiftKey?items.length-1:0].focus();
  }
});
