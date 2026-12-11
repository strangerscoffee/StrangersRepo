import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { test } from 'node:test';
import { migratePaymentAllocationEvidence, migratePaymentCancellationHolds, PAYMENT_RESERVATION_SCHEMA } from '../src/quickbooks/paymentReservationSchema.ts';
import { migratePaymentSplit } from '../src/quickbooks/paymentSplitSchema.ts';
import { SETUP_CODE, startServer } from './harness.mjs';
import { quickBooksVars, startQuickBooksProvider } from './quickbooks-provider.mjs';

const realm = '1234567890';
const root = '/api/admin/wholesale/quickbooks';
const localId = '12345678-1234-1234-1234-123456789010';
const stableOrder = n => 'WS-' + String(n).padStart(32, '0');
const quotes = value => "'" + String(value).replaceAll("'", "''") + "'";
const day = new Date().toISOString().slice(0, 10);

function orderData(n, pence) {
  return { customerId: localId, business: 'Maple & Rye', preview: false, status: 'New', reference: 'ORDER-' + n,
    createdAt: Date.now(), delivery: 'Roastery collection', pence, totalPence: pence, deliveryPence: 0,
    customerSnapshot: { address: '123 Baker Street', postcode: 'NR1 1AA' },
    lines: [{ title: 'Roast coffee', packLabel: '1 kg', grindLabel: 'Beans', productId: 'brazil', pack: 'kilo', quantity: 1, price: pence }] };
}

test('order amounts cap receipt holds, and cancellation releases reviewed holds while retaining an uncertain submission', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE wholesale_preview(kind TEXT,id TEXT,data TEXT,version INTEGER,PRIMARY KEY(kind,id))');
  for (const statement of PAYMENT_RESERVATION_SCHEMA) db.exec(statement);
  const order = orderData(1, 15600);
  db.prepare("INSERT INTO wholesale_preview VALUES('order',?,?,1)").run(stableOrder(1), JSON.stringify(order));
  const hold = db.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,currency,
    amount_pence,requested_pence,status,created_at,updated_at,updated_by) VALUES(?,'production',?,?,?,?,'3','GBP',?,?,'reserved',?,1,'admin')`);
  hold.run('first', realm, '900', stableOrder(1), localId, 13200, 13200, 1);
  hold.run('second', realm, '901', stableOrder(1), localId, 2400, 2400, 2);
  const update = db.prepare("UPDATE wholesale_preview SET data=?,version=version+1 WHERE kind='order' AND id=?");
  update.run(JSON.stringify({ ...order, totalPence: 14000 }), stableOrder(1));
  assert.deepEqual(db.prepare('SELECT amount_pence FROM qb_payment_reservations ORDER BY created_at').all().map(row => row.amount_pence), [13200, 800]);
  db.exec("UPDATE qb_payment_reservations SET status='review',version=version+1 WHERE id='second'");
  hold.run('pending', realm, '902', stableOrder(1), localId, 1200, 1200, 3);
  const submit = db.prepare(`INSERT INTO qb_payment_applications(id,reservation_id,environment,realm_id,payment_id,invoice_id,
    provider_invoice_id,connection_generation,connection_version,receipt_version,reservation_version,export_id,export_version,order_version,
    payment_token,amount_pence,payment_before_pence,invoice_before_pence,baseline_links,payload,provider,status,submitted_at,actor,created_at)
    VALUES(?,?,'production',?,?,1,?,'original',1,1,1,1,1,1,'1',1200,1200,1200,'[]','{}','fixture','uncertain',2,'admin',1)`);
  submit.run('waiting', 'pending', realm, '902', '10');
  update.run(JSON.stringify({ ...order, totalPence: 14000, status: 'Cancelled' }), stableOrder(1));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM qb_payment_reservations WHERE status='released' AND amount_pence=0").get().n, 2);
  assert.equal(db.prepare("SELECT amount_pence FROM qb_payment_reservations WHERE id='pending'").get().amount_pence, 1200);
  assert.deepEqual(db.prepare('SELECT version,status,amount_pence FROM qb_payment_reservation_audit WHERE reservation_id=\'second\' ORDER BY version').all().map(row => ({ ...row })), [
    { version: 1, status: 'reserved', amount_pence: 2400 }, { version: 2, status: 'reserved', amount_pence: 800 },
    { version: 3, status: 'review', amount_pence: 800 }, { version: 4, status: 'released', amount_pence: 0 },
  ]);
  // Simulate the state left by the earlier cancellation trigger on an upgraded database.
  db.exec('DROP TRIGGER qb_payment_order_cancelled');
  hold.run('stranded', realm, '903', stableOrder(1), localId, 3000, 5000, 4);
  hold.run('orphan', realm, '904', stableOrder(2), localId, 1700, 1700, 5);
  hold.run('pending-orphan', realm, '905', stableOrder(2), localId, 1200, 1200, 6);
  hold.run('legacy-orphan', realm, '906', stableOrder(2), localId, 1600, 1600, 7);
  submit.run('waiting-orphan', 'pending-orphan', realm, '905', '11');
  db.exec("UPDATE qb_payment_reservations SET status='review',applied_pence=2000,version=version+1 WHERE id='stranded'");
  db.exec("UPDATE qb_payment_reservations SET status='review',allocation_baseline='[]',version=version+1 WHERE id IN ('orphan','pending-orphan')");
  db.exec("UPDATE qb_payment_reservations SET status='review',version=version+1 WHERE id='legacy-orphan'");
  const env = { DB: { prepare: sql => db.prepare(sql), batch: async statements => {
    for (const statement of statements) statement.run();
  } } };
  await migratePaymentCancellationHolds(env);
  await migratePaymentCancellationHolds(env);
  const state = db.prepare("SELECT status,amount_pence,applied_pence,version FROM qb_payment_reservations WHERE id NOT IN ('first','second') ORDER BY id");
  assert.deepEqual(state.all().map(row => ({ ...row })), [
    { status: 'review', amount_pence: 1600, applied_pence: 0, version: 2 },
    { status: 'released', amount_pence: 0, applied_pence: 0, version: 3 },
    { status: 'reserved', amount_pence: 1200, applied_pence: 0, version: 1 },
    { status: 'review', amount_pence: 1200, applied_pence: 0, version: 2 },
    { status: 'review', amount_pence: 0, applied_pence: 2000, version: 3 },
  ]);
});

test('allocation evidence migration preserves proved old applications and quarantines the unproved remainder', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE wholesale_preview(kind TEXT,id TEXT,data TEXT,version INTEGER)');
  for (const statement of PAYMENT_RESERVATION_SCHEMA) {
    db.exec(statement.replace("    allocation_baseline TEXT, allocation_claims TEXT NOT NULL DEFAULT '[]',\n", ''));
  }
  const reserve = db.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,currency,
    amount_pence,requested_pence,applied_pence,status,invoice_id,provider_invoice_id,created_at,updated_at,updated_by)
    VALUES(?,'sandbox',?,'900',?,?,'3','GBP',?,?,?,?,1,'10',1,1,'admin')`);
  reserve.run('incorrect', realm, stableOrder(1), localId, 0, 4800, 4800, 'applied');
  reserve.run('later', realm, stableOrder(1), localId, 5200, 5200, 0, 'reserved');
  reserve.run('confirmed', realm, stableOrder(2), localId, 0, 3200, 3200, 'applied');
  reserve.run('mixed', realm, stableOrder(3), localId, 0, 10000, 10000, 'applied');
  reserve.run('pending', realm, stableOrder(4), localId, 5200, 10000, 4800, 'reserved');
  const prove = db.prepare(`INSERT INTO qb_payment_applications(id,reservation_id,environment,realm_id,payment_id,invoice_id,
      provider_invoice_id,connection_generation,connection_version,receipt_version,reservation_version,export_id,export_version,order_version,
      payment_token,amount_pence,payment_before_pence,invoice_before_pence,baseline_links,payload,provider,status,submitted_at,checked_at,actor,created_at)
    VALUES(?,?,'sandbox',?,'900',1,'10','setup',1,1,1,1,1,1,'1',?,18000,15600,?,'{}','fixture',?,2,3,'admin',1)`);
  prove.run('proved-whole', 'confirmed', realm, 3200, '[["10",4800]]', 'confirmed');
  prove.run('proved-part', 'mixed', realm, 3200, '[["10",8000]]', 'confirmed');
  prove.run('waiting', 'pending', realm, 5200, '[["10",11200]]', 'uncertain');
  const env = { DB: { prepare: sql => {
    const statement = db.prepare(sql);
    return { all: async () => ({ results: statement.all() }), run: () => statement.run(), bind: (...args) => ({ run: () => statement.run(...args) }) };
  }, batch: async statements => {
    db.exec('BEGIN');
    try {
      for (const statement of statements) await statement.run();
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } } };
  await migratePaymentAllocationEvidence(env);
  await migratePaymentAllocationEvidence(env);
  const states = db.prepare(`SELECT id,status,applied_pence,amount_pence,allocation_baseline,allocation_claims,version
    FROM qb_payment_reservations ORDER BY id`).all().map(row => Object.values(row));
  assert.deepEqual(states, [
    ['confirmed', 'applied', 3200, 0, '[["10",4800]]', '[[4800,8000]]', 2],
    ['incorrect', 'review', 0, 4800, null, '[]', 2],
    ['later', 'review', 0, 5200, null, '[]', 2],
    ['mixed', 'review', 3200, 6800, null, '[[8000,11200]]', 2],
    ['pending', 'reserved', 4800, 5200, null, '[]', 1],
  ]);
  assert.equal(db.prepare("SELECT applied_pence FROM qb_payment_reservation_audit WHERE reservation_id='incorrect' AND version=1").get().applied_pence, 4800);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM qb_payment_applications WHERE status='confirmed'").get().n, 2);
});

test('Live payment readiness requires Sandbox proof, active approvals and current financial settings', async t => {
  const bundled = await build({ stdin: { resolveDir: process.cwd(), contents: `
    export { applicationEnabled, handleApplicationReadiness } from './src/quickbooks/paymentApplications';
    export { readiness } from './src/quickbooks/settings';
    export { ADAPTER_VERSION } from './src/quickbooks/payload';` }, bundle: true, write: false, platform: 'node', format: 'esm' });
  const { applicationEnabled, handleApplicationReadiness, readiness, ADAPTER_VERSION } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE wholesale_preview(kind TEXT,id TEXT,data TEXT,version INTEGER);
    CREATE TABLE quickbooks_settings(id INTEGER PRIMARY KEY,version INTEGER,active_environment TEXT,live_approval TEXT);
    INSERT INTO quickbooks_settings VALUES(1,7,'production',NULL);
    CREATE TABLE quickbooks_connections(environment TEXT PRIMARY KEY,realm_id TEXT,generation TEXT,version INTEGER,status TEXT,country TEXT,currency TEXT,vat_number TEXT);
    INSERT INTO quickbooks_connections VALUES('production','${realm}','live',4,'connected','GB','GBP','GB123456789');
    CREATE TABLE quickbooks_environment_mappings(environment TEXT,realm_id TEXT,data TEXT,version INTEGER);
    INSERT INTO quickbooks_environment_mappings VALUES('production','${realm}','{"coffeeItemId":"50","taxMappings":[{"rateId":"zero","basisPoints":0,"taxCodeId":"4"}]}',1);
    CREATE TABLE quickbooks_app_settings(environment TEXT PRIMARY KEY,data TEXT,version INTEGER);
    INSERT INTO quickbooks_app_settings VALUES('production',NULL,0);
    CREATE TABLE wholesale_invoice_settings(id INTEGER PRIMARY KEY,data TEXT,version INTEGER);
    INSERT INTO wholesale_invoice_settings VALUES(1,'{"confirmed":true,"seller":{"vatNumber":"GB123456789"},"vatRates":[],"priceBasis":"inclusive"}',1);
    CREATE TABLE quickbooks_verifications(vat_number TEXT,kind TEXT,profile TEXT);
    INSERT INTO quickbooks_verifications VALUES('123456789','profile',${quotes(ADAPTER_VERSION)}),
      ('123456789',${quotes(ADAPTER_VERSION + ':part-paid')},''),('123456789',${quotes(ADAPTER_VERSION + ':paid')},'');
    CREATE TABLE users(id TEXT PRIMARY KEY,role TEXT,active INTEGER,must_change INTEGER);
    INSERT INTO users VALUES('reviewer','admin',1,0);`);
  for (const statement of PAYMENT_RESERVATION_SCHEMA) db.exec(statement);
  let beforeApprovalRead;
  await migratePaymentSplit({ DB: {
    prepare: sql => ({ first: async () => db.prepare(sql).get(), run: async () => db.exec(sql) }),
    batch: async statements => statements.forEach(statement => statement.run()),
  } });
  const env = { ...quickBooksVars(undefined), DB: { prepare: sql => {
    const bind = (...args) => ({
      first: async column => {
        if (sql.startsWith('SELECT l.version')) beforeApprovalRead?.();
        const row = db.prepare(sql).get(...args);
        return (column ? row?.[column] : row) ?? null;
      },
      all: async () => ({ results: db.prepare(sql).all(...args) }),
    });
    return { bind, ...bind() };
  } } };
  const req = new Request('http://127.0.0.1' + root + '/receipts/application-readiness');
  const company = { environment: 'production', country: 'GB', currency: 'GBP', status: 'connected', realm_id: realm, generation: 'live', version: 4 };
  const original = await readiness(req, env);
  assert.ok(original.checks.every(check => check.ok));
  const invoiceApproval = fingerprint => JSON.stringify({ fingerprint, by: 'reviewer', at: 5 });
  db.prepare('UPDATE quickbooks_settings SET live_approval=?').run(invoiceApproval(original.fingerprint));
  const enabled = (activeCompany = company, vars = env) => applicationEnabled(req, vars, activeCompany);
  assert.equal(await enabled(), false);
  db.exec(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,currency,
      amount_pence,requested_pence,status,created_at,updated_at,updated_by)
    VALUES('test','sandbox','100','900','WS-TEST','local','3','GBP',0,100,'applied',1,1,'reviewer');
    INSERT INTO qb_payment_applications(id,reservation_id,environment,realm_id,payment_id,invoice_id,provider_invoice_id,
      connection_generation,connection_version,receipt_version,reservation_version,export_id,export_version,order_version,payment_token,
      amount_pence,payment_before_pence,invoice_before_pence,baseline_links,payload,provider,status,submitted_at,checked_at,actor,created_at)
    VALUES('proof','test','sandbox','100','900',1,'10','sandbox',4,1,1,1,1,1,'0',100,100,100,'[]','{}','fixture','confirmed',2,3,'reviewer',1);
    INSERT INTO qb_payment_live_approval(realm_id,generation,connection_version,settings_version,sandbox_application_id,reviewer,approved_at)
    VALUES('${realm}','live',4,7,'proof','reviewer',4);`);
  assert.equal(await enabled(), false, 'local stub results cannot unlock Live');
  db.exec("UPDATE qb_payment_applications SET provider='intuit-sandbox' WHERE id='proof'");
  assert.equal(await enabled(), true);
  assert.equal(await enabled({ ...company, generation: 'reconnected', version: 5 }), false);
  assert.equal(await enabled({ ...company, realm_id: '999' }), false);
  assert.equal(await enabled(company, { ...env, QUICKBOOKS_TEST_ORIGIN: 'http://127.0.0.1:1234' }), false);
  const splitEnabled = () => applicationEnabled(req, env, company, true);
  assert.equal(await splitEnabled(), false, 'existing approvals only cover reviewed reservations');
  db.exec(`INSERT INTO qb_payment_splits(id,environment,realm_id,payment_id,customer_id,local_customer_id,total_pence,receipt_version,
    payment_token,before_pence,after_pence,baseline,targets,provider,generation,connection_version,actor,created_at,status,submitted_at,checked_at)
    VALUES('split-proof','sandbox','100','900','3','local',125,1,'1',125,0,'[]',
      '[{"invoiceId":1},{"invoiceId":2}]','fixture','sandbox',4,'reviewer',1,'confirmed',2,3)`);
  const currentDecision = await (await handleApplicationReadiness(req, env, company, { id: 'reviewer' }, 'read', { sql: '', args: [] })).json();
  assert.equal(currentDecision.enabled, true);
  assert.equal(currentDecision.canApproveSplit, false, 'fixture split evidence cannot unlock any Live split');
  const savedInvoiceSettings = db.prepare('SELECT data FROM wholesale_invoice_settings').get().data;
  db.exec("UPDATE wholesale_invoice_settings SET data='damaged'");
  assert.equal(await enabled(), false, 'unavailable readiness disables Apply without failing the receipt view');
  db.prepare('UPDATE wholesale_invoice_settings SET data=?').run(savedInvoiceSettings);
  beforeApprovalRead = () => {
    db.exec(`UPDATE quickbooks_environment_mappings SET data=json_set(data,'$.coffeeItemId','52'),version=version+1`);
    beforeApprovalRead = undefined;
  };
  assert.equal(await enabled(), false, 'a later mapping revision cannot use the earlier successful readiness check');
  assert.equal((await readiness(req, env)).ready, false);
  assert.equal(await enabled(), false, 'an open receipt must no longer offer Apply after the invoice mapping changes');
  const updated = await readiness(req, env);
  db.prepare('UPDATE quickbooks_settings SET live_approval=?,version=version+1').run(invoiceApproval(updated.fingerprint));
  assert.equal((await readiness(req, env)).ready, true);
  assert.equal(await enabled(), false, 'reviewing the new invoice settings does not also approve payment application');
  const approve = decision => handleApplicationReadiness(new Request(req.url, { method: 'POST', body: JSON.stringify({
    confirmed: true, connectionVersion: decision.connectionVersion, approvalVersion: decision.approvalVersion,
    settingsVersion: decision.settingsVersion, readinessFingerprint: decision.readinessFingerprint, proofId: decision.proofId,
    ...(decision.allowSplit ? { allowSplit: true, splitProofId: decision.splitProofId } : {}),
  }) }), env, company, { id: 'reviewer' }, 'approve', { sql: '', args: [] });
  await assert.rejects(approve(currentDecision), { code: 'payment_changed' });
  const newDecision = await (await handleApplicationReadiness(req, env, company, { id: 'reviewer' }, 'read', { sql: '', args: [] })).json();
  assert.equal((await (await approve(newDecision)).json()).enabled, true);
  assert.equal(await splitEnabled(), false, 'renewing reservation approval alone does not enable a split');
  await assert.rejects(approve({ ...newDecision, approvalVersion: newDecision.approvalVersion + 1, allowSplit: true, splitProofId: 'split-proof' }),
    { code: 'payment_changed' });
  db.exec("UPDATE qb_payment_splits SET provider='intuit-sandbox' WHERE id='split-proof'");
  const splitDecision = await (await handleApplicationReadiness(req, env, company, { id: 'reviewer' }, 'read', { sql: '', args: [] })).json();
  assert.equal(splitDecision.canApproveSplit, true);
  assert.equal(await splitEnabled(), false, 'Sandbox proof alone does not enable splits');
  assert.equal((await (await approve({ ...splitDecision, allowSplit: true })).json()).splitEnabled, true);
  assert.equal(await splitEnabled(), true);
  db.exec("UPDATE qb_payment_live_approval SET version=version+1,paused_at=5,paused_by='reviewer'");
  assert.equal(await enabled(), false);
  assert.equal(await splitEnabled(), false);
  assert.deepEqual(db.prepare('SELECT decision FROM qb_payment_live_approval_audit ORDER BY version').all().map(row => row.decision), ['approved','approved','approved','paused']);
  const sandbox = { ...company, environment: 'sandbox', generation: 'original-sandbox' };
  const legacy = { ...env, QUICKBOOKS_PAYMENT_APPLICATION_SANDBOX_REALM: realm };
  assert.equal(await enabled(sandbox, legacy), true);
  db.exec(`INSERT INTO qb_payment_capabilities VALUES('sandbox','${realm}','original-sandbox',1,0,0,'reviewer',6)`);
  assert.equal(await enabled(sandbox, legacy), false, 'saved pause overrides the runtime fallback');
  assert.equal(await enabled({ ...sandbox, generation: 'new-sandbox' }, legacy), false, 'reconnecting needs a new review');

});

test('reviewed Sandbox allocation moves the original receipt, keeps prior links and recovers a lost response once', async t => {
  const provider = await startQuickBooksProvider();
  t.after(() => provider.stop());
  const secret = 'payment-reservation-tests-webhook';
  const srv = await startServer({ writeLimit: 500, vars: ({ base }) => ({ ...quickBooksVars(provider.origin),
    QUICKBOOKS_REDIRECT_URI: base + root + '/callback', QUICKBOOKS_SANDBOX_WEBHOOK_TOKEN: secret,
    QUICKBOOKS_PAYMENT_APPLICATION_SANDBOX_REALM: realm,
  }) });
  t.after(() => srv.stop());
  let cookie;
  async function call(method, path, body, expected = 200) {
    const response = await fetch(srv.base + path, { method, redirect: 'manual', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    assert.ok([expected].flat().includes(response.status), path + ' ' + text + '\n' + srv.log().slice(-3000));
    if (!cookie) cookie = response.headers.getSetCookie().find(header => /^sfbb_session=[\w-]/.test(header))?.split(';')[0];
    return text.startsWith('{') ? JSON.parse(text) : null;
  }
  const setup = await call('POST', '/api/auth/setup', { name: 'Owner', username: 'owner', password: 'owner-password', code: SETUP_CODE });
  assert.ok(setup && cookie);
  const auth = await call('POST', root + '/connect', {});
  await call('GET', root + '/callback?code=test-code&realmId=' + realm + '&state=' + new URL(auth.authorizeUrl).searchParams.get('state'), undefined, 303);
  const pending = (await call('GET', root + '/status')).connection;
  await call('POST', root + '/confirm', { ifVersion: pending.version, confirmed: true, vatNumber: 'GB123456789' });
  const confirmed = (await call('GET', root + '/status')).connection;
  const business = { business: 'Maple & Rye', email: 'buyer@example.test', address: '123 Baker Street', postcode: 'NR1 1AA', status: 'Active', paymentTerms: 'net-30' };
  await srv.sqlAsync(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES
    ('customer',${quotes(localId)},${quotes(JSON.stringify(business))},1,1),
    ('order',${quotes(stableOrder(1))},${quotes(JSON.stringify(orderData(1,14800)))},1,1),
    ('order',${quotes(stableOrder(2))},${quotes(JSON.stringify(orderData(2,15600)))},1,1),
    ('order',${quotes(stableOrder(3))},${quotes(JSON.stringify(orderData(3,15600)))},1,1)`);
  await call('PUT', root + '/mappings', { ifVersion: 0, connectionVersion: confirmed.version, customer: { localId, quickbooksId: '3' },
    coffeeItemId: '50', deliveryItemId: '51', taxMappings: [{ rateId: 'zero', basisPoints: 0, taxCodeId: '4' }], reviewed: true });
  const settings = await call('GET', '/api/admin/wholesale/invoice-settings');
  const saved = await call('PUT', '/api/admin/wholesale/invoice-settings', { ifVersion: settings.version,
    seller: { legalName: 'Test merchant', address: 'Test address', vatNumber: 'GB123456789' }, priceBasis: 'inclusive',
    vatRates: [{ id: 'zero', label: 'Zero rated', basisPoints: 0 }], defaultCoffeeRateId: 'zero', deliveryRateId: 'zero',
    invoicePrefix: 'INV-', firstInvoiceNumber: 1038, confirmed: true });
  async function issue(n) {
    const { invoice } = await call('POST', `/api/admin/wholesale/orders/${stableOrder(n)}/invoice`, { orderVersion: 1, settingsVersion: saved.version,
      invoiceDate: day, supplyDate: day, dueDate: day }, 201);
    return exportInvoice(invoice.id);
  }
  async function exportInvoice(invoiceId) {
    const reviewed = await call('GET', root + `/invoices/${invoiceId}/preview`);
    const { export: queued } = await call('POST', root + `/invoices/${invoiceId}/export`, { reviewed: true, fingerprint: reviewed.preview.fingerprint,
      connectionVersion: reviewed.connectionVersion, mappingVersion: reviewed.mappingVersion, modeVersion: reviewed.modeVersion }, 202);
    await call('POST', root + `/exports/${queued.id}/process`, {}, 202);
    for (let tries = 0; tries < 80; tries++) {
      const { export: outcome } = await call('GET', root + `/exports/${queued.id}`);
      if (outcome.state === 'linked') return outcome;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail('invoice failed to link');
  }
  const earlier = await issue(1);
  // The existing link represents a past £48 from this £180 receipt. Its earlier
  // invoice still has £100 outstanding. The other £132 is available for this order.
  const earlierInvoice = provider.state.invoices.sandbox.get(earlier.remoteId);
  earlierInvoice.Balance = 100;
  const paymentId = '900';
  const originalLink = { Amount: 48, LinkedTxn: [{ TxnId: earlier.remoteId, TxnType: 'Invoice' }] };
  const payment = { Id: paymentId, TotalAmt: 180, UnappliedAmt: 132, SyncToken: '1', CustomerRef: { value: '3', name: 'Maple & Rye' },
    CurrencyRef: { value: 'GBP' }, PaymentRefNum: 'ORDER-2', TxnDate: day, MetaData: { LastUpdatedTime: new Date().toISOString() }, Line: [originalLink] };
  provider.state.payments.sandbox.set(paymentId, payment);
  async function notify(payment, operation) {
    const event = JSON.stringify([{ specversion: '1.0', id: crypto.randomUUID(), source: 'intuit.test', type: `qbo.payment.${operation}.v1`,
      time: payment.MetaData.LastUpdatedTime, intuitaccountid: realm, intuitentityid: payment.Id, data: {} }]);
    const webhook = await fetch(srv.base + '/api/quickbooks/webhook/sandbox', { method: 'POST', headers: { 'content-type': 'application/json',
      'intuit-signature': createHmac('sha256', secret).update(event).digest('base64') }, body: event });
    assert.equal(webhook.status, 200, await webhook.text());
    for (let tries = 0; tries < 25; tries++) {
      const row = (await srv.sqlAsync(`SELECT version,unapplied_pence FROM qb_payment_receipts WHERE payment_id=${quotes(payment.Id)} AND sync_token=${Number(payment.SyncToken)}`))[0];
      if (row) return row;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail('receipt failed to project\n' + srv.log().slice(-2500));
  }
  const receipt = await notify(payment, 'created');
  const path = verb => root + `/receipts/${paymentId}/${verb}?env=sandbox&realmId=${realm}`;
  const hold = await call('POST', path('reserve'), { version: receipt.version, orderId: 'ORDER-2' });
  assert.equal(hold.reservation.amountPence, 13200);
  const target = await issue(2);
  const action = { version: receipt.version, reservationId: hold.reservation.id, reservationVersion: hold.reservation.version };
  await call('POST', path('apply').replace(realm, '999'), action, 409);
  provider.state.paymentUpdate = async (environment, update, requestId) => {
    assert.equal(environment, 'sandbox');
    assert.match(requestId, /^[\da-f-]{36}$/);
    assert.equal(update.Id, paymentId);
    assert.equal(update.SyncToken, '1');
    assert.deepEqual(update.Line, [originalLink, { Amount: 132, LinkedTxn: [{ TxnId: target.remoteId, TxnType: 'Invoice' }] }]);
    const invoice = provider.state.pay(environment, target.remoteId, 24);
    invoice.LinkedTxn = [{ TxnId: paymentId, TxnType: 'Payment' }];
    provider.state.payments[environment].set(paymentId, { ...payment, SyncToken: '2', Line: update.Line, UnappliedAmt: 0,
      MetaData: { LastUpdatedTime: new Date().toISOString() } });
    await srv.sqlAsync("UPDATE users SET role='staff' WHERE username='owner'");
    return { drop: true };
  };
  const forbidden = await call('POST', path('apply'), action, 403);
  assert.equal(forbidden.code, 'permission_denied');
  await srv.sqlAsync("UPDATE users SET role='admin' WHERE username='owner'");
  const applied = await call('GET', path('').replace('/?', '?'));
  assert.equal(applied.receipt.reservations[0].status, 'applied');
  assert.equal(applied.receipt.reservations[0].appliedPence, 13200);
  assert.equal(provider.state.invoices.sandbox.get(target.remoteId).Balance, 24);
  assert.equal(earlierInvoice.Balance, 100);
  await call('POST', path('apply'), action, 409);
  const writes = provider.state.calls.filter(row => row.method === 'POST' && row.path.endsWith('/payment'));
  assert.equal(writes.length, 1);
  assert.equal((await srv.sqlAsync('SELECT provider,status FROM qb_payment_applications'))[0].provider, 'fixture');

  const excess = { ...payment, Id: '901', PaymentRefNum: 'ORDER-3', TotalAmt: 180, UnappliedAmt: 180, Line: [] };
  provider.state.payments.sandbox.set(excess.Id, excess);
  const projectedExcess = await notify(excess, 'created');
  const actions = await Promise.all([1,2].map(() => call('POST', path('reserve').replace(paymentId, excess.Id),
    { version: projectedExcess.version, orderId: stableOrder(3) }, [200,409])));
  assert.equal(actions.filter(response => !!response.reservation).length, 1);
  const excessHold = actions.find(response => response.reservation).reservation;
  assert.equal(excessHold.amountPence, 15600);
  assert.equal(projectedExcess.unapplied_pence - excessHold.amountPence, 2400);
  await call('POST', path('release').replace(paymentId, excess.Id), { version: projectedExcess.version,
    reservationId: excessHold.id, reservationVersion: excessHold.version });
  provider.state.invoices.sandbox.set('700', { ...earlierInvoice, Id: '700', DocNumber: 'HIST-700', Balance: 0 });
  await srv.sqlAsync(`INSERT INTO wholesale_invoiced_elsewhere(order_id,customer_id,environment,realm_id,remote_id,remote_customer_id,
    doc_number,txn_date,total_pence,order_total_pence,actor,created_at) VALUES(${quotes(stableOrder(3))},${quotes(localId)},
    'sandbox',${quotes(realm)},'700','3','HIST-700',${quotes(day)},15600,15600,'Fixture admin',1)`);
  const blockedArchived = await call('POST', path('reserve').replace(paymentId, excess.Id), { version: projectedExcess.version, orderId: stableOrder(3) }, 409);
  assert.match(blockedArchived.message, /HIST-700/);
  assert.equal((await srv.sqlAsync("SELECT SUM(amount_pence) AS held FROM qb_payment_reservations WHERE payment_id='901'"))[0].held, 0);

  const monthlyRoot = '/api/admin/wholesale/invoicing';
  const when = new Date();
  when.setUTCDate(1);
  when.setUTCMonth(when.getUTCMonth() - 1);
  const terms = { id: 'net-30', label: '30 days', note: '' };
  const dispatched = (n, price) => ({ ...orderData(n,price), status: 'Dispatched', dispatchedAt: when.getTime(), paymentTerms: terms });
  await srv.sqlAsync(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES
    ('order',${quotes(stableOrder(4))},${quotes(JSON.stringify(dispatched(4,9000)))},1,1),
    ('order',${quotes(stableOrder(5))},${quotes(JSON.stringify(dispatched(5,6000)))},1,1)`);
  await call('PUT', monthlyRoot + `/accounts/${localId}/schedule`, { ifVersion: 0, cadence: 'monthly' });
  const combinedPayment = { ...payment, Id: '902', PaymentRefNum: 'Monthly advance', TotalAmt: 150, UnappliedAmt: 150, Line: [] };
  provider.state.payments.sandbox.set(combinedPayment.Id, combinedPayment);
  const projectedCombined = await notify(combinedPayment, 'created');
  const combinedPath = verb => path(verb).replace(paymentId, combinedPayment.Id);
  const holdFor = async n => (await call('POST', combinedPath('reserve'), { version: projectedCombined.version, orderId: stableOrder(n) })).reservation;
  const firstMonthly = await holdFor(4);
  const secondMonthly = await holdFor(5);
  const period = when.toISOString().slice(0, 7);
  const monthly = await call('GET', monthlyRoot + '/batches?period=' + period);
  const selected = monthly.candidates.find(entry => entry.account === localId);
  assert.equal(selected.orders, 2);
  const batch = await call('POST', monthlyRoot + '/batches/preview', { period, delivery: 'issue', selected: [selected.id] }, 201);
  const batchPath = monthlyRoot + '/batches/' + batch.id;
  await call('POST', batchPath + '/approve', { reviewed: true });
  const monthlyIssued = await call('POST', batchPath + `/items/${batch.items[0].id}/run`, {});
  const combinedInvoice = await exportInvoice(monthlyIssued.items[0].invoiceId);
  const linkedMonthly = { Amount: 90, LinkedTxn: [{ TxnId: combinedInvoice.remoteId, TxnType: 'Invoice' }] };
  const monthlyInvoice = provider.state.pay('sandbox', combinedInvoice.remoteId, 60);
  monthlyInvoice.LinkedTxn = [{ TxnId: combinedPayment.Id, TxnType: 'Payment' }];
  const bookkeeperUpdate = { ...combinedPayment, SyncToken: '2', UnappliedAmt: 60, Line: [linkedMonthly], MetaData: { LastUpdatedTime: new Date().toISOString() } };
  provider.state.payments.sandbox.set(combinedPayment.Id, bookkeeperUpdate);
  const afterBookkeeper = await notify(bookkeeperUpdate, 'updated');
  const readHold = async id => (await srv.sqlAsync(`SELECT version,status,amount_pence FROM qb_payment_reservations WHERE id=${quotes(id)}`))[0];
  const reviewMonthly = await readHold(firstMonthly.id);
  const external = await call('POST', combinedPath('reconcile'), { version: afterBookkeeper.version, reservationId: firstMonthly.id, reservationVersion: reviewMonthly.version });
  assert.equal(external.status, 'review');
  assert.equal(external.reservation.appliedPence, 0);
  assert.equal(external.reservation.amountPence, 9000);
  assert.equal(external.invoiceOutstandingPence, 6000);
  const otherMonthly = await readHold(secondMonthly.id);
  assert.equal(otherMonthly.status, 'review');
  assert.equal(otherMonthly.amount_pence, 6000);
  await call('POST', combinedPath('release'), { version: afterBookkeeper.version, reservationId: secondMonthly.id, reservationVersion: otherMonthly.version });
  const confirmedMonthly = await call('POST', combinedPath('reconcile'),
    { version: afterBookkeeper.version, reservationId: firstMonthly.id, reservationVersion: (await readHold(firstMonthly.id)).version });
  assert.equal(confirmedMonthly.reservation.appliedPence, 9000);
  assert.equal(confirmedMonthly.invoiceOutstandingPence, 6000);
  const reservedAgain = await call('POST', combinedPath('reserve'), { version: afterBookkeeper.version, orderId: stableOrder(5) });
  assert.equal(reservedAgain.reservation.amountPence, 6000);
  const noDuplicateClaim = await call('POST', combinedPath('reconcile'), { version: afterBookkeeper.version,
    reservationId: reservedAgain.reservation.id, reservationVersion: reservedAgain.reservation.version });
  assert.equal(noDuplicateClaim.reservation.appliedPence, 0);
  assert.equal(noDuplicateClaim.reservation.amountPence, 6000);

  const historical = { ...payment, Id: '905', PaymentRefNum: 'ORDER-1' };
  provider.state.payments.sandbox.set(historical.Id, historical);
  earlierInvoice.LinkedTxn = [{ TxnId: historical.Id, TxnType: 'Payment' }];
  const projectedHistorical = await notify(historical, 'created');
  const historicalPath = verb => path(verb).replace(paymentId, historical.Id);
  const historicalHold = (await call('POST', historicalPath('reserve'), { version: projectedHistorical.version, orderId: stableOrder(1) })).reservation;
  assert.equal(historicalHold.amountPence, 10000);
  const unchanged = await call('POST', historicalPath('reconcile'), { version: projectedHistorical.version,
    reservationId: historicalHold.id, reservationVersion: historicalHold.version });
  assert.equal(unchanged.reservation.appliedPence, 0);
  assert.equal(unchanged.reservation.amountPence, 10000);
  assert.equal(projectedHistorical.unapplied_pence - unchanged.reservation.amountPence, 3200);
  assert.equal(unchanged.invoiceOutstandingPence, 10000);
  const genuineLine = { ...originalLink, Amount: 20 };
  const genuine = { ...historical, SyncToken: '2', UnappliedAmt: 112, Line: [originalLink, genuineLine],
    MetaData: { LastUpdatedTime: new Date().toISOString() } };
  earlierInvoice.Balance = 80;
  provider.state.payments.sandbox.set(genuine.Id, genuine);
  const projectedGenuine = await notify(genuine, 'updated');
  const externalCheck = await call('POST', historicalPath('reconcile'), { version: projectedGenuine.version, reservationId: historicalHold.id,
    reservationVersion: (await readHold(historicalHold.id)).version });
  assert.equal(externalCheck.reservation.appliedPence, 2000);
  assert.equal(externalCheck.reservation.amountPence, 8000);
  assert.equal(projectedGenuine.unapplied_pence - externalCheck.reservation.amountPence, 3200);
  let postedHistoricalLines;
  provider.state.paymentUpdate = async (environment, update) => {
    assert.equal(update.Id, historical.Id);
    assert.deepEqual(update.Line, [originalLink, genuineLine, { ...originalLink, Amount: 80 }]);
    postedHistoricalLines = update.Line;
    await srv.sqlAsync(`UPDATE wholesale_preview SET data=json_set(data,'$.status','Cancelled'),version=version+1
      WHERE kind='order' AND id=${quotes(stableOrder(1))}`);
    return { drop: true };
  };
  const application = { version: projectedGenuine.version, reservationId: historicalHold.id, reservationVersion: externalCheck.reservation.version };
  const cancelled = await call('POST', historicalPath('apply'), application, 202);
  assert.equal(cancelled.status, 'uncertain');
  assert.equal((await readHold(historicalHold.id)).amount_pence, 8000);
  await call('POST', historicalPath('release'), application, 409);
  await call('POST', historicalPath('reconcile').replace(realm, '999'), application, 409);
  await call('POST', path('reserve').replace(paymentId, excess.Id), { version: projectedExcess.version, orderId: stableOrder(1) }, 409);
  await srv.sqlAsync(`DELETE FROM wholesale_invoice_coverage WHERE order_id=${quotes(stableOrder(1))}`);
  const pendingDetail = await call('GET', historicalPath('').replace('/?', '?'));
  const pendingReservation = pendingDetail.receipt.reservations.find(row => row.id === historicalHold.id);
  assert.equal(pendingReservation.status, 'uncertain');
  assert.equal(pendingReservation.providerInvoiceId, earlier.remoteId);
  assert.ok(pendingReservation.invoiceNumber);
  assert.equal(pendingReservation.canReconcile, true);
  assert.equal(pendingReservation.canApply, false);
  const capabilityPath = root + `/receipts/capabilities?env=sandbox&realmId=${realm}`;
  const capabilities = await call('GET', capabilityPath);
  assert.equal(capabilities.sandboxApply, true);
  const paused = await call('POST', capabilityPath, { confirmed: true, version: capabilities.version, connectionVersion: capabilities.connectionVersion,
    autoReserve: false, sandboxApply: false });
  assert.equal(paused.sandboxApply, false);
  await call('PUT', root + '/mappings', { ifVersion: 1, connectionVersion: confirmed.version,
    coffeeItemId: '51', deliveryItemId: '51', taxMappings: [{ rateId: 'zero', basisPoints: 0, taxCodeId: '4' }], reviewed: true });

  earlierInvoice.Balance = 0;
  earlierInvoice.LinkedTxn = [];
  const committedAfterCancellation = { ...genuine, SyncToken: '3', Line: postedHistoricalLines, UnappliedAmt: 32,
    MetaData: { LastUpdatedTime: new Date().toISOString() } };
  provider.state.payments.sandbox.set(historical.Id, committedAfterCancellation);
  const latestReceipt = await notify(committedAfterCancellation, 'updated');
  application.version = latestReceipt.version;
  await call('POST', historicalPath('reconcile'), application, 202);
  assert.equal((await readHold(historicalHold.id)).amount_pence, 8000, 'matching receipt pence alone does not confirm application');
  earlierInvoice.LinkedTxn = [{ TxnId: historical.Id, TxnType: 'Payment' }];
  const settled = await call('POST', historicalPath('apply'), application);
  assert.equal(settled.reservation.appliedPence, 10000);
  assert.equal(settled.reservation.amountPence, 0);
  assert.equal(settled.invoiceOutstandingPence, 0);
  assert.equal((await srv.sqlAsync(`SELECT status FROM qb_payment_applications WHERE reservation_id=${quotes(historicalHold.id)}`))[0].status, 'confirmed');
  await call('POST', historicalPath('apply'), { ...application, reservationVersion: settled.reservation.version }, 409);
  assert.equal(provider.state.calls.filter(row => row.method === 'POST' && row.path.endsWith('/payment')).length, 2);

  // A provider reversal keeps the historical application but surfaces the affected order for review.
  const reopened = provider.state.pay('sandbox', target.remoteId, 156);
  reopened.LinkedTxn = [];
  const reversed = { ...payment, SyncToken: '3', MetaData: { LastUpdatedTime: new Date().toISOString() } };
  provider.state.payments.sandbox.set(paymentId, reversed);
  await notify(reversed, 'updated');
  for (let tries = 0; tries < 25; tries++) {
    const latest = (await srv.sqlAsync(`SELECT status,applied_pence,amount_pence FROM qb_payment_reservations WHERE id=${quotes(hold.reservation.id)}`))[0];
    if (latest?.status === 'review') {
      assert.equal(latest.applied_pence, 13200);
      assert.equal(latest.amount_pence, 0);
      await call('POST', capabilityPath, { confirmed: true, version: paused.version, connectionVersion: paused.connectionVersion,
        autoReserve: false, sandboxApply: true }, 409);
      await srv.sqlAsync(`UPDATE qb_payment_capabilities SET version=version+1,auto_reserve=1 WHERE environment='sandbox' AND realm_id='${realm}';
        INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES
          ('order',${quotes(stableOrder(6))},${quotes(JSON.stringify(orderData(6,15600)))},1,1),
          ('order',${quotes(stableOrder(7))},${quotes(JSON.stringify({ ...orderData(7,15600), reference: 'ORDER-6' }))},1,1)`);
      const ambiguous = { ...excess, Id: '903', PaymentRefNum: 'ORDER-6', MetaData: { LastUpdatedTime: new Date().toISOString() } };
      const exact = { ...ambiguous, Id: '904', PaymentRefNum: stableOrder(6) };
      provider.state.payments.sandbox.set(ambiguous.Id, ambiguous);
      provider.state.payments.sandbox.set(exact.Id, exact);
      await notify(ambiguous, 'created');
      await notify(exact, 'created');
      for (let checks = 0; checks < 25; checks++) {
        const matches = await srv.sqlAsync("SELECT payment_id,order_id,amount_pence FROM qb_payment_reservations WHERE payment_id IN ('903','904')");
        if (matches.length) {
          assert.deepEqual(matches, [{ payment_id: exact.Id, order_id: stableOrder(6), amount_pence: 15600 }]);
          await srv.sqlAsync(`UPDATE qb_payment_capabilities SET version=version+1,auto_reserve=0,sandbox_apply=1 WHERE environment='sandbox' AND realm_id='${realm}';
            INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES
              ('order',${quotes(stableOrder(8))},${quotes(JSON.stringify(orderData(8,14800)))},1,1),
              ('order',${quotes(stableOrder(9))},${quotes(JSON.stringify(orderData(9,15600)))},1,1)`);
          await exerciseSplit({ provider, srv, call, notify, left: await issue(8), right: await issue(9) });
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      assert.fail('the opted-in exact reference was not reserved');

    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('the changed provider allocation stayed confirmed');
});

async function exerciseSplit({ provider, srv, call, notify, left, right }) {
  const paymentId = '980';
  const invoices = [left, right].map(row => provider.state.invoices.sandbox.get(row.remoteId));
  const docNumbers = invoices.map(invoice => invoice.DocNumber);
  const payment = {
    Id: paymentId, CustomerRef: { value: '3', name: 'Maple & Rye' }, CurrencyRef: { value: 'GBP' },
    TotalAmt: 350, UnappliedAmt: 350, SyncToken: '1', PaymentRefNum: docNumbers.join(' / '),
    TxnDate: day, MetaData: { LastUpdatedTime: new Date().toISOString() }, Line: [],
  };
  provider.state.payments.sandbox.set(paymentId, payment);
  const { version } = await notify(payment, 'created');
  const now = Date.now();
  await srv.sqlAsync(`INSERT OR REPLACE INTO qb_payment_sync(environment,realm_id,connection_generation,connection_version,
    phase,scan_started_at,covered_from,covered_through,last_success_at)
    SELECT environment,realm_id,generation,version,'cdc',${now},'${day}',${now},${now} FROM quickbooks_connections WHERE environment='sandbox'`);
  const path = verb => root + '/receipts/' + paymentId + (verb ? '/' + verb : '') + '?env=sandbox&realmId=' + realm;
  const detail = async () => (await call('GET', path(''))).receipt;
  const post = (verb, body, status = 200) => call('POST', path(verb), body, status);
  const writes = () => provider.state.calls.filter(row => row.method === 'POST' && row.path.endsWith('/payment')).length;
  const initialWrites = writes();
  const unidentified = { ...payment, Id: '981', CustomerRef: { value: '871', name: 'The Yard' }, PaymentRefNum: 'YARD DEC' };
  provider.state.payments.sandbox.set(unidentified.Id, unidentified);
  const heldVersion = (await notify(unidentified, 'created')).version;
  const heldPath = (verb = '') => path(verb).replace('/980', '/981');
  const getHeld = async () => (await call('GET', heldPath())).receipt;
  assert.equal((await getHeld()).canHoldEvidence, true);
  const hold = { version: heldVersion, evidenceHoldVersion: 0 };
  const held = await call('POST', heldPath('hold-evidence'), hold);
  assert.equal(held.status, 'held');
  const heldDetail = await getHeld();
  assert.equal(heldDetail.status, 'held');
  assert.equal(heldDetail.needsReview, false);
  assert.equal(heldDetail.unappliedPence, 35000);
  assert.ok(heldDetail.evidenceHold);
  const queuedHolds = await call('GET', root + `/receipts?env=sandbox&realmId=${realm}&status=held`);
  assert.deepEqual(queuedHolds.receipts.map(receipt => receipt.paymentId), [unidentified.Id]);
  await call('POST', heldPath('restore-review'), hold, 409);
  await call('POST', heldPath('restore-review'), { ...hold, evidenceHoldVersion: heldDetail.evidenceHoldVersion });
  assert.equal((await getHeld()).needsReview, true);
  assert.equal((await getHeld()).evidenceHold, null);
  const candidates = (await detail()).splitCandidates;
  assert.deepEqual(candidates.map(row => row.number), docNumbers);
  const ids = candidates.map(row => row.invoiceId);
  const partial = await post('split-preview', { version, invoiceIds: [ids[0]] });
  assert.equal(partial.selectedPence, candidates[0].outstandingPence);
  assert.equal(partial.unappliedPence, 35000 - partial.selectedPence);
  await post('split-confirm', { version, invoiceIds: ids, fingerprint: partial.fingerprint, confirmed: true }, 409);
  assert.equal(writes(), initialWrites);
  const full = await post('split-preview', { version, invoiceIds: ids });
  const expected = candidates.reduce((pence, row) => pence + row.outstandingPence, 0);
  assert.equal(full.selectedPence, expected);
  assert.equal(full.unappliedPence, 35000 - expected);
  const settle = index => {
    const invoice = provider.state.pay('sandbox', invoices[index].Id, 0);
    invoice.LinkedTxn = [{ TxnId: paymentId, TxnType: 'Payment' }];
  };
  const previousWriter = provider.state.paymentUpdate;
  try {
    provider.state.paymentUpdate = async (environment, update) => {
      assert.equal(environment, 'sandbox');
      assert.equal(update.Id, paymentId);
      assert.equal(update.SyncToken, '1');
      assert.deepEqual(update.Line, candidates.map((candidate, index) => ({
        Amount: candidate.outstandingPence / 100, LinkedTxn: [{ TxnId: invoices[index].Id, TxnType: 'Invoice' }],
      })));
      settle(0);
      provider.state.payments.sandbox.set(paymentId, { ...payment, Line: update.Line, SyncToken: '2',
        UnappliedAmt: (35000 - expected) / 100, MetaData: { LastUpdatedTime: new Date().toISOString() } });
      return { drop: true };
    };
    const request = { version, invoiceIds: ids, fingerprint: full.fingerprint, confirmed: true };
    assert.equal((await post('split-confirm', request, 202)).status, 'uncertain');
    assert.equal((await detail()).reviewKind, 'refresh');
    await post('split-confirm', request, [202, 409]);
    const recheck = async expectedStatus => post('split-recheck', { version: (await detail()).version }, expectedStatus);
    assert.equal((await recheck(202)).status, 'uncertain');
    assert.equal((await detail()).availablePence, 0);
    assert.equal(writes(), initialWrites + 1);
    settle(1);
    assert.equal((await recheck(200)).status, 'confirmed');
    const checked = await detail();
    assert.equal(checked.unappliedPence, full.unappliedPence);
    assert.deepEqual(checked.allocations.map(line => line.id).sort(), invoices.map(invoice => invoice.Id).sort());
    assert.equal(writes(), initialWrites + 1);
  } finally {
    provider.state.paymentUpdate = previousWriter;
  }
}
