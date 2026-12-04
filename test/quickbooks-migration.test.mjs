// Upgrade the deployed singleton storage without losing its authenticated Sandbox context.
import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {startServer,SETUP_CODE} from './harness.mjs';
import {HISTORY_SCHEMA} from '../src/quickbooks/historySchema.ts';
import {SMART_HISTORY_SCHEMA} from '../src/quickbooks/historySmartSchema.ts';
import {migrateQuickBooks} from '../src/quickbooks/schema.ts';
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
  const preSql = `CREATE TABLE schema_migrations(id INTEGER PRIMARY KEY,name TEXT NOT NULL,applied_at INTEGER NOT NULL);
    WITH RECURSIVE versions(id) AS (SELECT 1 UNION ALL SELECT id+1 FROM versions WHERE id<82)
    INSERT INTO schema_migrations SELECT id,'previous',1 FROM versions;
    ${HISTORY_SCHEMA.join(';')};
    ${SMART_HISTORY_SCHEMA.join(';')};
    INSERT INTO qb_history_links VALUES('123','original','c-82','500',1234);
    UPDATE qb_history_settings SET customers=1 WHERE id=1;
    CREATE TABLE quickbooks_connections(environment TEXT PRIMARY KEY,status TEXT,realm_id TEXT,generation TEXT,version INTEGER);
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
  await fetch(old.base+'/api/auth/me');
  assert.deepEqual(old.sql('SELECT id FROM schema_migrations WHERE id>=83 ORDER BY id'),[{id:83},{id:84}]);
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
