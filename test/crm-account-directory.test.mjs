import assert from 'node:assert/strict';
import {test} from 'node:test';
import {admin, wholesale, startEditorFixture} from './editor-integration-fixture.mjs';

const base = '/api/admin/crm';

test('Admin finds live wholesale applications, reviews access and preserves source identity across pages', async t => {
  const fixture = await startEditorFixture();
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database('DB');
  const request = (path, method = 'GET', body, headers) => fixture.request(admin, base + path, method, body, fixture.cookie, headers);
  const read = async response => {
    const result = await response.json();
    assert.ok(response.ok, `${response.status} ${JSON.stringify(result)}`);
    return result;
  };
  const enable = (id, enabled = true) => request('/features/' + id, 'PUT', {enabled}).then(read);
  for (const f of ['workspace', 'customers', 'overview', 'sources.consumer', 'sources.wholesale', 'account.people', 'account.access', 'account.billing']) await enable(f);

  const snapshot = db.prepare(`INSERT INTO crm_profiles(source,generation,external_id,name,sort_name,email,status,order_count,orders_json)
    VALUES (?,0,?,?,?,?,'Active',2,'[]')`);
  const businessEmail = 'shared-contact@example.test';
  await db.batch(Array.from({length: 31}, (_, index) => {
    const name = 'Crane Coffee ' + String(index + 1).padStart(2, '0');
    return snapshot.bind('consumer', 'person-' + index, name, name.toLowerCase(), businessEmail);
  }));
  const registrations = [
    {address: '1 Test Street, Norwich', postcode: 'NR1 1AA', username: 'crane-coffee', business: 'Crane Coffee', email: businessEmail, contact: 'Charlie', password: 'pending-fixture-password'},
    {address: '1 Test Street, Norwich', postcode: 'NR1 1AA', username: 'crane-catering', business: 'Crane Catering', email: 'separate@example.test', contact: 'Avery', password: 'catering-fixture-password'},
  ];
  for (const body of registrations) {
    assert.equal((await fixture.request(wholesale, '/api/wholesale/auth/register', 'POST', body)).status, 201);
  }
  await db.prepare("INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('customer',?,?,1,?)")
    .bind('finch-internal',JSON.stringify({business:'Finch Coffee',email:'orders@finch.example',contact:'Bobby',status:'Active'}),Date.now()).run();
  const noSignIn = (await read(await request('/customers?source=wholesale&status=none'))).customers;
  assert.deepEqual(noSignIn.map(row => [row.id,row.email,row.synced,row.accessStatus]),
    [['wholesale:finch-internal','orders@finch.example',false,'none']]);
  const noSignInPath = '/customers/' + encodeURIComponent(noSignIn[0].id) + '/account';
  assert.equal((await request(noSignInPath)).status, 200);
  assert.deepEqual(await read(await request(noSignInPath + '/access')), {account:null,application:null});
  const applicant = registrations[0];
  const legacy = (path, method = 'GET', body, cookie) => fixture.request(wholesale, '/api/wholesale/auth/' + path, method, body, cookie);
  assert.equal((await (await legacy('login', 'POST', applicant)).json()).code, 'approval_pending');

  const pending = (await read(await request('/overview'))).pending;
  assert.equal(pending.count, 2);
  const wholesaleRow = pending.items.find(customer => customer.name === applicant.business);
  assert.equal(wholesaleRow.synced, false);
  assert.equal(wholesaleRow.accessStatus, 'pending');
  assert.equal(wholesaleRow.mode, 'live');
  const id = wholesaleRow.id.slice('wholesale:'.length);
  const path = '/customers/' + encodeURIComponent(wholesaleRow.id);
  const access = path + '/account/access';
  assert.equal((await read(await request(path))).customer.email, businessEmail);
  assert.equal((await request(path + '/account')).status, 200, 'the new applicant can open the account before sync');

  let cursor = null;
  const allRows = [];
  do {
    const params = new URLSearchParams({q: 'CRANE COFFEE'});
    if (cursor) params.set('cursor', cursor);
    const page = await read(await request('/customers?' + params));
    allRows.push(...page.customers);
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(allRows.length, 32);
  assert.equal(new Set(allRows.map(row => row.id)).size, 32, 'a shared email never merges independent identities');
  assert.equal(allRows[0].id, wholesaleRow.id);
  assert.ok(allRows.slice(1).every(row => row.source === 'consumer' && row.mode === 'preview' && row.accessStatus === null));
  assert.deepEqual((await read(await request('/customers?status=pending&q=crane-coffee'))).customers.map(row => row.id), [wholesaleRow.id]);
  assert.deepEqual((await read(await request('/customers?source=consumer&status=pending'))).customers, []);

  await snapshot.bind('wholesale', id, applicant.business, applicant.business.toLowerCase(), businessEmail).run();
  const synced = (await read(await request('/customers?source=wholesale&q=crane+coffee'))).customers;
  assert.deepEqual(synced.map(row => [row.id, row.synced, row.orderCount, row.accessStatus]), [[wholesaleRow.id, true, 2, 'pending']]);
  assert.equal((await read(await request('/overview'))).pending.count, 2, 'a snapshot copy does not create a second application');
  await db.prepare("UPDATE crm_sources SET mode='live' WHERE id='consumer'").run();
  assert.deepEqual((await read(await request('/customers?source=consumer'))).customers, []);
  const retailAccess = '/customers/' + encodeURIComponent('consumer:person-0') + '/account/access';
  assert.equal((await request(retailAccess)).status, 404);

  const {account, application} = await read(await request(access));
  assert.deepEqual(Object.keys(account).sort(), ['accessStatus', 'appliedAt', 'lastLoginAt', 'mustChange', 'username', 'version']);
  assert.equal(application.contact, applicant.contact);
  const approve = {decision:'approve', ifVersion:account.version};
  assert.equal((await fixture.request(admin, base + access)).status, 401);
  assert.equal((await request(access, 'PUT', approve, {origin:'https://another.example'})).status, 403);
  assert.equal((await request(access, 'PUT', {...approve, username:'another-user'})).status, 400);
  assert.equal((await request(access + '/reset-password', 'POST', {ifVersion:account.version})).status, 400);
  await enable('account.access', false);
  assert.equal((await read(await request('/overview'))).pending, null);
  assert.equal((await read(await request(path))).customer.accessStatus, null);
  assert.equal((await request(noSignInPath)).status, 404, 'unsynced wholesale fallback requires the access switch');
  assert.equal((await request(access, 'PUT', approve)).status, 409);
  await enable('account.access');

  await read(await request(access, 'PUT', approve));
  assert.equal((await request(access, 'PUT', approve)).status, 409, 'a stale account cannot approve twice');
  assert.equal((await read(await request('/overview'))).pending.count, 1);
  assert.equal((await read(await request(path))).customer.status, 'Active');
  assert.equal(await db.prepare("SELECT json_extract(data,'$.status') AS status FROM wholesale_preview WHERE kind='customer' AND id=?").bind(id).first('status'), 'Active');

  const invoice = db.prepare('INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by) VALUES(?,?,?,?,?,?,?)');
  const other = pending.items.find(customer => customer.id !== wholesaleRow.id).id.slice('wholesale:'.length);
  const at = Date.now();
  await db.batch([
    invoice.bind('SC-90001','old-invoice-order',id,'old-invoice-key',JSON.stringify({dueDate:'2025-10-01',totals:{grossPence:6000}}),at,'Editor Reviewer'),
    invoice.bind('SC-90002','future-invoice-order',other,'future-invoice-key',JSON.stringify({dueDate:'2090-03-01',totals:{grossPence:4000}}),at,'Editor Reviewer'),
  ]);
  assert.deepEqual((await read(await request('/customers?status=overdue'))).customers.map(row => [row.id,row.overdue]), [[wholesaleRow.id,true]]);
  await enable('account.billing',false);
  assert.deepEqual((await read(await request('/customers?status=overdue'))).customers, []);

  const login = await legacy('login', 'POST', applicant);
  assert.equal(login.status, 200);
  const session = login.headers.getSetCookie().find(cookie => cookie.startsWith('sf_wholesale_session=')).split(';')[0];
  const approved = (await read(await request(access))).account;
  const resetResponse = await request(access + '/reset-password', 'POST', {ifVersion:approved.version});
  assert.equal(resetResponse.headers.get('cache-control'), 'no-store');
  const reset = await read(resetResponse);
  assert.deepEqual(Object.keys(reset), ['temporaryPassword']);
  assert.ok(reset.temporaryPassword);
  assert.equal((await read(await legacy('me', 'GET', undefined, session))).user, null);
  const metadata = await read(await request(access));
  assert.equal(metadata.account.mustChange, true);
  assert.equal(metadata.application, null);
  assert.ok(!JSON.stringify(metadata).includes(reset.temporaryPassword));
  const temporary = {username: applicant.username, password:reset.temporaryPassword};
  assert.equal((await (await legacy('login', 'POST', temporary)).json()).code, 'password_change_required');
  assert.equal((await legacy('change-password', 'POST', {...temporary, newPassword: 'changed-fixture-password'})).status, 200);
  const {results: audit} = await db.prepare("SELECT actor,text FROM audit_log WHERE kind='wholesale_account' ORDER BY at").all();
  assert.equal(audit.length, 2);
  assert.ok(audit.every(item => item.actor === 'Editor Reviewer'));
  assert.match(audit[0].text, /approved wholesale sign-in crane-coffee/);
  assert.match(audit[1].text, /reset the password for wholesale sign-in crane-coffee/);

  await enable('sources.wholesale', false);
  assert.deepEqual((await read(await request('/customers?source=wholesale'))).customers, []);
  assert.equal((await request(path)).status, 404);
  assert.equal((await request(access)).status, 409);
});
