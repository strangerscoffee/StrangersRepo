import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdir} from 'node:fs/promises';
import {startServer,SETUP_CODE} from './harness.mjs';
const {chromium}=createRequire(import.meta.url)('playwright');
let srv,browser,ADMIN,STAFF,staffId,sourceOrder;
const cookieOf=r=>(r.headers.getSetCookie().find(v=>/^sf(?:bb|_wholesale)_session=[\w-]/.test(v))||'').split(';')[0];
async function call(method,path,body,cookie=ADMIN){const r=await fetch(srv.base+path,{method,headers:{'content-type':'application/json',...(cookie?{cookie}:{})},body:body===undefined?undefined:JSON.stringify(body)});const data=await r.json();assert.ok(r.ok,`${path}: ${JSON.stringify(data)}`);return{data,cookie:cookieOf(r)}}
async function setAccess(enabled){const current=(await call('GET',`/api/admin/users/${staffId}/orders-access`)).data;await call('PUT',`/api/admin/users/${staffId}/orders-access`,{ifVersion:current.version,enabled})}
before(async()=>{
 srv=await startServer({writeLimit:4000,vars:{ROTA_HOST:'',COOKIE_DOMAIN:''}});ADMIN=(await call('POST','/api/auth/setup',{name:'Staff Orders Owner',username:'owner',password:'staff-orders-owner',code:SETUP_CODE},null)).cookie;
 staffId=(await call('POST','/api/admin/users',{name:'Orders Team Member',username:'orders.staff',role:'staff',password:'temporary-password'})).data.user.id;
 STAFF=(await call('POST','/api/auth/change',{username:'orders.staff',password:'temporary-password',newPassword:'orders-staff-own'},null)).cookie;
 const customer=(await call('POST','/api/admin/wholesale/customers',{business:'River & Roast <Cafe>',contact:'Hidden contact',email:'hidden@example.test',address:'10 Example Street',postcode:'NR1 1AA',status:'Active',note:'PRIVATE_CUSTOMER_NOTE'})).data.customer;
 const account=(await call('POST',`/api/admin/wholesale/customers/${customer.id}/account`,{username:'staff.orders.buyer'})).data;
 const buyer=(await call('POST','/api/wholesale/auth/change-password',{username:'staff.orders.buyer',password:account.temporaryPassword,newPassword:'buyer-own-password'},null)).cookie;
 sourceOrder=(await call('POST','/api/wholesale/orders',{requestId:crypto.randomUUID(),delivery:'Delivery',reference:'STAFF-ORDER-TEST',customerVersion:customer.version,customerNote:'Use the side entrance.',lines:[{productId:'brazil',pack:'kilo',grind:'beans',quantity:50,price:1800},{productId:'decaf',pack:'kilo',grind:'cafetiere',quantity:2,price:2000}]},buyer)).data.order;
 await call('PATCH','/api/admin/wholesale/orders/'+sourceOrder.id,{ifVersion:sourceOrder.version,customerId:customer.id,status:'New',note:'PRIVATE_ORDER_NOTE'});
 const data=JSON.stringify({dueDate:'2020-01-01',totals:{grossPence:94000}});
 srv.sql(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by) VALUES('STAFF-TEST','${sourceOrder.id}','${customer.id}','staff-test','${data}',1,'PRIVATE_INVOICE_ACTOR')`);
 browser=await chromium.launch(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{});
});
after(async()=>{await browser?.close();await srv?.stop()});
async function contextFor(cookie,viewport,colorScheme,hasTouch=false){const context=await browser.newContext({viewport,colorScheme,hasTouch});const[name,value]=cookie.split('=');await context.addCookies([{name,value,url:srv.base}]);return context}
for(const[screen,viewport]of[['phone',{width:393,height:852}],['iPad',{width:1180,height:820}],['desktop',{width:1440,height:900}]])for(const colour of['light','dark']){
 test(`staff orders ${screen} ${colour}: read-only preparation, overdue warning, escaped details and revocation`,{timeout:60000},async()=>{
  await setAccess(true);const context=await contextFor(STAFF,viewport,colour),page=await context.newPage(),errors=[],writes=[];page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(new URL(r.url()).pathname.startsWith('/api/staff-orders/')&&r.method()!=='GET')writes.push(r.method())});
  try{
   await page.goto(srv.base+'/orders');await page.locator('[data-order-id]').first().waitFor();assert.equal(await page.locator('.account-warning').filter({hasText:'Account overdue'}).count(),1);
   assert.equal(await page.locator('.order-row b').first().innerText(),'River & Roast <Cafe>');assert.equal(await page.locator('cafe').count(),0);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
   await page.locator('[data-order-id]').first().click();if(screen==='desktop')await page.locator('#packingDesk').getByRole('button',{name:'Open order'}).click();await page.locator('#orderDialog[open]').waitFor();
   assert.match(await page.locator('#orderDetail').innerText(),/Account|overdue invoices/);assert.equal(await page.locator('.w-grind-badge').filter({hasText:'Whole bean'}).count(),1);assert.equal(await page.locator('#orderDetail .w-decaf-label').count(),1);
   const details=await page.locator('#orderDetail').innerText();for(const hidden of ['PRIVATE_CUSTOMER_NOTE','PRIVATE_INVOICE_ACTOR','hidden@example.test','£'])assert.ok(!details.includes(hidden),hidden);
   assert.equal(await page.locator('#editNote').inputValue(),'PRIVATE_ORDER_NOTE','granted staff read and edit the internal note');assert.ok(await page.locator('#editStatus').isVisible());
   assert.ok(!(await page.locator('#orderDialog').innerText()).includes('£'),'no prices anywhere in the order');
   const close=await page.locator('#closeOrder').boundingBox(),footer=await page.locator('#doneOrder').boundingBox();assert.ok(close.y>=0&&footer.y+footer.height<=viewport.height,'close and Done remain reachable');
   if(process.env.STAFF_ORDERS_SCREENSHOT_DIR){await mkdir(process.env.STAFF_ORDERS_SCREENSHOT_DIR,{recursive:true});await page.screenshot({path:`${process.env.STAFF_ORDERS_SCREENSHOT_DIR}/staff-order-${screen}-${colour}.png`,animations:'disabled'});}
   await page.locator('#doneOrder').click();await page.locator('#search').fill('no-match');await page.waitForFunction(()=>document.getElementById('orderCount').textContent==='0 orders');
   await page.locator('#search').fill('');await page.locator('[data-order-id]').first().waitFor();
   await setAccess(false);await page.evaluate(()=>{dispatchEvent(new Event('blur'));dispatchEvent(new Event('focus'))});
   await page.waitForFunction(()=>document.getElementById('accessStatus').textContent.includes('do not have access'));
   assert.equal(await page.locator('[data-order-id]').count(),0);assert.equal(await page.locator('#orderDetail').innerText(),'');assert.equal(await page.locator('#ordersContent').isVisible(),false);
   assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
  }finally{await context.close()}
 });
}
const workspaces=page=>page.getByRole('navigation',{name:'Staff workspaces',exact:true});
const workspace=(page,name)=>workspaces(page).getByRole('link',{name,exact:true});
test('Staff Wholesale aligns the phone header and underlined work stages',{timeout:60000},async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:320,height:844},'dark'),page=await context.newPage();
 try{
  await page.goto(srv.base+'/orders');
  await page.locator('[data-order-id]').first().waitFor();
  for(const width of [320,390,1440]){
   await page.setViewportSize({width,height:900});
   const layout=await page.evaluate(()=>{
    const bar=document.querySelector('.staff-orders-wrap > .top'), header=bar.getBoundingClientRect();
    const stages=[...document.querySelectorAll('#workStages > button')].map(node=>node.getBoundingClientRect());
    const underline=node=>[getComputedStyle(node).borderBottomWidth,getComputedStyle(node,'::after').borderBottomWidth];
    return {
     header:[header.left,header.top,header.width,header.height],
     headerRadius:getComputedStyle(bar).borderRadius,
     initials:getComputedStyle(document.getElementById('signedInInitials')).borderRadius,
     selection:[underline(document.querySelector('#viewTabs [aria-pressed=true]')),underline(document.querySelector('#workStages [aria-pressed=true]'))],
     stages:stages.map(({left,right,top,bottom,width,height})=>({left,right,top,bottom,width,height})),
    };
   });
   assert.equal(layout.initials,'10px');
   assert.deepEqual(layout.selection,[['0px','2px'],['0px','2px']]);
   assert.ok(layout.stages.every(stage=>stage.height>=44));
   if(width<1024){
    assert.deepEqual(layout.header,[0,0,width,60]);
    assert.equal(layout.headerRadius,'0px');
    const [first,second,third,fourth,fifth]=layout.stages;
    assert.ok(layout.stages.every(stage=>Math.abs(stage.width-first.width)<.1));
    assert.ok([second,third].every(stage=>stage.top===first.top));
    assert.equal(fourth.top,first.bottom+8);
    assert.equal(fourth.top,fifth.top);
    assert.ok(Math.abs(fifth.left-fourth.right-8)<.1);
    assert.ok(Math.abs(fourth.left-first.left-(third.right-fifth.right))<.1);
   }
  }
 }finally{await context.close()}
});

async function trustOwner(context) {
 const response=await context.request.post(srv.base+'/api/auth/login',{
  data:{username:'owner',password:'staff-orders-owner'},
 });
 assert.ok(response.ok());
}

for(const [role,viewport] of [['admin',{width:320,height:650}],['staff',{width:1440,height:900}]]) {
 test(`Wholesale account menu opens from the initials and name as ${role}`,{timeout:60000},async()=>{
  await setAccess(true);
  const touch=role==='admin';
  const context=await contextFor(touch?ADMIN:STAFF,viewport,'dark',touch);
  try {
   if(touch)await trustOwner(context);
   const page=await context.newPage();
   await page.goto(srv.base+'/orders');
   const name=role==='admin'?'Staff Orders Owner':'Orders Team Member';
   const menu=page.getByRole('menu',{name:'Account',exact:true});
   const actions=role==='admin'?['Switch person','Change password','Passkeys','Admin','Sign out']
     :['Set a quick PIN','Change password','Passkeys','Sign out'];
   for(const id of ['signedInInitials','signedIn']) {
    const trigger=page.getByRole('button',{name:new RegExp(name)}).and(page.locator('#'+id));
    if(touch)await trigger.tap();else await trigger.press('Enter');
    await menu.waitFor();
    assert.equal(await trigger.getAttribute('aria-expanded'),'true');
    assert.deepEqual(await menu.getByRole('menuitem').allTextContents(),actions);
    assert.ok(await menu.getByText(name,{exact:true}).isVisible());
    assert.ok(await menu.evaluate(node=>{
     const b=node.getBoundingClientRect();
     return b.top>=0 && b.left>=0 && b.right<=innerWidth+1 && b.bottom<=innerHeight+1;
    }));
    if(process.env.STAFF_ORDERS_SCREENSHOT_DIR && !touch && id==='signedInInitials'){
     await mkdir(process.env.STAFF_ORDERS_SCREENSHOT_DIR,{recursive:true});
     await page.screenshot({path:`${process.env.STAFF_ORDERS_SCREENSHOT_DIR}/wholesale-staff-account-menu.png`,animations:'disabled'});
    }
    await page.keyboard.press('Escape');
    await menu.waitFor({state:'hidden'});
    assert.equal(await trigger.getAttribute('aria-expanded'),'false');
    if(!touch)assert.ok(await trigger.evaluate(node=>node===document.activeElement));
   }
   if(!touch){
    const initials=page.locator('#signedInInitials');
    for(const [key,next] of [['Tab',page.locator('#newOrder')],['Shift+Tab',page.locator('.staff-workspaces-wide [data-workspace="orders"]')]]){
     await initials.press('ArrowDown');
     await menu.waitFor();
     await page.keyboard.press(key);
     await menu.waitFor({state:'hidden'});
     assert.ok(await next.evaluate(node=>node===document.activeElement),key+' moves beyond the menu trigger');
    }
   }
   await page.locator('#signedInInitials').click();
   await menu.waitFor();
   await page.evaluate(()=>dispatchEvent(new Event('blur')));
   await menu.waitFor({state:'hidden'});
   assert.equal(await page.locator('#signedIn').isVisible(),false);
   await page.evaluate(()=>dispatchEvent(new Event('focus')));
   await page.locator('#signedInInitials').click();
   await menu.getByRole('menuitem',{name:'Change password',exact:true}).click();
   await page.waitForURL(url=>url.pathname==='/signin'&&url.hash==='#change');
  } finally { await context.close(); }
 });
}

test('switching from the Wholesale account menu to a colleague without order access clears private orders',{timeout:60000},async()=>{
 const name='Diary Only Colleague';
 await call('POST','/api/admin/users',{name,username:'diary.colleague',role:'staff',password:'temporary-password'});
 const login=await call('POST','/api/auth/change',{username:'diary.colleague',password:'temporary-password',newPassword:'diary-only-password'},null);
 await call('POST','/api/auth/pin',{pin:'4826'},login.cookie);
 const context=await contextFor(ADMIN,{width:393,height:852},'dark');
 try {
  await trustOwner(context);
  const page=await context.newPage();
  await page.goto(srv.base+'/orders');
  await page.locator('[data-order-id]').first().waitFor();
  await page.locator('#signedInInitials').click();
  await page.getByRole('menuitem',{name:'Switch person'}).click();
  await page.getByRole('dialog',{name:'Switch person'}).getByRole('button',{name}).click();
  const pad=page.locator('.pp-sheet[open]');
  for(const digit of '4826')await pad.getByRole('button',{name:digit,exact:true}).click();
  await page.waitForURL(url=>url.pathname==='/',{timeout:15000});
  await page.getByRole('button',{name:'Account DO',exact:true}).click();
  const menu=page.getByRole('menu',{name:'Account',exact:true});
  await menu.getByText(name,{exact:true}).waitFor();
  assert.equal(await menu.getByRole('menuitem',{name:'Admin',exact:true}).count(),0);
  assert.equal(await page.locator('[data-order-id]').count(),0);
  assert.equal(await page.evaluate(async()=>(await fetch('/api/staff-orders/orders')).status),403);
 } finally { await context.close(); }
});

test('Staff workspace navigation keeps keyboard focus when it moves between the dock and header',{timeout:60000},async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:1023,height:680},'dark');
 try{
  const page=await context.newPage();
  for(const path of ['/#day','/rota/#mine','/orders']){
   await page.goto(srv.base+path);
   await workspace(page,'Rota').focus();
   await page.setViewportSize({width:1024,height:680});
   await page.waitForFunction(()=>document.activeElement.matches('.staff-workspaces-wide [data-workspace="rota"]'));
   await page.setViewportSize({width:1023,height:680});
   await page.waitForFunction(()=>document.activeElement.matches('.staff-workspaces-dock [data-workspace="rota"]'));
  }
 }finally{await context.close()}
});

test('Admin People controls access to Wholesale in Staff navigation',{timeout:60000},async()=>{
 await setAccess(false);const ac=await contextFor(ADMIN,{width:1180,height:820},'light'),sc=await contextFor(STAFF,{width:393,height:852},'light');
 try{
  const admin=await ac.newPage(),staff=await sc.newPage();
  await staff.goto(srv.base+'/#more');await workspace(staff,'Kitchen Diary').waitFor();assert.equal(await workspace(staff,'Wholesale').count(),0);
  await workspace(staff,'Rota').click();await workspace(staff,'Rota').and(staff.locator('[aria-current="page"]')).waitFor();assert.equal(await workspace(staff,'Wholesale').count(),0);
  await admin.goto(srv.base+'/admin#people');await admin.locator(`[data-person="${staffId}"]`).click();await admin.locator(`[data-act="order-access"][data-id="${staffId}"]`).click();await admin.locator('#orderAccessEnabled').waitFor();assert.equal(await admin.locator('#orderAccessEnabled').isChecked(),false);await admin.locator('#orderAccessEnabled').check();await admin.getByRole('button',{name:'Save access',exact:true}).click();await admin.locator('#scrim').waitFor({state:'hidden'});
  await staff.reload();await workspace(staff,'Wholesale').click();await staff.locator('[data-order-id]').waitFor();
 }finally{await ac.close();await sc.close()}
});

test('Diary and Rota reflect the first live change to Wholesale access',{timeout:60000},async()=>{
 for(const [path,name] of [['/','Kitchen Diary'],['/rota/','Rota']]){
  await setAccess(false);
  const context=await contextFor(STAFF,{width:393,height:852},'light');
  try{
   const page=await context.newPage();
   await page.goto(srv.base+path);
   await workspace(page,name).and(page.locator('[aria-current="page"]')).waitFor();
   await page.waitForFunction(()=>!document.hidden&&window.SC?.live().open());
   assert.equal(await workspace(page,'Wholesale').count(),0);
   await setAccess(true);
   await workspace(page,'Wholesale').waitFor({timeout:10000});
   await setAccess(false);
   await workspace(page,'Wholesale').waitFor({state:'detached',timeout:10000});
  }finally{await context.close()}
 }
});

for(const viewport of [{width:320,height:650},{width:1512,height:900}]){
 test(`Staff workspace navigation keeps local sections and filters at ${viewport.width}px`,{timeout:60000},async()=>{
  await setAccess(true);
  const context=await contextFor(STAFF,viewport,'dark'),page=await context.newPage(),errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  async function current(name){
   const active=workspace(page,name).and(page.locator('[aria-current="page"]'));
   await active.waitFor();
   assert.equal(await workspaces(page).locator('[aria-current="page"]').count(),1);
   const overflow=await page.evaluate(()=>{
    const width=document.documentElement.scrollWidth;
    if(width<=innerWidth)return null;
    const elements=Array.from(document.body.querySelectorAll('*')).filter(el=>
     el.getBoundingClientRect().right>innerWidth||(el.matches('button')&&el.scrollWidth>el.clientWidth+1));
    return {viewport:innerWidth,width,elements:elements.slice(0,12).map(el=>el.id||el.tagName+'.'+el.classList.value)};
   });
   assert.equal(overflow,null,`${name} overflows the viewport: ${JSON.stringify(overflow)}`);
  }
  try{
   await page.goto(srv.base+'/#week');await current('Kitchen Diary');
   await workspace(page,'Rota').click();await current('Rota');
   await page.getByRole('link',{name:'Holidays',exact:true}).or(page.getByRole('button',{name:'Holidays',exact:true})).filter({visible:true}).click();
   await page.locator('body[data-page="leave"] #page[aria-busy=false]').waitFor();
   await workspace(page,'Wholesale').click();await current('Wholesale');
   if(viewport.width===320){
    await page.locator('#viewTabs').waitFor();
    await page.addStyleTag({content:'#viewTabs button { font-family: "DejaVu Sans", sans-serif; }'});
    const clipped=await page.locator('#viewTabs button').evaluateAll(buttons=>buttons.filter(button=>{
     const range=document.createRange();range.selectNodeContents(button);
     const label=range.getBoundingClientRect(),box=button.getBoundingClientRect();
     return label.left<box.left-1||label.right>box.right+1||box.height<44;
    }).map(button=>button.textContent));
    assert.deepEqual(clipped,[],'Every wholesale tab label fits inside its touch target');
    const tabLines=await page.getByRole('button',{name:'Customers',exact:true}).evaluate(button=>{
     const range=new Range();range.selectNodeContents(button);
     return range.getClientRects().length;
    });
    assert.equal(tabLines,1,'Customers fits on one line in the narrow tab bar');
    assert.ok(await page.locator('#workStages').evaluate(group=>{
     const bounds=group.getBoundingClientRect();
     return [...group.querySelectorAll('button')].every(button=>{
      const rect=button.getBoundingClientRect();
      return rect.left>=bounds.left&&rect.right<=bounds.right&&rect.bottom<=bounds.bottom&&rect.height>=44;
     });
    }),'Every work stage, including History, is fully available without horizontal scrolling');
    if(process.env.STAFF_ORDERS_SCREENSHOT_DIR){
     await page.screenshot({path:`${process.env.STAFF_ORDERS_SCREENSHOT_DIR}/staff-orders-320.png`,animations:'disabled'});
    }
   }
   await page.getByRole('button',{name:'Order tools',exact:true}).click();
   if (viewport.width === 320) {
    await page.setViewportSize({width:768, height:1024});
    await page.locator('#statusFilters:visible').waitFor();
    assert.ok(await page.locator('#orderTools').evaluate(tools => {
     const edge = tools.getBoundingClientRect().right;
     return document.documentElement.scrollWidth <= innerWidth + 1 &&
      [...tools.querySelectorAll('.order-filters select, .orders-bar')].every(control => control.getBoundingClientRect().right <= edge + 1);
    }), 'Expanded tablet filters and actions fit inside the toolbar');
    await page.setViewportSize(viewport);
   }
   await page.locator('#orderDispatchScope').selectOption('upcoming');
   await page.getByRole('button',{name:'Tabs',exact:true}).click();
   await page.locator('#tabsView').waitFor();
   await workspace(page,'Kitchen Diary').click();await current('Kitchen Diary');
   await page.locator('[data-panel="week"]').waitFor();
   await workspace(page,'Rota').click();await current('Rota');
   await page.locator('body[data-page="leave"] #page[aria-busy=false]').waitFor();
   await workspace(page,'Wholesale').click();await current('Wholesale');
   await page.locator('#tabsView').waitFor();
   await page.getByRole('button',{name:'Orders & dispatch',exact:true}).click();
   assert.equal(await page.locator('#orderDispatchScope').inputValue(),'upcoming');
   await page.goto(srv.base+'/orders#customers');
   await page.locator('#customersView').waitFor();
   await page.goto(srv.base+'/orders#'+sourceOrder.id);
   await page.locator('#orderDialog[open] #orderDetail').filter({hasText:'STAFF-ORDER-TEST'}).waitFor();
   await page.locator('#doneOrder').click();
   assert.equal(await page.locator('#orderDispatchScope').inputValue(),'upcoming');
   assert.deepEqual(errors,[]);
  }finally{await context.close()}
 });
}
test('an older authorized response cannot restore orders after access is revoked during a new check',{timeout:60000},async()=>{
 await setAccess(true);const context=await contextFor(STAFF,{width:1180,height:820},'dark'),page=await context.newPage();let release,arrive,held=false;const ready=new Promise(r=>arrive=r),gate=new Promise(r=>release=r);
 try{
  await page.goto(srv.base+'/orders');await page.locator('[data-order-id]').waitFor();
  await page.route('**/api/staff-orders/orders?**',async route=>{const response=await route.fetch();if(!held&&response.status()===200){held=true;arrive();await gate}await route.fulfill({response})});
  await page.locator('#refresh').click();await ready;await setAccess(false);
  await page.evaluate(()=>{dispatchEvent(new Event('blur'));dispatchEvent(new Event('focus'))});
  await page.waitForFunction(()=>document.getElementById('accessStatus').textContent.includes('do not have access'));release();
  await page.waitForTimeout(100);assert.equal(await page.locator('[data-order-id]').count(),0);assert.equal(await page.locator('#ordersContent').isVisible(),false);
 }finally{release?.();await context.close()}
});

function addFirstQueueOrder(){
 const id='WS-'+crypto.randomUUID().replaceAll('-','').toUpperCase();
 srv.sql(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
   SELECT kind,'${id}',json_set(data,'$.business','First order for the preparation queue','$.createdAt',coalesce(json_extract(data,'$.createdAt'),0)+100000),1,updated_at+100000
   FROM wholesale_preview WHERE kind='order' AND id='${sourceOrder.id}'`);
 return {id,remove:()=>srv.sql(`DELETE FROM wholesale_preview WHERE kind='order' AND id='${id}'`)};
}
const packingScript=url=>url.pathname.endsWith('/wholesale-packing.js');
const dispatchScript=url=>url.pathname.endsWith('/dispatch-queue.js');

test('staff Orders reads the active section only and downloads a parcel feature only when opened', {timeout:60000}, async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:393,height:852},'light'),page=await context.newPage();
 const reads=[],assets=[],packingAssets=[],first=addFirstQueueOrder();
 const releasePacking=Promise.withResolvers();
 page.on('request',request=>{
  const url=new URL(request.url());
  if(url.pathname.startsWith('/api/staff-orders/'))reads.push(url);
  if(/\/(?:shipping|dispatch-queue|wholesale-boxes)\.(?:js|css)$/.test(url.pathname))assets.push(url.pathname);
  if(/\/wholesale-packing\.(?:js|css)$/.test(url.pathname))packingAssets.push(url.pathname.split('/').pop());
 });
 try{
  await page.goto(srv.base+'/orders');
  await page.locator('[data-order-id]').first().waitFor();
  assert.deepEqual(reads.map(url=>url.pathname),['/api/staff-orders/orders']);
  assert.equal(reads[0].searchParams.get('view'),'queue');
  assert.equal(reads[0].searchParams.get('detail'),'first');
  assert.deepEqual(assets,[]);
  assert.deepEqual(packingAssets,[],'the narrow queue does not need packing assets');
  assert.equal(await page.locator('[data-order-id]').first().getAttribute('data-order-id'),first.id);
  await page.route(packingScript,async route=>{
   await releasePacking.promise;
   await route.continue();
  });
  await Promise.all([
   page.waitForRequest(request=>packingScript(new URL(request.url())),{timeout:10000}),
   page.locator('[data-order-id]').first().click(),
  ]);
  await page.locator('#editNote').waitFor();
  assert.equal(reads.length,1,'the first order is available while the packing feature is still downloading');
  releasePacking.resolve();
  await page.locator('#orderDetail [data-delivery-steps] ol').waitFor();
  assert.deepEqual(packingAssets.sort(),['wholesale-packing.css','wholesale-packing.js']);
  await page.locator('#doneOrder').click();
  await page.locator(`[data-order-id="${sourceOrder.id}"]`).click();
  await page.locator('#editNote').waitFor();
  assert.deepEqual(reads.slice(1).map(url=>url.pathname),['/api/staff-orders/orders/'+sourceOrder.id]);
  assert.deepEqual(assets,[]);
  for(const [view,pathname,ready] of [['customers','customers','#customerList .customer-row'],['tabs','tabs','#tabList[aria-busy=false]'],['dispatch','dispatch-queue','#dispatchView .dq:not([aria-busy])']]){
   reads.length=0;
   await page.goto(srv.base+'/orders#'+view);
   await page.locator(ready).first().waitFor();
   assert.deepEqual(reads.map(url=>url.pathname),['/api/staff-orders/'+pathname],view);
  }
  assert.deepEqual(assets.map(path=>path.split('/').pop()).sort(),['dispatch-queue.css','dispatch-queue.js']);
 }finally{releasePacking.resolve();await context.close();first.remove();}
});

test('a staff Wholesale activation burst hides immediately and loads the queue once after proof', {timeout:60000}, async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:393,height:852},'light'),page=await context.newPage();
 const checked=Promise.withResolvers(),resume=Promise.withResolvers();
 let checks=0,reads=0;
 try{
  await page.goto(srv.base+'/orders');
  await page.locator('[data-order-id]').first().waitFor();
  await page.route('**/api/auth/me',async route=>{
   if(route.request().headers()['x-sc-session-check']!=='1')return route.continue();
   checks++;
   checked.resolve();
   await resume.promise;
   await route.continue();
  });
  page.on('request',request=>{if(new URL(request.url()).pathname==='/api/staff-orders/orders')reads++;});
  const concealed=await page.evaluate(()=>{
   dispatchEvent(new Event('blur'));
   dispatchEvent(new Event('focus'));
   document.dispatchEvent(new Event('visibilitychange'));
   dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));
   dispatchEvent(new Event('online'));
   return document.documentElement.hasAttribute('data-orders-locked')&&getComputedStyle(document.querySelector('#ordersContent')).visibility==='hidden';
  });
  assert.equal(concealed,true);
  await checked.promise;
  assert.equal(reads,0,'private queue waits for the new proof');
  resume.resolve();
  await page.locator('[data-order-id]').first().waitFor();
  assert.equal(checks,1);
  assert.equal(reads,1);
 }finally{resume.resolve();await context.close();}
});

test('the desktop packing selection keeps focus while the packing asset finishes loading', {timeout:60000}, async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:1440,height:900},'light'),page=await context.newPage();
 const releasePacking=Promise.withResolvers(),first=addFirstQueueOrder();
 try{
  await page.route(packingScript,async route=>{
   await releasePacking.promise;
   await route.continue();
  });
  await Promise.all([
   page.waitForRequest(request=>packingScript(new URL(request.url())),{timeout:10000}),
   page.goto(srv.base+'/orders',{waitUntil:'domcontentloaded'}),
  ]);
  const next=page.getByRole('button',{name:'Next to pack'});
  const previous=await page.locator('#deskBusiness').textContent();
  await next.press('Enter');
  await page.waitForFunction(previous=>document.activeElement?.id==='deskBusiness'&&document.activeElement.textContent!==previous,previous);
  const selected=await page.locator('#deskBusiness').textContent();
  releasePacking.resolve();
  await page.locator('#packingDesk .wp-stages').waitFor();
  assert.equal(await page.evaluate(()=>document.activeElement?.id==='deskBusiness'&&document.activeElement.textContent),selected);
 }finally{releasePacking.resolve();await context.close();first.remove();}
});

test('Dispatch waits to check access until its prefetched public assets finish loading', {timeout:60000}, async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:393,height:852},'light'),page=await context.newPage();
 const resume=Promise.withResolvers();
 const reads=[];
 const isDispatch=entry=>new URL(entry.url()).pathname==='/api/staff-orders/dispatch-queue';
 try{
  await page.route(dispatchScript,async route=>{
   await resume.promise;
   await route.continue();
  });
  page.on('request',request=>{if(isDispatch(request))reads.push(request);});
  await Promise.all([
   page.waitForRequest(request=>dispatchScript(new URL(request.url())),{timeout:10000}),
   page.goto(srv.base+'/orders#dispatch',{waitUntil:'domcontentloaded'}),
  ]);
  await page.waitForFunction(()=>document.documentElement.hasAttribute('data-orders-locked')&&
   !document.documentElement.hasAttribute('data-sc-session-locked'));
  assert.equal(reads.length,0,'session proof does not start a speculative private read');
  await setAccess(false);
  resume.resolve();
  await page.getByText('You no longer have access to wholesale orders.').waitFor();
  assert.equal(reads.length,1,'only the current access is checked');
  assert.equal(reads[0].headers()['x-expected-user-id'],staffId);
  assert.equal(reads[0].headers()['x-expected-user-role'],'staff');
  assert.equal(await page.locator('[data-queue-order]').count(),0);
 }finally{resume.resolve();await context.close();}
});

test('a pending staff order detail cannot open after the signed-in account changes', {timeout:60000}, async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:393,height:852},'light'),page=await context.newPage();
 const received=Promise.withResolvers(),release=Promise.withResolvers(),delivered=Promise.withResolvers(),first=addFirstQueueOrder();
 try{
  await page.goto(srv.base+'/orders');
  await page.route('**/api/staff-orders/orders/'+sourceOrder.id,async route=>{
   const response=await route.fetch(),data=await response.json();
   received.resolve(data.order.customerNote);
   await release.promise;await route.fulfill({response});delivered.resolve();
  });
  await page.locator(`[data-order-id="${sourceOrder.id}"]`).click();
  assert.equal(await received.promise,'Use the side entrance.');
  await page.route('**/orders',route=>route.request().isNavigationRequest()?route.abort('aborted'):route.continue());
  const [name,value]=ADMIN.split('=');await context.addCookies([{name,value,url:srv.base}]);
  await page.evaluate(()=>{dispatchEvent(new Event('blur'));dispatchEvent(new Event('focus'));});
  await page.waitForFunction(()=>document.documentElement.hasAttribute('data-sc-session-locked')&&!document.querySelector('[data-order-id]'));
  release.resolve();await delivered.promise;
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await page.locator('#orderDialog').evaluate(dialog=>dialog.open),false);
  assert.equal(await page.locator('#orderDetail').textContent(),'');
 }finally{release.resolve();await context.close();first.remove();}
});

test('a failed dispatch recheck clears the queue and keeps it locked until a granted retry', {timeout:60000}, async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:393,height:852},'light'),page=await context.newPage();
 try{
  await page.goto(srv.base+'/orders#dispatch');
  const queue=page.getByRole('region',{name:'Dispatch queue'});
  await queue.waitFor();
  await page.waitForFunction(()=>!document.documentElement.hasAttribute('data-orders-locked')&&!document.querySelector('#ordersContent').hidden);
  await page.route('**/api/staff-orders/dispatch-queue?*',route=>route.fulfill({status:503,json:{message:'Unavailable'}}));
  await page.evaluate(()=>{dispatchEvent(new Event('blur'));dispatchEvent(new Event('focus'));});
  await page.locator('#accessStatus').filter({hasText:'Dispatch could not be verified'}).waitFor();
  assert.equal(await page.locator('[data-queue-order]').count(),0);
  assert.equal(await page.evaluate(()=>document.documentElement.hasAttribute('data-orders-locked')),true);
  await page.unroute('**/api/staff-orders/dispatch-queue?*');
  await page.getByRole('button',{name:'Try again'}).click();
  await queue.waitFor();
  await page.waitForFunction(()=>!document.documentElement.hasAttribute('data-orders-locked'));
 }finally{await context.close();}
});

test('a delayed second order does not displace a newer New order dialog', {timeout:60000}, async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:393,height:852},'light'),page=await context.newPage();
 const first=addFirstQueueOrder(),received=Promise.withResolvers(),release=Promise.withResolvers(),delivered=Promise.withResolvers();
 try{
  await page.goto(srv.base+'/orders');
  await page.route('**/api/staff-orders/orders/'+sourceOrder.id,async route=>{
   const response=await route.fetch();received.resolve();await release.promise;await route.fulfill({response});delivered.resolve();
  });
  await page.locator(`[data-order-id="${sourceOrder.id}"]`).click();await received.promise;
  await page.locator('#newOrder').click();await page.locator('#newOrderDialog[open]').waitFor();
  release.resolve();await delivered.promise;
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  assert.equal(await page.locator('#orderDialog').evaluate(dialog=>dialog.open),false);
  assert.equal(await page.locator('#newOrderDialog').evaluate(dialog=>dialog.open),true);
 }finally{release.resolve();await context.close();first.remove();}
});

test('the staff customer directory keeps keyboard focus across its periodic refresh', {timeout:40000}, async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:393,height:852},'light'),page=await context.newPage();
 try{
  await page.goto(srv.base+'/orders#customers');
  const row=page.locator('#customerList [data-customer-id]').first();
  await row.focus();
  const id=await row.getAttribute('data-customer-id'),original=await row.elementHandle();
  await page.waitForResponse(response=>new URL(response.url()).pathname==='/api/staff-orders/customers');
  await page.waitForFunction(element=>!element.isConnected,original);
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.customerId),id);
  await page.keyboard.press('Enter');
  await page.locator('#customerDialog[open]').waitFor();
 }finally{await context.close();}
});

test('customer directory search removes stale businesses and recovers an empty or failed lookup',async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:320,height:640},'light'),page=await context.newPage();
 try{
  await page.goto(srv.base+'/orders#customers');
  const search=page.locator('#customerSearch'),list=page.locator('#customerList');
  await list.locator('[data-customer-id]').first().waitFor();
  let fail=true;
  await page.route('**/api/staff-orders/customers?q=missing',route=>fail
   ?route.fulfill({status:503,json:{message:'Temporarily unavailable'}})
   :route.fulfill({json:{customers:[],more:false}}));
  await search.fill('missing');
  assert.equal(await list.locator('[data-customer-id]').count(),0,'a previous result cannot open while the query changes');
  await list.getByRole('button',{name:'Retry search'}).waitFor();
  assert.equal(await page.locator('#customerCount').innerText(),'');
  fail=false;
  await list.getByRole('button',{name:'Retry search'}).press('Enter');
  await list.getByRole('button',{name:'Clear search'}).waitFor();
  assert.equal(await search.inputValue(),'missing');
  await list.getByRole('button',{name:'Clear search'}).press('Enter');
  await list.locator('[data-customer-id]').first().waitFor();
  assert.equal(await search.evaluate(node=>node===document.activeElement),true);
 }finally{await context.close();}
});

test('keyboard focus survives a refresh of customer tabs and returns to the details opener',async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:1280,height:800},'dark'),page=await context.newPage();
 try{
  await page.clock.install();
  await page.route('**/api/staff-orders/tabs',route=>route.fulfill({json:{threshold:6000,open:[{
   customerId:'coffee-fixture',business:'Dove Coffee',grams:7000,toGo:0,ready:true,items:[],packs:7,autoTab:true,
   orders:[{id:'coffee-order',status:'Ready',grams:7000,packs:7,counts:true,createdAt:'2026-12-01T12:00:00Z',addedBy:'Automatically'}]
  }],cleared:[]}}));
  await page.goto(srv.base+'/orders#tabs');
  const row=page.locator('#tabList [data-tab]').first();
  async function refresh(){
   const before=await row.elementHandle();
   const response=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/staff-orders/tabs');
   await page.clock.fastForward(16000);
   await response;
   await page.waitForFunction(old=>!old.isConnected,before);
  }
  await row.focus();
  await refresh();
  assert.equal(await row.evaluate(node=>node===document.activeElement),true);
  await row.press('Enter');
  await page.locator('#tabDialog[open]').waitFor();
  const progress=page.locator('#tabDetail').getByRole('progressbar',{name:'Tab weight'});
  assert.equal(await progress.getAttribute('aria-valuenow'),await progress.getAttribute('aria-valuemax'));
  assert.equal(await progress.getAttribute('aria-valuetext'),'7 kg of 6 kg');
  await refresh();
  await page.keyboard.press('Escape');
  await page.waitForFunction(()=>document.activeElement?.dataset.tab==='coffee-fixture');
 }finally{await context.close();}
});

for(const [action,method,suffix,width,outcome] of [
 ['save','PATCH','',390,'success'],['save','PATCH','',1440,'failure'],
 ['tab','PUT','/tab',390,'success'],['bags','PUT','/lines',1440,'success'],
]){
 test(`staff order ${action} ${outcome} stays with the original drawer at ${width}px`,{timeout:60000},async()=>{
  await setAccess(true);
  const context=await contextFor(STAFF,{width,height:850},'light'),page=await context.newPage();
  const first=addFirstQueueOrder(),received=Promise.withResolvers(),release=Promise.withResolvers();
  async function open(id){
   await page.locator(`[data-order-id="${id}"]`).click();
   if(width>=1280)await page.locator('#packingDesk').getByRole('button',{name:'Open order'}).click();
   await page.locator('#orderDialog[open] .detail-id').filter({hasText:id}).waitFor();
  }
  try{
   await page.goto(srv.base+'/orders');
   await open(first.id);
   const path='/api/staff-orders/orders/'+first.id+suffix;
   await page.route('**'+path,async route=>{
    if(route.request().method()!==method)return route.continue();
    const response=outcome==='success'?await route.fetch():null;
    if(response)assert.ok(response.ok(),await response.text());
    received.resolve();await release.promise;
    if(response)await route.fulfill({response});
    else await route.fulfill({status:503,json:{message:'The previous order could not be saved.'}});
   });
   if(action==='save'){
    await page.locator('#editNote').fill('Note for the first order');
    await page.getByRole('button',{name:'Save',exact:true}).press('Enter');
   }else if(action==='tab')await page.locator('#tabToggle').press('Enter');
   else{
    await page.locator('#changeBags').click();
    await page.locator('#orderEdit .no-line input[type="number"]').first().fill('3');
    await page.locator('#saveAmend').press('Enter');
   }
   await received.promise;
   await page.locator('#doneOrder').click();await open(sourceOrder.id);
   await page.locator('#editNote').fill('Independent second order draft');
   const finished=page.waitForEvent('requestfinished',request=>request.method()===method&&new URL(request.url()).pathname===path);
   release.resolve();await finished;
   await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   assert.equal(await page.locator('#orderDialog .detail-id').textContent(),sourceOrder.id);
   assert.equal(await page.locator('#editNote').inputValue(),'Independent second order draft');
   assert.equal(await page.locator('#editError').isVisible(),false);
   assert.equal(await page.locator('#editNote').evaluate(input=>input===document.activeElement),true);
   if(outcome==='success'){
    await page.locator('#doneOrder').click();await open(first.id);
    if(action==='tab')assert.equal(await page.locator('#tabToggle').innerText(),'Take off tab');
    else if(action==='bags')assert.equal(await page.locator('#orderDetail .w-pack-quantity b').first().innerText(),'3');
    else assert.equal(await page.locator('#editNote').inputValue(),'Note for the first order');
   }
  }finally{release.resolve();await context.close();first.remove();}
 });
}

test('Staff amendments retain saved 500 g bags and grinds without offering retired options on new lines',{timeout:60000},async()=>{
 await setAccess(true);
 const first=addFirstQueueOrder(),context=await contextFor(STAFF,{width:390,height:844},'light');
 try{
  srv.sql(`UPDATE wholesale_preview SET data=json_set(data,
   '$.lines[0].pack','half','$.lines[0].packLabel','500 g bag','$.lines[0].grams',500,
   '$.lines[1].pack','half','$.lines[1].packLabel','500 g bag','$.lines[1].grams',500,
   '$.lines[1].productId','retired-roast','$.lines[1].grindLabel','Old cafetiere','$.grams',26000)
   WHERE kind='order' AND id='${first.id}'`);
  const page=await context.newPage(),errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(srv.base+'/orders#'+first.id);
  await page.locator('#changeBags').click();
  const editor=page.locator('#orderEdit');
  for(const n of [1,2]){
   const size=editor.getByLabel('Bag size for coffee '+n);
   assert.equal(await size.inputValue(),'half');
   assert.equal(await size.locator('option:checked:disabled').textContent(),'500 g');
  }
  assert.equal(await editor.getByLabel('Grind for coffee 2').locator('option:checked').textContent(),'Old cafetiere');
  assert.equal(await editor.locator('#amendTotals').textContent(),'52 bags · 26 kg');
  await editor.getByRole('button',{name:'Add another coffee'}).click();
  assert.notEqual(await editor.locator('#amendCoffee-3').inputValue(),'retired-roast');
  assert.equal(await editor.getByLabel('Bag size for coffee 3').locator('option[value=half]').count(),0);
  await editor.getByRole('button',{name:'Remove coffee 3'}).click();
  await editor.getByLabel('Bags of coffee 1').fill('48');
  assert.equal(await editor.locator('#amendTotals').textContent(),'50 bags · 25 kg');
  const [response]=await Promise.all([
   page.waitForResponse('**/api/staff-orders/orders/'+first.id+'/lines'),
   editor.locator('#saveAmend').click(),
  ]);
  assert.ok(response.ok(),await response.text());
  const {order}=await response.json();
  assert.equal(order.grams,25000);
  assert.deepEqual(order.lines.map(line=>line.pack),['half','half']);
  assert.deepEqual(errors,[]);
 }finally{await context.close();first.remove();}
});

test('a refused order save keeps its draft and keyboard retry in the current drawer',{timeout:60000},async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:390,height:844},'light'),page=await context.newPage(),first=addFirstQueueOrder();
 const received=Promise.withResolvers(),release=Promise.withResolvers();let writes=0;
 try{
  await page.route('**/api/staff-orders/orders/'+first.id,async route=>{
   if(route.request().method()!=='PATCH')return route.continue();
   if(++writes>1)return route.continue();
   received.resolve();await release.promise;
   await route.fulfill({status:503,json:{message:'Try saving the order again.'}});
  });
  await page.goto(srv.base+'/orders#'+first.id);
  const save=page.locator('#saveOrder'),note=page.locator('#editNote');
  await note.fill('Note retained for retry');await save.press('Enter');await received.promise;
  assert.ok(await note.isDisabled());
  await page.keyboard.press('Enter');assert.equal(writes,1);
  release.resolve();await page.locator('#editError').filter({hasText:'Try saving the order again.'}).waitFor();
  assert.equal(await note.inputValue(),'Note retained for retry');
  assert.ok(await note.isEnabled());assert.ok(await save.evaluate(button=>button===document.activeElement));
  await page.keyboard.press('Enter');
  await page.waitForFunction(()=>document.querySelector('#toast')?.textContent.includes('First order'));
  assert.equal(writes,2);
  assert.equal((await call('GET','/api/staff-orders/orders/'+first.id,undefined,STAFF)).data.order.note,'Note retained for retry');
 }finally{release.resolve();await context.close();first.remove();}
});

test('a conflicting order edit retains the draft through reload failure and opens the newer record on request',{timeout:60000},async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:390,height:844},'light'),page=await context.newPage(),first=addFirstQueueOrder();
 const path='/api/staff-orders/orders/'+first.id;
 try{
  await page.goto(srv.base+'/orders#'+first.id);
  const note=page.locator('#editNote'),save=page.locator('#saveOrder'),error=page.locator('#editError');
  await note.fill('My unsaved note');
  const {order}=(await call('GET',path,undefined,STAFF)).data;
  await call('PATCH',path,{ifVersion:order.version,status:order.status,note:'New note from another staff member'},STAFF);
  await save.press('Enter');await error.waitFor();
  assert.equal(await note.inputValue(),'My unsaved note','a conflict preserves my note');
  const reload=page.getByRole('button',{name:'Discard draft and reload'});
  assert.ok(await save.isDisabled());
  await page.route('**'+path,route=>route.fulfill({status:503,json:{message:'Could not read the order.'}}),{times:1});
  await reload.press('Enter');await error.filter({hasText:'Could not read the order.'}).waitFor();
  assert.equal(await note.inputValue(),'My unsaved note');
  assert.ok(await reload.evaluate(button=>button===document.activeElement));
  await reload.press('Enter');
  await page.waitForFunction(()=>document.querySelector('#editNote')?.value==='New note from another staff member');
  assert.equal(await save.isEnabled(),true);
  assert.ok(await save.evaluate(button=>button===document.activeElement));
 }finally{await context.close();first.remove();}
});

test('a connected Orders tab reuses a verified queue, responds to live changes and drops a revoked grant', {timeout:60000}, async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:393,height:852},'light');
 await context.addInitScript(()=>{
  const interval=window.setInterval.bind(window);
  window.setInterval=(fn,ms,...args)=>{
   if(ms===15000)window.orderGuard=fn;
   return interval(fn,ms,...args);
  };
 });
 try{
  const page=await context.newPage(),requests=[];
  const queue=entry=>new URL(entry.url()).pathname==='/api/staff-orders/orders';
  page.on('request',r=>{if(queue(r))requests.push(r);});
  await page.goto(srv.base+'/orders');
  const row=page.locator('[data-order-id]').first();
  await row.waitFor();
  await page.waitForFunction(()=>window.SC?.live().open()&&window.orderGuard);
  await row.evaluate(el=>{window.currentRow=el;});
  const proof=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/auth/me'&&r.request().headers()['x-sc-order-access']==='1');
  await page.evaluate(()=>SC.ensureSession({force:true}));
  assert.equal((await proof).headers()['x-sc-order-access'],'1');
  await page.evaluate(()=>window.orderGuard());
  await page.waitForTimeout(750);
  assert.equal(requests.length,1,'no repeated queue GET on a healthy line with recent proof');
  const unchanged=page.waitForResponse(queue);
  await call('POST','/api/admin/users',{name:'Orders observer',username:'orders.observer',role:'staff',password:'temporary-password'});
  const checked=await unchanged;
  assert.equal(checked.request().headers()['x-sc-order-revision'],checked.headers()['x-sc-order-revision']);
  assert.deepEqual(await checked.json(),{unchanged:true});
  await page.locator('#orderList[aria-busy="false"]').waitFor();
  assert.equal(await row.evaluate(el=>el===window.currentRow),true,'an unrelated update leaves the existing row in place');
  await row.click();
  await page.locator('#editNote').fill('editing while access changes');
  await setAccess(false);
  await page.evaluate(()=>SC.ensureSession({force:true}));
  await page.locator('#accessStatus').filter({hasText:'do not have access'}).waitFor();
  assert.equal(await page.locator('[data-order-id]').count(),0);
  assert.equal(await page.locator('#orderDetail').innerText(),'');
 }finally{await context.close();}
});

test('Orders applies live row replacements and falls back to a fresh page on corrupt wire data', {timeout:60000}, async()=>{
 await setAccess(true);
 const context=await contextFor(STAFF,{width:393,height:852},'light'),first=addFirstQueueOrder();
 try{
  const page=await context.newPage(),path='/api/staff-orders/orders/'+first.id;
  const queue=entry=>new URL(entry.url()).pathname==='/api/staff-orders/orders';
  let order=(await call('GET',path,undefined,STAFF)).data.order;
  async function edit(note){
   order=(await call('PATCH',path,{ifVersion:order.version,status:order.status,note},STAFF)).data.order;
  }
  await page.goto(srv.base+'/orders');
  await page.locator('[data-order-id="'+first.id+'"]').waitFor();
  await page.waitForFunction(()=>window.SC?.live().open());
  const stationary=page.locator('[data-order-id="'+sourceOrder.id+'"]');
  await stationary.evaluate(node=>{window.untouchedOrder=node;});
  const firstVersion=order.version+1;
  const updated=page.waitForResponse(async response=>{
   if(!queue(response)||!response.ok())return false;
   const data=await response.json();
   return (data.orderDelta?.rows||data.orders||[]).some(o=>o.id===first.id&&o.version===firstVersion);
  });
  await edit('First replacement');
  const live=await updated,reply=await live.json();
  assert.ok(reply.orderDelta.rows.some(Number.isInteger));
  assert.ok(reply.orderDelta.rows.some(o=>o.id===first.id&&o.note==='First replacement'));
  await page.locator('#orderList[aria-busy="false"]').waitFor();
  await page.locator('[data-order-id="'+first.id+'"]').filter({hasText:'First replacement'}).waitFor();
  assert.equal(await stationary.evaluate(node=>node===window.untouchedOrder),true,'verified deltas keep untouched orders mounted');
  // A coalesced live hint may check the same queue again before the second edit lands.
  // Only corrupt that edit's delta, and only accept its subsequent unconditional retry.
  const nextVersion=order.version+1;
  const replacement=o=>o.id===first.id&&o.version===nextVersion&&o.note==='Verified replacement';
  let tampered=false;
  const recovered=page.waitForRequest(r=>tampered&&r.url()===live.url()&&r.method()==='GET'&&!r.headers()['x-sc-order-revision']);
  await page.route(live.url(),async route=>{
   if(tampered||!route.request().headers()['x-sc-order-revision'])return route.continue();
   const response=await route.fetch();
   if(!response.ok())return route.fulfill({response});
   const json=await response.json(),row=json.orderDelta?.rows.find(replacement);
   if(!row||tampered)return route.fulfill({response});
   row.note='Mismatched data';tampered=true;
   await route.fulfill({response,json});
  });
  await edit('Verified replacement');
  const recovery=await (await recovered).response();
  assert.ok(recovery?.ok());
  const canonical=await recovery.json();
  assert.equal(tampered,true);
  assert.ok(canonical.orders.some(o=>o.id===first.id&&o.note==='Verified replacement'));
  assert.ok(canonical.orders.some(replacement));
  await page.locator('#orderList[aria-busy="false"]').waitFor();
  await page.locator('[data-order-id="'+first.id+'"]').click();
  assert.equal(await page.locator('#editNote').inputValue(),'Verified replacement');
 }finally{await context.close();first.remove();}
});
