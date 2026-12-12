// Upgrade the deployed singleton storage without losing its authenticated Sandbox context.
import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import { Miniflare } from 'miniflare';
import { loadSchemaModule } from '../scripts/migrate-d1.mjs';
import {startServer,SETUP_CODE} from './harness.mjs';
import {CRM_SCHEMA} from '../src/crmSchema.ts';
import {HISTORY_SCHEMA} from '../src/quickbooks/historySchema.ts';
import {SMART_HISTORY_SCHEMA} from '../src/quickbooks/historySmartSchema.ts';
import {migrateQuickBooks} from '../src/quickbooks/schema.ts';
import {migrateQuickBooksRuntime} from '../src/quickbooks/runtimeSchema.ts';
import {seal,unseal} from '../src/quickbooks/crypto.ts';
import {quickBooksVars} from './quickbooks-provider.mjs';
const vars=quickBooksVars('http://127.0.0.1:9'),realm='1234567890',generation='legacy-test-generation';
const tokens={access:'legacy-fake-access',refresh:'legacy-fake-refresh',expiresAt:Date.now()+3600000,refreshExpiresAt:Date.now()+86400000};
let srv,cipher;
const quote=value=>"'"+value.replaceAll("'","''")+"'";
before(async()=>{
 const statements=[];await migrateQuickBooks({DB:{prepare:sql=>{statements.push(sql);return{};},batch:async()=>[]}});
 const key=await crypto.subtle.importKey('raw',Buffer.from(vars.QUICKBOOKS_TOKEN_KEY,'base64'),'AES-GCM',false,['encrypt']);
 const iv=crypto.getRandomValues(new Uint8Array(12)),aad=new TextEncoder().encode(JSON.stringify(['quickbooks-sandbox-v1',realm,generation]));
 const encrypted=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad},key,new TextEncoder().encode(JSON.stringify(tokens)));
 cipher=JSON.stringify({v:1,iv:Buffer.from(iv).toString('base64'),cipher:Buffer.from(encrypted).toString('base64')});
 const preSql=statements.join(';')+`;CREATE TABLE schema_migrations(id INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at INTEGER NOT NULL);INSERT INTO schema_migrations VALUES(15,'QuickBooks sandbox',1);UPDATE quickbooks_connection SET status='connected',generation=${quote(generation)},realm_id=${quote(realm)},company_name='Legacy sandbox',country='GB',currency='GBP',vat_number='GB123456789',token_data=${quote(cipher)},token_version=7,version=4,lease_owner='retired-lease',lease_until=9999999999999;INSERT INTO quickbooks_oauth_states VALUES('retired-nonce','old-admin','old-session',4,9999999999999);INSERT INTO quickbooks_mappings VALUES(${quote(realm)},'{"customerLinks":{},"coffeeItemId":"50","deliveryItemId":"","taxMappings":[]}',3,1);UPDATE quickbooks_installation SET namespace='0123456789abcdef0123456789abcdef';`;
 srv=await startServer({preSql,vars:({base})=>({...vars,QUICKBOOKS_REDIRECT_URI:base+'/api/admin/wholesale/quickbooks/callback'})});
 // Trigger the normal migration pipeline through an ordinary request.
 const setup=await fetch(srv.base+'/api/auth/setup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Migration owner',username:'owner',password:'owner-password',code:SETUP_CODE})});assert.equal(setup.status,200,await setup.text());
});
after(async()=>{await srv?.stop();});
test('Migration 16 preserves legacy Sandbox tokens/mappings and namespace, clears retired access, and leaves Live disconnected',async()=>{
 const rows=srv.sql('SELECT * FROM quickbooks_connections ORDER BY environment'),live=rows.find(row=>row.environment==='production'),sandbox=rows.find(row=>row.environment==='sandbox');
 assert.equal(sandbox.status,'connected');assert.equal(sandbox.version,4);assert.equal(sandbox.generation,generation);assert.equal(sandbox.token_data,cipher);assert.equal(sandbox.token_version,7);assert.equal(sandbox.lease_owner,null);assert.equal(sandbox.lease_until,0);assert.deepEqual(await unseal(sandbox.token_data,vars.QUICKBOOKS_TOKEN_KEY,realm,generation,'sandbox'),tokens);
 assert.equal(live.status,'disconnected');assert.equal(live.token_data,null);assert.equal(live.realm_id,'');
 assert.deepEqual(srv.sql('SELECT status,token_data FROM quickbooks_connection')[0],{status:'disconnected',token_data:null});assert.equal(srv.sql('SELECT COUNT(*) AS n FROM quickbooks_oauth_states')[0].n,0);
 const mappings=srv.sql('SELECT * FROM quickbooks_environment_mappings');assert.equal(mappings.length,1);assert.equal(mappings[0].environment,'sandbox');assert.equal(mappings[0].version,3);assert.equal(JSON.parse(mappings[0].data).coffeeItemId,'50');assert.equal(srv.sql('SELECT namespace FROM quickbooks_installation')[0].namespace,'0123456789abcdef0123456789abcdef');assert.equal(srv.sql('SELECT active_environment,live_approval FROM quickbooks_settings')[0].active_environment,'sandbox');
});
test('Legacy ciphertext is never accepted for Live; v2 encryption binds identical realm IDs to separate environments',async()=>{
 await assert.rejects(()=>unseal(cipher,vars.QUICKBOOKS_TOKEN_KEY,realm,generation,'production'));
 const current=await seal(tokens,vars.QUICKBOOKS_TOKEN_KEY,realm,generation,'production');assert.deepEqual(await unseal(current,vars.QUICKBOOKS_TOKEN_KEY,realm,generation,'production'),tokens);
 await assert.rejects(()=>unseal(current,vars.QUICKBOOKS_TOKEN_KEY,realm,generation,'sandbox'));await assert.rejects(()=>unseal(current,vars.QUICKBOOKS_TOKEN_KEY,realm,'another-generation','production'));
});

test('migration 83 withholds unverified balance caches from a v82 database and preserves order matches', async t => {
  const runtime=[];
  await migrateQuickBooksRuntime({DB:{prepare:sql=>{runtime.push(sql);return{};},batch:async()=>[]}});
  const eventsTable=runtime.find(sql=>sql.startsWith('CREATE TABLE IF NOT EXISTS quickbooks_events('));
  const exportsTable=runtime.find(sql=>sql.startsWith('CREATE TABLE IF NOT EXISTS quickbooks_exports('));
  const mappingsTable=runtime.find(sql=>sql.startsWith('CREATE TABLE IF NOT EXISTS quickbooks_environment_mappings('));
  const observationsTable=runtime.find(sql=>sql.startsWith('CREATE TABLE IF NOT EXISTS quickbooks_observations('));
  assert.ok(eventsTable && exportsTable && mappingsTable && observationsTable);
  const preSql = `CREATE TABLE schema_migrations(id INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at INTEGER NOT NULL);
    WITH RECURSIVE versions(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM versions WHERE id<82)
    INSERT INTO schema_migrations SELECT id,'previous',1 FROM versions;
    -- Migration 77 already created the CRM tables in v82. Migration 89 adds a trigger to crm_segments.
    ${CRM_SCHEMA.join(';')};
    -- Migrations 24 and 32 already created these tables in v82. Migration 100 adds payroll revision triggers to them.
    CREATE TABLE rota_leave_days(time_off_id TEXT NOT NULL REFERENCES rota_time_off(id), day TEXT NOT NULL,
      units INTEGER NOT NULL CHECK(units>0), unit TEXT NOT NULL CHECK(unit IN ('days','hours')), year_start TEXT NOT NULL,
      PRIMARY KEY(time_off_id,day));
    CREATE INDEX rota_leave_days_day ON rota_leave_days(day,time_off_id);
    CREATE TABLE rota_contract_history(user_id TEXT NOT NULL, from_day TEXT NOT NULL, contract_min REAL, contract_max REAL,
      at INTEGER NOT NULL, PRIMARY KEY(user_id,from_day));
    ${HISTORY_SCHEMA.join(';')};
    ${SMART_HISTORY_SCHEMA.slice(0,6).join(';')};
    INSERT INTO qb_history_links VALUES('123','original','c-82','500',1234);
    UPDATE qb_history_settings SET customers=1 WHERE id=1;
    CREATE TABLE quickbooks_connections(environment TEXT PRIMARY KEY,status TEXT,realm_id TEXT,generation TEXT,version INTEGER,country TEXT,currency TEXT,company_name TEXT);
    ${eventsTable};
    ${exportsTable};
    ${mappingsTable};
    ${observationsTable};
    -- Migration 12 already created customer accounts in v82.
    CREATE TABLE wholesale_accounts (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL UNIQUE, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL, password_salt TEXT NOT NULL, must_change INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1,
      approval_status TEXT NOT NULL DEFAULT 'approved' CHECK(approval_status IN ('pending', 'approved', 'rejected')),
      session_ver INTEGER NOT NULL DEFAULT 1, failed INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_login_at INTEGER);
    INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,retry_at,created_at)
      VALUES('pending-82','production','123','Invoice','456','update',1,1000,1);
    INSERT INTO quickbooks_exports(environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,payload,
      payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,created_at,updated_at,state,remote_id,last_error)
      VALUES('production','123','Original company','',1,'legacy-request','','{}','','','fixture','{}','{}','original',1,1,1,'review','789','Number taken: previous review');
    -- The register migration adds triggers to the existing invoice and coverage tables.
    CREATE TABLE wholesale_invoices (seq INTEGER PRIMARY KEY AUTOINCREMENT, invoice_number TEXT NOT NULL UNIQUE, order_id TEXT NOT NULL UNIQUE,
      customer_id TEXT NOT NULL, request_key TEXT NOT NULL, data TEXT NOT NULL, issued_at INTEGER NOT NULL, issued_by TEXT NOT NULL,
      paid INTEGER NOT NULL DEFAULT 0 CHECK(paid IN (0,1)), paid_date TEXT, paid_at INTEGER,
      payment_reference TEXT NOT NULL DEFAULT '', payment_version INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE wholesale_invoice_coverage (order_id TEXT PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES wholesale_invoices(seq));
    -- Migrations 11 and 74 already ran in v82. Newer releases replace the original handover trigger.
    CREATE TABLE wholesale_preview (kind TEXT NOT NULL CHECK(kind IN ('order','customer','catalogue')),
      id TEXT NOT NULL, data TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL, PRIMARY KEY(kind,id));
    CREATE TABLE wholesale_collection_handovers (order_id TEXT PRIMARY KEY, order_version INTEGER NOT NULL,
      booking_token TEXT NOT NULL, booking_evidence TEXT NOT NULL, plan_revision TEXT, staff_id TEXT NOT NULL,
      staff_name TEXT NOT NULL, requested_at INTEGER NOT NULL);
    CREATE TRIGGER wholesale_collection_handover_order_changed AFTER UPDATE OF version ON wholesale_preview
      WHEN OLD.kind='order' AND OLD.version<>NEW.version BEGIN
        DELETE FROM wholesale_collection_handovers WHERE order_id=OLD.id AND order_version<>NEW.version;
      END;
    INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order','order-82','{"status":"Ready"}',1,1);
    INSERT INTO wholesale_collection_handovers VALUES('order-82',1,'test-booking','test-evidence',NULL,'staff-82','Fixture employee',1);
    CREATE TABLE wholesale_invoiced_elsewhere(order_id TEXT PRIMARY KEY,customer_id TEXT NOT NULL,environment TEXT NOT NULL,
      realm_id TEXT NOT NULL,remote_id TEXT NOT NULL,doc_number TEXT NOT NULL,txn_date TEXT NOT NULL,total_pence INTEGER NOT NULL,
      order_total_pence INTEGER NOT NULL,actor TEXT NOT NULL,created_at INTEGER NOT NULL);
    CREATE TABLE quickbooks_matched_observations(environment TEXT NOT NULL,realm_id TEXT NOT NULL,remote_id TEXT NOT NULL,status TEXT NOT NULL,
      outstanding_pence INTEGER,due_date TEXT,sync_token TEXT NOT NULL DEFAULT '',read_started_at INTEGER NOT NULL,observed_at INTEGER NOT NULL,
      PRIMARY KEY(environment,realm_id,remote_id));
    INSERT INTO wholesale_invoiced_elsewhere VALUES('order-82','c-82','production','123','456','INV-82','2026-09-02',600,600,'Owner',1);
    INSERT INTO quickbooks_matched_observations VALUES('production','123','456','unpaid',600,'2026-10-02','7',10,10);`;
  const old = await startServer({preSql});
  t.after(()=>old.stop());
  const session = await fetch(old.base+'/api/auth/me');
  assert.equal(session.status, 200, await session.text() + JSON.stringify(old.sql('SELECT message,detail FROM errors')) + old.log());
  assert.deepEqual(old.sql('SELECT id FROM schema_migrations WHERE id BETWEEN 83 AND 93 ORDER BY id'),
    Array.from({length:11}, (_, index) => ({id:83 + index})));
  assert.deepEqual(old.sql('SELECT id FROM schema_migrations WHERE id IN (99,100) ORDER BY id'), [{id:99},{id:100}]);
  assert.deepEqual(old.sql("SELECT state,remote_id,number_conflict,write_attempted_at FROM quickbooks_exports WHERE request_id='legacy-request'"),
    [{state:'review',remote_id:'789',number_conflict:'',write_attempted_at:0}]);
  assert.deepEqual(old.sql("SELECT order_id,order_version FROM wholesale_collection_handovers WHERE order_id='order-82'"),[{order_id:'order-82',order_version:1}]);
  old.sql("UPDATE wholesale_preview SET version=2, data=json_set(data,'$.note','Packing note') WHERE kind='order' AND id='order-82'");
  assert.deepEqual(old.sql("SELECT order_id FROM wholesale_collection_handovers WHERE order_id='order-82'"),[{order_id:'order-82'}]);
  assert.deepEqual(old.sql("SELECT state,retry_at FROM quickbooks_events WHERE event_key='pending-82'"),[{state:'queued',retry_at:1000}]);
  assert.deepEqual(old.sql("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('quickbooks_event_state_age','quickbooks_pending_event_identity') ORDER BY name"),[
    {name:'quickbooks_event_state_age'},{name:'quickbooks_pending_event_identity'},
  ]);
  assert.deepEqual(old.sql('SELECT local_id,remote_id,confirmed_at FROM qb_history_links'),[{local_id:'c-82',remote_id:'500',confirmed_at:1234}]);
  assert.deepEqual(old.sql('SELECT insights,customers FROM qb_history_settings'),[{insights:0,customers:1}]);
  assert.deepEqual(old.sql('SELECT remote_id FROM qb_history_aliases'),[]);
  assert.deepEqual(old.sql("SELECT order_id,remote_id,remote_customer_id,total_pence FROM wholesale_invoiced_elsewhere"),
    [{order_id:'order-82',remote_id:'456',remote_customer_id:'',total_pence:600}]);
  assert.deepEqual(old.sql("SELECT status,outstanding_pence,due_date,sync_token,ownership_issue,observed_at FROM quickbooks_matched_observations"),
    [{status:'review',outstanding_pence:null,due_date:null,sync_token:'7',ownership_issue:'unverified',observed_at:0}]);
  old.sql("DELETE FROM wholesale_invoiced_elsewhere WHERE order_id='order-82'");
  assert.deepEqual(old.sql('SELECT * FROM quickbooks_matched_observations'),[]);
});

test('upgrading a published v84 history preserves its accounting owner, visibility and dated results across a retry', async t => {
  const runtime = new Miniflare({ host: '127.0.0.1', port: 0, cf: false, telemetry: { enabled: false }, workers: [{ config: {
    name: 'history-upgrade', compatibilityDate: '2026-10-01',
    manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents: 'export default { fetch() { return new Response(); } };' } } },
    env: { DB: { type: 'd1', name: 'history-upgrade' } },
  } }] });
  t.after(() => runtime.dispose());
  const DB = await runtime.getD1Database('DB');
  const schema = await loadSchemaModule();
  // Build the previous release with the application's real migrations before adding its saved records.
  await DB.prepare('CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)').run();
  const laterMigrations = schema.MIGRATION_LIST().filter(row => row.id > 84);
  await DB.batch(laterMigrations.map(row => DB.prepare("INSERT INTO schema_migrations VALUES (?, 'reserved for upgrade test', 1)").bind(row.id)));
  await schema.applySchema({DB});
  const billing = JSON.stringify({customerLinks:{'local-roastery':'outbound-42'}});
  const savedReport = JSON.stringify({sales:{status:'balanced',providerPence:10000}});
  await DB.batch([
    DB.prepare("UPDATE quickbooks_connections SET status='connected', realm_id='100', generation='previous', version=2, country='GB', currency='GBP' WHERE environment='production'"),
    DB.prepare("INSERT INTO quickbooks_environment_mappings VALUES ('production','100',?,3,1)").bind(billing),
    DB.prepare("INSERT INTO qb_history_runs(id,realm,generation,connection_version,mapping_version,from_day,to_day,created_at,state,published_at) VALUES ('published-84','100','previous',2,3,'2025-01-01','2025-06-30',10,'published',20)"),
    DB.prepare("UPDATE qb_history_settings SET active_run='published-84', customers=1, insights=0 WHERE id=1"),
    DB.prepare("INSERT INTO qb_history_aliases VALUES ('100','previous','retired-77','local-roastery',0,'reviewed','Old name','reviewed',15,'withdrawn')"),
    DB.prepare("INSERT INTO qb_history_report_months(realm,generation,month,connection_version,mapping_version,link_version,run_id,checked_at,verified,result) VALUES ('100','previous','2025-03',2,3,0,'published-84',19,1,?)").bind(savedReport),
    DB.prepare("INSERT INTO qb_history_feed_events(realm,generation,event_key,entity,entity_id,operation,event_at,source,state,created_at) VALUES ('100','previous','old-hook','Invoice','1','update',11,'webhook','done',18), ('100','previous','old-poll','Payment','7','update',12,'cdc','done',19)"),
    DB.prepare("INSERT INTO qb_history_feed_cursors(realm,generation,entity,through_at,last_checked_at,retry_at) VALUES ('100','previous','Payment',17,19,86400019)"),
    DB.prepare(`INSERT INTO quickbooks_exports(id,environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,payload,
      payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,write_started_at,created_at,updated_at)
      VALUES(19,'production','100','Example company','',19,'lost-response-84','','{}','','','owner','{}','[]','previous',3,'uncertain',12,10,13)`),
    DB.prepare('DELETE FROM schema_migrations WHERE id>84'),
  ]);
  const savedRecovery = JSON.stringify([{ type: "unresolved", at: 23 }]);
  const recovery = () => DB.prepare(`SELECT state,write_started_at,recovery_state,recovery_checks,recovery_checked_at,
    recovery_retry_at,recovery_resolved_at,recovery_refusal FROM quickbooks_exports WHERE request_id='lost-response-84'`).first();
  for (let attempt=0; attempt<2; attempt++) {
    // D1 can commit the DDL before the separate migration receipt is written.
    if (attempt) {
      await DB.prepare("UPDATE quickbooks_exports SET recovery_state='unresolved',recovery_checks=?,recovery_checked_at=23 WHERE request_id='lost-response-84'")
        .bind(savedRecovery).run();
      await DB.prepare('DELETE FROM schema_migrations WHERE id IN (85,86,90,91,93)').run();
    }
    assert.equal(await schema.schemaCurrent({DB}), false);
    await schema.applySchema({DB});
    assert.equal(await schema.schemaCurrent({DB}), true);
    assert.deepEqual(await DB.prepare('SELECT active_run,customers,insights FROM qb_history_settings').first(),
      {active_run:'published-84',customers:1,insights:0});
    assert.equal(await DB.prepare("SELECT data FROM quickbooks_environment_mappings WHERE environment='production' AND realm_id='100'").first('data'), billing);
    assert.deepEqual(await DB.prepare("SELECT local_id,enabled,mutation FROM qb_history_aliases WHERE remote_id='retired-77'").first(),
      {local_id:'local-roastery',enabled:0,mutation:'withdrawn'});
    assert.deepEqual(await DB.prepare("SELECT checked_at,result,verified FROM qb_history_report_months WHERE month='2025-03'").first(),
      {checked_at:19,result:savedReport,verified:0});
    assert.equal(await DB.prepare("SELECT COUNT(*) AS n FROM qb_history_report_dirty WHERE month='2025-03'").first('n'), 1);
    assert.equal(await DB.prepare("SELECT COUNT(*) AS n FROM qb_history_publication_checks WHERE run_id='published-84'").first('n'), 0);
    assert.deepEqual((await DB.prepare("SELECT entity,signed_received_at,catchup_through FROM qb_history_feed_health WHERE realm='100' AND generation='previous' ORDER BY entity").all()).results,
      [{entity:'Invoice',signed_received_at:18,catchup_through:0},{entity:'Payment',signed_received_at:0,catchup_through:17}]);
    assert.deepEqual(await recovery(), {
      state: "uncertain", write_started_at: 12, recovery_state: attempt ? "unresolved" : "",
      recovery_checks: attempt ? savedRecovery : "[]", recovery_checked_at: attempt ? 23 : 0,
      recovery_retry_at: 0, recovery_resolved_at: 0, recovery_refusal: "",
    });
  }

  const originalInvoice = JSON.stringify({totals:{netPence:10000,vatPence:2000,grossPence:12000}});
  const originalExport = JSON.stringify({request_id:'saved-request', payload:{DocNumber:'10482',CustomerRef:{value:'21'}}});
  await DB.batch([
    DB.prepare(`INSERT INTO wholesale_invoices(seq,invoice_number,order_id,customer_id,request_key,data,issued_at,issued_by)
      VALUES(1,'10482','order-correction','old-dairy','issue-request',?,10,'owner')`).bind(originalInvoice),
    DB.prepare(`INSERT INTO quickbooks_exports(id,environment,realm_id,company_name,company_vat,invoice_id,request_id,fingerprint,payload,
      payload_hash,source_hash,created_by,preview,profiles,connection_generation,mapping_version,state,created_at,updated_at)
      VALUES(1,'production','100','Original company','',1,'saved-request','','{}','','','owner','{}','{}','previous',3,'review',10,11)`),
    DB.prepare(`INSERT INTO wholesale_invoice_number_corrections(invoice_id,request_key,original_number,corrected_number,export_id,environment,
      realm_id,actor_id,corrected_at,original_invoice,original_export)
      VALUES(1,'correct-request','10482','10483',1,'production','100','owner',15,?,?)`).bind(originalInvoice, originalExport),
    DB.prepare(`UPDATE wholesale_invoices SET invoice_number='10483',data=json_set(data,'$.originalInvoiceNumber','10482') WHERE seq=1`),
  ]);
  await assert.rejects(DB.prepare("UPDATE wholesale_invoice_number_corrections SET original_number='10481' WHERE invoice_id=1").run(), /immutable/);
  await assert.rejects(DB.prepare("DELETE FROM wholesale_invoice_number_corrections WHERE invoice_id=1").run(), /immutable/);
  const replaced = await DB.prepare(`INSERT OR REPLACE INTO wholesale_invoice_number_corrections
    SELECT invoice_id,request_key,original_number,'10484',export_id,environment,realm_id,actor_id,corrected_at,original_invoice,original_export
    FROM wholesale_invoice_number_corrections WHERE invoice_id=1`).run();
  assert.equal(replaced.meta.changes, 0);
  assert.deepEqual(await DB.prepare("SELECT original_number,corrected_number,original_invoice,original_export FROM wholesale_invoice_number_corrections WHERE invoice_id=1").first(),
    {original_number:'10482',corrected_number:'10483',original_invoice:originalInvoice,original_export:originalExport});
  assert.deepEqual(await DB.prepare("SELECT seq,invoice_number FROM wholesale_invoices").first(), {seq:1,invoice_number:'10483'});
});
