import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { remoteDatabase } from '../scripts/migrate-d1.mjs';
import { exampleInvoice, exampleMappings, exampleRemote } from './fixtures/quickbooks.mjs';
import { quickBooksVars, startQuickBooksProvider } from './quickbooks-provider.mjs';

const origin = 'http://127.0.0.1';
const realm = '1234567890';
const verifier = { production: 'production-verifier-secret-for-tests', sandbox: 'sandbox-verifier-secret-for-tests' };
const wakeups = [];
let sqlite, db, worker, helpers, provider, env, beforeWrite, bundleDir;

async function run(sql, ...args) { return db.prepare(sql).bind(...args).run(); }
async function first(sql, ...args) { return db.prepare(sql).bind(...args).first(); }

async function connect(mode, generation, company = realm) {
  const config = await helpers.configured(new Request(origin), env, mode);
  const tokens = await helpers.exchange(config, { grant_type: 'authorization_code', code: 'test-code' });
  const sealed = await helpers.seal(tokens, env.QUICKBOOKS_TOKEN_KEY, company, generation, mode);
  await run(`UPDATE quickbooks_connections SET realm_id=?,generation=?,status='connected',country='GB',currency='GBP',
    version=version+1,token_data=?,token_version=1,updated_at=? WHERE environment=?`, company, generation, sealed, Date.now(), mode);
}

function notice(id, entity = 'invoice', entityId = '77', company = realm) {
  return { specversion: '1.0', id, intuitaccountid: company, intuitentityid: entityId, type: `qbo.${entity}.updated.v1`,
    time: new Date().toISOString(), data: { PrivateNote: 'fixture notification private details' } };
}

async function deliver(mode, data, { signedBody, secret = verifier[mode], host = origin, method = 'POST' } = {}) {
  const body = typeof data === 'string' ? data : JSON.stringify(data);
  const signature = createHmac('sha256', secret).update(signedBody ?? body).digest('base64');
  const tasks = [];
  const response = await worker.fetch(new Request(`${host}/api/quickbooks/webhook/${mode}`, {
    method, headers: { 'content-type': 'application/json', 'intuit-signature': signature },
    body: method === 'POST' ? body : undefined,
  }), env, { waitUntil: task => tasks.push(task) });
  await Promise.all(tasks);
  return response;
}

async function consume(signal = wakeups.shift(), binding = env) {
  const disposition = [];
  await worker.queue({ queue: 'strangers-quickbooks', messages: [{ body: signal,
    ack: () => disposition.push('ack'), retry: ({ delaySeconds }) => disposition.push(delaySeconds),
  }] }, binding);
  return disposition;
}

before(async () => {
  bundleDir = await mkdtemp(join(tmpdir(), 'qb-webhook-'));
  const outfile = join(bundleDir, 'worker.mjs');
  await build({ stdin: { resolveDir: process.cwd(), contents: `
    export {default} from './src/index';
    export {ensureSchema} from './src/schema';
    export {configured,exchange} from './src/quickbooks/connection';
    export {seal} from './src/quickbooks/crypto';
    export {previewInvoice} from './src/quickbooks/preview';
    export {buildPayload} from './src/quickbooks/payload';
    export {sourceHash} from './src/quickbooks/operationTypes';` }, bundle: true, outfile, format: 'esm', platform: 'node',
    plugins: [{ name: 'unused-durable-object', setup(bundle) {
      bundle.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'workers', namespace: 'fixture' }));
      bundle.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export class DurableObject {}' }));
    } }],
  });
  helpers = await import(pathToFileURL(outfile).href);
  worker = helpers.default;
  sqlite = new DatabaseSync(':memory:');
  // Run the production statements in local SQLite and use the D1 adapter's result shape.
  // The injected transport keeps every query local and lets a fixture hold an exact write.
  db = remoteDatabase('0'.repeat(32), '00000000-0000-0000-0000-000000000000', 'fixture-token', async (_url, request) => {
    const { batch } = JSON.parse(request.body);
    if (beforeWrite) await beforeWrite(batch.map(statement => statement.sql));
    sqlite.exec('BEGIN');
    try {
      const result = batch.map(({ sql, params }) => {
        const results = sqlite.prepare(sql).all(...params);
        return { success: true, results, meta: sqlite.prepare('SELECT changes() AS changes').get() };
      });
      sqlite.exec('COMMIT');
      return Response.json({ success: true, result });
    } catch (error) {
      sqlite.exec('ROLLBACK');
      return Response.json({ success: false, errors: [{ message: error.message }] }, { status: 400 });
    }
  });
  provider = await startQuickBooksProvider();
  env = {
    ...quickBooksVars(provider.origin), ADMIN_HOST: '', QUICKBOOKS_REDIRECT_URI: `${origin}/api/admin/wholesale/quickbooks/callback`,
    QUICKBOOKS_PRODUCTION_WEBHOOK_TOKEN: verifier.production, QUICKBOOKS_SANDBOX_WEBHOOK_TOKEN: verifier.sandbox,
    DB: db,
    QUICKBOOKS_QUEUE: { async send(signal) { wakeups.push(signal); } },
  };
  await helpers.ensureSchema(env);
  await connect('production', 'live-reviewed');
  await connect('sandbox', 'other-reviewed', '9000000001');
});

after(async () => { await provider?.stop(); sqlite?.close(); if (bundleDir) await rm(bundleDir, { recursive: true, force: true }); });
afterEach(() => { wakeups.length = 0; });

test('only an exact signed body on the Admin route with the matching environment and realm enters the payment inbox', async () => {
  const event = notice('route-test');
  const encoded = JSON.stringify([event]);
  const body = ` \n${encoded}\n`;
  assert.equal((await deliver('production', body, { signedBody: encoded })).status, 401);
  assert.equal((await deliver('production', body, { secret: verifier.sandbox })).status, 401);
  assert.equal((await deliver('sandbox', body)).status, 200);
  assert.equal((await deliver('production', body, { method: 'GET' })).status, 405);
  env.ADMIN_HOST = 'admin.example.test';
  try { assert.equal((await deliver('production', body, { host: 'https://staff.example.test' })).status, 404); }
  finally { env.ADMIN_HOST = ''; }
  assert.equal(wakeups.length, 0);
  assert.deepEqual(await (await deliver('production', body)).json(), { accepted: true });
  assert.deepEqual(wakeups, [{ eventKeys: [`production:${realm}:route-test`] }]);
  const saved = await first('SELECT * FROM quickbooks_events WHERE event_key=?', wakeups[0].eventKeys[0]);
  assert.equal(saved.realm_id, realm);
  assert.doesNotMatch(JSON.stringify(saved), /fixture notification private details/);
  assert.deepEqual(await consume(), ['ack']);
});

test('an exact replay or duplicate within a delivery creates no redundant QuickBooks queue work', async () => {
  const event = notice('replayed-test');
  assert.equal((await deliver('production', [event, event])).status, 200);
  assert.deepEqual(wakeups.splice(0), [{ eventKeys: [`production:${realm}:replayed-test`] }]);
  const newEvent = notice('fresh-test');
  assert.equal((await deliver('production', [event, newEvent])).status, 200);
  assert.deepEqual(wakeups, [{ eventKeys: [`production:${realm}:fresh-test`] }]);
  assert.deepEqual(await consume(), ['ack']);
  assert.equal((await first("SELECT COUNT(*) n FROM quickbooks_events WHERE event_key LIKE '%:replayed-test'")).n, 1);
});

test('a signed payment notice waits for a confirmed company and cannot commit across replacement of that connection', async () => {
  const event = notice('changed-during-intake', 'payment', '88');
  const beforeCalls = provider.state.calls.length;
  beforeWrite = async statements => {
    if (!statements.some(sql => sql.includes('INSERT INTO quickbooks_events'))) return;
    beforeWrite = undefined;
    await run("UPDATE quickbooks_connections SET status='disconnected',generation='retired',token_data=NULL,version=version+1 WHERE environment='production'");
  };
  try {
    assert.equal((await deliver('production', [event])).status, 200);
    assert.equal((await deliver('production', [event])).status, 200);
    assert.equal((await first("SELECT COUNT(*) n FROM quickbooks_events WHERE event_key LIKE '%:changed-during-intake'")).n, 0);
    assert.equal(wakeups.length, 0);
    assert.equal(provider.state.calls.length, beforeCalls);
  } finally { beforeWrite = undefined; await connect('production', 'live-reconnected'); }
});

test('an invoice or payment reply from a retired connection cannot update what buyers see or save a void', async () => {
  const invoice = exampleInvoice(), mappings = exampleMappings();
  mappings.taxCodes.standard.taxRateRef = '7';
  mappings.taxCodes.zero.taxRateRef = '8';
  for (const ref of [mappings, mappings.customer, ...Object.values(mappings.items), ...Object.values(mappings.taxCodes)]) ref.environment = 'production';
  const preview = await helpers.previewInvoice(invoice, mappings);
  const { payload } = helpers.buildPayload(preview);
  await run('INSERT INTO wholesale_invoices(seq,invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by) VALUES(?,?,?,?,?,?,?,?)',
    invoice.id, invoice.number, invoice.orderId, invoice.customerId, 'test-source', JSON.stringify(invoice), invoice.issuedAt, invoice.issuedBy);
  await run(`INSERT INTO quickbooks_exports(id,environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,payload,payload_hash,
    source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,remote_id,created_at,updated_at)
    VALUES(1,'production',?,'QB Fixture','GB123456789',?,?,?,?,?,?,?,?,?,'live-reconnected',1,'linked','77',1,1)`,
    realm, invoice.id, preview.requestId, preview.fingerprint, JSON.stringify(payload), 'test-body', await helpers.sourceHash(invoice), 'test-operator',
    JSON.stringify(preview), '[]');
  await run("INSERT INTO quickbooks_observations(export_id,status,outstanding_pence,sync_token,read_started_at,observed_at) VALUES(1,'unpaid',11050,'0',1,1)");
  provider.state.invoices.production.set('77', { ...payload, ...exampleRemote('0.00'), SyncToken: '1' });
  provider.state.payments.production.set('88', { Id: '88', TotalAmt: 0, PrivateNote: 'Voided', Line: [{ LinkedTxn: [{ TxnType: 'Invoice', TxnId: '77' }] }] });

  for (const [entity, entityId, statement] of [['invoice', '77', 'UPDATE quickbooks_observations'], ['payment', '88', 'INSERT OR IGNORE INTO quickbooks_payment_links']]) {
    const event = notice(`retired-${entity}`, entity, entityId);
    assert.equal((await deliver('production', [event])).status, 200);
    beforeWrite = async statements => {
      if (!statements.some(sql => sql.includes(statement))) return;
      beforeWrite = undefined;
      await connect('production', `replaced-${entity}`);
    };
    try {
      assert.deepEqual(await consume(), ['ack']);
      assert.equal(beforeWrite, undefined, `the queued ${entity} check reached its guarded D1 write`);
    }
    finally { beforeWrite = undefined; }
  }
  const savedBalance = await first('SELECT outstanding_pence FROM quickbooks_observations WHERE export_id=1');
  const savedLinks = await first('SELECT COUNT(*) n FROM quickbooks_payment_links WHERE export_id=1');
  const savedVoids = await first("SELECT COUNT(*) n FROM quickbooks_payment_voids WHERE payment_id='88'");
  assert.deepEqual({ outstandingPence: savedBalance.outstanding_pence, links: savedLinks.n, voids: savedVoids.n },
    { outstandingPence: 11050, links: 0, voids: 0 });

  await run("UPDATE quickbooks_events SET retry_at=0 WHERE event_key LIKE '%:retired-invoice'");
  assert.deepEqual(await consume({ eventKeys: [`production:${realm}:retired-invoice`] }), ['ack']);
  assert.equal((await first('SELECT outstanding_pence FROM quickbooks_observations WHERE export_id=1')).outstanding_pence, 0);
});

test('queue and provider failures retain actionable labels without private details in responses, saved errors or logs', async t => {
  const logs = ['log', 'warn', 'error'].map(method => t.mock.method(console, method, () => {}));
  const tid = 'fixture-intuit-trace';
  provider.state.fail = { path: '/payment/99123456', status: 502, faultCode: '2010', tid };
  env.QUICKBOOKS_QUEUE = { async send() { throw new Error('fixture private queue sender diagnostic'); } };
  const event = notice('redaction-test', 'payment', '99123456');
  let fallback;
  try {
    const response = await deliver('production', [event]);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { accepted: true });
    const saved = await first('SELECT state,last_error FROM quickbooks_events WHERE event_key=?', `production:${realm}:redaction-test`);
    assert.deepEqual(saved, { state: 'queued', last_error: `Could not reach QuickBooks. Try again. (Intuit ref: ${tid})` });
    beforeWrite = async statements => {
      if (statements.some(sql => sql.includes("SET state='processing'"))) throw new Error('fixture private queue consumer diagnostic');
    };
    assert.deepEqual(await consume({ eventKeys: [`production:${realm}:redaction-test`] }), [30]);
    [fallback] = await Promise.allSettled([deliver('production', [notice('fallback-redaction-test', 'payment', '99123456')])]);
    assert.equal((await first('SELECT state FROM quickbooks_events WHERE event_key=?', `production:${realm}:fallback-redaction-test`)).state, 'queued');
  } finally {
    beforeWrite = undefined;
    env.QUICKBOOKS_QUEUE = { async send(signal) { wakeups.push(signal); } };
    provider.state.fail = null;
  }
  const messages = logs.flatMap(log => log.mock.calls.flatMap(call => call.arguments.map(String)));
  const diagnostic = messages.find(message => message.startsWith('{"quickbooks":"error"'));
  assert.ok(diagnostic);
  assert.deepEqual(JSON.parse(diagnostic), { quickbooks: 'error', status: 502, fault: '2010', intuit_tid: tid, operation: 'payment' });
  const output = messages.join('\n');
  assert.match(output, /Integration wake-up failed/);
  assert.ok(messages.includes('Integration queue processing failed') && messages.includes('strangers-quickbooks'));
  assert.doesNotMatch(output, /99123456|1234567890|FAKE-PROVIDER-SECRET|fixture private queue|fixture notification private details/);
  assert.match(output, /QuickBooks webhook payment checks did not complete/);
  assert.equal(fallback.status, 'fulfilled');
  assert.equal(fallback.value.status, 200);
});

test('scheduled QuickBooks recovery retries a transient error and reports a safe capacity category', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const slot = Date.now();
  let attempts = 0;
  beforeWrite = async statements => {
    if (!statements.some(sql => sql.includes('SELECT c.environment FROM quickbooks_connections c LEFT JOIN quickbooks_reconciliation'))) return;
    const reason = ++attempts === 1 ? 'D1_ERROR: internal' : 'D1_ERROR: overloaded';
    throw new Error(`${reason} fixture private scheduled diagnostic`);
  };
  try {
    const tasks = [];
    await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: slot }, env, { waitUntil: task => tasks.push(task) });
    await Promise.all(tasks);
  } finally { beforeWrite = undefined; }
  assert.equal(attempts, 2);
  assert.deepEqual(await first("SELECT page,detail FROM errors WHERE message='QuickBooks jobs did not complete.'"),
    { page: 'scheduled / five-minute jobs', detail: 'D1 capacity limit: queue.' });
  const logs = log.mock.calls.map(call => call.arguments);
  const entry = logs.find(([message]) => message === 'Scheduled QuickBooks jobs did not complete');
  assert.ok(entry);
  assert.match(entry[1].ref, /^E-[A-Z0-9]{6}$/);
  assert.deepEqual(entry[1], { ref:entry[1].ref, limit:'queue' });
  assert.doesNotMatch(JSON.stringify(logs), /fixture private scheduled diagnostic/);
  const outcome = await first("SELECT slot,status,last_failure_at FROM scheduled_job_health WHERE id='quickbooks-payments'");
  assert.equal(outcome.slot, slot);
  assert.equal(outcome.status, 'failure');
  assert.ok(outcome.last_failure_at >= slot);
});
