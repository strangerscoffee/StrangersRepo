// Rebuilding People must keep the directory at the selected row while opening the profile at its start.
import assert from 'node:assert/strict';
import {mkdir} from 'node:fs/promises';
import {after, before, test} from 'node:test';
import {chromium, webkit} from 'playwright';
import {SETUP_CODE, startServer} from './harness.mjs';

let fixture, browser, session;
async function openPeople(viewport, hasTouch) {
  const context = await browser.newContext({viewport,hasTouch,isMobile:hasTouch,reducedMotion:'reduce'});
  await context.addCookies([session]);
  return context;
}
before(async () => {
  fixture = await startServer({vars:{COOKIE_DOMAIN:'',ROTA_HOST:''}});
  const response = await fetch(fixture.base + '/api/auth/setup', {
    method:'POST', headers:{'content-type':'application/json'},
    body:JSON.stringify({name:'Pane Owner',username:'pane-owner',password:'pane-test-password',code:SETUP_CODE})
  });
  assert.equal(response.status,200);
  const cookie = response.headers.getSetCookie().find(value => value.startsWith('sfbb_session='));
  const [name,value] = cookie.split(';')[0].split('=');
  session = {name,value,url:fixture.base};
  fixture.sql(`WITH RECURSIVE staff(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM staff WHERE i<22)
    INSERT INTO users(id,name,name_key,username,role,pin_hash,pin_salt,created_at,updated_at)
    SELECT printf('staff-%02d', i), printf('Team member %02d', i), printf('team member %02d', i),
      printf('team.%02d', i), 'staff', 'fixture', 'fixture', 1, 1 FROM staff`);
  const engine = process.env.UI_BROWSER || 'chromium';
  assert.ok(['chromium', 'webkit'].includes(engine), 'UI_BROWSER must be chromium or webkit');
  browser = engine === 'webkit' ? await webkit.launch() :
    await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
});
after(async () => { await browser?.close(); await fixture?.stop(); });

for (const [width, height] of [[1280,800], [1440,900], [390,844]]) {
  test(`People keeps the selected profile in view at ${width}px`, async () => {
    const desktop = width >= 1150;
    const context = await openPeople({width,height}, !desktop);
    try {
      const page = await context.newPage();
      await page.emulateMedia({reducedMotion:'reduce'});
      await page.goto(fixture.base + '/admin#people');
      const directory = page.locator('.people-directory');
      const rows = directory.locator('[data-person]');
      await rows.last().waitFor();
      // Activate a row at either end using each available input method.
      for (const [row, keyboard] of [[rows.last(),false], [rows.first(),true], [rows.last(),true], [rows.first(),false]]) {
        const name = (await row.locator('.tx b').innerText()).replace(/ \(you\)$/, '');
        await row.scrollIntoViewIfNeeded();
        const position = await directory.evaluate(node => node.scrollTop);
        if (keyboard) { await row.focus(); await row.press('Enter'); }
        else await row.click();
        const profile = page.locator('.person-workspace');
        const heading = profile.getByRole('heading', {name, exact:true});
        await heading.waitFor();
        const bounds = await heading.boundingBox();
        assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= height, name + ' must be visible after selection');
        if (desktop) {
          assert.ok(Math.abs(await directory.evaluate(node => node.scrollTop) - position) <= 1, 'directory position is retained');
          assert.equal(await profile.evaluate(node => node.scrollTop), 0, 'new profile opens at its top');
          assert.equal(await row.evaluate(node => document.activeElement === node), true);
          await profile.evaluate(node => { node.scrollTop = node.scrollHeight; });
          assert.ok(await profile.evaluate(node => node.scrollTop > 0), 'profile scrolls independently');
          assert.equal(await page.evaluate(() => window.scrollY), 0, 'document does not move');
        } else {
          const back = profile.getByRole('button', {name:'Back to people'});
          assert.equal(await back.evaluate(node => document.activeElement === node), true);
          await back.click();
          await row.waitFor();
          const returned = await row.boundingBox();
          const dock = await page.locator('#tabBar').boundingBox();
          assert.ok(returned.y >= 0 && returned.y + returned.height <= dock.y + 1, 'return shows the original row');
          assert.equal(await row.evaluate(node => document.activeElement === node), true);
        }
      }
      if (desktop) {
        const profile = page.locator('.person-workspace');
        const profilePosition = await profile.evaluate(node => node.scrollTop);
        await directory.evaluate(node => { node.scrollTop = node.scrollHeight; });
        const directoryPosition = await directory.evaluate(node => node.scrollTop);
        await page.locator('#sideNav [data-go="activity"]').click();
        await page.getByRole('heading', {name:'Activity',exact:true}).waitFor();
        await page.goBack();
        await profile.waitFor();
        assert.equal(await directory.evaluate(node => node.scrollTop), directoryPosition);
        assert.equal(await profile.evaluate(node => node.scrollTop), profilePosition);
        await page.getByRole('searchbox', {name:'Search people'}).fill('Team member 20');
        await rows.filter({hasText:'Team member 20'}).waitFor();
        await page.waitForFunction(() => document.querySelectorAll('[data-person]').length === 1);
        assert.equal(await directory.evaluate(node => node.scrollTop), 0, 'a new search opens at the first result');
      }
    } finally { await context.close(); }
  });
}

test('mobile profile actions share aligned edges and the disclosure opens with the keyboard', async () => {
  for (const width of [320, 390, 440]) {
    const context = await openPeople({width,height:844}, true);
    try {
      const page = await context.newPage();
      await page.emulateMedia({reducedMotion:'reduce'});
      await page.goto(fixture.base + '/admin#people');
      await page.locator('[data-person="staff-01"]').click();
      const bar = page.getByRole('group', {name:'Account actions for Team member 01'});
      const actions = bar.locator(':scope > button, :scope > details > summary');
      await actions.last().waitFor();
      const bounds = await bar.boundingBox();
      for (const action of await actions.all()) {
        const button = await action.boundingBox();
        assert.ok(Math.abs(button.x - bounds.x) <= 1 && Math.abs(button.width - bounds.width) <= 1, 'action spans the available width');
        assert.ok(button.height >= 44);
      }
      const summary = bar.locator('summary');
      await summary.focus();
      await summary.press('Enter');
      const nested = bar.getByRole('button', {name:'Temporary password'});
      await nested.waitFor();
      assert.ok(Math.abs((await nested.boundingBox()).width - bounds.width) <= 1);
      await summary.press('Enter');
      assert.equal(await nested.isVisible(), false);
    } finally { await context.close(); }
  }
});

for (const [width,height] of [[320,700],[390,844],[1440,900]]) {
  test(`People can clear an empty search without changing the role filter at ${width}px`, async () => {
    const context=await openPeople({width,height},width<1150);
    try {
      const page=await context.newPage();
      await page.goto(fixture.base+'/admin#people');
      const staffFilter=page.getByRole('button',{name:'Staff',exact:true});
      const managerFilter=page.getByRole('button',{name:'Managers',exact:true});
      const search=page.getByRole('searchbox',{name:'Search people'});
      const directory=page.getByRole('region',{name:'Team directory'});
      const row=directory.locator('[data-person]');
      await staffFilter.click();
      await page.waitForFunction(()=>document.querySelector('[data-filter="staff"]')?.getAttribute('aria-pressed')==='true');
      await search.fill('no-such-nickname');
      await directory.getByText('No people match your search.').waitFor();
      const clear=directory.getByRole('button',{name:'Clear search'});
      await clear.focus();
      const [box,panel]=await Promise.all([clear.boundingBox(),directory.boundingBox()]);
      assert.ok(box.height>=44 && box.x>=panel.x && box.x+box.width<=panel.x+panel.width+1);
      assert.equal(await row.count(),0);
      if(process.env.SHOT_DIR && width!==320) {
        await mkdir(process.env.SHOT_DIR,{recursive:true});
        await clear.scrollIntoViewIfNeeded();
        await page.screenshot({path:`${process.env.SHOT_DIR}/admin-people-empty-${width}.png`,animations:'disabled'});
      }
      await page.keyboard.press('Enter');
      await row.first().waitFor();
      assert.equal(await row.count(),22);
      assert.equal(await staffFilter.getAttribute('aria-pressed'),'true');
      assert.equal(await search.inputValue(),'');
      assert.equal(await search.evaluate(input=>input===document.activeElement),true);
      assert.equal(await directory.getByText('Pane Owner').count(),0);
      await managerFilter.click();
      await directory.getByText('No people match this filter.').waitFor();
      assert.equal(await clear.count(),0);
    } finally { await context.close(); }
  });
}
