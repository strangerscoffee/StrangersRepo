import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { admin, openLocalBrowser, startEditorFixture } from './editor-integration-fixture.mjs';

const customers = '/api/admin/wholesale/customers';

test('a lost Add customer reply recovers the same business and locations after returning from a choice', async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const request = (path, method, body) => fixture.request(admin, path, method, body, fixture.cookie);
  for (const id of ['workspace', 'customers', 'overview', 'sources.wholesale', 'account.people', 'account.access']) {
    assert.ok((await request('/api/admin/crm/features/' + id, 'PUT', { enabled:true })).ok);
  }
  const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath:process.env.CHROMIUM_PATH } : {});
  t.after(() => browser.close());
  const context = await openLocalBrowser(fixture, browser, { width:390, height:844 }, true);
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const attempts = [];
  await page.route('**' + customers, async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const body = route.request().postDataJSON();
    const response = await request(customers, 'POST', body);
    const result = await response.json();
    attempts.push({ body, result, status:response.status });
    if (attempts.length === 1) return route.abort('failed');
    return route.fulfill({ status:response.status, json:result });
  });
  await page.goto(admin + '/#crm/customers/new');
  const form = page.locator('#wCustomerForm');
  const save = form.getByRole('button', { name:'Save customer' });
  await form.locator('#wBusiness').fill('Mill Coffee');
  await form.locator('#wEmail').fill('mill@fixture.invalid');
  await form.getByRole('button', { name:'Add location' }).click();
  await page.locator('#wLocationName').fill('Stalls');
  await page.getByRole('button', { name:'Apply location' }).click();
  await save.click();
  await form.locator('#wErr').filter({ hasText:/reach the site/ }).waitFor();
  assert.equal(attempts[0].status, 201);
  await form.locator('[data-choice="wStatus"]').click();
  await page.locator('[data-sheet="customer-choice-cancel"]').click();
  await save.click();
  await page.getByRole('heading', { name:'Mill Coffee', exact:true }).waitFor();
  assert.equal(attempts.length, 2);
  assert.ok(attempts[0].body.requestId);
  assert.deepEqual(attempts[1].body, attempts[0].body);
  assert.equal(attempts[1].status, 200);
  assert.deepEqual(attempts[1].result, attempts[0].result);
  const db = await fixture.runtime.getD1Database('DB');
  const count = sql => db.prepare('SELECT count(*) AS n FROM ' + sql).first('n');
  assert.equal(await count("wholesale_preview WHERE kind='customer'"), 1);
  assert.equal(await count("audit_log WHERE kind='wholesale_preview_customer'"), 1);
  assert.equal(await count('qb_history_admin_emails'), 1);
  const conflict = structuredClone(attempts[0].body);
  conflict.locations[1].name = 'Different location';
  assert.equal((await request(customers, 'POST', conflict)).status, 409);
  assert.equal((await request(customers, 'POST', { ...conflict, requestId:'bad' })).status, 400);
});

test('an admin revoked during customer validation cannot save, record an email or invalidate account links', async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database('DB');
  const customer = { business:'Mill Coffee', email:'mill@fixture.invalid', status:'Active' };
  const created = await fixture.request(admin, customers, 'POST', customer, fixture.cookie);
  assert.equal(created.status, 201, 'older clients still create customers');
  const { customer:{ id } } = await created.json();
  await db.batch([
    db.prepare("INSERT INTO wholesale_invites(hash,customer_id,email,created_at,expires_at,created_by) VALUES('invite',?,?,1,?,'Admin')").bind(id, customer.email, Date.now()+60000),
    db.prepare("INSERT INTO wholesale_accounts(id,customer_id,username,password_hash,password_salt,created_at,updated_at) VALUES('buyer',?,'mill','-','-',1,1)").bind(id),
    db.prepare("INSERT INTO wholesale_resets(hash,account_id,email,created_at,expires_at) VALUES('reset','buyer',?,1,?)").bind(customer.email, Date.now()+60000)
  ]);
  // Call the handler with the session it was given at request start. Pause at the
  // actual batch boundary, after reading the original customer and permission.
  const bundle = await build({
    entryPoints:['src/wholesale.ts'], bundle:true, write:false, format:'esm', platform:'browser', target:'es2022',
    plugins:[{ name:'worker-stub', setup(plugin) {
      plugin.onResolve({filter:/^cloudflare:workers$/}, () => ({path:'workers',namespace:'test'}));
      plugin.onLoad({filter:/.*/,namespace:'test'}, () => ({contents:'export class DurableObject {}'}));
    }}]
  });
  const { handleWholesaleAdmin } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));
  const user = await db.prepare("SELECT id, name, role, session_ver FROM users WHERE role='admin'").first();
  const session = { user, sessionVersion:user.session_ver, sid:'fixture-session', exp:Date.now()+60000 };
  const env = { DB:{
    prepare:sql => db.prepare(sql),
    async batch(statements) {
      await db.prepare("INSERT OR IGNORE INTO revoked_sessions(sid,exp) VALUES(?,?)").bind(session.sid, session.exp).run();
      return db.batch(statements);
    },
  }};
  const changed = { ...customer, email:'edited@fixture.invalid', ifVersion:1 };
  const send = (method, suffix) => handleWholesaleAdmin(new Request(admin + customers + suffix, {
    method, body:JSON.stringify(changed), headers:{ origin:admin,'content-type':'application/json' }
  }), env, 'customers'+suffix, user, {}, undefined, session);
  await assert.rejects(send('PUT', '/'+id), { status:401, code:'unauthenticated' });
  await assert.rejects(send('POST', ''), { status:401, code:'unauthenticated' });
  const check = async () => ({
    rows:(await db.prepare("SELECT version, data->>'$.email' AS email FROM wholesale_preview WHERE kind='customer'").all()).results,
    addresses:(await db.prepare('SELECT email FROM qb_history_admin_emails').all()).results,
    invites:await db.prepare('SELECT count(*) AS n FROM wholesale_invites WHERE used_at IS NULL').first('n'),
    resets:await db.prepare('SELECT count(*) AS n FROM wholesale_resets WHERE used_at IS NULL').first('n'),
  });
  assert.deepEqual(await check(), { rows:[{version:1,email:customer.email}], addresses:[{email:customer.email}], invites:1, resets:1 });
  const valid = await fixture.request(admin, customers+'/'+id, 'PUT', changed, fixture.cookie);
  assert.equal(valid.status, 200);
  const after = await check();
  assert.deepEqual(after.rows, [{version:2,email:changed.email}]);
  assert.equal(after.invites, 0);
  assert.equal(after.resets, 0);
});
