import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { products } from '../src/wholesale/catalogue.js';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

const customerId = 'dbbfa06c-5e7c-4027-85cc-d49e054aac42';
const branch = 'd764dfc2-674d-4dfd-b3ec-4a654cc7b659';
const buyAt = n => Date.now() - n * 86_400_000;
const ref = n => 'WS-' + String(n).padStart(32,'0');
const london = new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/London',year:'numeric',month:'2-digit',day:'2-digit'});

test('Admin can review branch buying and clear selected tab orders in Payment Hub',async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database('DB');
  for(const key of ['workspace','sources.wholesale','customers','insights','account.prices','account.tab','account.rules','account.buying']) {
    const response = await fixture.request(admin,'/api/admin/crm/features/'+key,'PUT',{enabled:true},fixture.cookie);
    assert.ok(response.ok,key+' '+await response.text());
  }
  const commerce = {business:'Harbour Bridge Coffee',contact:'Hannah Bridge',email:'harbour@example.test',status:'Active',
    address:'4 Example Road',postcode:'NR1 1AA',locations:[{id:branch,name:'Market Hall',contact:'Hannah',phone:'',address:'12 Example Street',postcode:'NR2 1AA',deliveryNotes:''}],
    autoTab:true,priceAgreements:[{productId:products[0].id,pack:'kilo',from:'2025-01-01',pence:1690}]};
  const put = (kind,id,data) => db.prepare('INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES (?,?,?,1,?)').bind(kind,id,JSON.stringify(data),Date.now());
  const coffee = {...products[0],id:'harbour-bridge-signature',name:'Harbour Bridge Signature',title:'Harbour Bridge Signature',customerOnly:true};
  const entries = [
    [1,5,branch,'Market Hall espresso','HB-TAB-1025',true],
    [2,12,branch,'Market Hall espresso','HB-TAB-1012',true],
    [3,43,branch,'Market Hall filter','HB-1043',false],
    [4,2,'primary','Riverside espresso','HB-1002',false],
    [5,19,branch,'Market Hall espresso','HB-TAB-1005',true,'Ready'],
    [6,26,'primary','Riverside espresso','HB-TAB-0998',true,'Ready'],
  ];
  const orderRows = entries.map(([index,days,location,title,reference,onTab,status='Dispatched']) => put('order',ref(index),{
    customerId,business:commerce.business,locationId:location,createdAt:buyAt(days),date:london.format(buyAt(days)),
    preview:false,status,reference,grams:2000,packs:2,pence:3380, ...(onTab ? {tab:{at:buyAt(days),auto:true}} : {}),
    lines:[{title,productId:title,pack:'kilo',packLabel:'1 kg bag',grams:1000,grind:'beans',grindLabel:'Beans',quantity:2,price:1690}],
  }));
  await db.batch([
    db.prepare("UPDATE crm_sources SET active_generation=1,generation=1 WHERE id='wholesale'"),
    db.prepare(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,orders_json)
      VALUES('wholesale',1,?,?,?,?,'active',?,'[]')`).bind(customerId,commerce.business,commerce.business.toLowerCase(),commerce.email,entries.length),
    put('customer',customerId,commerce),put('catalogue',coffee.id,{product:coffee,prices:coffee.prices,active:true}),...orderRows,
  ]);
  const browser = await chromium.launch(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{});
  t.after(() => browser.close());
  const output = process.env.CRM_COFFEE_SCREEN_DIR;
  if (output) await mkdir(output,{recursive:true});
  for(const [name,width,height] of [['desktop',1440,1000],['phone',390,844]]) {
    const context = await openLocalBrowser(fixture,browser,{width,height},true,{hasTouch:name==='phone'});
    try {
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror',error => errors.push(error.message));
      await page.goto(admin+'/#crm/customers/'+encodeURIComponent('wholesale:'+customerId)+'?tab=coffee');
      const tab = page.locator('[data-coffee-panel=tab]'), buying = page.locator('[data-coffee-panel=buying]');
      const rules = page.locator('[data-coffee-panel=rules]'), range = page.locator('[data-coffee-panel=range]');
      await tab.getByText('HB-TAB-1012',{exact:true}).waitFor();
      await tab.getByText('4 orders on this tab.',{exact:false}).waitFor();
      await tab.getByRole('progressbar',{name:'Progress towards 6 kg'}).waitFor();
      await tab.locator('summary').filter({hasText:'Coffee on this tab'}).click();
      await tab.locator('.ac-tab-breakdown .ac-row').first().waitFor();
      await tab.locator('summary').filter({hasText:'Coffee on this tab'}).click();
      assert.equal(await tab.getByText('HB-TAB-1025',{exact:true}).count(),0,'preview shows three of four orders');
      await buying.getByText('Riverside espresso',{exact:true}).waitFor();
      assert.equal(await page.getByRole('heading',{name:'Coffee range',exact:true}).count(),1);
      assert.equal(await page.getByRole('heading',{name:'Price agreements',exact:true}).count(),1);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,name);
      await page.getByLabel('Location',{exact:true}).selectOption(branch);
      await buying.getByText('Market Hall filter',{exact:true}).waitFor();
      assert.equal(await buying.getByText('Riverside espresso',{exact:true}).count(),0);
      const period = buying.getByLabel('Buying period');
      const chart = buying.getByRole('list',{name:'Weekly fulfilled coffee volume'});
      assert.equal(await period.inputValue(),'56');
      await chart.waitFor();
      assert.equal(await chart.getByRole('listitem').count(),8);
      const descriptions = await chart.locator('.ac-buying-trend-description').allTextContents();
      assert.deepEqual(descriptions.map(text=>text.split(' · ')[1]),['0 kg','2 kg','0 kg','0 kg','0 kg','0 kg','2 kg','2 kg']);
      const accessibility = await chart.ariaSnapshot();
      for (const description of descriptions) assert.ok(accessibility.includes('listitem "'+description+'"'),description);
      const visibleBars = chart.locator('.ac-buying-trend-mark[data-empty=false]');
      assert.equal(await visibleBars.count(),3);
      assert.ok((await visibleBars.first().boundingBox()).height > 3,'nonzero bars fill available chart height');
      if(output) await page.screenshot({path:output+'/'+name+'-coffee.png',fullPage:true,animations:'disabled'});
      await period.selectOption('30');
      await buying.getByText('Market Hall filter',{exact:true}).waitFor({state:'hidden'});
      await buying.getByText('Market Hall espresso',{exact:true}).waitFor();
      await buying.getByText(/Typical reorder gap/).waitFor();
      assert.equal(await buying.getByText('Market Hall filter',{exact:true}).count(),0);
      await chart.waitFor({state:'hidden'});
      await period.selectOption('56');
      await chart.waitFor();
      if (name==='phone') {
        await page.setViewportSize({width:320,height});
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth<=innerWidth),true,'eight-week chart fits 320 px');
        const figure = await buying.locator('.ac-buying-trend').boundingBox();
        const lastColumn = await chart.getByRole('listitem').last().boundingBox();
        assert.ok(lastColumn.x + lastColumn.width <= figure.x + figure.width);
        await page.setViewportSize({width,height});
        const moreCoffees = range.getByRole('button',{name:/Show \d+ more coffees/});
        assert.equal(await range.locator('.ac-row').count(),5);
        await moreCoffees.click();
        assert.ok(await range.locator('.ac-row').count() > 5);
        await range.getByRole('button',{name:'Show fewer coffees'}).click();
        assert.equal(await range.locator('.ac-row').count(),5);
        await rules.getByRole('button',{name:'Edit ordering rules'}).click();
        const dialog = page.getByRole('dialog');
        await dialog.getByLabel('Exempt from the standard minimum order').check();
        await dialog.getByLabel('Hide prices on the business’s ordering site').check();
        await dialog.getByRole('button',{name:'Save changes'}).click();
        await rules.getByText('No minimum',{exact:true}).waitFor();
        await rules.getByText('Hidden when ordering',{exact:true}).waitFor();

        await range.getByRole('button',{name:'Manage private labels'}).click();
        await dialog.getByLabel('Assign to this business').check();
        await dialog.getByRole('button',{name:'Save changes'}).click();
        await range.getByText('Harbour Bridge Signature',{exact:true}).waitFor();

        await tab.getByRole('link',{name:'Review tab in Payment Hub',exact:true}).click();
        await page.waitForURL(url => url.hash === '#payment-hub/invoices?tool=tabs&customer=' + customerId);
        await page.getByRole('region',{name:'Customer tabs'}).getByRole('button',{name:/Harbour Bridge Coffee/}).click();
        await dialog.getByText('HB-TAB-1025',{exact:false}).waitFor();
        for (const index of [2,5,6]) await dialog.locator(`[data-sheet="tab-pick"][data-id="${ref(index)}"]`).uncheck();
        assert.equal(await dialog.locator(`[data-sheet="tab-pick"][data-id="${ref(1)}"]`).isChecked(),true);
        await dialog.getByRole('button',{name:'Clear 1 of 4',exact:true}).click();
        await dialog.getByText('3 orders stay on the tab.',{exact:false}).waitFor();
        if(output) await page.screenshot({path:output+'/phone-tab-review.png',animations:'disabled'});
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'tab review fits the phone');
        await dialog.getByRole('button',{name:'Clear these',exact:true}).click();
        await dialog.waitFor({state:'hidden'});
        await page.getByRole('region',{name:'Customer tabs'}).getByRole('button',{name:/Harbour Bridge Coffee.*Part cleared/}).waitFor();
        await page.goBack();
        await tab.getByText('HB-TAB-1012',{exact:true}).waitFor();
        await tab.getByText('4 orders on this tab.',{exact:false}).waitFor({state:'hidden'});
        await tab.getByText('Last cleared',{exact:true}).waitFor();
        const cleared = JSON.parse(await db.prepare('SELECT data FROM wholesale_tabs WHERE customer_id=?').bind(customerId).first('data'));
        assert.deepEqual(cleared.orderIds,[ref(1)]);
        assert.deepEqual(cleared.keptIds.sort(),[ref(2),ref(5),ref(6)]);
      }
      assert.deepEqual(errors,[]);
    } finally { await context.close(); }
  }
});
