// Shared by the risk editor and printed inspection records.
const PL_COLS={
  haccp:[["step","Process step","w-s"],["hazard","Hazard","w-m"],["hazardType","Type","sel"],["control","Control measure","w-l"],["ccp","CCP","chk"],["criticalLimit","Critical limit","w-m"],["monitoring","Monitoring","w-m"],["correctiveAction","Corrective action","w-l"],["verification","Verification","w-m"],["records","Records","w-s"]],
  risk:[["hazard","Hazard","w-m"],["whoHarmed","Who might be harmed","w-s"],["existingControls","Existing controls","w-l"],["likelihood","Likelihood","num"],["severity","Severity","num"],["_rate","Risk","rate"],["furtherAction","Further action needed","w-l"],["actionBy","By whom","w-s"],["dueDate","Due","date"],["done","Done","chk"]]};
const PL_META={
  haccp:[["scope","Scope (products and processes covered)","text"],["preparedBy","Prepared by","text"],["date","Date written","date"],["reviewDate","Next review","date"]],
  risk:[["area","Area or activity","text"],["assessor","Assessor","text"],["date","Date assessed","date"],["reviewDate","Next review","date"]]};
const PL_NAME={haccp:"HACCP plan",risk:"Risk assessment"};
const rowsKey=k=>k==="haccp"?"steps":"rows";
// The risk scoring used on risk assessments: each scale 1–5, Risk = likelihood × severity, then three colour bands.
const RISK_L=[["Rare","Hard to imagine it happening"],["Unlikely","Could happen, but not expected"],["Possible","Could happen now and then"],["Likely","Will probably happen at some point"],["Almost certain","Expected to happen, often"]];
const RISK_S=[["Negligible","No injury or illness"],["Minor","First aid, or a mild short illness"],["Moderate","Needs medical treatment or time off work"],["Major","Serious injury or illness, hospital"],["Severe","Fatal or life-changing"]];
const RISK_BANDS=[["ok","Low","1–4","Acceptable: keep the existing controls in place"],["warn","Medium","5–12","Reduce the risk where you reasonably can, and review it"],["bad","High","15–25","Act now: don't carry on until the risk is reduced"]];
const riskBand=v=>!v?null:RISK_BANDS[v<=4?0:v<=12?1:2];
function riskKeyEl(){
  const scale=(title,list)=>el("div",{class:"rk-scale"},el("h3",{text:title}),el("ol",{},...list.map(([n,d],i)=>el("li",{},el("span",{class:"rk-n",text:String(i+1)}),el("span",{},el("b",{text:n}),el("span",{class:"s",text:" · "+d}))))));
  const grid=el("table",{class:"rk-grid","aria-label":"Risk scores: likelihood down, severity across"},
    el("thead",{},el("tr",{},el("th",{class:"rk-corner",text:"L × S"}),...[1,2,3,4,5].map(s=>el("th",{scope:"col",title:RISK_S[s-1][0],text:String(s)})))),
    el("tbody",{},...[5,4,3,2,1].map(l=>el("tr",{},el("th",{scope:"row",title:RISK_L[l-1][0],text:String(l)}),...[1,2,3,4,5].map(s=>{const v=l*s;return el("td",{class:"rate "+riskBand(v)[0],title:`${RISK_L[l-1][0]} × ${RISK_S[s-1][0]} = ${v} ${riskBand(v)[1]}`,text:String(v)})})))));
  return el("div",{class:"riskkey"},
    el("p",{class:"rk-formula"},el("b",{text:"Risk = likelihood × severity"}),el("span",{class:"s",text:" · score each from 1 to 5, then multiply"})),
    el("div",{class:"rk-scales"},scale("Likelihood",RISK_L),scale("Severity",RISK_S)),
    el("div",{class:"rk-bottom"},
      el("div",{class:"rk-bands"},...RISK_BANDS.map(([c,l,r,a])=>el("div",{class:"rk-band"},el("span",{class:"rate "+c,text:`${r} ${l}`}),el("span",{class:"s",text:a})))),
      el("div",{class:"rk-gridwrap"},el("div",{class:"s rk-axis",text:"Likelihood ↓  Severity →"}),grid)));
}
function riskOf(r){const v=(Number(r.likelihood)||0)*(Number(r.severity)||0);return{v,cls:!v?"":v<=4?"ok":v<=12?"warn":"bad",text:!v?"–":`${v} ${v<=4?"Low":v<=12?"Medium":"High"}`}}

export { PL_COLS, PL_META, PL_NAME, rowsKey, RISK_L, RISK_S, RISK_BANDS, riskBand, riskKeyEl, riskOf };
