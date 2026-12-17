import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { products } from '../src/wholesale/catalogue.js';
import { admin, wholesale, startEditorFixture, openLocalBrowser } from './editor-integration-fixture.mjs';

const business='north-quay', consumer='juniper', second='6b7fe45e-7727-42ea-8204-43a15cb58281', order='WS-'+'A'.repeat(32);
const account='/api/admin/crm/customers/wholesale%3A'+business+'/account';
const retail='/api/admin/crm/customers/consumer%3A'+consumer+'/account';
const ukCalendar=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/London',year:'numeric',month:'2-digit',day:'2-digit'});
const dayAt=n=>new Date(Date.parse(ukCalendar.format(Date.now())+'T12:00:00Z')+n*86400000).toISOString().slice(0,10);

test('Admin manages one branch-scoped account, previews schedule changes and keeps customer sources separate',async t=>{
  const f=await startEditorFixture();
  t.after(()=>f.stop());
  const call=(p,m,b)=>f.request(admin,p,m,b,f.cookie);
  const ok=async(p,m,b)=>{const r=await call(p,m,b);const value=await r.json();assert.ok(r.ok,p+' '+JSON.stringify(value));return value;};
  const db=await f.runtime.getD1Database('DB');
  assert.notEqual((await call(account)).status,200);
  for(const k of ['workspace','customers','sources.wholesale','sources.consumer','activity','insights',...['tasks','prices','standing','billing','people','onboarding','service','preferences'].map(id=>'account.'+id)])await ok('/api/admin/crm/features/'+k,'PUT',{enabled:true});
  await db.prepare('UPDATE crm_sources SET generation=1,active_generation=1,last_sync_at=?').bind(Date.now()).run();
  const branch={id:second,name:'Market Hall',address:'18 Market Lane',postcode:'NR2 1AA',contact:'Jules Reed',phone:'',deliveryNotes:'Use the goods entrance before 10 am.'};
  const b={business:'North Quay Coffee',status:'Active',note:'',contact:'Mara Ellis',email:'hello@northquay.example',accountsEmail:'accounts@northquay.example',address:'4 Quayside Walk',postcode:'NR1 1AA',paymentTerms:'net-30',deliveryNotes:'Ring the bell at the side entrance.',locations:[{...branch,id:'primary',name:'Riverside'},branch]};
  const lines=[{productId:'brazil',title:'Brazil Fazenda Bom Jesus Natural',pack:'kilo',packLabel:'1 kg bag',grind:'beans',grindLabel:'Beans',quantity:12,price:1800,grams:1000}];
  const upcoming={customerId:business,business:b.business,delivery:'Delivery',locationId:second,locationSnapshot:branch,dispatchDate:dayAt(4),date:dayAt(0),standing:{every:1,seriesId:order,run:3},status:'New',preview:false,lines,createdAt:Date.now(),totalPence:22344};
  async function store(kind,id,data){await db.prepare('INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES(?,?,?,1,?)').bind(kind,id,JSON.stringify(data),Date.now()).run();}
  await store('customer',business,b);await store('order',order,upcoming);
  const privateCoffee={...products[0],id:'north-quay-espresso',name:'Quayside Espresso',title:'Quayside Espresso',whiteLabel:[business],customerOnly:true};
  await store('catalogue',privateCoffee.id,{product:privateCoffee,prices:privateCoffee.prices,active:true});
  const history={reference:'NQ-1042',status:'Dispatched',totalPence:21600,at:Date.now()-7*86400000,test:false,netPaidPence:null,payment:'unverified'};
  for(const [source,id,name,email,net,orders] of [['wholesale',business,b.business,b.email,172800,[history]],['consumer',consumer,'Juniper Lane','juniper@example.test',null,[{...history,reference:'SC-821D',test:true,status:'Delivered',deliveredAt:Date.now()}]]]){
    await db.prepare('INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,last_order_at,net_paid_pence,outstanding_pence,orders_json) VALUES(?,1,?,?,?,?,?,?,?,?,?,?)').bind(source,id,name,name.toLowerCase(),email,'active',source==='wholesale'?8:1,orders[0].at,net,source==='wholesale'?21600:null,JSON.stringify(orders)).run();
  }
  const previous='WS-'+'C'.repeat(32);
  await store('order',previous,{...upcoming,standing:null,status:'Dispatched',dispatchDate:dayAt(-7),reference:history.reference});
  const invoice={orderId:previous,customerId:business,orderReference:history.reference,invoiceDate:dayAt(-7),supplyDate:dayAt(-7),dueDate:dayAt(23),seller:{legalName:'Strangers Coffee Company',address:'Norwich',vatNumber:'',companyNumber:'',email:'',phone:''},billTo:{name:b.business,address:b.address,postcode:b.postcode,vatNumber:''},deliveryLocation:branch,priceBasis:'inclusive',paymentTerms:{id:'net-30',label:'30 days from invoice',note:''},paymentInstructions:'Pay by bank transfer.',totals:{netPence:21600,vatPence:0,grossPence:21600},lines:[{kind:'coffee',description:lines[0].title,quantity:12,unitPricePence:1800,rateId:'zero',rateLabel:'Zero rate',vatBasisPoints:0,netPence:21600,vatPence:0,grossPence:21600,packLabel:'1 kg',grindLabel:'Beans'}],vatBreakdown:[{rateId:'zero',label:'Zero rate',basisPoints:0,netPence:21600,vatPence:0,grossPence:21600}]};
  await db.prepare('INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by) VALUES(?,?,?,?,?,?,?)').bind('SC-1042',previous,business,'fixture-invoice',JSON.stringify(invoice),Date.now(),'Local reviewer').run();
  const ids={};
  async function record(kind,title,details,path=account){
    const id=kind==='preferences'?'preferences':crypto.randomUUID();ids[title]=id;
    await ok(path+'/records/'+id,'PUT',{kind,title,branch:'all',revision:0,complete:false,...details});return id;
  }
  const task='Confirm the winter espresso order';
  await record('task',task,{owner:'Mara Ellis',branch:second,due:dayAt(0),detail:'Confirm the opening-week volume with the buyer.'});
  const overdueTask='Confirm delivery instructions for the opening-week coffee order';
  const laterTask='Plan the spring coffee tasting';
  const completedTask='Record the first dispatch';
  await record('task',overdueTask,{owner:'Jules Reed',branch:second,due:dayAt(-2)});
  await record('task',laterTask,{owner:'Mara Ellis',due:dayAt(15)});
  await record('task',completedTask,{branch:'primary',complete:true});
  await record('contact','Mara Ellis',{role:'Purchasing',email:'mara@northquay.example',locations:['all']});
  const jules=await record('contact','Jules Reed',{role:'Delivery',email:'jules@northquay.example',locations:[second],detail:'Call before a delivery exception.'});
  const retired='456c5a12-c96a-4e32-9bf8-8fe6e2fe397c';
  await db.prepare("UPDATE crm_account_records SET extra=json_set(extra,'$.locations',json(?)) WHERE id=?")
    .bind(JSON.stringify([second,retired]),jules).run();
  await record('contact','Robin Gray',{role:'Billing',email:b.accountsEmail,locations:['all']});
  await record('onboarding','Market Hall espresso programme',{stage:'Tasting',sample:'Brazil Fazenda Bom Jesus Natural',feedback:'Sweet with milk. The team preferred the shorter espresso recipe.',owner:'Alex Hart',due:dayAt(3),branch:second,detail:'Agree the opening blend and weekly volume.'});
  await record('equipment','La Marzocco Linea PB',{owner:'Alex Hart',due:dayAt(21),lastService:dayAt(-160),serial:'NQ-018',branch:second,detail:'Two-group espresso machine'});
  await record('training','Dialling in the house espresso',{owner:'Fran Cole',trainee:'Opening team',due:dayAt(6),branch:second,detail:'Dose, yield and milk texture.'});
  await record('preferences','Coffee preferences',{coffee:'Brazil Fazenda Bom Jesus Natural',grind:'Whole bean',bag:'250 g'},retail);
  const unrelatedStage={kind:'onboarding',branch:'primary',title:'First delivery',owner:'Alex Hart',stage:'First order',due:dayAt(1),revision:0,complete:false};
  assert.equal((await call(account+'/records/'+crypto.randomUUID(),'PUT',unrelatedStage)).ok,false);
  const initial=await ok(account);
  const agreement={revision:initial.wholesale.version,pack:'kilo',from:dayAt(0),pence:1690,productId:'brazil'};
  await ok(account+'/price','PUT',agreement);
  assert.equal((await call(account+'/price','PUT',agreement)).status,409);
  const future={...agreement,revision:agreement.revision+1,from:dayAt(30),pence:1750};
  await ok(account+'/price','PUT',future);
  const fresh=await ok(account);
  assert.equal(fresh.wholesale.coffees.find(c=>c.id==='brazil').prices.kilo,1690);
  assert.equal(JSON.parse(await db.prepare("SELECT data FROM wholesale_preview WHERE kind='order' AND id=?").bind(order).first('data')).lines[0].price,1800);
  assert.ok(fresh.wholesale.coffees.some(p=>p.id===privateCoffee.id&&p.privateLabel));
  const wholesaleList=await ok('/api/admin/wholesale/customers');
  assert.equal(wholesaleList.customers.find(c=>c.id===business).crmProfile,true);
  assert.equal((await ok(retail)).lastFulfilled,null);
  assert.equal((await call(retail+'/records/'+crypto.randomUUID(),'PUT',{kind:'contact',branch:'all'})).ok,false);
  assert.equal((await call(account+'/standing','POST',{order,branch:'primary',revision:1,action:'skip'})).status,404);
  assert.ok((await call('/api/admin/wholesale/invoices/'+fresh.wholesale.invoices[0].seq+'/pdf')).headers.get('content-type').includes('pdf'));
  const expected=await ok(account+'/standing','POST',{order,branch:second,revision:1,action:'skip'});
  assert.equal(expected.next,dayAt(11));
  const overview=await ok('/api/admin/overview');assert.ok(overview.attention.some(r=>r.title===task&&r.detail.includes('Market Hall')));
  const browser=await chromium.launch(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{});
  t.after(()=>browser.close());
  const output=process.env.CRM_REVIEW_SCREENSHOTS;
  if(output) await mkdir(output,{recursive:true});
  for(const [layout,width,height] of [['desktop',1440,980],['phone',390,844]]){
    const context=await openLocalBrowser(f,browser,{width,height},true,{hasTouch:layout==='phone'});
    const page=await context.newPage();page.setDefaultTimeout(10000);
    await page.emulateMedia({colorScheme:layout==='phone'?'dark':'light'});
    const jsErrors=[];page.on('pageerror',e=>jsErrors.push(e.message));
    const go=(id)=>page.goto(admin+'/#crm/customers/'+encodeURIComponent(id));
    const nav=page.getByRole('navigation',{name:'Account sections'});
    const chooseTab=async label=>layout==='phone'?page.getByLabel('Account section',{exact:true}).selectOption(label):nav.getByRole('button',{name:label,exact:true}).click();
    async function snap(name){
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),layout+' '+name+' fits the viewport');
      if(output){await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:output+'/'+layout+'-'+name+'.png',animations:'disabled'});}
    }
    await go('wholesale:'+business);await page.locator('.ac-workspace').waitFor();
    await page.getByText(task,{exact:true}).waitFor();await snap('account');
    if(layout==='phone'){
      await page.setViewportSize({width:320,height:844});
      await snap('account-320');
      await page.setViewportSize({width,height});
    }
    const dueActions=page.getByRole('list',{name:'Due in the next seven days or overdue'});
    assert.deepEqual(await dueActions.locator('strong').allTextContents(),[overdueTask,task,'Market Hall espresso programme','Dialling in the house espresso']);
    await dueActions.getByText('Overdue',{exact:true}).waitFor();
    await dueActions.getByText('Due today',{exact:true}).waitFor();
    const onboarding=dueActions.getByRole('listitem').filter({hasText:'Market Hall espresso programme'});
    await onboarding.getByText('Onboarding',{exact:true}).waitFor();
    await page.getByRole('list',{name:'Later tasks'}).getByText(laterTask,{exact:true}).waitFor();
    const completed=page.locator('.ac-completed-tasks summary');
    assert.equal(await page.getByRole('button',{name:'View '+completedTask}).count(),0);
    await completed.click();
    await page.getByRole('button',{name:'View '+completedTask}).waitFor();
    await page.getByLabel('Location',{exact:true}).selectOption(second);
    assert.equal(await completed.count(),0);
    await page.getByLabel('Location',{exact:true}).selectOption('all');
    await page.getByRole('button',{name:'View '+completedTask}).waitFor();
    await completed.click();
    const review=page.getByRole('button',{name:'Review '+overdueTask,exact:true});
    await review.click();
    const taskDialog=page.getByRole('dialog',{name:'Edit task'});
    assert.equal(await taskDialog.getByLabel('Task',{exact:true}).inputValue(),overdueTask);
    await snap('account-review');
    if(layout==='phone'){
      await taskDialog.getByLabel('Mark complete').check();
      await taskDialog.getByRole('button',{name:'Save changes'}).click();
      await page.getByText('Changes saved.',{exact:true}).waitFor();
      assert.equal(await completed.evaluate(node=>node===document.activeElement),true);
      assert.equal(await review.count(),0);
      await completed.click();
      await page.getByRole('button',{name:'View '+overdueTask,exact:true}).waitFor();
    }else{
      await taskDialog.getByRole('button',{name:'Cancel',exact:true}).click();
      assert.equal(await review.evaluate(node=>node===document.activeElement),true);
    }
    for(const [label,name] of [['Coffee & orders','coffee'],['Billing & delivery','billing'],['People','people'],['Onboarding','onboarding'],['Service & training','service'],['History','history']]){
      await chooseTab(label);await snap(name);
      if(name==='coffee'){
        await page.getByRole('button',{name:'Change this dispatch'}).click();
        const d=page.getByRole('dialog');await d.getByLabel('Change',{exact:true}).selectOption('pause');await d.getByLabel('Reopens on').fill(dayAt(12));
        await d.getByRole('button',{name:'Preview change'}).click();await d.getByRole('button',{name:'Confirm change'}).waitFor();
        await snap('standing-preview');await d.getByRole('button',{name:'Cancel',exact:true}).click();
        // The same order, now packed as a bike pickup, needs a different closure warning.
        await db.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.delivery','Local bike delivery','$.status','Ready') WHERE id=?").bind(order).run();
        try {
          await page.reload();await page.locator('.ac-workspace').waitFor();await chooseTab('Coffee & orders');
          await page.getByRole('button',{name:'Change this dispatch'}).click();
          await d.getByLabel('Change',{exact:true}).selectOption('pause');await d.getByLabel('Reopens on').fill(dayAt(12));
          await d.getByRole('button',{name:'Preview change'}).click();
          await d.getByText(/Confirming withdraws the bike pickup.*mark the order Ready again/).waitFor();
          await snap('bike-closure-preview');
          await d.getByRole('button',{name:'Cancel',exact:true}).click();
        } finally {
          await db.prepare("UPDATE wholesale_preview SET data=? WHERE id=?").bind(JSON.stringify(upcoming),order).run();
          await page.reload();await page.locator('.ac-workspace').waitFor();
        }
      }
      if(name==='people'){
        const contact=page.locator('.ac-row').filter({hasText:'Jules Reed'});
        await contact.getByText('Market Hall · Former location',{exact:true}).waitFor();
        assert.equal(await contact.getByText('Call before a delivery exception.',{exact:true}).count(),1);
        assert.equal(await contact.getByRole('link',{name:'jules@northquay.example'}).getAttribute('href'),'mailto:jules%40northquay.example');
        await contact.getByRole('button',{name:'Edit'}).click();
        const dialog=page.getByRole('dialog',{name:'Edit contact'});
        const removeFormer=dialog.getByRole('checkbox',{name:'Remove former location assignments'});
        await dialog.getByLabel('Notes').fill('Call the branch about delivery exceptions.');
        await dialog.getByRole('button',{name:'Save changes'}).click();
        assert.equal(await removeFormer.evaluate(input=>input.validity.valueMissing),true);
        assert.deepEqual((await ok(account)).records.find(r=>r.id===jules).extra.locations,[second,retired]);
        const whole=dialog.getByRole('checkbox',{name:'Whole account'});
        const market=dialog.getByRole('checkbox',{name:'Market Hall'});
        const riverside=dialog.getByRole('checkbox',{name:'Riverside'});
        await whole.check();assert.equal(await market.isChecked(),false);
        await riverside.check();assert.equal(await whole.isChecked(),false);
        await market.check();assert.equal(await riverside.isChecked(),true);
        if(layout==='phone'){
          await riverside.uncheck();
          await removeFormer.check();
          await dialog.getByRole('button',{name:'Save changes'}).click();
          await contact.getByText('Call the branch about delivery exceptions.',{exact:true}).waitFor();
          assert.deepEqual((await ok(account)).records.find(r=>r.id===jules).extra.locations,[second]);
        }else await dialog.getByRole('button',{name:'Cancel'}).click();
        await page.getByLabel('Location',{exact:true}).selectOption('primary');
        assert.equal(await page.getByText('Jules Reed',{exact:true}).count(),0);
        const title='Weekend buyer ('+layout+')';
        await page.getByRole('button',{name:'Add contact'}).click();
        const add=page.getByRole('dialog',{name:'Add contact'});
        const primary=add.getByRole('checkbox',{name:'Riverside'});
        assert.equal(await primary.isChecked(),true);
        await add.getByLabel('Full name').fill(title);
        await primary.uncheck();
        await add.getByRole('button',{name:'Save changes'}).click();
        assert.equal(await add.getByRole('checkbox',{name:'Whole account'}).evaluate(input=>input.validity.customError),true);
        assert.equal(await add.getByLabel('Full name').inputValue(),title);
        await primary.check();
        await add.getByRole('button',{name:'Save changes'}).click();
        const savedContact=page.locator('.ac-row').filter({hasText:title});
        await savedContact.getByText('No email recorded',{exact:true}).waitFor();
        assert.deepEqual((await ok(account)).records.find(r=>r.title===title).extra.locations,['primary']);
        await page.getByLabel('Location',{exact:true}).selectOption(second);
        assert.equal(await savedContact.count(),0);
        await page.getByLabel('Location',{exact:true}).selectOption('all');
      }
    }
    await go('consumer:'+consumer);await chooseTab('Coffee preferences');
    await page.getByText('Whole bean',{exact:true}).waitFor();await snap('consumer');
    await page.goto(admin+'/#overview');await page.getByText(task,{exact:true}).waitFor();await snap('admin-today');
    assert.deepEqual(jsErrors,[]);
    if(layout==='phone'){
      await page.getByText(task,{exact:true}).click();
      const d=page.getByRole('dialog');await d.getByLabel('Mark complete').check();await d.getByRole('button',{name:'Save changes'}).click();
      await page.getByText('Changes saved.',{exact:true}).waitFor();
      assert.equal((await ok('/api/admin/overview')).attention.some(r=>r.title===task),false);
      assert.ok((await ok(account)).records.find(r=>r.id===ids[task]).complete);
    }
    await context.close();
  }
  const once={order,branch:second,revision:1,action:'once',quantities:[14]};
  const preview=await ok(account+'/standing','POST',once);await ok(account+'/standing','POST',{...once,...preview,confirm:true});
  const changed=JSON.parse(await db.prepare("SELECT data FROM wholesale_preview WHERE kind='order' AND id=?").bind(order).first('data'));
  assert.equal(changed.lines[0].quantity,14);assert.equal(changed.repeatLines[0].quantity,12);assert.equal(changed.lines[0].price,1800);
  const pause={order,branch:second,revision:2,action:'pause',resume:dayAt(12)};
  const afterPause=await ok(account+'/standing','POST',pause);
  assert.equal(afterPause.next,dayAt(18));await ok(account+'/standing','POST',{...pause,...afterPause,confirm:true});
  const skip={order,branch:second,revision:3,action:'skip'};
  const afterSkip=await ok(account+'/standing','POST',skip);await ok(account+'/standing','POST',{...skip,...afterSkip,confirm:true});
  const next=(await ok(account)).wholesale.standing[0];
  assert.equal(next.date,afterSkip.next);assert.equal(next.lines[0].quantity,12);
  const successor=JSON.parse(await db.prepare("SELECT data FROM wholesale_preview WHERE kind='order' AND id=?").bind(next.id).first('data'));
  assert.equal(successor.lines[0].price,1690);
  const commerce=(await ok(account)).wholesale;
  await ok(account+'/billing','PUT',{revision:commerce.version,email:'newbilling@example.test',terms:'net-14',note:'',noInvoice:false});
  await ok(account+'/address','PUT',{revision:commerce.version+1,branch:second,address:'21 Market Lane',postcode:'NR2 2AA',notes:'Side door',makeDefault:true});
  assert.equal((await ok(account)).wholesale.defaultLocation,second);
  const booked=JSON.parse(await db.prepare("SELECT data FROM wholesale_preview WHERE kind='order' AND id=?").bind(order).first('data'));
  assert.equal(booked.locationSnapshot.address,branch.address);
  assert.equal((await ok(account)).wholesale.locations.find(l=>l.id===second).address,'21 Market Lane');
  assert.equal(await db.prepare('SELECT count(*) n FROM crm_delivery_outbox').first('n'),0);
  const bike='WS-'+'B'.repeat(32);
  await store('order',bike,{...upcoming,delivery:'Local bike delivery',status:'Ready',standing:{...upcoming.standing,seriesId:bike},packedLines:[0],bikeParcel:{boxes:2,weightGrams:12300}});
  await db.prepare(`INSERT INTO bike_courier_notifications(order_id,kind,recipient,parameters,state,next_at,created_at,updated_at,attempts)
    VALUES(?,'ready','+447700900111','[]','accepted',0,?,?,1)`).bind(bike,Date.now(),Date.now()).run();
  const bikePause={...pause,order:bike,revision:1};
  const bikePreview=await ok(account+'/standing','POST',bikePause);
  assert.deepEqual(bikePreview,{next:dayAt(18),bikePickupPaused:true});
  const bikeResult=await ok(account+'/standing','POST',{...bikePause,next:bikePreview.next,confirm:true});
  assert.match(bikeResult.warning,/courier may already have been told to collect/);
  const savedBike=JSON.parse(await db.prepare("SELECT data FROM wholesale_preview WHERE kind='order' AND id=?").bind(bike).first('data'));
  assert.equal(savedBike.status,'Preparing');
  assert.deepEqual(savedBike.packedLines,[0]);
  assert.deepEqual(savedBike.bikeParcel,{boxes:2,weightGrams:12300});
  await ok('/api/admin/crm/features/account.people','PUT',{enabled:false});
  assert.equal((await ok(account)).records.some(r=>r.kind==='contact'),false);
  assert.equal((await call(account+'/records/'+crypto.randomUUID(),'PUT',{kind:'contact',branch:'all',revision:0,complete:false,title:'Contact',role:'Billing',locations:['all']})).status,409);
  await ok('/api/admin/crm/features/sources.wholesale','PUT',{enabled:false});
  assert.equal((await call(account)).ok,false);
});

test('a wholesale buyer sees the agreed bag price in checkout and a live consumer retains confirmed fulfilment evidence',async t=>{
  const f=await startEditorFixture({bindings:{CRM_CONSUMER_LIVE:{type:'text',value:'1'}}});t.after(()=>f.stop());
  const db=await f.runtime.getD1Database('DB');
  const request=(path,method,body)=>f.request(admin,path,method,body,f.cookie);
  const shop=(path,method,body,session)=>f.request(wholesale,'/api/wholesale/'+path,method,body,session);
  const credentials={username:'quay.reviewer',password:'local-wholesale-password'};
  assert.ok((await shop('auth/register','POST',{...credentials,address:'1 Quay Street, Norwich',postcode:'NR1 1AA',business:'Quay Espresso',contact:'Alex',email:'orders@quay.example'})).ok);
  const a=await db.prepare('SELECT customer_id,version FROM wholesale_accounts WHERE username=?').bind(credentials.username).first();
  assert.ok((await request('/api/admin/wholesale/customers/'+a.customer_id+'/account','PUT',{username:credentials.username,ifVersion:a.version,active:true,approvalStatus:'approved'})).ok);
  const login=await shop('auth/login','POST',credentials);
  const session=login.headers.getSetCookie().find(cookie=>cookie.startsWith('sf_wholesale_session='))?.split(';')[0];assert.ok(session);
  for(const k of ['workspace','customers','sources.wholesale','sources.consumer','account.prices','account.preferences']){
    assert.ok((await request('/api/admin/crm/features/'+k,'PUT',{enabled:true})).ok);
  }
  await db.prepare("UPDATE crm_sources SET mode='live',generation=1,active_generation=1,last_sync_at=?").bind(Date.now()).run();
  const last={reference:'SC-1025',at:Date.now()-86400000,status:'Delivered',deliveredAt:Date.now()-1000,test:false,totalPence:1250,netPaidPence:1250,payment:'paid',coffee:{name:'House Blend',grams:250,grind:'Whole bean',availableForReorder:true}};
  for(const [src,id,orders] of [['wholesale',a.customer_id,[]],['consumer',consumer,[last]]]){
    await db.prepare("INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,status,order_count,orders_json) VALUES(?,1,?,'Reviewer','reviewer','active',?,?)").bind(src,id,orders.length,JSON.stringify(orders)).run();
  }
  assert.deepEqual((await (await request(retail)).json()).lastFulfilled,{reference:last.reference,at:last.deliveredAt,coffee:last.coffee});
  const path='/api/admin/crm/customers/'+encodeURIComponent('wholesale:'+a.customer_id)+'/account';
  const initial=(await (await request(path)).json()).wholesale;
  assert.ok((await request(path+'/price','PUT',{productId:'brazil',pack:'kilo',pence:1650,from:dayAt(0),revision:initial.version})).ok);
  const catalogue=await (await shop('catalogue','GET',undefined,session)).json();
  assert.equal(catalogue.products.find(p=>p.id==='brazil').prices.kilo,1650);
  assert.equal(catalogue.customer.priceAgreements,undefined);
  const quote=price=>({requestId:crypto.randomUUID(),delivery:'Roastery collection',customerVersion:catalogue.customer.version,lines:[{productId:'brazil',pack:'kilo',grind:'beans',quantity:6,price}]});
  assert.equal((await shop('orders','POST',quote(1800),session)).status,409);
  const placed=await shop('orders','POST',quote(1650),session);
  const result=await placed.json();assert.ok(placed.ok,JSON.stringify(result));assert.equal(result.order.lines[0].price,1650);
  assert.notEqual((await f.request(admin,path,'GET',undefined,session)).status,200);
});
