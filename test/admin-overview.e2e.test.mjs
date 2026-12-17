import { openInvoiceDocument, openPaymentHub, selectInvoiceView } from './admin-workspace-helpers.mjs';
import{test,before,after}from'node:test';import assert from'node:assert/strict';import{createRequire}from'node:module';import{mkdir}from'node:fs/promises';
import{startServer,SETUP_CODE}from'./harness.mjs';import{quoted,seedOverview}from'./admin-overview-fixture.mjs';
const{chromium}=createRequire(import.meta.url)('playwright');let srv,browser,admin;
before(async()=>{srv=await startServer();const r=await fetch(srv.base+'/api/auth/setup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Overview Admin',username:'overview.admin',password:'admin-pass-123',code:SETUP_CODE})});assert.equal(r.status,200);admin=r.headers.getSetCookie().find(s=>/^sfbb_session=[\w-]/.test(s)).split(';')[0];await seedOverview(srv,admin,{history:210});browser=await chromium.launch(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{});});
after(async()=>{await browser?.close();await srv?.stop();});
async function open(width,scheme){const ctx=await browser.newContext({viewport:{width,height:1000},colorScheme:scheme});const[name,value]=admin.split('=');await ctx.addCookies([{name,value,url:srv.base}]);const page=await ctx.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(srv.base+'/admin#overview');await page.locator('#main[aria-busy="false"] .admin-overview').waitFor();return{ctx,page,errors};}
for(const width of[320,393,820,1440])for(const scheme of['light','dark'])test(`daily overview: ${width}px ${scheme}, priorities, site detail and background checks`,async()=>{
 const{ctx,page,errors}=await open(width,scheme);try{
  assert.equal(await page.locator('.ov-work [data-id="prepare"] .ov-count').innerText(),'2');assert.equal(await page.locator('.ov-today [data-id="due-prepare"] .ov-count').innerText(),'1');assert.match(await page.locator('.ov-work').innerText(),/3 kg/);const clock=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/London',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date());if(clock<'23:59')assert.match(await page.locator('.ov-alerts').innerText(),/Cover needed at Cafe/);assert.equal(await page.locator('#overview-system').getAttribute('open'),null);assert.equal(await page.locator('.ov-sites .ov-site-row').count(),3);assert(!await page.locator('.ov-sites').innerText().then(t=>t.includes('Factory')));assert.match(await page.locator('#ov-count-invoices').innerText(),/£1,240.00/);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  const row=page.locator('.ov-sites [data-act="overview-site"][data-id="cafe"]');await row.click();await page.locator('#scrim:not([hidden])').waitFor();assert.match(await page.locator('#sheet').innerText(),/Cafe diary/);assert.match(await page.locator('#sheet').innerText(),/23:59/);await page.keyboard.press('Escape');assert.equal(await page.locator('#scrim').isHidden(),true);assert.equal(await row.evaluate(el=>el===document.activeElement),true);
  await page.locator('#overview-system > summary').click();assert.equal(await page.locator('#rem').isVisible(),true);await page.locator('#overview-system > summary').click();assert.equal(await page.locator('#rem').isVisible(),false);assert.deepEqual(errors,[]);
  if(process.env.SHOTS){await mkdir(process.env.SHOTS,{recursive:true});await page.evaluate(()=>scrollTo(0,0));await page.waitForTimeout(300);await page.screenshot({path:`${process.env.SHOTS}/admin-overview-built-${width}-${scheme}.png`,fullPage:true});}
 }finally{await ctx.close();}
});
test('overview order queues open full real-customer results, support clearing, and Ready is independent',async()=>{
 const{ctx,page,errors}=await open(1180,'light');try{
  await page.locator('[data-act="overview-wholesale"][data-id="prepare"]').click();await page.locator('.w-active-filters').waitFor();assert.match(await page.locator('.w-active-filters').innerText(),/Customer orders: to prepare/);assert.equal(await page.locator('.w-order').count(),2);
  assert.equal(await page.locator('.fulfil-stages [data-id="prepare"]').getAttribute('aria-pressed'),'true');
  assert.equal(await page.locator('#wOrderStatus').inputValue(),'');
  await page.locator('.w-active-filters [data-act="wh-clear"]').click();await page.locator('.w-active-filters').waitFor({state:'detached'});assert.equal(await page.locator('.w-order').count(),200,'full list retains paging');
  await page.locator('[data-go="overview"]:visible').first().click();await page.locator('.admin-overview').waitFor();await page.locator('[data-act="overview-wholesale"][data-id="ready"]').click();await page.locator('.w-active-filters').waitFor();assert.match(await page.locator('.w-active-filters').innerText(),/ready to dispatch/);assert.equal(await page.locator('.w-order').count(),1);
  await page.locator('[data-go="overview"]:visible').first().click();await page.locator('.admin-overview').waitFor();await page.locator('.admin-overview [data-act="wh-pending"]').click();await page.locator('#wq').waitFor();assert.equal(await page.locator('.w-customer').count(),1);assert.match(await page.locator('.w-active-filters').innerText(),/Filtered results/);assert.deepEqual(errors,[]);
 }finally{await ctx.close();}
});

test("Overview links its approval total to the review list and its overdue total to individual invoices", async () => {
 const {ctx, page, errors} = await open(390, "dark");
 try {
  const approvals = page.getByRole("button", {name:"3 Pending approvals"});
  const scrollBefore = await page.evaluate(() => window.scrollY);
  await approvals.press("Enter");
  assert.equal(await page.evaluate(() => document.activeElement.id), "ov-review-title");
  assert.equal(new URL(page.url()).hash, "#overview");
  assert.ok(await page.evaluate(() => window.scrollY) > scrollBefore);
  assert.match(await page.locator(".ov-reviews header").innerText(), /3 requests/);
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute("href")), "#schedule/leave-admin");
  assert.match(await page.getByRole("link", {name:/Next week’s rota/}).getAttribute("href"), /^#schedule\/week\/\d{4}-\d{2}-\d{2}$/);
  assert.ok(await page.locator(".admin-overview a").evaluateAll(links => links.every(a => a.origin === location.origin)));
  const overdue = page.locator('.admin-overview [data-id="invoices"]');
  assert.equal(await overdue.count(), 1);
  await overdue.press("Enter");
  await page.waitForURL(url => url.hash === "#payment-hub/invoices?queue=overdue");
  await page.locator('#main[aria-busy=false] [data-act="wh-invoice-queue"][data-id="overdue"][aria-pressed=true]').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), "main");
  await openInvoiceDocument(page, page.locator('.wi-invoice-row', {hasText:"OV-1"}));
  await page.locator("#sheetTitle").filter({hasText:"OV-1"}).waitFor();
  assert.deepEqual(errors, []);
 } finally { await ctx.close(); }
});

test("Overview keeps urgent alerts and payment exceptions alongside empty or mixed approval queues", async () => {
 const {ctx, page, errors} = await open(1440, "light");
 try {
  let mixed = false;
  await page.route("**/api/admin/overview", async route => {
   const response = await route.fetch();
   const data = await response.json();
   Object.assign(data.daily, {leave:{annual:0, other:mixed ? 2 : 0}, shiftRequests:mixed ? 3 : 0, pendingAccounts:0});
   data.daily.invoices = {overdueCount:mixed ? 1 : 0, overduePence:mixed ? 124000 : 0, reviewCount:mixed ? 1 : 0};
   data.daily.alerts = [{title:"Nightly backup is overdue", tone:"bad", icon:"db", action:{act:"go", id:"data"}}];
   await route.fulfill({response, json:data});
  });
  for (mixed of [false, true]) {
   await page.reload();
   const total = mixed ? 5 : 0;
   await page.getByRole("button", {name:total + " Pending approvals"}).waitFor();
   assert.match(await page.locator(".ov-reviews header").innerText(), new RegExp(total + " requests"));
   assert.match(await page.locator(".ov-alerts").innerText(), /Nightly backup is overdue[\s\S]*Urgent/);
   assert.equal(await page.locator('.admin-overview [data-id="invoices"]').count(), 1);
   const review = page.locator('.admin-overview [data-id="invoice-review"]');
   assert.equal(await review.count(), mixed ? 1 : 0);
   if (mixed) {
    await review.click();
    await page.waitForURL(url => url.hash === "#payment-hub/invoices?queue=review");
    await page.locator('[data-act="wh-invoice-queue"][data-id="review"][aria-pressed=true]').waitFor();
   }
  }
  assert.deepEqual(errors, []);
 } finally { await ctx.close(); }
});

test("Admin mobile section links restore the active order search when going back", async () => {
 const {ctx,page,errors}=await open(320,"dark");
 try {
  const dockOverruns = () => page.locator("#tabBar button").evaluateAll(buttons => buttons.flatMap(button => {
    const bounds = button.getBoundingClientRect();
    const label = button.querySelector(".tab-label");
    const range = document.createRange();
    range.selectNodeContents(label);
    const content = [...range.getClientRects(), ...Array.from(button.querySelectorAll(".badge"), badge => badge.getBoundingClientRect())];
    const outside = content.filter(rect => rect.left < bounds.left - 1 || rect.right > bounds.right + 1 || rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1);
    if (!outside.length && button.scrollWidth <= button.clientWidth + 1) return [];
    return [{
      label: label.textContent, width: bounds.width, scrollWidth: button.scrollWidth,
      font: getComputedStyle(label).font,
      outside: outside.map(({ left, right, top, bottom }) => ({ left, right, top, bottom })),
    }];
  }));
  assert.deepEqual(await dockOverruns(), [], "each dock label stays within its button");
  const widerFont = await page.addStyleTag({ content: "#tabBar .tab-label { font: 700 12px/1.2 monospace; letter-spacing: .04em }" });
  assert.deepEqual(await dockOverruns(), [], "wider fallback text stays inside each dock button and can wrap");
  await widerFont.evaluate(style => style.remove());
  await page.locator('.ov-work [data-id="prepare"]').click();
  await page.locator("#wSection").waitFor();
  assert.equal(await page.locator("#wSection .w-section-value").innerText(), "Orders & dispatch");
  assert.equal(new URL(page.url()).hash, "#wholesale/orders");
  await page.getByRole("searchbox", {name:"Search wholesale orders"}).fill("Overview test");
  await page.locator(".w-active-filters", {hasText:"Overview test"}).waitFor();
  await page.locator("#wSection").press("Enter");
  const sections = page.getByRole("dialog", { name: "Wholesale sections" });
  await sections.waitFor();
  assert.deepEqual(await sections.locator("h3").allTextContents(), ["Order management", "Catalogue and reporting"]);
  assert.equal(await sections.getByRole("button", { name: "Orders & dispatch", exact: true }).getAttribute("aria-current"), "page");
  assert.equal(await page.locator(".app").evaluate(element => element.inert), true);
  await page.keyboard.press("Escape");
  assert.equal(await sections.isHidden(), true);
  assert.equal(await page.locator("#wSection").evaluate(element => element === document.activeElement), true);
  await page.locator("#wSection").press("Enter");
  await sections.waitFor();
  await page.setViewportSize({ width: 1180, height: 1000 });
  await sections.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement.matches('#sideNav [data-id="orders"]'));
  await page.setViewportSize({ width: 320, height: 1000 });
  await page.waitForFunction(() => document.activeElement.id === "wSection");
  await openPaymentHub(page);
  assert.equal(await page.evaluate(() => document.activeElement.id), "main");
  await selectInvoiceView(page, "invoices");
  await page.waitForURL(url => url.hash === "#payment-hub/invoices");
  await page.getByRole("group", {name:"Invoice queues"}).getByRole("button", {name:"Overdue", exact:true}).click();
  await page.locator('[data-act="wh-invoice-queue"][data-id="overdue"][aria-pressed="true"]').waitFor();
  await page.getByRole("searchbox",{name:"Search Payment Hub"}).fill("OV-1");
  await page.locator('.wi-invoice-row', {hasText:"OV-1"}).waitFor();
  await page.goBack();
  await page.waitForURL(url => url.hash === "#payment-hub");
  await page.goBack();
  await page.waitForURL(url => url.hash === "#more");
  await page.goBack();
  await page.locator(".w-active-filters",{hasText:"Overview test"}).waitFor();
  assert.equal(await page.locator("#wSection .w-section-value").innerText(), "Orders & dispatch");
  assert.equal(await page.locator('#wq').inputValue(), "Overview test");
  assert.equal(await page.locator('.w-order').count(), 2);
  await page.locator('#tabBar [data-go="overview"]').click();
  await page.locator(".admin-overview").waitFor();
  await page.locator('#tabBar [data-go="wholesale"]').click();
  await page.locator(".w-active-filters", {hasText:"Overview test"}).waitFor();
  assert.equal(await page.locator('#wq').inputValue(), "Overview test");
  assert.deepEqual(errors,[]);
 } finally { await ctx.close(); }
});

test("Admin desktop shows a live order alongside the queue and can open its existing editor", async () => {
 const {ctx,page,errors}=await open(1440,"light");
 try {
  await page.locator('.ov-work [data-id="prepare"]').click();
  await page.locator('[data-act="wh-order"]').first().waitFor();
  assert.equal(await page.locator('#wOrderStatus').inputValue(),'');
  const second=page.locator('[data-act="wh-order"]').nth(1);
  const id=await second.getAttribute("data-id");
  await second.click();
  const pane=page.getByRole("region",{name:"Order preview"});
  assert.match(await pane.innerText(),new RegExp(id));
  assert.equal(await page.locator('.w-order').count(),2);
  await pane.getByRole("button",{name:"Open order"}).click();
  await page.getByRole("heading",{name:"Order details",exact:true}).waitFor();
  assert.match(await page.locator('#sheet').innerText(),new RegExp(id));
  assert.deepEqual(errors,[]);
 } finally { await ctx.close(); }
});

test("Admin profile and sheets contain long names, email addresses and keyboard focus on a small phone", async () => {
 const name="A".repeat(60);
 const email="m".repeat(64)+"@"+"x".repeat(63)+".example.invalid";
 const response=await fetch(srv.base+"/api/admin/users",{
  method:"POST",headers:{cookie:admin,"content-type":"application/json"},
  body:JSON.stringify({name,email,username:"long.profile",role:"manager",password:"temporary-password"}),
 });
 assert.ok(response.ok);
 const {user}=await response.json();
 const {ctx,page,errors}=await open(320,"dark");
 try {
  await page.locator("#adminMenu").click();
  await page.locator('#main [data-go="people"]').click();
  const person=page.locator(`[data-person="${user.id}"]`);
  await person.press("Enter");
  await page.locator(".person-workspace").waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  const edit=page.locator('.person-workspace [data-act="edit"]');
  await edit.click();
  const sheet=page.locator("#sheet");
  await sheet.waitFor();
  assert.equal(await sheet.evaluate(element=>element.scrollWidth<=element.clientWidth),true);
  assert.equal(await page.locator(".app").evaluate(element=>element.inert),true);
  assert.equal(await page.evaluate(()=>document.activeElement.id),"sheetTitle");
  await page.keyboard.press("Shift+Tab");
  assert.equal(await page.evaluate(()=>document.activeElement.type),"submit");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(()=>document.activeElement.id),"fName");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#scrim").isHidden(),true);
  assert.equal(await page.locator(".app").evaluate(element=>element.inert),false);
  assert.equal(await edit.evaluate(element=>element===document.activeElement),true);
  assert.deepEqual(errors,[]);
 } finally { await ctx.close(); }
});

test("People beside an open profile: names keep their width, badges sit under them", async () => {
 for (const name of ["Alex Sargeant", "Bea Long-Surname-Holloway"]) {
  const r=await fetch(srv.base+"/api/admin/users",{method:"POST",headers:{cookie:admin,"content-type":"application/json"},body:JSON.stringify({name,username:name.toLowerCase().replace(/[^a-z]/g,""),role:"staff",password:"temporary-password"})});
  assert.ok(r.ok);
 }
 for (const [width,scheme] of [[1180,"dark"],[1440,"light"]]) {
  const {ctx,page,errors}=await open(width,scheme);
  try {
   await page.goto(srv.base+"/admin#people");
   await page.locator('[data-person]',{hasText:"Alex Sargeant"}).click();
   await page.locator(".person-workspace").waitFor();
   const names=await page.locator(".people-directory>.item .tx b").evaluateAll(ns=>ns.map(n=>({t:n.textContent,w:n.getBoundingClientRect().width,h:n.getBoundingClientRect().height})));
   // Every name gets most of the column (before the fix the badges left it a letter or two wide).
   for (const n of names) assert.ok(n.w >= 150, `${n.t} is squeezed to ${n.w}px wide`);
   for (const n of names.filter((x)=>x.t.length<40)) assert.ok(n.h < 60, `${n.t} wraps onto too many lines (${n.h}px high)`);
   const row=page.locator('.people-directory>.item',{hasText:"Alex Sargeant"});
   assert.match(await row.innerText(),/Not signed in yet/);
   if (process.env.SHOT_DIR) await page.screenshot({path:`${process.env.SHOT_DIR}/people-split-${width}-${scheme}.png`});
   assert.deepEqual(errors,[]);
  } finally { await ctx.close(); }
 }
});

test("Today opens the site named in a setup notice and links to that kitchen's Setup", async () => {
 const {ctx,page,errors}=await open(393,"light");
 try {
  await page.locator("#overview-system > summary").click();
  const notice=page.locator(".ov-background-notices .item").filter({hasText:"Factory"});
  await notice.getByRole("link",{name:"Set up",exact:true}).click();
  const panel=page.locator('[data-preserve-open="site-factory"][open]');
  await panel.locator("summary:focus").waitFor();
  assert.equal(new URL(page.url()).hash,"#settings/sites?site=factory");
  const setup=new URL(await panel.getByRole("link",{name:"Open Setup"}).getAttribute("href"));
  assert.equal(setup.search+setup.hash,"?site=factory#setup");
  assert.deepEqual(errors,[]);
 } finally { await ctx.close(); }
});

test("People opens a focused profile at intermediate desktop widths", async () => {
 const {ctx,page,errors}=await open(1100,"light");
 try {
  await page.route("**/api/admin/people",async route=>{
   const response=await route.fetch();
   const data=await response.json();
   for(const person of data.people){
    person.training.sites=["Cafe","ASG"];
    person.rota.primarySite="roastery";
   }
   await route.fulfill({response,json:data});
  });
  await page.locator('#sideNav [data-go="people"]').click();
  const row=page.locator(".people-directory [data-person]").first();
  const id=await row.getAttribute("data-person");
  await row.press("Enter");
  await page.waitForFunction(() => document.activeElement.matches('[data-act="person-back"]'));
  const training=page.getByRole("region",{name:"Kitchen Diary"}).getByRole("link");
  assert.deepEqual(await training.evaluateAll(links=>links.map(a=>a.search+a.hash)),["?site=cafe#staff","?site=asg#staff"]);
  assert.equal(await page.locator(".people-directory").isHidden(),true);
  assert.equal(await page.getByRole("searchbox",{name:"Search people"}).isHidden(),true);
  await page.getByRole("button",{name:"Back to people"}).click();
  await page.waitForFunction(id=>document.activeElement.dataset.person===id,id);
  assert.equal(await page.getByRole("searchbox",{name:"Search people"}).isVisible(),true);
  assert.deepEqual(errors,[]);
 } finally { await ctx.close(); }
});

test("Compact Admin filters remain visible and an open site leaves its neighbour compact", async () => {
 const {ctx,page,errors}=await open(320,"dark");
 try {
  await page.locator("#adminMenu").click();
  await page.locator('#main [data-go="activity"]').click();
  await page.getByRole("button",{name:"Errors",exact:true}).click();
  await page.locator('[data-feed="errors"][aria-pressed="true"]').waitFor();
  const hiddenFilters=await page.getByRole("group",{name:"Activity type"}).locator("button").evaluateAll(buttons=>
   buttons.filter(button=>{const rect=button.getBoundingClientRect();return rect.left<0||rect.right>document.documentElement.clientWidth;}).map(button=>button.textContent));
  assert.deepEqual(hiddenFilters,[]);
  await page.setViewportSize({width:820,height:1000});
  await page.goto(srv.base+"/admin#sites");
  const openSite=page.locator(".site").first(), otherSite=page.locator(".site").nth(1);
  await openSite.locator("summary").click();
  assert.equal(await openSite.getAttribute("open"),"");
  assert.equal(await otherSite.getAttribute("open"),null);
  assert.ok((await openSite.boundingBox()).height>(await otherSite.boundingBox()).height*2);
  assert.deepEqual(errors,[]);
 } finally { await ctx.close(); }
});

test("Team filters retain a visible selection and keyboard focus across wrapped rows", async () => {
 const routes = [["people", "Never signed in"], ["activity", "Errors"], ["sickness", "Needs follow-up"]];
 for (const [width, scheme] of [[320, "dark"], [440, "light"], [800, "dark"], [1440, "light"]]) {
  const {ctx, page, errors} = await open(width, scheme);
  try {
   for (const [route, label] of routes) {
    await page.goto(srv.base + "/admin#" + route);
    const underline = route === "activity";
    const selector = underline ? ".activity-type-rail" : ".admin-filters";
    const track = page.locator(selector);
    const choice = track.getByRole("button", {name: label, exact: true});
    await choice.press("Space");
    await page.waitForFunction(({ label, selector }) => {
     const button = document.activeElement;
     return button?.matches(`${selector} button[aria-pressed="true"]`) && button.textContent === label;
    }, { label, selector });
    if (!underline) await page.locator(`${selector}[data-sc-slider-ready]`).waitFor();
    const issues = await track.evaluate((group, underline) => {
     const bounds = group.getBoundingClientRect();
     const groups = new Map();
     const problems = [];
     const trackStyle = getComputedStyle(group);
     const inset = parseFloat(trackStyle.paddingInlineStart) + parseFloat(trackStyle.borderInlineStartWidth);
     const first = group.firstElementChild.getBoundingClientRect();
     if (trackStyle.gap !== "8px") problems.push("action gap");
     for (const button of group.children) {
      const rect = button.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(button);
      const clipped = [...range.getClientRects()].some(text =>
       text.left < rect.left || text.right > rect.right || text.top < rect.top || text.bottom > rect.bottom);
      if (clipped || rect.width < 43.99 || rect.height < 43.99 || rect.left < bounds.left + inset - .01 ||
          rect.right > bounds.right - inset + .01 || rect.top < bounds.top + inset - .01 || rect.bottom > bounds.bottom - inset + .01) {
       problems.push({label:button.textContent, clipped, size:[rect.width, rect.height],
        insets:[rect.left - bounds.left, rect.top - bounds.top, bounds.right - rect.right, bounds.bottom - rect.bottom]});
      }
      if (!underline && (Math.abs(rect.width - first.width) > 1 || Math.abs(rect.height - first.height) > 1)) {
       problems.push(`${button.textContent} has a different control size`);
      }
      const row = groups.get(rect.y) || [];
      row.push(rect);
      groups.set(rect.y, row);
     }
     for (const row of groups.values()) {
      if (innerWidth <= 600 && (row[0].left - bounds.left > 6 || bounds.right - row.at(-1).right > 6)) {
       problems.push("incomplete filter row");
      }
     }
     const button = group.querySelector('[aria-pressed="true"]');
     const style = getComputedStyle(button);
     if (underline) {
      const other = getComputedStyle(group.querySelector('[aria-pressed="false"]'));
      if (parseFloat(style.borderBottomWidth) < 2 || style.borderBottomColor === other.borderBottomColor) problems.push("selected underline");
     } else {
      const thumb = getComputedStyle(group, "::before");
      if (thumb.borderRadius !== style.borderRadius ||
          thumb.backgroundColor === getComputedStyle(group).backgroundColor) problems.push("selected filter");
     }
     return problems;
    }, underline);
    assert.deepEqual(issues, [], route + " at " + width);
    if (route === "people") {
     const placeholderFits = await page.getByRole("searchbox", {name:"Search people"}).evaluate(input => {
      const context = document.createElement("canvas").getContext("2d");
      context.font = getComputedStyle(input).font;
      return context.measureText(input.placeholder).width <= input.clientWidth;
     });
     assert.ok(placeholderFits, "the People search hint fits at " + width);
    }
   }
   assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
 }
});

test("Sickness loads the Team layout when opened directly", async () => {
 const {ctx,page,errors}=await open(320,"dark");
 try {
  await page.goto(srv.base+"/admin#sickness");
  const heading=page.locator(".sk-workspace > .team-panel > .team-panel-head");
  await heading.waitFor();
  assert.equal(await heading.evaluate(element=>getComputedStyle(element).display),"flex");
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.setViewportSize({width:1440,height:900});
  const [records,details]=await page.locator(".sk-workspace > *").evaluateAll(elements=>elements.map(element=>{
   const {top,left,right}=element.getBoundingClientRect(); return {top,left,right};
  }));
  assert.equal(records.top,details.top);
  assert.ok(records.right<details.left,"absence records and trigger details occupy separate desktop columns");
  assert.deepEqual(errors,[]);
 } finally { await ctx.close(); }
});

test("Activity search keeps the selected text and an open report through a redraw", async () => {
 const message="Activity search fixture";
 const response=await fetch(srv.base+"/api/errors",{
  method:"POST",headers:{cookie:admin,"content-type":"application/json"},
  body:JSON.stringify({app:"Admin",page:"/admin",message,detail:"Synthetic report for the Activity layout test"}),
 });
 assert.ok(response.ok);
 const {ctx,page,errors}=await open(393,"light");
 try {
  await page.locator("#adminMenu").click();
  await page.locator('#main [data-go="activity"]').click();
  await page.getByRole("button",{name:"Errors",exact:true}).click();
  const report=page.locator(".haserr").filter({hasText:message}).locator(".errdetail");
  await report.locator("summary").click();
  const search=page.getByRole("searchbox",{name:"Search activity"});
  const original=await search.elementHandle();
  await search.evaluate((input,value)=>{
   input.focus();
   input.value=value;
   input.setSelectionRange(1,4);
   input.dispatchEvent(new Event("input",{bubbles:true}));
  },message);
  await page.waitForFunction(input=>!input.isConnected,original);
  await original.dispose();
  assert.equal(await report.getAttribute("open"),"");
  assert.deepEqual(await search.evaluate(input=>[input===document.activeElement,input.selectionStart,input.selectionEnd]),[true,1,4]);
  assert.deepEqual(errors,[]);
 } finally { await ctx.close(); }
});

test("See errors from Today clears stale Activity filters", async () => {
 const {ctx,page,errors}=await open(393,"light");
 try {
  const data=await (await page.request.get(srv.base+"/api/admin/overview")).json();
  data.attention=[{title:"1 error on the site in the last day",tone:"warn",icon:"warn",dismiss:"errors",action:{label:"See errors",act:"errors"}}];
  await page.route("**/api/admin/overview",route=>route.fulfill({json:data}));
  await page.locator("#adminMenu").click();
  await page.locator('#main [data-go="activity"]').click();
  const search=page.getByRole("searchbox",{name:"Search activity"});
  const from=page.getByLabel("Activity from date");
  const filtered=page.waitForResponse(r=>r.url().includes("/api/admin/activity?")&&new URL(r.url()).searchParams.get("q")==="stale");
  await search.fill("stale");
  await filtered;
  await page.locator('#main[aria-busy="false"]').waitFor();
  await from.fill("2025-01-01");
  await page.getByRole("button",{name:"Clear dates"}).waitFor();
  await page.locator('[data-go="overview"]:visible').first().click();
  await page.locator("#overview-system > summary").click();
  await page.getByRole("button",{name:"See errors",exact:true}).click();
  await page.locator('[data-feed="errors"][aria-pressed="true"]').waitFor();
  assert.deepEqual([await search.inputValue(),await from.inputValue()], ["",""]);
  assert.deepEqual(errors,[]);
 } finally { await ctx.close(); }
});

test("Activity date filters stay inside the toolbar on phones and still filter the audit history", async () => {
 const {ctx,page,errors}=await open(320,"dark");
 try {
  await page.locator("#adminMenu").click();
  await page.locator('#main [data-go="activity"]').click();
  const toolbar=page.locator(".activity-tools");
  const from=page.getByLabel("Activity from date");
  const to=page.getByLabel("Activity to date");
  const clear=page.getByRole("button",{name:"Clear dates"});
  await toolbar.waitFor();
  const [narrowFrom,narrowTo]=await Promise.all([from.boundingBox(),to.boundingBox()]);
  assert.ok(narrowFrom.y+narrowFrom.height<narrowTo.y,"date fields stack on the narrowest phones");

  await page.setViewportSize({width:393,height:1000});
  await from.fill("2026-11-15");
  await clear.waitFor();
  const filtered=page.waitForResponse(response=>{
   const url=new URL(response.url());
   return url.pathname==="/api/admin/activity"&&url.searchParams.get("from")==="2026-11-15"&&url.searchParams.get("to")==="2026-12-01";
  });
  await to.fill("2026-12-01");
  assert.ok((await filtered).ok());
  await page.locator('#main[aria-busy="false"]').waitFor();
  const [card,start,end]=await Promise.all([toolbar.boundingBox(),from.boundingBox(),to.boundingBox()]);
  assert.ok(Math.abs(start.y-end.y)<1&&start.x+start.width<end.x,"date fields fit side by side on a wider phone");
  assert.ok(start.x>=card.x&&end.x+end.width<=card.x+card.width);
  assert.ok(Math.round(start.height)>=44&&Math.round(end.height)>=44);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await clear.click();
  await clear.waitFor({state:"detached"});
  assert.deepEqual([await from.inputValue(),await to.inputValue()], ["", ""]);
  assert.deepEqual(errors,[]);
 } finally { await ctx.close(); }
});

test("Orders opens the selected queue directly and appends the next cursor without rereading page one", async () => {
  const {ctx, page} = await open(1440, "light");
  const reads = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === "/api/admin/wholesale" || url.pathname === "/api/admin/wholesale/orders") reads.push(url);
  });
  try {
    await page.locator("#sideNav [data-go=wholesale]").click();
    await page.getByRole("heading", {name:"Orders & dispatch", exact:true}).waitFor();
    assert.equal(reads.length, 1);
    assert.equal(reads[0].pathname, "/api/admin/wholesale/orders");
    assert.equal(reads[0].searchParams.get("workspace"), "1");
    assert.equal(reads[0].searchParams.get("status"), "open");
    await page.locator('#wOrderStatus').selectOption('Dispatched');
    await page.waitForFunction(() => document.querySelectorAll("[data-order-entry]").length === 200);
    const firstRows = await page.locator("[data-order-entry]").evaluateAll(rows => rows.map(row => row.dataset.orderEntry));
    await page.getByRole("button", {name:"Load more orders"}).click();
    await page.waitForFunction(() => document.querySelectorAll("[data-order-entry]").length === 210);
    assert.equal(reads.length, 3);
    assert.ok(reads.every(url => url.pathname === "/api/admin/wholesale/orders" && url.searchParams.get("workspace") === "1"));
    assert.equal(reads[1].searchParams.has("cursor"), false);
    assert.equal(reads[2].searchParams.get("status"), "Dispatched");
    assert.ok(reads[2].searchParams.get("cursor"));
    assert.deepEqual(await page.locator("[data-order-entry]").evaluateAll(rows => rows.slice(0, 200).map(row => row.dataset.orderEntry)), firstRows);
  } finally { await ctx.close(); }
});


test("A preview order can be linked to a customer outside the loaded queue without loading the full workspace", async () => {
  const id = "WS-" + "D".repeat(32), customerId = crypto.randomUUID();
  const [original] = srv.sql(`SELECT data,version,updated_at FROM wholesale_preview WHERE kind='order' AND id=${quoted(id)}`);
  const business = "Separate preview customer";
  const record = JSON.stringify({ business, contact: "Jess", email: "jess@example.invalid", status: "Active" });
  srv.sql(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer',${quoted(customerId)},${quoted(record)},1,${Date.now()})`);
  const {ctx, page} = await open(393, "light");
  const reads = [];
  page.on("request", request => {
    if (request.method() === "GET") reads.push(new URL(request.url()).pathname);
  });
  try {
    await page.locator("#tabBar [data-go=wholesale]").click();
    const filterStarted = Promise.withResolvers(), releaseFilter = Promise.withResolvers();
    await page.route(url => url.pathname === "/api/admin/wholesale/orders" && url.searchParams.get("workspace") === "1"
      && !url.searchParams.has("status") && !url.searchParams.has("q"), async route => {
      filterStarted.resolve();
      await releaseFilter.promise;
      await route.continue();
    }, { times: 1 });
    const search = page.locator("#wq");
    try {
      await page.getByRole("combobox", {name:"Order status",exact:true}).selectOption("all");
      await filterStarted.promise;
      await search.focus();
      assert.equal(await search.evaluate(input => document.activeElement === input), true);
      await page.keyboard.type(id[0]);
    } finally { releaseFilter.resolve(); }
    await page.locator('#main[aria-busy="false"] #wOrderStatus').waitFor();
    await page.keyboard.type(id.slice(1));
    assert.equal(await search.inputValue(), id, "the filter response must not send typing to the status chooser");
    const order = page.locator('[data-act="wh-order"][data-id="' + id + '"]');
    await page.waitForFunction(expected => {
      const rows = document.querySelectorAll('[data-act="wh-order"]');
      return rows.length === 1 && rows[0].dataset.id === expected;
    }, id);
    assert.equal(reads.includes("/api/admin/wholesale/customers/names"), false);
    await order.click();
    await page.locator("#wCustomer").selectOption({label: business});
    await page.locator('#sheet button[type="submit"]').click();
    await page.locator("#scrim").waitFor({state: "hidden"});
    assert.equal(srv.sql(`SELECT json_extract(data, '$.customerId') AS customerId FROM wholesale_preview WHERE kind='order' AND id=${quoted(id)}`)[0].customerId, customerId);
    assert.equal(reads.filter(path => path === "/api/admin/wholesale/customers/names").length, 1);
    assert.equal(reads.includes("/api/admin/wholesale"), false);
  } finally {
    await ctx.close();
    srv.sql(`UPDATE wholesale_preview SET data=${quoted(original.data)},version=${original.version},updated_at=${original.updated_at} WHERE kind='order' AND id=${quoted(id)}`);
    srv.sql(`DELETE FROM wholesale_preview WHERE kind='customer' AND id=${quoted(customerId)}`);
  }
});

test("Admin Sites actions are aligned, touch-sized and keyboard reachable on phones", async () => {
 for (const width of [320,393,1440]) {
  const {ctx,page,errors}=await open(width,"light");
  try {
   await page.goto(srv.base+"/admin#sites");
   const check=async (card,labels) => {
    const summary=card.locator("summary");
    await summary.press("Enter");
    assert.equal(await card.getAttribute("open"),"");
    const actions=card.locator(".acts").first();
    const buttons=labels.map(text=>actions.getByText(text,{exact:true}));
    // Sample the entire row in one layout frame. Chromium can report an exact 44px
    // control as 43.999992px while the page's entry animation translates its parent.
    const {bounds,rects,display}=await actions.evaluate((row, labels)=>{
     const box=el=>el.getBoundingClientRect().toJSON();
     const controls=[...row.querySelectorAll(":scope > .btn")];
     return {bounds:box(row),rects:labels.map(label=>{
      const control=controls.find(el=>el.textContent.trim()===label);
      return control ? box(control) : null;
     }),display:getComputedStyle(row).display};
    },labels);
    const floatError=0.001;
    if(width<=600) {
     assert.ok(rects.every(b=>b && Math.abs(b.x-bounds.x)<=1 && Math.abs(b.width-bounds.width)<=1 && b.height>=44-floatError),
      "actions share full-width edges and touch targets: " + JSON.stringify({width,labels,bounds,rects}));
     assert.ok(rects[1].top>=rects[0].bottom-floatError,"actions stack in listed order");
    } else {
     assert.equal(display,"flex","desktop keeps the compact wrapping layout");
     assert.ok(rects.every(b=>b && b.x>=bounds.x-1 && b.right<=bounds.right+1));
     if(labels[0]==="Diary Setup") assert.ok(Math.abs(rects[1].y-rects[0].y)<=1,"the shorter desktop actions stay inline");
    }
    await page.keyboard.press("Tab");
    assert.equal(await buttons[0].evaluate(el=>document.activeElement===el),true);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
   };
   const setUp=page.locator('.team-sites .site[data-preserve-open="site-roastery"]');
   await check(setUp,["Diary Setup","Rota settings"]);
   if(process.env.SHOT_DIR && width!==320) {
    await mkdir(process.env.SHOT_DIR,{recursive:true});
    await page.evaluate(()=>scrollTo(0,0));
    await page.screenshot({path:`${process.env.SHOT_DIR}/admin-sites-actions-${width}.png`,animations:"disabled"});
   }
   const notSetUp=page.locator(".team-sites .site").filter({hasText:"Not set up"}).first();
   await check(notSetUp,["Copy setup from another site","Open Setup"]);
   assert.deepEqual(errors,[]);
  } finally { await ctx.close(); }
 }
});

test("late dispatch opens the matching queue and a resolved signal disappears on refresh", async () => {
  const order = "WS-" + "B".repeat(32);
  await srv.sqlAsync("UPDATE wholesale_preview SET data=json_set(data,'$.dispatchDate','2020-01-01') WHERE id=" + quoted(order));
  const {ctx, page, errors} = await open(393, "light");
  const row = page.locator("#ov-late-dispatch");
  try {
    await row.waitFor();
    assert.match(await row.innerText(), /Late dispatch.*Oldest due 1 Jan/s);
    assert.match(await page.locator(".ov-alerts .ov-row").first().innerText(), /Late dispatch/);
    await row.click();
    await page.locator(".w-active-filters", {hasText: "late dispatch"}).waitFor();
    assert.equal(await page.locator(".w-order").count(), 1);
    assert.equal(await page.locator(".w-order").getAttribute("data-id"), order);
    await page.goBack();
    await row.waitFor();
    await srv.sqlAsync("UPDATE wholesale_preview SET data=json_remove(data,'$.dispatchDate') WHERE id=" + quoted(order));
    const refresh = page.getByRole("button", {name:"Refresh", exact:true});
    await page.route("**/api/admin/overview", route => route.fulfill({status: 503, contentType:"application/json", body: '{"message":"Fixture overview outage"}'}), {times: 1});
    await refresh.click();
    await page.getByRole("alert", {name:""}).filter({hasText:"Refresh failed."}).waitFor();
    assert.equal(await row.isVisible(), true);
    assert.equal(await refresh.evaluate(el => el === document.activeElement), true);
    await refresh.click();
    await row.waitFor({state:"detached"});
    assert.equal(await refresh.evaluate(el => el === document.activeElement), true);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("Overview keeps urgent work visible and lets the keyboard disclose lower priorities", async () => {
  const { ctx, page, errors } = await open(390, "dark");
  try {
    await page.route("**/api/admin/overview", async route => {
      const response = await route.fetch();
      const data = await response.json();
      data.daily.alerts = Array.from({ length: 7 }, (_, index) => ({
        title: "Urgent check " + index, tone: "bad", icon: "warn", priority: 0, action: { go: "sites" },
      }));
      await route.fulfill({ response, json: data });
    });
    await page.reload();
    await page.locator(".ov-alerts").getByText("Urgent check 6").waitFor();
    const extra = page.locator(".ov-priorities-extra");
    const disclosure = page.locator(".ov-more summary");
    assert.equal(await extra.isVisible(), false);
    await disclosure.press("Enter");
    assert.equal(await extra.isVisible(), true);
    assert.equal((await disclosure.innerText()).trim(), "Show fewer items");
    await disclosure.press("Space");
    assert.equal(await extra.isVisible(), false);
    assert.match(await disclosure.innerText(), /Show \d+ more item/);
    const sizes = await page.locator(".ov-heading-actions .btn").evaluateAll(controls =>
      controls.map(button => [button.offsetWidth, button.offsetHeight]));
    assert.ok(Math.abs(sizes[0][0] - sizes[1][0]) <= 1);
    assert.equal(sizes[0][1], sizes[1][1]);
    assert.ok(sizes[0][1] >= 44);
    await page.locator(".ov-work").getByRole("link", { name: "Roastery" }).press("Enter");
    await page.locator(".rh-hub .rh-hero").waitFor();
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

for (const width of [320, 1440]) test(`Overview shortcuts are ordered, editable and shared with Search at ${width}px`, async () => {
  const { ctx, page, errors } = await open(width, "light");
  try {
    const edit = page.getByRole("button", { name: "Shortcuts", exact: true });
    const shortcuts = page.locator("#ov-shortcuts");
    const pick = id => page.locator(`.ov-picker input[value="${id}"]`);
    const save = page.getByRole("button", { name: "Save shortcuts" });
    const ids = ["roasting", "payment-hub/invoices", "crm/customers", "wholesale/orders/dispatch"];
    assert.equal(await shortcuts.isVisible(), false);
    await edit.press("Enter");
    for (const id of ids) await pick(id).press("Space");
    assert.equal(await pick("people").isDisabled(), true);
    await pick("crm/customers").press("Space");
    assert.equal(await pick("people").isEnabled(), true);
    await pick("people").press("Space");
    ids.splice(2, 1);
    ids.push("people");
    await save.click();
    assert.equal(await edit.evaluate(el => document.activeElement === el), true);
    const routes = () => shortcuts.locator("a").evaluateAll(links => links.map(el => el.hash));
    assert.deepEqual(await routes(), ids.map(id => "#" + id));
    await edit.click();
    await pick("people").press("Space");
    await page.keyboard.press("Escape");
    assert.deepEqual(await routes(), ids.map(id => "#" + id));
    await page.reload();
    await shortcuts.waitFor();
    assert.deepEqual(await routes(), ids.map(id => "#" + id));
    assert.ok(await shortcuts.evaluate(nav => nav.scrollWidth === nav.clientWidth));
    await page.locator(".admin-find-trigger:visible").click();
    const results = page.locator("[data-search-result]");
    await results.first().waitFor();
    const keys = await results.evaluateAll(nodes => nodes.map(node => node.dataset.searchResult));
    assert.deepEqual(keys.slice(0, 4), ids.map(id => "page:" + id));
    assert.equal(new Set(keys).size, keys.length);
    await page.keyboard.press("Escape");
    await shortcuts.locator('a[href="#roasting"]').click();
    await page.locator(".rh-hub").waitFor();
    await page.goBack();
    await shortcuts.waitFor();
    await edit.click();
    for (const id of ids) await pick(id).uncheck();
    await pick("rota").check();
    await save.click();
    assert.deepEqual(await routes(), ["#schedule/week"]);
    await edit.click();
    await pick("rota").uncheck();
    await save.click();
    assert.equal(await shortcuts.isVisible(), false);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
test("Today reuses verified queue totals and filters priorities without removing work", async () => {
  const {ctx, page, errors} = await open(393, "dark");
  try {
    const header = page.locator(".ov-heading");
    assert.match(await header.innerText(), /Good (morning|afternoon|evening), Overview/);
    assert.ok(await header.locator("img").evaluate(img => img.decode().then(() => img.naturalWidth > 0)));
    const metrics = page.locator(".ov-metrics");
    assert.equal(await metrics.locator(".ov-metric").count(), 4);
    assert.equal(await metrics.locator(".ov-orders strong").innerText(), "3");
    assert.equal(await metrics.locator(".ov-roasting strong").innerText(), "3 kg");
    assert.equal(await metrics.locator(".ov-people strong").innerText(), "0");
    assert.equal(await metrics.locator(".ov-customers strong").innerText(), "£1,240.00");
    const filter = page.locator("#ov-hub"), count = page.locator("#ov-priority-count");
    const total = Number(await count.textContent());
    const work = page.locator("#ov-priority-content .ov-row");
    assert.equal(await work.count(), total);
    await filter.selectOption("orders");
    const selected = Number(await count.textContent());
    assert.equal(await work.count(), selected);
    assert.ok(selected > 0 && selected < total);
    assert.equal(await work.locator("text=Overdue invoices").count(), 0);
    await filter.selectOption("customers");
    assert.ok(await page.locator("#ov-overdue-invoices").isVisible());
    await filter.selectOption("");
    assert.equal(await work.count(), total);
    await page.evaluate(() => document.fonts.ready);
    for (const width of [320, 393, 600, 640, 768, 820, 960, 1080, 1440]) {
      await page.setViewportSize({width, height: 900});
      assert.ok(await header.evaluate(el => {
        const copy = el.querySelector("div").getBoundingClientRect();
        const art = el.querySelector("img").getBoundingClientRect();
        return copy.right <= art.left || copy.bottom <= art.top;
      }), `Today’s greeting stays clear of the artwork at ${width}px`);
    }
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("Today and the notification list respect hidden figures, including amounts in invoice notices", async () => {
  const { ctx, page, errors } = await open(393, "light");
  try {
    await page.route("**/api/admin/overview", async route => {
      const response = await route.fetch();
      if (response.status() === 304) return route.fulfill({ response });
      const data = await response.json();
      data.attention.push({ title: "Invoice conflict", detail: "Existing invoice for £8,642.11",
        icon: "warn", tone: "warn", action: { href: "#payment-hub?tool=automatic" } });
      await route.fulfill({ response, json: data });
    });
    await page.evaluate(() => localStorage.setItem("sc.admin.hideFigures", "1"));
    await page.reload();
    await page.locator("#ov-card-customers").waitFor();
    assert.equal(await page.locator("#ov-card-customers strong").innerText(), "Hidden");
    assert.match(await page.locator("#ov-overdue-invoices").textContent(), /Balance hidden/);
    const overview = await page.locator(".admin-overview").textContent();
    assert.match(overview, /Invoice conflict/);
    assert.doesNotMatch(overview, /£|1,240\.00|8,642\.11/);
    await page.locator(".admin-bell:visible").click();
    const notices = page.locator(".admin-notices");
    await notices.waitFor();
    assert.match(await notices.textContent(), /Invoice conflict/);
    assert.doesNotMatch(await notices.textContent(), /£|1,240\.00|8,642\.11/);
    await page.evaluate(() => document.documentElement.removeAttribute("data-hide-figures"));
    await notices.getByText(/8,642\.11/).first().waitFor();
    await page.locator('#sheet [data-sheet="read"]').click();
    await notices.locator("button").first().focus();
    await page.evaluate(() => document.documentElement.setAttribute("data-hide-figures", ""));
    assert.doesNotMatch(await notices.textContent(), /£|1,240\.00|8,642\.11/);
    assert.match(await page.locator(".admin-notice-heading").innerText(), /^0 unread/);
    assert.equal(await page.locator(".admin-unread:visible").count(), 0);
    assert.equal(await notices.locator('button:focus').count(), 1);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("Today keeps filtered urgent work discoverable and returns keyboard focus to the priority filter", async () => {
  const { ctx, page, errors } = await open(320, "dark");
  try {
    const hub = page.locator("#ov-hub");
    const total = await page.locator("#ov-priority-count").textContent();
    await hub.selectOption("customers");
    await page.locator("#ov-overdue-invoices").waitFor();
    assert.match(await page.locator(".ov-filter-context").innerText(), /urgent in other hubs/);
    await page.locator("#ov-show-all").press("Enter");
    assert.equal(await hub.inputValue(), "");
    assert.equal(await page.evaluate(() => document.activeElement.id), "ov-hub");
    assert.equal(await page.locator("#ov-priority-count").textContent(), total);
    await hub.selectOption("orders");
    await page.locator("#ov-jump").press("Space");
    assert.equal(await hub.inputValue(), "");
    assert.equal(await page.evaluate(() => document.activeElement.id), "ov-hub");
    assert.ok(await hub.evaluate(el => el.getBoundingClientRect().top >= document.querySelector(".topbar").getBoundingClientRect().bottom));
    assert.equal(new URL(page.url()).hash, "#overview");
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});

test("Today distinguishes empty queues from missing evidence and keeps empty request lists reachable", async () => {
  const { ctx, page, errors } = await open(393, "light");
  try {
    let available = true;
    await page.route("**/api/admin/overview", async route => {
      const response = await route.fetch(), data = await response.json();
      Object.assign(data.daily, {
        sites: [], thisWeekPublished: false, onShift: null, shiftStarts: [], alerts: [],
        leave: { annual: 0, other: 0 }, pendingAccounts: 0, shiftRequests: 0,
      });
      data.daily.orders.standingRequests = 0;
      data.daily.sources.approvals = available;
      await route.fulfill({ response, json: data });
    });
    await page.reload();
    await page.locator(".ov-inactive").waitFor();
    assert.match(await page.locator(".ov-schedule").innerText(), /unpublished/);
    const requests = page.locator(".ov-reviews [data-act=wh-pending]");
    assert.equal(await requests.isVisible(), false);
    await page.locator(".ov-inactive summary").press("Enter");
    await requests.waitFor();
    available = false;
    await page.reload();
    await page.locator("#ov-unavailable-approvals").waitFor();
    assert.match(await page.locator(".ov-reviews").innerText(), /Counts are unavailable/);
    assert.equal(await page.locator(".ov-inactive").count(), 0);
    assert.equal(await requests.isVisible(), true);
    assert.deepEqual(errors, []);
  } finally { await ctx.close(); }
});
