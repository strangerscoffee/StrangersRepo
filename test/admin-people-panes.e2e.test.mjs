// Rebuilding People must keep the directory at the selected row while opening the profile at its start.
import assert from 'node:assert/strict';
import {after, before, test} from 'node:test';
import {chromium, webkit} from 'playwright';
import {admin, openLocalBrowser, startEditorFixture} from './editor-integration-fixture.mjs';

let fixture, browser;
before(async () => {
  fixture = await startEditorFixture();
  const db = await fixture.runtime.getD1Database('DB', 'consumer-editor-integration');
  await db.prepare(`WITH RECURSIVE staff(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM staff WHERE i<22)
    INSERT INTO users(id,name,name_key,username,role,pin_hash,pin_salt,created_at,updated_at)
    SELECT printf('staff-%02d', i), printf('Team member %02d', i), printf('team member %02d', i),
      printf('team.%02d', i), 'staff', 'fixture', 'fixture', 1, 1 FROM staff`).run();
  const engine = process.env.UI_BROWSER || 'chromium';
  assert.ok(['chromium', 'webkit'].includes(engine), 'UI_BROWSER must be chromium or webkit');
  browser = engine === 'webkit' ? await webkit.launch() :
    await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
});
after(async () => { await browser?.close(); await fixture?.stop(); });

for (const [width, height] of [[1280,800], [1440,900], [390,844]]) {
  test(`People keeps the selected profile in view at ${width}px`, async () => {
    const desktop = width >= 1150;
    const context = await openLocalBrowser(fixture, browser, {width,height}, true, {hasTouch:!desktop});
    try {
      const page = await context.newPage();
      await page.emulateMedia({reducedMotion:'reduce'});
      await page.goto(admin + '/#people');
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
