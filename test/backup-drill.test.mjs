import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { admin, startEditorFixture } from './editor-integration-fixture.mjs';
import { ROOT } from './harness.mjs';

test('Admin JSON and KV gzip survive offline authenticated recovery without reactivating deliveries', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'strangers-recover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const worker = await startEditorFixture();
  let plain;
  try {
    const db = await worker.runtime.getD1Database('DB');
    await db.batch([
      db.prepare("UPDATE meta SET v=25 WHERE k='seq'"),
      db.prepare(`INSERT INTO docs(path,collection,doc_id,data,updated_at,source,seq,employee_privacy_version)
        VALUES('staff/private','staff','private','{"name":"Private Fixture"}',1,'web',24,21)`),
      db.prepare(`INSERT INTO wholesale_invoices(invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
        VALUES('1021','WS-A','customer','fixture','{"totals":{"grossPence":2544,"netPence":2420,"vatPence":124}}',1,'fixture')`),
      db.prepare(`INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,
        request_id,fingerprint,payload,payload_hash,source_hash,created_by,preview,profiles,connection_generation,
        mapping_version,created_at,updated_at,email_state) VALUES('sandbox','1','fixture','',1,'request','f','{}',
        'p','s','clerk','{}','[]','fixture',1,1,1,'sending')`),
      db.prepare(`INSERT INTO qb_payment_reservations(id,environment,realm_id,payment_id,order_id,local_customer_id,customer_id,currency,
        amount_pence,requested_pence,status,created_at,updated_at,updated_by)
        VALUES('fixture-reservation','sandbox','1','payment','WS-A','local','customer','GBP',1000,1000,'reserved',1,1,'clerk')`),
      db.prepare(`INSERT INTO qb_payment_applications(id,reservation_id,environment,realm_id,payment_id,invoice_id,
        provider_invoice_id,connection_generation,connection_version,receipt_version,reservation_version,export_id,export_version,
        order_version,payment_token,amount_pence,payment_before_pence,invoice_before_pence,baseline_links,payload,provider,
        status,actor,created_at) VALUES('application','fixture-reservation','sandbox','1','payment',1,'remote','generation',
        1,1,1,1,1,1,'1',1000,1000,2544,'[]','{}','fixture','sending','clerk',1)`),
      db.prepare(`INSERT INTO wholesale_email_outbox(event_key,order_id,payload,state,created_at,next_attempt_at,claim_token)
        VALUES('dispatch:WS-A','WS-A','{}','sending',1,2,'pending-lease')`),
    ]);
    // Exercise the real commands and stock triggers, including both paths to release.
    const roast = async (action, payload) => {
      const requestId = crypto.randomUUID();
      const saved = await worker.request(admin, '/api/admin/roasting', 'POST', { action, requestId, ...payload }, worker.cookie);
      assert.equal(saved.status, 200, await saved.text());
      return requestId;
    };
    await roast('settings', { chargeGrams: 10000, yieldGrams: 8400, ifVersion: 0 });
    const lotId = await roast('lot', { coffee: 'brazil', code: 'BR-LOT-17', supplier: 'Co-operative 17', grams: 40000 });
    const countedDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
    await roast('stock', { coffee: 'brazil', countedDay, grams: 500, ifVersion: 0 });
    const batchId = await roast('batch', { lotId, ifVersion: 1, greenGrams: 10000, roastedGrams: 8400, status: 'held', note: 'Cupping' });
    await roast('release', { batchId });
    await roast('batch', { lotId, ifVersion: 2, greenGrams: 10000, roastedGrams: 8350, status: 'released' });
    await roast('recount', { lotId, ifVersion: 3, grams: 19900 });
    await roast('batch', { lotId, ifVersion: 4, greenGrams: 10000, roastedGrams: 8300, status: 'held' });
    const made = await worker.request(admin, '/api/admin/backups', 'POST', {}, worker.cookie);
    assert.equal(made.status, 200);
    const url = '/api/admin/backups/' + (await made.json()).backup.id;
    const downloaded = await worker.request(admin, url, 'GET', undefined, worker.cookie);
    assert.equal(downloaded.status, 200);
    plain = Buffer.from(await downloaded.arrayBuffer());
  } finally { await worker.stop(); }

  const key = randomBytes(32);
  function run(input, ok, ...args) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(ROOT, 'scripts/backup-drill.mjs'), ...args],
      { input, cwd: dir, encoding: 'utf8', timeout: 10_000 });
    assert.doesNotMatch(stdout + stderr, /Private Fixture|pending-lease|secret-fixture|Editor Reviewer|BR-LOT-17|Co-operative 17/);
    assert.equal(status, ok ? 0 : 1, stderr);
    if (!ok) return assert.equal(stdout, '');
    return JSON.parse(stdout);
  }
  writeFileSync(join(dir, 'backup.json'), plain);
  writeFileSync(join(dir, 'backup.gz'), gzipSync(plain));
  const first = run(key, true, 'seal', 'backup.json', 'first.box');
  const second = run(key, true, 'seal', 'backup.gz', 'second.box');
  assert.notEqual(first.sha256, second.sha256, 'independent nonces');
  assert.equal(first.invoices, 1);
  assert.equal(first.exports, 1);
  assert.equal(statSync(join(dir, 'first.box')).mode & 0o777, 0o600);
  const archive = readFileSync(join(dir, 'first.box'));
  assert.equal(archive.includes('Private Fixture'), false);
  assert.equal(run(key, true, 'drill', 'first.box', first.sha256).rows, first.rows);
  run(key, true, 'recover', 'second.box', second.sha256, 'recovered.json');
  const restored = readFileSync(join(dir, 'recovered.json'));
  assert.deepEqual(restored, plain);
  const backup = JSON.parse(restored);
  assert.equal(backup.docs.find(row => row.path === 'staff/private').employee_privacy_version, 21);
  assert.equal(backup.quickbooks.exports[0].email_state, 'unknown');
  assert.equal(backup.quickbooks.paymentApplications[0].status, 'uncertain');
  assert.equal(backup.quickbooks.exports[0].state, 'review');
  assert.equal(backup.wholesaleEmailOutbox[0].claim_token, null);
  assert.equal(backup.wholesaleEmailOutbox[0].state, 'unknown');
  const { roasting, ...legacy } = backup;
  assert.equal(roasting.lots[0].grams, 9900);
  assert.equal(roasting.lots[0].version, 5);
  assert.equal(roasting.events.length, 8);
  assert.equal(roasting.batches.length, 3);
  assert.equal(roasting.batches.filter(batch => batch.released_day).length, 2);
  assert.equal(roasting.stockState.find(row => row.coffee === 'brazil').dirty, 0);
  // Read version-one archives created before the roasting tables existed.
  writeFileSync(join(dir, 'legacy'), JSON.stringify(legacy));
  const old = run(key, true, 'seal', 'legacy', 'legacy.box');
  assert.equal(old.sections + 4, first.sections);
  assert.equal(run(key, true, 'drill', 'legacy.box', old.sha256).rows, old.rows);
  // The ledger export sorts by clock and request ID, which need not be commit order.
  const reversed = structuredClone(backup);
  reversed.roasting.events.reverse();
  writeFileSync(join(dir, 'reversed'), JSON.stringify(reversed));
  assert.equal(run(key, true, 'seal', 'reversed', 'reversed.box').rows, first.rows);
  run(key, false, 'seal', 'backup.json', 'first.box');
  run(key, false, 'recover', 'second.box', second.sha256, 'recovered.json');
  run(key, false, 'drill', 'second.box', first.sha256);
  run(key.subarray(1), false, 'seal', 'backup.json', 'bad.box');
  run(randomBytes(32), false, 'recover', 'first.box', first.sha256, 'leaked');
  archive[archive.length - 17] ^= 1;
  writeFileSync(join(dir, 'modified'), archive);
  run(key, false, 'recover', 'modified', createHash('sha256').update(archive).digest('hex'), 'leaked');
  assert.equal(existsSync(join(dir, 'leaked')), false);
  for (const mutate of [
    b => { b.version = 2; },
    b => { delete b.rota.rota_weeks; },
    b => { b.users[0].pin_hash = 'secret-fixture'; },
    b => { b.wholesaleEmailOutbox[0].payload = '{"accessToken":"secret-fixture"}'; },
    b => { b.quickbooks.settings.active_environment = 'production'; },
    b => { b.docs[0].seq = b.documentSequence + 1; },
    b => { b.wholesaleInvoices.sequence = 0; },
    b => { b.wholesaleInvoices.invoices[0].data = b.wholesaleInvoices.invoices[0].data.replace('2544','2545'); },
    b => { b.quickbooks.paymentReservations[0].applied_pence = 1000; },
    b => { b.quickbooks.paymentApplications[0].realm_id = 'wrong-company'; },
    b => { b.quickbooks.exportSequence = 0; },
    b => { b.quickbooks.exports[0].invoice_id = 2; },
    b => { b.wholesaleEmailOutbox[0].state = 'sending'; },
    b => { delete b.roasting.batches; },
    b => { b.roasting.lots[0].grams++; },
    b => { b.roasting.lots[0].version--; },
    b => { b.roasting.batches[0].lot_id = 'missing'; },
    b => { b.roasting.batches[0].roasted++; },
    b => { b.roasting.batches.find(row => row.released_at).released_day = null; },
    b => { b.roasting.events = b.roasting.events.filter(row => row.action !== 'release'); },
    b => { b.roasting.events.push(b.roasting.events[0]); },
    b => { b.roasting.events[0].payload = '{"accessToken":"secret-fixture"}'; },
    b => { b.roasting.stockState[0].dirty = 2; },
    b => { b.roasting.stockState = []; },
  ]) {
    const invalid = structuredClone(backup);
    mutate(invalid);
    writeFileSync(join(dir, 'invalid'), JSON.stringify(invalid));
    run(key, false, 'seal', 'invalid', 'bad.box');
    assert.equal(existsSync(join(dir, 'bad.box')), false);
  }
});
