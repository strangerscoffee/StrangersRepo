import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { build } from 'esbuild';
import { remoteDatabase } from '../scripts/migrate-d1.mjs';
import { accountA, accountB, historyDate, seedAccountingInsights } from './quickbooks-history-insights-fixture.mjs';
import { quickBooksVars } from './quickbooks-provider.mjs';

const { outputFiles } = await build({ stdin: { resolveDir: process.cwd(), contents: `
  export { applySchema } from './src/schema';
  export { seal } from './src/quickbooks/crypto';
  export { adjustmentDocument, adjustmentDocuments } from './src/invoicing/adjustmentDocuments';
` }, bundle: true, platform: 'node', format: 'esm', write: false });
const { applySchema, seal, adjustmentDocument, adjustmentDocuments } = await import('data:text/javascript;base64,' +
  Buffer.from(outputFiles[0].contents).toString('base64'));
const origin = 'http://127.0.0.1';
const req = new Request(origin + '/download');
const hold = `INSERT INTO qb_history_delta_holds VALUES('701','verified-live-generation','CreditMemo','103',1)`;

async function fixture(t) {
  t.mock.method(Date, 'now', () => historyDate.published + 3600000);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const DB = remoteDatabase('0'.repeat(32), '00000000-0000-0000-0000-000000000000', 'fixture', async (_url, request) => {
    const { batch } = JSON.parse(request.body);
    const result = batch.map(({sql,params}) => ({success:true, results:db.prepare(sql).all(...params)}));
    return Response.json({success:true,result});
  });
  const env = {DB, ...quickBooksVars(origin), ADMIN_HOST:''};
  await applySchema(env);
  await seedAccountingInsights(DB);
  const live = async respond => {
    const token = await seal({access:'fixture', expiresAt:Date.now()+3600000}, env.QUICKBOOKS_TOKEN_KEY,
      '701', 'verified-live-generation', 'production');
    db.prepare("UPDATE quickbooks_connections SET token_data=? WHERE environment='production'").run(token);
    return t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.equal(init.method || 'GET', 'GET');
      assert.equal(url, origin + '/production/v3/company/701/creditmemo/103?minorversion=75');
      return respond();
    });
  };
  return {db, env, live};
}

test('published credits and refunds use exact external ownership and retain their distinct signed totals', async t => {
  const {db, env} = await fixture(t);
  const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  const a = await adjustmentDocuments(env, accountA);
  const b = await adjustmentDocuments(env, accountB);
  assert.deepEqual(a, {items:[{id:a.items[0].id, kind:'credit', number:'QB-103', day:'2025-02-07',
    netPence:-3000, grossPence:-3600, capturedAt:historyDate.captured}], nextCursor:null});
  assert.deepEqual(b, {items:[{id:b.items[0].id, kind:'refund', number:'QB-105', day:'2025-12-31',
    netPence:-1000, grossPence:-1200, capturedAt:historyDate.captured}], nextCursor:null});
  const id = a.items[0].id;
  assert.match(id, /^[a-z0-9_-]{1,48}$/);
  assert.deepEqual(await adjustmentDocument(env, accountA, id, req), a.items[0]);
  assert.deepEqual(await adjustmentDocument(env, accountB, b.items[0].id, req), b.items[0]);
  assert.equal(await adjustmentDocument(env, accountB, id, req), null);
  assert.equal(await adjustmentDocument(env, accountA, 'CreditMemo-103', req), null);
  assert.deepEqual(await adjustmentDocuments(env, 'unknown'), {items:[], nextCursor:null});
  assert.equal(changes(), before);
});

test('both list and download enforce publication, connection, ownership, financial and change fences', async t => {
  const {db, env} = await fixture(t);
  const {id} = (await adjustmentDocuments(env, accountA)).items[0];
  for (const change of [
    'UPDATE qb_history_settings SET customers=0',
    "UPDATE qb_history_runs SET state='ready'",
    'UPDATE quickbooks_connections SET version=version+1',
    "UPDATE quickbooks_connections SET currency='USD'",
    'UPDATE quickbooks_environment_mappings SET version=version+1',
    'UPDATE qb_history_runs SET link_version=1',
    "UPDATE qb_history_docs SET approved_owner='history-account-b' WHERE remote_id='103'",
    "UPDATE qb_history_docs SET issue='Voided in QuickBooks' WHERE remote_id='103'",
    "UPDATE qb_history_docs SET gross=0,net=0 WHERE remote_id='103'",
    "UPDATE qb_history_docs SET gross=3600 WHERE remote_id='103'",
    "UPDATE wholesale_preview SET data=json_set(data,'$.hidePrices',1) WHERE kind='customer'",
    "UPDATE wholesale_preview SET data=json_set(data,'$.noInvoice',1) WHERE kind='customer'",
    "UPDATE wholesale_preview SET data=json_set(data,'$.deletedAt',1) WHERE kind='customer'",
    "INSERT INTO qb_internal_shop_customers VALUES('production','701','51','20',1)",
    "UPDATE quickbooks_environment_mappings SET data=json_set(data,'$.customerLinks.other','51')",
    `INSERT INTO qb_history_feed_events(realm,generation,event_key,entity,entity_id,operation,event_at,source,created_at)
        VALUES('701','verified-live-generation','event','CreditMemo','103','void',1,'webhook',1)`,
    `INSERT INTO qb_history_delta_mirror(realm,generation,entity,remote_id,facts,customer_ref,owner,present,source_at,seen_at,pending)
        VALUES('701','verified-live-generation','CreditMemo','103','changed-amount','51','history-account-a',1,1,1,1)`,
    hold,
    `DELETE FROM qb_history_links WHERE remote_id='51';
     INSERT INTO qb_history_directory(run_id,complete,captured_at) VALUES ('insights-history-run',1,1);
     UPDATE wholesale_preview SET data=json_set(data,'$.business','Exact Name') WHERE id='history-account-a';
     INSERT INTO qb_history_identities VALUES ('insights-history-run','51','Exact Name','Exact Name','Exact Name','',0,1)`,
  ]) {
    db.exec('SAVEPOINT stale;' + change);
    assert.deepEqual((await adjustmentDocuments(env, accountA)).items, [], change);
    assert.equal(await adjustmentDocument(env, accountA, id, req), null, change);
    db.exec('ROLLBACK TO stale; RELEASE stale');
  }
});

test('page boundaries survive newly withheld entries and cursors cannot cross accounts', async t => {
  const {db, env} = await fixture(t);
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(200) UNION ALL SELECT i+1 FROM n WHERE i<225)
    INSERT INTO qb_history_docs SELECT 'insights-history-run','RefundReceipt',CAST(i AS TEXT),'2025-10-01',
    '51','QB-'||i,-200,-240,NULL,'','[{"item":"10","qty":-1,"net":-200}]','history-account-a' FROM n`);
  const first = await adjustmentDocuments(env, accountA);
  assert.equal(first.items.length,25);
  assert.ok(first.nextCursor);
  assert.equal(first.items[0].number,'QB-225');
  db.exec("UPDATE qb_history_docs SET issue='Deleted in QuickBooks' WHERE remote_id='225'");
  const last = await adjustmentDocuments(env, accountA, first.nextCursor);
  assert.deepEqual(last.items.map(item => item.number), ['QB-200','QB-103']);
  assert.equal(last.nextCursor,null);
  assert.deepEqual(await adjustmentDocument(env, accountA, last.items[0].id), last.items[0]);
  await assert.rejects(() => adjustmentDocuments(env, accountB, first.nextCursor), {status:400});
  await assert.rejects(() => adjustmentDocuments(env, accountA, 'not-a-cursor'), {status:400});
});

const credit = () => ({
  Id:'103', DocNumber:'QB-103', TxnDate:'2025-02-07', CustomerRef:{value:'51'}, CurrencyRef:{value:'GBP'},
  TotalAmt:36, PrivateNote:'Never shown', GlobalTaxCalculation:'TaxExcluded',
  Line:[{DetailType:'SalesItemLineDetail', Description:'Whole beans', Amount:30, SalesItemLineDetail:{ItemRef:{value:'10'}, Qty:0.25}}],
  TxnTaxDetail:{TotalTax:6, TaxLine:[{Amount:6, DetailType:'TaxLineDetail',
    TaxLineDetail:{TaxPercent:20, NetAmountTaxable:30, PercentBased:true}}]},
  LinkedTxn:[{TxnType:'Invoice',TxnId:'101'}, {TxnType:'Invoice',TxnId:'111'}, {TxnType:'Payment',TxnId:'102'}],
});

test('a Live read adds only reconciled public lines, verified VAT bands and separately owned invoice references', async t => {
  const {env, live} = await fixture(t);
  let raw = credit();
  const fetch = await live(() => Response.json({CreditMemo:raw}));
  const [summary] = (await adjustmentDocuments(env, accountA)).items;
  assert.equal(await adjustmentDocument(env, accountB, summary.id, req), null);
  assert.equal(fetch.mock.callCount(),0);
  const doc = await adjustmentDocument(env, accountA, summary.id, req);
  assert.deepEqual(doc, {...summary, details:{
    lines:[{description:'Whole beans', quantity:0.25, netPence:-3000}],
    vat:[{basisPoints:2000, netPence:-3000, vatPence:-600}],
    invoices:[{number:'QB-101', day:'2024-01-08'}],
  }});
  delete raw.TxnTaxDetail.TaxLine;
  assert.deepEqual((await adjustmentDocument(env, accountA, summary.id, req)).details.vat, []);
  raw.Line[0].SalesItemLineDetail.Qty = 5;
  assert.equal(await adjustmentDocument(env, accountA, summary.id, req), null, 'changing a line also invalidates the copy');
  for (const difference of [{CustomerRef:{value:'52'}},{Id:'999'},{CurrencyRef:{value:'USD'}},{TotalAmt:40},
    {TxnStatus:'Voided'},{status:'Deleted'},{TxnStatus:'Pending'},{DocNumber:'different'}]) {
    raw = {...credit(), ...difference};
    assert.equal(await adjustmentDocument(env, accountA, summary.id, req), null);
  }
});

test('a transient provider issue permits only the captured summary, a new hold invalidates the download', async t => {
  const {db, env, live} = await fixture(t);
  const [summary] = (await adjustmentDocuments(env, accountA)).items;
  let unavailable = true;
  await live(() => {
    if (unavailable) return new Response('',{status:503});
    db.exec(hold);
    return Response.json({CreditMemo:credit()});
  });
  assert.deepEqual(await adjustmentDocument(env, accountA, summary.id, req), summary);
  unavailable = false;
  assert.equal(await adjustmentDocument(env, accountA, summary.id, req), null);
});
