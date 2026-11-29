// Management sections: suppliers, HACCP plans & risk assessments, EHO inspections, onboarding, contacts, staff
// training and the 4-weekly review.

// Ownership uses the account's stable id. Display names and legacy personId values never grant access.
const employeeAdmin=()=>S.role==="admin";
const ownsEmployeeRecord=p=>!!S.myUserId&&p?.ownerUserId===S.myUserId;
function employeePicker(select,value=select.value){
  const people=employeeAdmin()?(S.team||[]).filter(p=>p.userId):[];
  select.replaceChildren(el("option",{value:""},"Unreviewed / not linked — admins only"),...people.map(p=>el("option",{value:p.userId},p.name+(p.active===false?" (switched off)":""))));
  if(value&&!people.some(p=>p.userId===value))select.append(el("option",{value},"Linked employee account"));
  select.value=value||"";
}
const privateRecordEditable=d=>!mro()&&(employeeAdmin()||d?.visibility==="shared-business"||d?.visibility==="employee"&&ownsEmployeeRecord(d));
const privacyLabel=d=>d?.visibility==="shared-business"?"Shared business information":d?.visibility==="employee"?"Private employee record":"Admin review needed";
function recordPrivacyFields(prefix,data,onChange=()=>{}){
  const visibility=el("select",{id:prefix+"_visibility"},el("option",{value:""},"Unreviewed — admins only"),el("option",{value:"shared-business"},"Shared business information"),el("option",{value:"employee"},"Private employee record"));
  visibility.value=data.visibility||"";
  const owner=el("select",{id:prefix+"_ownerUserId"});employeePicker(owner,data.ownerUserId);
  const ownerField=el("div",{class:"field",hidden:visibility.value!=="employee"},el("label",{class:"label",for:owner.id,text:"Employee account"}),owner);
  visibility.addEventListener("change",()=>{data.visibility=visibility.value;if(visibility.value==="shared-business")data.ownerUserId=null;else data.ownerUserId=owner.value||null;ownerField.hidden=visibility.value!=="employee";onChange()});
  owner.addEventListener("change",()=>{data.ownerUserId=owner.value||null;onChange()});
  return el("section",{class:"panel"},el("h3",{text:"Who can see this"}),el("div",{class:"fields"},el("div",{class:"field"},el("label",{class:"label",for:visibility.id,text:"Visibility"}),visibility),ownerField),el("p",{class:"note",text:"Shared business information is visible to the team. Private employee records are visible only to the chosen employee and admins. Review the content before sharing."}));
}
function validateRecordPrivacy(data){
  if(!["shared-business","employee"].includes(data.visibility))return "Choose shared business information or a private employee record.";
  if(data.visibility==="employee"&&!data.ownerUserId)return "Choose the employee account for this private record.";
  return "";
}

/* ---------- suppliers ---------- */
const SUP_FIELDS=[["name","Supplier name","text","e.g. Green Valley Dairy"],["supplies","What they supply","text","e.g. Milk, cream, butter"],["contact","Contact name","text",""],["phone","Phone","tel",""],["email","Email","email",""],["address","Address","text",""],["rating","Food hygiene rating","text","e.g. 5 (checked Oct 2026)"],["notes","Notes","text","e.g. Delivers Tue & Fri, order by 2pm"]];
let editSup=null;
function supForm(){
  const box=$("#sForm");const f=el("div",{class:"fields"});
  for(const[k,lbl,type,ph]of SUP_FIELDS)f.append(el("div",{class:"field"+(k==="address"||k==="notes"?" wide":"")},el("label",{class:"label",for:"s_"+k,text:lbl}),el("input",{type,id:"s_"+k,placeholder:ph})));
  const msg=el("span",{class:"by"});
  const cancel=el("button",{class:"btn ghost",hidden:true,onclick:()=>editSupplier(null)},"Cancel edit");
  const del=el("button",{class:"btn ghost danger",hidden:true},"Remove supplier");
  armDelete(del,"Remove supplier",async()=>{if(await save(()=>D("suppliers",editSup).delete())){editSupplier(null);toast("Supplier removed")}});
  const saveBtn=el("button",{class:"btn",onclick:async()=>{
    const v={};for(const[k]of SUP_FIELDS)v[k]=$("#s_"+k).value.trim();
    if(!v.name){msg.textContent="Add the supplier's name first.";return}
    v.by=S.me;v.at=Date.now();
    const r=await multiSave("suppliers",pick.get(),v,{editId:editSup,old:editSup?S.suppliers.find(x=>x.id===editSup):null});
    if(r){msg.textContent="";toast(`Saved ${v.name}${r.where}.${r.warn}`);editSupplier(null)}
  }},"Save supplier");
  const pick=sitePicker("s_sites");
  box.append(f,pick.el,el("div",{class:"row"},saveBtn,cancel,del,msg));box._cancel=cancel;box._del=del;box._pick=pick;
}
function editSupplier(s){
  editSup=s?s.id:null;beginEdit("suppliers",editSup);$("#sFormTitle").textContent=s?"Edit "+s.name:"Add a supplier";
  for(const[k]of SUP_FIELDS)$("#s_"+k).value=s?(s[k]||""):"";
  $("#sForm")._cancel.hidden=true;$("#sForm")._del.hidden=!s;$("#sForm")._pick.set(s&&s.sites);
  setForm("suppliers",!!s);
}
function renderSuppliers(){
  const box=$("#sList");box.replaceChildren();
  const list=[...S.suppliers].sort((a,b)=>(a.name||"").localeCompare(b.name||""));
  if(!list.length)box.append(el("div",{class:"empty",text:"No suppliers yet. Add your milk, coffee, bakery and any other food or drink suppliers."}));
  for(const s of list)box.append(xrow("s"+s.id,{
    lead:el("span",{class:"avatar sm",text:initials(s.name)}),title:s.name,sub:s.supplies||s.contact||"",
    right:[callBtn(s.phone,"Call "+s.name)],
    details:[xfacts([["Contact",s.contact],["Phone",s.phone?telLink(s.phone):""],["Email",s.email?el("a",{href:"mailto:"+s.email,text:s.email}):""],["Address",s.address],["Hygiene rating",s.rating],["Notes",s.notes]]),
      mro()?null:el("div",{class:"row"},el("button",{class:"btn ghost sm",type:"button",onclick:()=>editSupplier(s)},"Edit supplier"))]}));
  $("#sFormPanel").hidden=mro()||!formOpen.suppliers;
}

// Small document helpers also used by Today, navigation and edit-conflict handling.
const clone=x=>{const c=JSON.parse(JSON.stringify(x||{}));delete c.id;return c};
function reviewState(d){
  if(!d.reviewDate)return{cls:"",text:"No review date",overdue:false};
  const left=Math.round((parse(d.reviewDate)-parse(today()))/864e5);
  if(left<0)return{cls:"bad",text:"Review overdue",overdue:true};
  if(left<=14)return{cls:"warn",text:"Review due "+short(d.reviewDate),overdue:false};
  return{cls:"ok",text:"Review "+short(d.reviewDate),overdue:false};
}
function grow(ta){ta.style.height="auto";ta.style.height=ta.scrollHeight+2+"px"}
const longDate=s=>s?parse(s).toLocaleDateString("en-GB",{weekday:"long",day:"numeric",month:"long",year:"numeric"}):"";
const inspSorted=()=>[...S.inspections].sort((a,b)=>(b.inspectionDate||"").localeCompare(a.inspectionDate||"")||(b.createdAt||0)-(a.createdAt||0));
function renderBody(text){
  const frag=document.createDocumentFragment();
  const lines=String(text||"").split("\n");let list=null,kind=null,para=[];
  const flushP=()=>{if(para.length){frag.append(el("p",{text:para.join(" ")}));para=[]}};
  const flushL=()=>{if(list){frag.append(list);list=null;kind=null}};
  for(const raw of lines){
    const l=raw.trim();let m;
    if(!l){flushP();flushL();continue}
    if((m=l.match(/^\[( |x|X)\]\s*(.*)$/))){
      flushP();if(kind!=="check"){flushL();list=el("ul",{class:"check"});kind="check"}
      list.append(el("li",{},el("span",{class:"box","aria-hidden":"true",text:m[1].trim()?"✓":""}),el("span",{text:m[2]})));continue;
    }
    if((m=l.match(/^[-•*]\s+(.*)$/))){flushP();if(kind!=="ul"){flushL();list=el("ul");kind="ul"}list.append(el("li",{text:m[1]}));continue}
    if((m=l.match(/^\d+[.)]\s+(.*)$/))){flushP();if(kind!=="ol"){flushL();list=el("ol");kind="ol"}list.append(el("li",{text:m[1]}));continue}
    flushL();para.push(l);
  }
  flushP();flushL();
  return frag;
}

/* ---------- contacts ---------- */
const CON_TYPES=["Local council / environmental health","Pest control","Fridge & freezer engineer","Coffee machine technician","Equipment repairs","Gas engineer","Electrician","Plumber","Water supplier","Electricity supplier","Waste collection","Landlord / building manager","Insurance","Doctor / NHS 111","Key holder / manager","Other"];
const CON_FIELDS=[["type","Type","select"],["name","Name or company","text","e.g. City council food safety team"],["person","Contact person","text",""],["phone","Phone","tel",""],["outOfHours","Out-of-hours / emergency number","tel",""],["email","Email","email",""],["account","Account or reference number","text","e.g. contract no. for pest control"],["notes","Notes","text","e.g. Visits monthly; call for any sighting"]];
let editCon=null,contactPrivacy={};
function conForm(){
  const box=$("#cForm");const f=el("div",{class:"fields"});
  const privacy=el("div",{id:"cPrivacy"});
  for(const[k,lbl,type,ph]of CON_FIELDS){
    let inp;
    if(type==="select"){inp=el("select",{id:"c_"+k});for(const t of CON_TYPES)inp.append(el("option",{value:t},t))}
    else inp=el("input",{type,id:"c_"+k,placeholder:ph||""});
    f.append(el("div",{class:"field"+(k==="notes"?" wide":"")},el("label",{class:"label",for:"c_"+k,text:lbl}),inp));
  }
  const msg=el("span",{class:"by"});
  const cancel=el("button",{class:"btn ghost",hidden:true,onclick:()=>editContact(null)},"Cancel edit");
  const del=el("button",{class:"btn ghost danger",hidden:true},"Remove contact");
  armDelete(del,"Remove contact",async()=>{if(await save(()=>D("contacts",editCon).delete())){editContact(null);toast("Contact removed")}});
  const saveBtn=el("button",{class:"btn",onclick:async()=>{
    const old=editCon?S.contacts.find(x=>x.id===editCon):null;
    if(!employeeAdmin()&&!privateRecordEditable(old))return;
    const v={};for(const[k]of CON_FIELDS)v[k]=$("#c_"+k).value.trim();
    if(!v.name){msg.textContent="Add a name or company first.";return}
    if(!v.phone&&!v.email&&!v.outOfHours){msg.textContent="Add a phone number or email so people can reach them.";return}
    v.by=S.me;v.at=Date.now();
    if(employeeAdmin()){const error=validateRecordPrivacy(contactPrivacy);if(error){msg.textContent=error;return}Object.assign(v,contactPrivacy)}
    const r=employeeAdmin()?await multiSave("contacts",pick.get(),v,{editId:editCon,old,match:false}):await save(()=>saveEdited("contacts",D("contacts",editCon),v,"update"));
    if(r){msg.textContent="";toast(employeeAdmin()?`Saved ${v.name}${r.where}.${r.warn}`:`Saved ${v.name}`);editContact(null)}
  }},"Save contact");
  const pick=sitePicker("c_sites");
  box.append(privacy,f,pick.el,el("div",{class:"row"},saveBtn,cancel,del,msg));box._cancel=cancel;box._del=del;box._msg=msg;box._pick=pick;
}
function editContact(c,typeOnly){
  if(S.role&&S.role!=="admin"&&(!c||!privateRecordEditable(c))){editCon=null;contactPrivacy={};BASE.contacts=null;setForm("contacts",false);return}
  editCon=c?c.id:null;beginEdit("contacts",editCon);$("#cFormTitle").textContent=c?"Edit "+c.name:"Add a contact";
  contactPrivacy={visibility:c?.visibility||"",ownerUserId:c?.ownerUserId||null};
  $("#cPrivacy").replaceChildren(...(employeeAdmin()?[recordPrivacyFields("c",contactPrivacy)]:[]));
  for(const[k]of CON_FIELDS)$("#c_"+k).value=c?(c[k]||(k==="type"?"Other":"")):(k==="type"?(typeOnly||CON_TYPES[0]):"");
  $("#cForm")._cancel.hidden=true;$("#cForm")._del.hidden=!c||!employeeAdmin()&&c.visibility!=="shared-business";$("#cForm")._pick.set(c&&c.sites);
  $("#cForm")._pick.el.hidden=!employeeAdmin();
  setForm("contacts",!!(c||typeOnly));
}
function copyBtn(text){
  return el("button",{class:"btn ghost sm",onclick:async e=>{
    try{await navigator.clipboard.writeText(text);toast("Copied "+text)}
    catch(_){const r=document.createRange();r.selectNodeContents(e.target.previousSibling);const s=getSelection();s.removeAllRanges();s.addRange(r);toast("Number selected")}
  }},"Copy");
}
function renderContacts(){
  if(!employeeAdmin()&&editCon&&!S.contacts.some(c=>c.id===editCon&&privateRecordEditable(c))){
    editContact(null);for(const[k]of CON_FIELDS)$("#c_"+k).value="";
    toast("This contact is no longer available to your account.");
  }
  const box=$("#cList");box.replaceChildren();
  const order=t=>{const i=CON_TYPES.indexOf(t);return i<0?99:i};
  const list=[...S.contacts].sort((a,b)=>order(a.type)-order(b.type)||(a.name||"").localeCompare(b.name||""));
  if(!list.length)box.append(el("div",{class:"empty glass",text:employeeAdmin()?"No contacts yet. Add a contact and choose who can see it.":"No shared business contacts or private contacts linked to your account."}));
  const row=c=>xrow("c"+c.id,{
    title:c.name,sub:[c.person,c.type,privacyLabel(c)].filter(Boolean).join(" · "),
    right:[callBtn(c.outOfHours||c.phone,"Call "+c.name)],
    details:[xfacts([["Phone",c.phone?telLink(c.phone):""],["Out of hours",c.outOfHours?telLink(c.outOfHours):""],["Email",c.email?el("a",{href:"mailto:"+c.email,text:c.email}):""],["Reference",c.account],["Notes",c.notes]]),
      !privateRecordEditable(c)?null:el("div",{class:"row"},el("button",{class:"btn ghost sm",type:"button",onclick:()=>editContact(c)},"Edit contact"))]});
  // Anyone with an out-of-hours number goes first: that's who you need in a hurry.
  const urgent=list.filter(c=>c.outOfHours);
  if(urgent.length)box.append(el("div",{class:"label bad",text:"Emergency and out of hours"}),el("div",{class:"list glass"},...urgent.map(row)));
  let cur=null,grp=null;
  for(const c of list.filter(c=>!c.outOfHours)){
    if(c.type!==cur){cur=c.type;grp=el("div",{class:"list glass"});box.append(el("div",{class:"label",text:c.type||"Other"}),grp)}
    grp.append(row(c));
  }
  const have=new Set(list.map(c=>c.type));
  const sug=$("#cSuggest");sug.replaceChildren();
  const missing=["Local council / environmental health","Pest control","Fridge & freezer engineer","Coffee machine technician","Gas engineer","Electrician","Plumber","Water supplier","Doctor / NHS 111","Key holder / manager"].filter(t=>!have.has(t));
  for(const t of missing)sug.append(el("button",{class:"btn ghost sm",type:"button",onclick:()=>editContact(null,t)},"+ "+t));
  $("#cSuggestPanel").hidden=mro()||!employeeAdmin()||!missing.length;
  $("#cFormPanel").hidden=mro()||!formOpen.contacts;
}

/* ---------- staff training ---------- */
// The training topics this site uses: Setup's trainingOff lists the ones it doesn't need.
// Dates already recorded for a switched-off topic are kept, just not shown or counted.
const siteTopics=()=>TOPICS.filter(([k])=>!S.settings.trainingOff.includes(k));
// Staff and managers fill in their own account-linked record; admins manage all records.
const isMine=ownsEmployeeRecord;
const myStaff=()=>S.staff.find(isMine)||null;
const canEditStaff=p=>!ro()&&(employeeAdmin()||isMine(p));
// The topics a signature covers: those with a date, with the date, so changing any date needs a new signature.
const signKey=topics=>Object.keys(topics||{}).filter(k=>topics[k]&&topics[k].date).sort().map(k=>k+"="+topics[k].date).join(",");
function staffForm(){
  const box=$("#tTopics");
  for(const[k,lbl]of TOPICS)box.append(el("div",{class:"field","data-topic":k},el("label",{class:"label",for:"tt_"+k,text:lbl}),el("input",{type:"date",id:"tt_"+k})));
  // Most training happens on one day: fill every topic shown with one date.
  $("#tAllApply").addEventListener("click",()=>{
    const d=$("#tAllDate").value;if(!d){$("#tMsg").textContent="Choose a date to apply first.";$("#tAllDate").focus();return}
    for(const[k]of siteTopics())$("#tt_"+k).value=d;
    $("#tMsg").textContent="";toast(`${short(d)} applied to all ${siteTopics().length} topics. Save to keep it.`);
  });
  const sb=$("#tSites");
  const all=el("input",{type:"checkbox",id:"ts_all"});
  sb.append(el("label",{for:"ts_all"},all,el("strong",{text:"All sites"})));
  for(const x of SITES)sb.append(el("label",{for:"ts_"+x.id},el("input",{type:"checkbox",id:"ts_"+x.id,"data-site":x.id}),x.name));
  const boxes=()=>[...sb.querySelectorAll("input[data-site]")];
  all.addEventListener("change",()=>boxes().forEach(b=>b.checked=all.checked));
  sb.addEventListener("change",e=>{if(e.target!==all)all.checked=boxes().every(b=>b.checked)});
  $("#tSave").addEventListener("click",async()=>{
    const old=S.editStaff?S.staff.find(x=>x.id===S.editStaff):null;
    const name=!employeeAdmin()?(old?.name||S.myName):$("#tName").value.trim();if(!name){$("#tMsg").textContent="Add the person's name first.";return}
    if(!employeeAdmin()&&!S.myUserId)return;
    const sites=boxes().filter(b=>b.checked).map(b=>b.dataset.site);
    if(!sites.length){$("#tMsg").textContent="Tick at least one site to save to.";return}
    if(old&&!canEditStaff(old))return;
    const ownerUserId=employeeAdmin()?$("#tOwnerUserId").value||null:S.myUserId;
    const topics={};
    for(const[k]of TOPICS){const d=$("#tt_"+k).value;if(d){const prev=old&&old.topics&&old.topics[k];topics[k]=prev&&prev.date===d?prev:{date:d,by:S.me}}}
    const personId=(old&&old.personId)||("p"+Date.now().toString(36)+Math.random().toString(36).slice(2,6));
    // Signing: the person confirms the dates on their own record. A signature stays only while those dates are unchanged.
    const own=!!ownerUserId&&ownerUserId===S.myUserId,sign=own&&$("#tSign").checked;
    if(!employeeAdmin()&&Object.keys(topics).length&&!sign){$("#tMsg").textContent="Tick the box to sign your training record.";$("#tSign").focus();return}
    const signed=sign?{by:S.me,name:S.myName,at:Date.now(),topics:signKey(topics)}:(old&&old.signed&&old.signed.topics===signKey(topics)?old.signed:null);
    const v={name,role:$("#tRole").value.trim(),start:$("#tStart").value,topics,notes:$("#tNotes").value.trim(),personId,sites,signed,ownerUserId,at:Date.now()};
    const editId=S.editStaff,here=S.site;
    $("#tSave").disabled=true;$("#tMsg").textContent="Saving…";
    const done=[];
    for(const site of sites){
      const ok=await save(async()=>{
        if(site===here&&editId)return saveEdited("staff",D("staff",editId,site),v);
        const snap=await C("staff",site).get();
        const m=snap.docs.find(d=>{const x=d.data()||{};return ownerUserId?x.ownerUserId===ownerUserId:!x.ownerUserId&&x.personId===personId});
        if(m)return D("staff",m.id,site).set(v);
        return ownerUserId?D("staff","employee-"+ownerUserId,site).set(v,{ifVersion:0}):C("staff",site).add(v);
      });
      if(ok)done.push(siteOf(site).name);
    }
    $("#tSave").disabled=ro();
    if(done.length){editStaff(null);$("#tMsg").textContent="";toast(`Saved ${name} to ${done.join(", ")}`+(done.length<sites.length?". Some sites couldn't be saved; try again.":""))}
    else $("#tMsg").textContent="Couldn't save the training record. Check your connection and try again. Your changes are still here.";
  });
  $("#tCancel").addEventListener("click",()=>editStaff(null));
  $("#tMineGo").addEventListener("click",()=>{editStaff(myStaff());setForm("staff",true)});
  armDelete($("#tDelete"),"Remove person",async()=>{if(employeeAdmin()&&await save(()=>D("staff",S.editStaff).delete())){editStaff(null);toast("Removed")}});
  $("#tOwnerUserId").addEventListener("change",()=>{
    if(!employeeAdmin())return;
    const selected=(S.team||[]).find(p=>p.userId===$("#tOwnerUserId").value);
    if(!S.editStaff&&!$("#tName").value&&selected)$("#tName").value=selected.name;
    const own=$("#tOwnerUserId").value===S.myUserId;$("#tSignBox").hidden=!own;if(!own)$("#tSign").checked=false;
  });
}
function editStaff(p){
  const staff=!employeeAdmin();
  S.editStaff=p?p.id:null;beginEdit("staff",S.editStaff);$("#tFormTitle").textContent=staff?"My training record":p?"Edit "+p.name:"Add a staff member";
  $("#tName").value=p?p.name:staff?S.myName:"";$("#tName").readOnly=staff;$("#tRole").value=p?(p.role||""):"";$("#tStart").value=p?(p.start||""):"";$("#tNotes").value=p?(p.notes||""):"";
  employeePicker($("#tOwnerUserId"),p?.ownerUserId||"");$("#tOwnerField").hidden=!employeeAdmin();
  for(const[k]of TOPICS)$("#tt_"+k).value=p&&p.topics&&p.topics[k]?p.topics[k].date:"";
  $("#tAllDate").value="";
  const on=p&&Array.isArray(p.sites)&&p.sites.length?p.sites:[S.site];
  document.querySelectorAll("#tSites input[data-site]").forEach(b=>b.checked=on.includes(b.dataset.site)||b.dataset.site===S.site&&!!p);
  $("#ts_all").checked=[...document.querySelectorAll("#tSites input[data-site]")].every(b=>b.checked);
  // Sign-off is for the person themself: shown on your own record (or a new one in your name).
  const own=staff||isMine(p);$("#tSignBox").hidden=!own;
  $("#tSign").checked=!!(own&&p&&p.signed&&p.signed.topics===signKey(p.topics));
  $("#tCancel").hidden=true;$("#tDelete").hidden=!p||staff;
  setForm("staff",!!p);
}
// Record that someone was trained on one topic today.
async function trainedToday(p,k){
  if(!canEditStaff(p))return;
  const topics={...(p.topics||{}),[k]:{date:today(),by:S.me}};
  // A new date isn't covered by the person's signature: they sign again from their record.
  if(await save(()=>D("staff",p.id).update({topics,signed:null})))toast(`${p.name}: ${TOPICS.find(t=>t[0]===k)[1]} recorded`);
}
// Untick a topic and it's no longer shown or counted at this site. Saved straight to the site's settings.
async function setTopicOff(k,on){
  if(!employeeAdmin())return;
  const off=S.settings.trainingOff.filter(x=>x!==k);if(!on)off.push(k);
  if(off.length>=TOPICS.length){toast("Keep at least one topic");renderStaff();return}
  const patch={trainingOff:off,updatedBy:S.me,updatedAt:Date.now()};
  const ok=await save(()=>S.settings.fresh?D("settings","main",S.site).set({...storable(S.settings),...patch}):D("settings","main",S.site).update(patch));
  if(ok)toast(`${TOPICS.find(t=>t[0]===k)[1]} ${on?"added back for":"removed from"} the ${curSite().name}`);else renderStaff();
}
// Staff training → "New accounts to add": everyone with an account who isn't on this site's list yet (matched by
// name), ticked by default. One tap adds them, here or at all four sites, with no training dates yet.
const impSkip=new Set();
function renderStaffImport(){
  const panel=$("#tImport");if(!panel)return;
  const have=new Set(S.staff.map(x=>x.ownerUserId).filter(Boolean));
  const unlinkedNames=new Set(S.staff.filter(x=>!x.ownerUserId).map(x=>normT(x.name)));
  const missing=S.team.filter(p=>p.userId&&p.active!==false&&!have.has(p.userId)&&!unlinkedNames.has(normT(p.name)));
  panel.hidden=ro()||!S.db||!missing.length||!employeeAdmin();
  if(panel.hidden)return;
  const box=$("#tImpList");box.replaceChildren();
  for(const p of missing){const id="ti_"+normT(p.name).replace(/[^a-z0-9]+/g,"_");
    const cb=el("input",{type:"checkbox",id});cb.checked=!impSkip.has(p.id);
    cb.addEventListener("change",()=>{cb.checked?impSkip.delete(p.id):impSkip.add(p.id);updImp()});
    box.append(el("label",{for:id},cb,el("span",{},p.name,el("span",{class:"s",text:" · "+(ROLE_NAME[p.role]||p.role)}))))}
  const updImp=()=>{const n=missing.filter(p=>!impSkip.has(p.id)).length;$("#tImpGo").textContent=n?`Add ${n} ${n===1?"person":"people"} to the staff list`:"Tick someone to add";$("#tImpGo").disabled=!n;
    $("#tImpPill").textContent=`${missing.length} new`;};
  updImp();
  $("#tImpGo").onclick=async()=>{
    const people=missing.filter(p=>!impSkip.has(p.id));if(!people.length)return;
    const sites=$("#tImpAll").checked?SITES.map(x=>x.id):[S.site];
    $("#tImpGo").disabled=true;$("#tImpMsg").textContent="Adding…";
    let added=0;const fails=[];
    for(const site of sites){
      let existing=[];
      try{existing=site===S.site?S.staff:(await C("staff",site).get()).docs.map(d=>d.data()||{})}catch(e){fails.push(siteOf(site).name);continue}
      const there=new Set(existing.map(x=>x.ownerUserId).filter(Boolean));
      for(const p of people){
        if(there.has(p.userId))continue;
        const rec={name:p.name,role:"",start:"",topics:{},notes:"",personId:"p"+Date.now().toString(36)+Math.random().toString(36).slice(2,6),ownerUserId:p.userId,sites,at:Date.now()};
        try{await D("staff","employee-"+p.userId,site).set(rec,{ifVersion:0});if(site===S.site)added++}catch(e){if(!fails.includes(siteOf(site).name))fails.push(siteOf(site).name)}
      }
    }
    $("#tImpMsg").textContent=fails.length?`Couldn't add everyone at the ${fails.join(", ")}. Try again.`:"";
    toast(`Added ${people.length} ${people.length===1?"person":"people"} to the staff list${sites.length>1?" at all four sites":""}`);
  };
}
function renderStaff(){
  if(!employeeAdmin()&&S.editStaff&&!S.staff.some(p=>p.id===S.editStaff&&isMine(p))){editStaff(null);toast("This training record is no longer available to your account.")}
  renderStaffImport();
  $("#tOwnerField").hidden=!employeeAdmin();
  for(const id of ["#tOwnerUserId","#c_ownerUserId","#ob_ownerUserId"]){const select=$(id);if(select)employeePicker(select)}
  const TOPICS=siteTopics();
  for(const n of document.querySelectorAll("#tTopics [data-topic]"))n.hidden=!TOPICS.some(([k])=>k===n.dataset.topic);
  const tb0=$("#tTopicToggles");tb0.replaceChildren();
  for(const[k,lbl]of ALL_TOPICS){
    const id="tto_"+k,cb=el("input",{type:"checkbox",id,disabled:!employeeAdmin()||ro()});cb.checked=TOPICS.some(t=>t[0]===k);
    cb.addEventListener("change",()=>setTopicOff(k,cb.checked));
    tb0.append(el("label",{for:id},cb,lbl));
  }
  $("#tTopicsPanel").hidden=!employeeAdmin()||ro();
  const list=S.staff.filter(p=>employeeAdmin()||isMine(p)).sort((a,b)=>(a.name||"").localeCompare(b.name||""));
  const todo=p=>TOPICS.filter(([k])=>!(p.topics&&p.topics[k]));
  const full=list.filter(p=>!todo(p).length).length,gaps=list.length-full;
  const stat=(n,l,c)=>el("div",{class:"stat glass"},el("b",{class:c||"",text:n}),el("span",{text:l}));
  $("#tStats").replaceChildren(stat(String(list.length),list.length===1?"person":"people"),stat(String(full),"fully trained","ok"),stat(String(gaps),"training to do",gaps?"warn":"ok"));
  $("#tStats").hidden=!list.length||!employeeAdmin();
  const box=$("#tList");box.replaceChildren();
  if(!list.length)box.append(el("div",{class:"empty",text:!employeeAdmin()?"No training record is linked to your account at this site. If you already have a record, ask an admin to link it before creating another.":"No training records yet. Add and link each employee's record."}));
  const mine=myStaff(),mp=$("#tMine");
  mp.hidden=employeeAdmin()||ro()||formOpen.staff||!!(mine&&mine.signed&&mine.signed.topics===signKey(mine.topics)&&!siteTopics().some(([k])=>!(mine.topics&&mine.topics[k])));
  if(!mp.hidden)$("#tMineText").textContent=mine?"Fill in any training dates still missing, choose the sites you work at, and sign your record.":"Add your training record: the dates you were trained, the sites you work at, and your signature.";
  for(const p of list){
    const left=todo(p),done=TOPICS.length-left.length;
    box.append(xrow("t"+p.id,{
      lead:ringEl(done,TOPICS.length),title:p.name,
      sub:[p.role,!p.ownerUserId?"Unlinked — admins only":"",left.length?`${left.length} to do`:"All training done",Object.keys(p.topics||{}).length?(p.signed&&p.signed.topics===signKey(p.topics)?"Signed":"Not signed"):""].filter(Boolean).join(" · "),
      right:[left.length?el("span",{class:"pill warn",text:`${done}/${TOPICS.length}`}):el("span",{class:"pill ok",text:"Trained"})],
      details:[el("ul",{class:"topics"},...TOPICS.map(([k,l])=>{const t=p.topics&&p.topics[k];
          return el("li",{class:t?"on":""},el("span",{class:"badge "+(t?"done":"")},t?svgi(ICON.check):""),el("span",{class:"t"},el("b",{text:l}),el("span",{class:"s",text:t?"Trained "+short(t.date):"Not yet"})),
            t||!canEditStaff(p)?null:el("button",{class:"btn ghost sm",type:"button",onclick:()=>trainedToday(p,k)},"Trained today"))})),
        xfacts([["Started",p.start?short(p.start):""],["Sites",Array.isArray(p.sites)&&p.sites.length?p.sites.map(x=>siteOf(x).name).join(", "):""],
          ["Signed",p.signed&&p.signed.topics===signKey(p.topics)?`${p.signed.name||nameOf(p.signed.by)}, ${short(dayOf(p.signed.at))}`:(Object.keys(p.topics||{}).length?"Not signed yet":"")],["Notes",p.notes]]),
        canEditStaff(p)?el("div",{class:"row"},el("button",{class:"btn ghost sm",type:"button",onclick:()=>editStaff(p)},isMine(p)&&!employeeAdmin()?"Fill in and sign":"Edit record")):null]}));
  }
  const mx=$("#tMatrix");mx.replaceChildren();
  if(list.length){
    const head=el("tr",{},el("th",{text:"Name"}),...TOPICS.map(([,l])=>el("th",{class:"al",text:l})));
    const tb=el("tbody");
    for(const p of list)tb.append(el("tr",{},el("td",{},el("b",{text:p.name}),el("div",{class:"by",text:p.role||""})),
      ...TOPICS.map(([k])=>{const t=p.topics&&p.topics[k];return el("td",{class:"dt"+(t?"":" no"),text:t?short(t.date):"–"})})));
    mx.append(el("div",{class:"scroll"},el("table",{class:"matrix"},el("thead",{},head),tb)));
  }
  mx.closest("section").hidden=!list.length||!employeeAdmin();
  $("#tFormPanel").hidden=ro()||!formOpen.staff;
}

/* ---------- review ---------- */
function reviewPeriod(){
  const last=S.reviews[0];
  const start=last?last.date:(S.settings.startDate||Object.keys(S.days).sort()[0]||today());
  return{start,due:addDays(start,28)};
}
function renderReview(){
  const{start,due}=reviewPeriod();const t=today();
  if(S.tab==="review")needHistory(start); // the counts below go back to the last review
  const p=$("#revDue");const left=Math.round((parse(due)-parse(t))/864e5);
  p.textContent=left<0?`Overdue since ${nice(due)}`:left===0?"Due today":`Next due ${nice(due)} (${left} days)`;
  p.className="pill "+(left<0?"bad":left<=3?"warn":"ok");
  let comp=0,days=0,temps=0;
  for(let dt=start;dt<=t;dt=addDays(dt,1)){const st=dayStatus(S.days[dt],null,dt);if(closure(S.days[dt])||isClosed(dt)&&!st.any)continue;days++;if(st.complete)comp++;if(st.issue)temps++}
  const xOver=S.extras.filter(x=>taskState(x).overdue).length,kOver=S.cleaning.filter(x=>taskState(x).overdue).length;
  const pFail=S.prove.filter(r=>r.date>=start&&r.pass===false).length;
  const untrained=S.staff.filter(p=>siteTopics().some(([k])=>!(p.topics&&p.topics[k]))).length;
  // What happened since the last review, each linked to where it's recorded.
  const nPlans=S.plans.filter(d=>reviewState(d).overdue).length,lastInsp=inspSorted()[0],nEho=lastInsp?(lastInsp.issues||[]).filter(i=>!i.done).length:0;
  const pl=(n,w)=>`${n} ${w}${n===1?"":"s"}`;
  const facts=[["history",`${comp} of ${days} days complete`,comp===days?"ok":"warn"],["history",pl(temps,"day")+" with temperature problems",temps?"bad":"ok"],
    ["prove",pl(pFail,"failed Prove it check"),pFail?"bad":"ok"],["cleaning",pl(kOver,"cleaning job")+" overdue",kOver?"bad":"ok"],["extras",pl(xOver,"extra check")+" overdue",xOver?"bad":"ok"],
    ["staff",pl(untrained,"person")+" with training to do",untrained?"warn":"ok"],["plans",pl(nPlans,"HACCP or risk document")+" due for review",nPlans?"bad":"ok"],
    ...(lastInsp?[["eho",pl(nEho,"EHO issue")+" still open",nEho?"bad":"ok"]]:[])].filter(([t])=>canTab(t));
  $("#revSummary").replaceChildren(el("div",{class:"s",text:`Since ${nice(start)}`}),...facts.map(([t,text,c])=>
    el("button",{class:"lrow",type:"button",onclick:()=>show(t)},el("span",{class:"sdot "+c}),el("span",{class:"t"},el("b",{text})),el("span",{class:"chev"},svgi(ICON.chevR)))));
  const qs=$("#revQs");qs.replaceChildren();
  for(const[k,q,flag]of REVIEW_QS){
    const cur=S.rev[k]||{};
    const seg=el("div",{class:"seg",role:"group","aria-label":q});
    for(const v of["Yes","No"])seg.append(el("button",{type:"button","aria-pressed":String(cur.a===v),disabled:ro(),onclick:()=>{S.rev[k]={...cur,a:v};renderReview()}},v));
    const det=el("input",{type:"text",id:"rq_"+k,placeholder:"Details (what changed, what you did)",value:cur.d||"",disabled:ro()});
    det.addEventListener("input",()=>{S.rev[k]={...(S.rev[k]||{}),d:det.value}});
    qs.append(el("div",{class:"qa"},el("div",{class:"row spread"},el("span",{text:q}),seg),(flag?cur.a===flag:cur.a==="Yes")||cur.d?det:null));
  }
  $("#revSave").disabled=ro();$("#revNotes").disabled=ro();

  const list=$("#revList");list.replaceChildren();
  if(!S.reviews.length)list.append(el("div",{class:"empty",text:"No reviews signed yet. Your first one is due "+nice(due)+"."}));
  for(const r of S.reviews){
    const yes=REVIEW_QS.filter(q=>revFlagged(q,r));
    list.append(el("div",{class:"qa"},
      el("div",{class:"row spread"},el("strong",{text:nice(r.date)}),el("span",{class:"by",text:"Signed by "+nameOf(r.by)})),
      el("div",{class:"note",text:yes.length?"To note: "+yes.map(([k,q])=>`${q} ${r.answers[k].a}`+(r.answers[k].d?` (${r.answers[k].d})`:"")+".").join(" "):"Nothing to note."}),
      r.notes?el("div",{class:"note",text:"Actions: "+r.notes}):null));
  }
  resolveNames(S.reviews.map(r=>r.by));
}

/* ---------- accident book ----------
   Injuries (and near misses) at this site, to staff, customers or anyone else. Private records: the Worker shows an
   entry only to admins and to whoever recorded it (ownerUserId, src/employeePrivacy.ts), saves them online only,
   and only admins remove one (kept at least 3 years). Fields follow the HSE accident book. */
const ACC_FIELDS=[["date","aDate"],["time","aTime"],["place","aPlace"],["person","aPerson"],["personType","aType"],["contact","aContact"],["what","aWhat"],["injury","aInjury"],["firstAid","aFirstAid"],["hospital","aHospital"],["timeOff","aTimeOff"],["witnesses","aWitnesses"],["action","aAction"],["riddor","aRiddor"],["riddorDate","aRiddorDate"],["riddorRef","aRiddorRef"]];
const ACC_DEFAULTS={personType:"Employee",hospital:"No",timeOff:"None",riddor:"Not reportable"};
let editAcc=null;
function accidentForm(){
  $("#aSave").addEventListener("click",saveAccident);
  $("#aRiddor").addEventListener("change",accRiddorFields);
  armDelete($("#aDelete"),"Remove entry",async()=>{if(await save(()=>D("accidents",editAcc).delete())){editAccident(null);toast("Entry removed")}});
}
function accRiddorFields(){const on=$("#aRiddor").value==="Reported to the HSE";$("#aRiddorDateF").hidden=!on;$("#aRiddorRefF").hidden=!on}
function editAccident(a){
  editAcc=a?a.id:null;beginEdit("accidents",editAcc);
  $("#aFormTitle").textContent=a?"Edit accident entry":"Record an accident";
  for(const[k,id]of ACC_FIELDS)$("#"+id).value=a?(a[k]||ACC_DEFAULTS[k]||""):(k==="date"?today():ACC_DEFAULTS[k]||"");
  if(!a)$("#aTime").value=new Date().toLocaleTimeString("en-GB",{hour:"2-digit",minute:"2-digit",timeZone:"Europe/London"});
  accRiddorFields();
  $("#aDelete").hidden=!a||S.role!=="admin";$("#aMsg").textContent="";
  setForm("accidents",!!a);
}
async function saveAccident(){
  const v=Object.fromEntries(ACC_FIELDS.map(([k,id])=>[k,$("#"+id).value.trim()]));
  if(!/^\d{4}-\d{2}-\d{2}$/.test(v.date)){$("#aMsg").textContent="Choose the date it happened.";return}
  if(v.date>today()){$("#aMsg").textContent="That date is in the future.";return}
  if(!v.person||!v.what){$("#aMsg").textContent="Say who was hurt and what happened.";return}
  if(v.riddor!=="Reported to the HSE"){v.riddorDate=null;v.riddorRef=""}else if(!v.riddorDate)v.riddorDate=null;
  v.at=Date.now();
  const ok=editAcc?await save(()=>saveEdited("accidents",D("accidents",editAcc),v,"update"))
    :await save(()=>C("accidents").add({...v,by:S.me,byName:S.myName,ownerUserId:S.myUserId}));
  if(ok){toast(editAcc?"Accident entry saved":"Accident recorded");editAccident(null)}
}
function renderAccidents(){
  const box=$("#aList");if(!box)return;box.replaceChildren();
  const R=ro(),admin=S.role==="admin";
  const items=[...S.accidents].sort((a,b)=>(b.date||"").localeCompare(a.date||"")||(b.time||"").localeCompare(a.time||"")||(b.at||0)-(a.at||0));
  if(!items.length)box.append(el("div",{class:"empty glass",text:(admin?"No accidents recorded at this site.":"You haven't recorded any accidents at this site.")+(R?"":" Tap Record an accident when something happens.")}));
  else{
    const list=el("div",{class:"list glass"});
    for(const a of items){
      const reported=a.riddor==="Reported to the HSE",unsure=a.riddor==="Not sure yet";
      list.append(xrow("acc"+a.id,{
        title:`${a.person||"Someone"}${a.personType?" ("+a.personType.toLowerCase()+")":""}`,
        sub:[nice(a.date)+(a.time?" "+a.time:""),a.place,a.injury].filter(Boolean).join(" · "),
        right:[reported?el("span",{class:"pill",text:"Reported to HSE"}):unsure?el("span",{class:"pill warn",text:"RIDDOR: check"}):null],
        details:[xfacts([["When",longDate(a.date)+(a.time?", "+a.time:"")],["Where",a.place],["Who",[a.person,a.personType].filter(Boolean).join(", ")],["Contact",a.contact],["What happened",a.what],["Injury",a.injury],["First aid",a.firstAid],["Hospital",a.hospital],["Time off work",a.personType==="Employee"?a.timeOff:""],["Witnesses",a.witnesses],["To stop it happening again",a.action],["RIDDOR",reported?`Reported${a.riddorDate?" "+short(a.riddorDate):""}${a.riddorRef?", reference "+a.riddorRef:""}`:a.riddor],["Recorded by",a.byName||nameOf(a.by)]]),
          R?null:el("div",{class:"row"},el("button",{class:"btn ghost sm",type:"button",onclick:()=>editAccident(a)},"Edit entry"))]}));
    }
    box.append(list);
  }
  $("#aFormPanel").hidden=R||!formOpen.accidents;
}
