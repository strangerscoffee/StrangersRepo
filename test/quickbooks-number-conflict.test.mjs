import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { SETUP_CODE, startServer } from './harness.mjs';
import { quickBooksVars, startQuickBooksProvider } from './quickbooks-provider.mjs';

const wholesale = '/api/admin/wholesale';
const quickbooks = wholesale + '/quickbooks';
let server;
let provider;
let admin;
let buyer;

async function call(method, path, body, cookie = admin) {
  const url = new URL(path, server.base);
  if (path.startsWith(quickbooks)) url.searchParams.set('environment', 'sandbox');
  const response = await fetch(url, {
    method,
    redirect: 'manual',
    headers: { connection: 'close', 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  const cookieHeader = response.headers.getSetCookie().find(value => /^sf(?:bb|_wholesale)_session=[\w-]/.test(value));
  return { status: response.status, data, cookie: cookieHeader?.split(';')[0] };
}

async function ok(method, path, body, cookie) {
  const response = await call(method, path, body, cookie);
  assert.ok(response.status >= 200 && response.status < 400, `${path} ${response.status} ${JSON.stringify(response.data)}`);
  return response;
}

async function settings() {
  return (await ok('GET', wholesale + '/invoice-settings')).data;
}

async function numbering(shared) {
  return (await ok('PUT', wholesale + '/invoice-settings/numbering', { ifVersion: (await settings()).version, shared })).data;
}

async function draftOrder() {
  const profile = (await ok('GET', '/api/wholesale/session', undefined, buyer)).data.customer;
  const { order } = (await ok('POST', '/api/wholesale/orders', {
    requestId: crypto.randomUUID(), customerVersion: profile.version, delivery: 'Roastery collection',
    lines: [{ productId: 'brazil', pack: 'kilo', grind: 'beans', quantity: 2, price: 1800 }],
  }, buyer)).data;
  return {
    path: `${wholesale}/orders/${order.id}/invoice`, customerId: profile.id,
    body: { orderVersion: order.version, settingsVersion: (await settings()).version, invoiceDate: '2026-12-07', supplyDate: '2026-12-07' },
  };
}

async function issue() {
  const { path, body } = await draftOrder();
  return (await ok('POST', path, body)).data.invoice;
}

async function exportState(id) {
  const path = quickbooks + '/exports/' + id;
  await ok('POST', path + '/process', {});
  for (let attempt = 0; attempt < 60; attempt++) {
    const row = (await ok('GET', path)).data.export;
    if (['review', 'linked', 'uncertain'].includes(row.state)) return row;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('Export did not reach a settled state.');
}

async function send(invoice) {
  const path = quickbooks + '/invoices/' + invoice.id;
  const { preview, connectionVersion, mappingVersion, modeVersion } = (await ok('GET', path + '/preview')).data;
  const { export: { id } } = (await ok('POST', path + '/export', {
    fingerprint: preview.fingerprint, connectionVersion, mappingVersion, modeVersion, reviewed: true,
  })).data;
  return exportState(id);
}

const writes = () => provider.state.calls.filter(call => call.method === 'POST' && call.path.endsWith('/invoice'));

before(async () => {
  provider = await startQuickBooksProvider();
  server = await startServer({ vars: ({ base }) => ({ ...quickBooksVars(provider.origin), QUICKBOOKS_REDIRECT_URI: base + quickbooks + '/callback' }) });
  admin = (await ok('POST', '/api/auth/setup', { name: 'Fixture Owner', username: 'owner', password: 'owner-password', code: SETUP_CODE }, null)).cookie;
  const { customer } = (await ok('POST', wholesale + '/customers', {
    business: 'The Old Dairy', status: 'Active', email: 'buyer@example.test',
    address: '1 Test Road', postcode: 'NR1 1AA', paymentTerms: 'net-30',
  })).data;
  const { temporaryPassword } = (await ok('POST', wholesale + '/customers/' + customer.id + '/account', { username: 'dairy.buyer' })).data;
  buyer = (await ok('POST', '/api/wholesale/auth/change-password', {
    username: 'dairy.buyer', password: temporaryPassword, newPassword: 'fixture-buyer-password',
  }, null)).cookie;
  const { authorizeUrl } = (await ok('POST', quickbooks + '/connect', {})).data;
  const nonce = new URL(authorizeUrl).searchParams.get('state');
  await ok('GET', quickbooks + '/callback?code=test-code&realmId=1234567890&state=' + nonce);
  const { connection } = (await ok('GET', quickbooks + '/status')).data;
  await ok('POST', quickbooks + '/confirm', { ifVersion: connection.version, vatNumber: 'GB123456789', confirmed: true });
  const mappings = (await ok('GET', quickbooks + '/mappings')).data;
  await ok('PUT', quickbooks + '/mappings', {
    ifVersion: mappings.version, connectionVersion: (await ok('GET', quickbooks + '/status')).data.connection.version,
    customer: { localId: customer.id, quickbooksId: '3' }, coffeeItemId: '50', deliveryItemId: '51',
    taxMappings: [{ rateId: 'standard', basisPoints: 2000, taxCodeId: '3' }], term: { localId: 'net-30', quickbooksId: '30' }, reviewed: true,
  });
  await ok('PUT', wholesale + '/invoice-settings', {
    ifVersion: (await settings()).version, seller: { legalName: 'Fixture Merchant Ltd', address: 'Test address', vatNumber: 'GB123456789' },
    priceBasis: 'inclusive', vatRates: [{ id: 'standard', label: 'Standard', basisPoints: 2000 }],
    defaultCoffeeRateId: 'standard', deliveryRateId: 'standard', invoicePrefix: 'QB-', firstInvoiceNumber: 1, confirmed: true,
  });
});

after(async () => {
  await server?.stop();
  await provider?.stop();
});

test('Shared numbering skips occupied candidates missing from the bounded recent listings', async () => {
  const invoices = provider.state.invoices.sandbox;
  invoices.set('7100', { Id: '7100', DocNumber: '10293' });
  for (let index = 0; index < 100; index++) {
    const id = String(8000 + index);
    invoices.set(id, { Id: id, DocNumber: 'OLD-' + index });
  }
  provider.state.otherForms = { sandbox: {
    SalesReceipt: [{ Id: '9100', DocNumber: '10292' }],
    CreditMemo: [{ Id: '9200', DocNumber: '10294' }, ...Array.from({ length: 100 }, (_, index) => ({ Id: String(9300 + index), DocNumber: 'CM-' + index }))],
  } };
  try {
    assert.equal((await numbering(true)).nextNumber, '10295');
    const oldReceipts = Array.from({ length: 24 }, (_, index) => ({ Id: String(9400 + index), DocNumber: String(10295 + index) }));
    const newerReceipts = Array.from({ length: 100 }, (_, index) => ({ Id: String(9600 + index), DocNumber: 'SR-' + index }));
    provider.state.otherForms.sandbox.SalesReceipt.unshift(...oldReceipts);
    provider.state.otherForms.sandbox.SalesReceipt.push(...newerReceipts, { Id: '9700', DocNumber: '10292' });
    assert.equal((await issue()).number, '10319');
    assert.equal(writes().length, 0);
  } finally {
    await numbering(false);
    invoices.clear();
    provider.state.otherForms = undefined;
  }
});

test('A collision with another QuickBooks customer keeps a separate proof and preserves the issued export on retry', async () => {
  const invoice = await issue();
  const other = { Id: '7100', SyncToken: '0', DocNumber: invoice.number, CustomerRef: { value: '99', name: 'Strangers Roastery' }, TxnDate: '2026-12-07', TotalAmt: 4174.43 };
  provider.state.invoices.sandbox.set(other.Id, other);
  try {
    const before = writes().length;
    const held = await send(invoice);
    assert.equal(held.state, 'review');
    assert.equal(held.remoteId, '');
    assert.equal(held.numberConflict, true);
    assert.match(held.lastError, /Strangers Roastery, £4,174\.43, 7 Dec/);
    assert.equal(writes().length, before);
    const inspect = () => server.sql(`SELECT request_id,payload,source_hash,number_conflict,created_remote,write_started_at,write_attempted_at FROM quickbooks_exports WHERE id=${held.id}`)[0];
    const earlier = inspect();
    assert.deepEqual(JSON.parse(earlier.number_conflict), { kind: 'Invoice', remoteId: other.Id, customerRef: '99' });
    assert.deepEqual([earlier.created_remote, earlier.write_started_at, earlier.write_attempted_at], [0, 0, 0]);
    other.DocNumber = '10239';
    const { modeVersion } = (await ok('GET', quickbooks + '/status')).data;
    await ok('POST', quickbooks + '/exports/' + held.id + '/retry', { ifVersion: held.version, modeVersion, reviewed: true });
    const linked = await exportState(held.id);
    assert.equal(linked.state, 'linked');
    assert.notEqual(linked.remoteId, other.Id);
    assert.equal(linked.number, invoice.number);
    assert.equal(writes().length, before + 1);
    const later = inspect();
    assert.ok(later.write_attempted_at > 0);
    assert.deepEqual([later.request_id, later.payload, later.source_hash, later.number_conflict],
      [earlier.request_id, earlier.payload, earlier.source_hash, earlier.number_conflict]);
    assert.equal(JSON.parse(writes().at(-1).body).CustomerRef.value, '3');
    assert.equal(other.DocNumber, '10239');
  } finally {
    provider.state.invoices.sandbox.delete(other.Id);
  }
});

test('An invoice with the same customer but different details receives no foreign-customer proof', async () => {
  const invoice = await issue();
  const disputed = { Id: '7100', SyncToken: '0', DocNumber: invoice.number, CustomerRef: { value: '3' }, TxnDate: '2026-12-07', TotalAmt: 4174.43 };
  provider.state.invoices.sandbox.set(disputed.Id, disputed);
  try {
    const before = writes().length;
    const held = await send(invoice);
    assert.equal(held.state, 'review');
    assert.equal(held.numberConflict, false);
    assert.equal(held.remoteId, '');
    assert.match(held.lastError, /Compare the website invoice with the QuickBooks record/);
    assert.equal(server.sql(`SELECT number_conflict FROM quickbooks_exports WHERE id=${held.id}`)[0].number_conflict, '');
    assert.equal(writes().length, before);
  } finally {
    provider.state.invoices.sandbox.delete(disputed.Id);
  }
});

test('A different QuickBooks customer carrying our exact request marker remains under review', async () => {
  const invoice = await issue();
  const path = quickbooks + '/invoices/' + invoice.id;
  const { preview } = (await ok('GET', path + '/preview')).data;
  assert.ok(preview.requestId);
  const suspected = {
    Id: '7100', SyncToken: '0', DocNumber: invoice.number,
    CustomerRef: { value: '99' }, TxnDate: '2026-12-07', TotalAmt: 4174.43,
    PrivateNote: 'Strangers request: ' + preview.requestId,
  };
  provider.state.invoices.sandbox.set(suspected.Id, suspected);
  try {
    const before = writes().length;
    const held = await send(invoice);
    assert.equal(held.state, 'review');
    assert.equal(held.numberConflict, false);
    assert.equal(held.remoteId, '');
    assert.equal(server.sql(`SELECT number_conflict FROM quickbooks_exports WHERE id=${held.id}`)[0].number_conflict, '');
    assert.equal(writes().length, before);
  } finally {
    provider.state.invoices.sandbox.delete(suspected.Id);
  }
});

async function probeNumbering() {
  return call('PUT', wholesale + '/invoice-settings/numbering', { ifVersion: (await settings()).version, shared: true });
}

const invoiceCount = () => server.sql('SELECT COUNT(*) AS count FROM wholesale_invoices')[0].count;

test('An empty exact QuickBooks response declaring positive matches cannot authorize a number', async () => {
  const before = invoiceCount();
  const original = await settings();
  provider.state.otherForms = { sandbox: { CreditMemo: [{ Id: '9100', DocNumber: '22000' }] } };
  provider.state.readGate = {
    path: '/query', query: "FROM Invoice WHERE DocNumber = '22001'", once: true,
    response: { QueryResponse: { Invoice: [], startPosition: 1, maxResults: 1, totalCount: 1 } },
  };
  try {
    const result = await probeNumbering();
    assert.equal(result.status, 503);
    assert.equal(result.data.code, 'invoice_number_unavailable');
    assert.equal((await settings()).version, original.version);
    assert.equal(invoiceCount(), before);
  } finally {
    provider.state.readGate = null;
    provider.state.otherForms = undefined;
    if ((await settings()).settings.sharedNumbering) await numbering(false);
  }
});

test('A rate-limited QuickBooks number check leaves settings and invoice ledger untouched', async () => {
  const before = invoiceCount();
  const original = await settings();
  const posts = writes().length;
  provider.state.fail = { path: '/query', status: 429, retryAfter: '2', faultCode: '500' };
  try {
    const result = await probeNumbering();
    assert.equal(result.status, 503);
    assert.equal(result.data.code, 'invoice_number_unavailable');
    assert.equal((await settings()).version, original.version);
    assert.equal(invoiceCount(), before);
    assert.equal(writes().length, posts);
  } finally {
    provider.state.fail = null;
  }
});

test('A number taken during its exact QuickBooks check advances to the first verified free number', async () => {
  const before = invoiceCount();
  const sales = [{ Id: '9100', DocNumber: '22000' }];
  provider.state.otherForms = { sandbox: { SalesReceipt: sales } };
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  provider.state.readGate = {
    path: '/query', query: "FROM SalesReceipt WHERE DocNumber = '22001'", once: true, wait,
  };
  const result = probeNumbering();
  try {
    for (let tries = 0; provider.state.readGate && tries < 200; tries++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(provider.state.readGate, null, 'the recent and grouped reads finished before the exact lookup');
    sales.push({ Id: '9101', DocNumber: '22001' });
    release();
    const checked = await result;
    assert.equal(checked.status, 200);
    assert.equal(checked.data.nextNumber, '22002');
    assert.equal(invoiceCount(), before);
  } finally {
    release();
    await result;
    provider.state.readGate = null;
    provider.state.otherForms = undefined;
    if ((await settings()).settings.sharedNumbering) await numbering(false);
  }
});

test('The shared sequence progresses beyond 96 older invoices while preserving the first gap', async () => {
  const before = invoiceCount();
  const older = Array.from({ length: 97 }, (_, index) => ({ Id: String(7100 + index), DocNumber: String(22001 + index) }));
  const newer = Array.from({ length: 100 }, (_, index) => ({ Id: String(8100 + index), DocNumber: 'SR-' + index }));
  provider.state.otherForms = { sandbox: { SalesReceipt: [
    ...older, { Id: '7500', DocNumber: '22099' }, ...newer, { Id: '9100', DocNumber: '22000' },
  ] } };
  try {
    const checked = await probeNumbering();
    assert.equal(checked.status, 200);
    assert.equal(checked.data.nextNumber, '22098');
    assert.equal(invoiceCount(), before);
  } finally {
    provider.state.otherForms = undefined;
    if ((await settings()).settings.sharedNumbering) await numbering(false);
  }
});

test('The shared sequence follows an older numeric suffix even when the prefix contains digits', async () => {
  const row = server.sql('SELECT seq,invoice_number FROM wholesale_invoices ORDER BY seq DESC LIMIT 1')[0];
  assert.match(row.invoice_number, /^QB-\d+$/);
  server.sql(`UPDATE wholesale_invoices SET invoice_number='FY26-022001' WHERE seq=${row.seq}`);
  provider.state.otherForms = { sandbox: { SalesReceipt: [{ Id: '9100', DocNumber: '22000' }] } };
  try {
    const checked = await probeNumbering();
    assert.equal(checked.status, 200);
    assert.equal(checked.data.nextNumber, '22002');
  } finally {
    provider.state.otherForms = undefined;
    server.sql(`UPDATE wholesale_invoices SET invoice_number='${row.invoice_number}' WHERE seq=${row.seq}`);
    if ((await settings()).settings.sharedNumbering) await numbering(false);
  }
});

test('Manual shared-number issuance stops when billing policy changes during lookup', async () => {
  const before = invoiceCount();
  const posts = writes().length;
  provider.state.otherForms = { sandbox: { SalesReceipt: [{ Id: '9100', DocNumber: '22000' }] } };
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  let result;
  try {
    const { nextNumber } = await numbering(true);
    const { path, body, customerId } = await draftOrder();
    const billingPath = wholesale + '/customers/' + customerId + '/billing';
    const { version } = (await ok('GET', billingPath)).data;
    assert.equal((await ok('POST', path + '/preview', body)).data.invoice.id, null);
    provider.state.readGate = { path: '/query', query: "FROM Invoice WHERE DocNumber = '" + nextNumber + "'", once: true, wait };
    result = call('POST', path, body);
    for (let tries = 0; provider.state.readGate && tries < 200; tries++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(provider.state.readGate, null, 'invoice draft validated before the provider lookup paused');
    await ok('PUT', billingPath, { ifVersion: version, noInvoice: true, hidePrices: false, paymentTerms: 'net-30' });
    release();
    assert.equal((await result).status, 409);
    assert.equal(invoiceCount(), before);
    assert.equal(writes().length, posts);
    assert.equal((await call('POST', path, body)).data.code, 'no_invoice');
  } finally {
    release();
    await result;
    provider.state.readGate = null;
    provider.state.otherForms = undefined;
    if ((await settings()).settings.sharedNumbering) await numbering(false);
  }
});
