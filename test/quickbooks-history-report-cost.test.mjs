import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEditorFixture } from './editor-integration-fixture.mjs';
import { HISTORY_REPORT_REFRESH_SCHEMA } from '../src/quickbooks/historyReportRefreshSchema.ts';

test('publishing a corrected 1,500-document snapshot reads typed IDs with linear D1 cost',async t=>{
  const fixture=await startEditorFixture();
  t.after(()=>fixture.stop());
  const db=await fixture.runtime.getD1Database('DB');
  await db.batch(HISTORY_REPORT_REFRESH_SCHEMA.map(sql=>db.prepare(sql)));
  async function snapshot(id) {
    await db.prepare(`INSERT INTO qb_history_runs(id,realm,generation,connection_version,mapping_version,from_day,to_day,created_at,state)
      VALUES(?,'cost','g',1,1,'2025-01-01','2026-12-03',1,'published')`).bind(id).run();
    await db.prepare(`INSERT INTO qb_history_docs(run_id,kind,remote_id,day,customer_ref,doc_number,net,gross,balance,issue,lines)
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1500)
      SELECT ?,'Invoice',CAST(n AS TEXT),date('2025-01-01','+'||(n%350)||' days'),'5','Q'||n,n,n,0,'','[]' FROM seq`).bind(id).run();
  }
  await snapshot('before');
  await db.prepare("UPDATE qb_history_settings SET active_run='before'").run();
  for(let month=1;month<=12;month++)await db.prepare(`INSERT INTO qb_history_report_months
    (realm,generation,month,connection_version,mapping_version,link_version,verified,verified_run)
    VALUES('cost','g',?,1,1,0,1,'before')`).bind('2025-'+String(month).padStart(2,'0')).run();
  await snapshot('after');
  await db.prepare("UPDATE qb_history_docs SET net=-1 WHERE run_id='after' AND kind='Invoice' AND remote_id='300'").run();
  const write=await db.prepare("UPDATE qb_history_settings SET active_run='after'").run();
  const affected=await db.prepare("SELECT month FROM qb_history_report_dirty WHERE realm='cost' ORDER BY month").all();
  assert.deepEqual(affected.results.map(r=>r.month),['2025-10','2025-11','2025-12']);
  // Includes both snapshots and all indexed lookups, well below a per-document inventory rescan.
  assert(write.meta.rows_read<20000,`D1 read ${write.meta.rows_read} rows for 1,500 documents`);
  t.diagnostic(`Publication read ${write.meta.rows_read} rows to compare two 1,500-document snapshots.`);
});
