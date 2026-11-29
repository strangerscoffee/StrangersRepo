import '../pdf.js';

// Allergen matrix and PDF table formatting, also used in inspection reports.

/* ---------- PDFs made on the device (public/pdf.js) ---------- */
let LOGO_D=null;
fetch("/logo.svg").then(r=>r.ok?r.text():"").then(t=>{const m=/ d="([^"]+)"/.exec(t||"");LOGO_D=m?m[1]:null}).catch(()=>{});
const longNow=()=>new Date().toLocaleString("en-GB",{day:"numeric",month:"long",year:"numeric",hour:"2-digit",minute:"2-digit",timeZone:UK});
const pdfDate=s=>s?parse(s).toLocaleDateString("en-GB",{day:"numeric",month:"short",year:"numeric"}):"";
// Running header: the Strangers logo, a title and up to three lines underneath. Returns where the page body starts.
function pdfHeader(title,lines){
  return(doc,m)=>{
    if(LOGO_D)doc.svg(LOGO_D,m,m,0.31);
    const x=m+(LOGO_D?78:0);
    const fitW=doc.W-m-x,P=window.DiaryPDF;
    doc.text(P.fit(title,fitW,17,true),x,m+17,{size:17,bold:true});
    (lines||[]).slice(0,3).forEach((l,i)=>doc.text(P.fit(l,fitW,8.5,false),x,m+31+i*11,{size:8.5,color:"#555555"}));
    const y=m+Math.max(42,31+(lines||[]).length*11);
    doc.line(m,y,doc.W-m,y,{color:"#2b2f36",lw:0.8});
    return y+12;
  };
}
// Cell styles in PDF tables, matching the pills on screen.
const PDF_CLS={bad:{color:"#b3261e",fill:"#fde2df"},warn:{color:"#7a4b00",fill:"#fff1d6"},ok:{color:"#17733a"},muted:{color:"#777777"}};
PDF_CLS.okfill={color:"#17733a",fill:"#dcf3e3"};PDF_CLS.warnfill={color:"#7a4b00",fill:"#ffe7b8"};PDF_CLS.badfill={color:"#b3261e",fill:"#fbd3cf"};
const pdfCell=c=>{if(c==null||typeof c!=="object")return c;const st=PDF_CLS[c.cls]||{};return{t:c.t,bold:c.b,tick:c.tick,color:st.color,fill:c.tick?"#fde2df":st.fill,...(c.tick?{color:"#b3261e"}:{})}};
function pdfTable(f,cols,rows,opts){f.table(cols.map(c=>({label:c.l,w:c.w,flex:c.flex,align:c.align,rotate:c.rotate,bold:c.bold})),rows.map(r=>r.map(pdfCell)),opts)}

/* ---------- allergen matrix PDF ---------- */
const allergenItems=()=>[...S.allergens].sort((a,b)=>(a.name||"").localeCompare(b.name||""));
// Drinks and Food: a site can keep its allergen items in two sections (on by default at the Cafe; Setup turns it on
// or off per site). An item's kind is "food" or "drink"; items without one are drinks.
const ALG_SECTIONS=[["drink","Drinks"],["food","Food"]];
const algKind=it=>it&&it.kind==="food"?"food":"drink";
// Shown once above the Food section (and in the PDF and inspection mode). The Cafe's own wording comes from its sheet.
const algFoodNote=()=>S.site==="cafe"
  ?"Allergy? Ask us first. Our cakes and pastries are unwrapped and are kept and served together, so allergens can pass between them: every product is marked with every allergen we handle (cereals containing gluten: wheat, oats; tree nuts: hazelnuts, walnuts, almonds, pecan nuts). Do not serve to anyone allergic to a marked allergen. Information comes from our suppliers' allergen specifications and is checked against product labels on delivery. Recipes can change, so always ask."
  :"Food kept and served together can pass allergens between it. If a customer has an allergy or intolerance, check here and ask a manager before serving.";
// Allergens found in every item of a list, and the ones in none of them.
function algSummary(items){
  const inAll=items.length?ALLERGENS.filter(a=>items.every(it=>(it.contains||[]).includes(a))):[];
  const inNone=ALLERGENS.filter(a=>!items.some(it=>(it.contains||[]).includes(a)));
  return{inAll,inNone};
}
// The Cafe's cakes & bakes from its allergen sheet (Cakesmiths and Anglia Culinary Suppliers), added in one tap.
const CAFE_BAKES_CONTAINS=["Cereals with gluten","Eggs","Milk","Tree nuts","Peanuts","Sesame","Soya","Sulphites"];
const CAFE_BAKES=[["Traditional Pastel de Nata","Cakesmiths · 7201"],["Candied Toffee Apple","Cakesmiths · 4171"],["Ultimate Carrot Traycake","Cakesmiths · 4065"],
  ["Salted Caramel Brownie","Cakesmiths · 2065"],["Apple & Blackcurrant Crumblejack","Cakesmiths · 9025"],["Morello Cherry Blondie","Cakesmiths · 2191"],
  ["S'mores Bar","Cakesmiths · 2293","Contains pork gelatine."],["Sticky Toffee with Biscoff® Spread","Cakesmiths · 4087"],["Pumpkin, Maple & Chai","Cakesmiths · 4140"],
  ["Blackcurrant Ripple","Cakesmiths · 4162"],["Plain Croissant","Anglia Culinary Suppliers"],["Almond Croissant","Anglia Culinary Suppliers"],
  ["Pain aux Raisins","Anglia Culinary Suppliers"],["Vegan Sausage Roll","Anglia Culinary Suppliers"],["Cheese Twist","Anglia Culinary Suppliers"]];
async function addCafeBakes(btn){
  if(ro())return;
  const have=new Set(S.allergens.filter(i=>algKind(i)==="food").map(i=>normT(i.name)));
  const todo=CAFE_BAKES.filter(([n])=>!have.has(normT(n)));
  if(!todo.length){toast("They're all on the list already");return}
  btn.disabled=true;btn.textContent="Adding…";let n=0;
  for(const[name,source,extra]of todo){
    const ok=await save(()=>C("allergens").add({name,source,contains:[...CAFE_BAKES_CONTAINS],notes:extra||"",kind:"food",by:S.me,at:Date.now()}));
    if(ok)n++;
  }
  toast(`Added ${n} cakes & bakes to Food`);
}
const ALG_COLS=()=>[{l:"Menu item",w:165,bold:true},...ALLERGENS.map(a=>({l:a,w:27,align:"center",rotate:true})),{l:"Notes: may contain, swaps",flex:1}];
const algRows=items=>items.map(it=>{const h=new Set(it.contains||[]);
  return[it.name,...ALLERGENS.map(a=>h.has(a)?{tick:true}:""),[it.notes,it.source?"Source: "+it.source:""].filter(Boolean).join("\n")]});
const ALG_KEY="A tick means the item contains that allergen, or an ingredient made from it. Cereals with gluten include wheat, rye, barley and oats; tree nuts include almonds, hazelnuts, walnuts, cashews, pecans, Brazil nuts, pistachios and macadamias; sulphites are listed above 10 mg/kg. Recipes and suppliers change: check this matrix is current, and if a customer has an allergy and you're not sure, ask a manager before serving.";
function allergenPdf(){
  const items=allergenItems();
  if(!items.length){toast("Add menu items first: the matrix is made from them.");return}
  const P=window.DiaryPDF,site=curSite(),addr=siteAddr(S.site,S.settings);
  const last=Math.max(...items.map(i=>i.at||0));
  const doc=P.create({landscape:true,title:`Allergen matrix - Strangers Coffee ${site.name}`,author:S.myName});
  const f=new P.Flow(doc,{footer:`Strangers Coffee ${site.name} · allergen matrix · made ${longNow()}`,
    header:pdfHeader("Allergen matrix",[`Strangers Coffee ${site.name} · ${addr}`,`The 14 allergens UK law requires you to declare · ${items.length} menu item${items.length===1?"":"s"}${last?" · last changed "+new Date(last).toLocaleDateString("en-GB",{timeZone:UK,day:"numeric",month:"long",year:"numeric"}):""}`])});
  const secs=algSectionsOn()?ALG_SECTIONS.map(([k,t])=>[k,t,items.filter(it=>algKind(it)===k)]).filter(x=>x[2].length):[[null,"",items]];
  secs.forEach(([k,title,list],i)=>{
    if(i)f.startPage(false);
    if(title)f.heading(`${title} allergens`,{size:14});
    if(k==="food")f.para(algFoodNote(),{size:8.5,color:"#444444"}).gap(4);
    if(title){const sm=algSummary(list);
      f.facts([[k==="food"?"In every item":"In every drink",sm.inAll.join(", ")||"None"],["Not used",sm.inNone.join(", ")||"None"]],{size:8.5,labelW:100}).gap(4)}
    pdfTable(f,ALG_COLS(),algRows(list),{rotateHead:true,headH:96,size:8.5});
  });
  f.gap(10).para(ALG_KEY,{size:8.5,color:"#444444"});
  P.save(f.finish(),`Allergen matrix - Strangers ${site.name} - ${today()}.pdf`);
}

export { longNow, pdfDate, pdfHeader, pdfTable, allergenItems, ALG_SECTIONS, algKind, algFoodNote, algSummary,
  CAFE_BAKES, addCafeBakes, ALG_COLS, algRows, ALG_KEY, allergenPdf };
