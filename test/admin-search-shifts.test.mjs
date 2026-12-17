import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { build } from "esbuild";
import { remoteDatabase } from "../scripts/migrate-d1.mjs";

const {outputFiles} = await build({
  stdin: {resolveDir: process.cwd(), contents: `
    export { shiftSearchSources } from "./src/adminSearchShifts";
    export { handleAdminSearch } from "./src/adminSearch";
    export { applySchema } from "./src/schema";
    export { mondayOf, londonToday, addDays } from "./src/rota/util";
  `},
  bundle:true, platform:"node", format:"esm", write:false,
});
const {shiftSearchSources, handleAdminSearch, applySchema, mondayOf, londonToday, addDays} = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

async function fixture(t) {
  const db = new DatabaseSync(":memory:"), queries = [];
  t.after(() => db.close());
  const DB = remoteDatabase("0".repeat(32),"00000000-0000-0000-0000-000000000000","fixture", async (_url, req) => {
    const {batch} = JSON.parse(req.body);
    queries.push(...batch);
    const result = batch.map(({sql,params}) => ({success:true, results:db.prepare(sql).all(...params)}));
    return Response.json({success:true, result});
  });
  await applySchema({DB});
  db.exec(`
    INSERT INTO users(id,name,name_key,role,pin_hash,pin_salt,active,created_at,updated_at) VALUES
      ('mia','Mia Brown','mia brown','staff','','',1,1,1),
      ('kate','Kate Reed','kate reed','admin','','',1,1,1),
      ('past','Past Staff','past staff','staff','','',0,1,1);
    INSERT INTO rota_people(user_id,primary_site,updated_at) VALUES ('mia','office',1);
  `);
  const write = db.prepare(`INSERT INTO rota_shifts(id,site,day,start,end,user_id,updated_at,updated_by,note,adjust_note)
    VALUES (?,?,?,?,'16:00',?,1,'admin','private note','sensitive reason')`);
  const add = (id, day, person, site = "cafe", start = "08:00") => write.run(id,site,day,start,person);
  const find = (q, options={}, site) => {
    queries.length = 0;
    return shiftSearchSources[0].search({DB},q,false,site,{intent:"shift",...options});
  };
  const lookup = async (q, options={}) => {
    queries.length = 0;
    const request = new Request("https://admin.example.test/api/admin/search", {
      method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({q, ...options}),
    });
    const response = await handleAdminSearch(request,{DB},{diary:"/",rota:"/rota/"});
    const result = await response.json();
    assert.deepEqual(result.unavailable,[]);
    assert.ok(queries.length <= 1,"Shift lookups only use one source");
    return result;
  };
  return {db, add, find, queries, lookup};
}

test("Shift matches use the current rota, assignment site and active people, never staff notes or publication snapshots", async t => {
  const {db, add, find, queries} = await fixture(t);
  db.exec(`INSERT INTO rota_weeks(week,published_at,changes,published_shifts)
           VALUES ('2026-12-28',1,2,'[{"id":"cancelled"}]'),('2027-01-04',NULL,0,NULL)`);
  add("sunday","2027-01-03","mia");
  add("cancelled","2027-01-03","mia");
  db.exec("DELETE FROM rota_shifts WHERE id='cancelled'");
  add("former","2027-01-03","past");
  add("missing","2027-01-03","missing");
  add("draft","2027-01-04","mia","office");
  add("open","2027-01-04",null,"office","10:00");
  add("later","2027-01-05","kate");
  const range = {dateFrom:"2027-01-03", dateTo:"2027-01-04"};
  const shifts = await find("",range);
  assert.deepEqual(shifts.map(hit => [hit.kind,hit.id,hit.status,hit.route]),[
    ["shift","sunday","Published","#schedule/week/2026-12-28"],
    ["shift","draft","Draft","#schedule/week/2027-01-04"],
    ["shift","open","Draft","#schedule/week/2027-01-04"],
  ]);
  assert.match(shifts[0].subtitle,/3 Jan 2027 · 08:00–16:00/);
  assert.match(shifts[2].title,/Open shift · Office/);
  assert.match(JSON.stringify(shifts[0].details),/Edited since publication/);
  assert.doesNotMatch(JSON.stringify(shifts),/private|sensitive|cancelled|Past Staff/);
  assert.equal(queries.length,1);
  const {sql,params} = queries[0];
  assert.doesNotMatch(sql,/\bnote|adjust_note|actual_|published_shifts|time_off|sickness/);
  assert.ok(db.prepare("EXPLAIN QUERY PLAN " + sql).all(...params).some(row => row.detail.includes("rota_shifts_day")));
  const ids = async (...args) => (await find(...args)).map(hit => hit.id);
  assert.deepEqual(await ids("café bro mi",range),["sunday"]);
  const [lookup] = queries;
  assert.ok(db.prepare("EXPLAIN QUERY PLAN " + lookup.sql).all(...lookup.params).some(row => row.detail.includes("rota_shifts_user_day")));
  assert.deepEqual(await ids("Mia",range,"office"),["draft"]);
  assert.deepEqual(await ids("Café",range,"office"),[]);
  assert.deepEqual(await ids("Mia",{...range,status:"published"}),["sunday"]);
  assert.deepEqual(await ids("",{...range,status:"draft"}),["draft","open"]);
  assert.deepEqual(await ids("",{...range,status:"open-shift"}),["open"]);
  assert.deepEqual(await ids("",{...range,status:"assigned"}),["sunday","draft"]);
  assert.deepEqual(await ids("Kate",{...range,status:"open-shift"}),[]);
  assert.deepEqual(await ids("private",range),[]);
  assert.deepEqual(await ids("",{dateFrom:"2027-01-05"}),["later"]);
  assert.deepEqual(await ids("",{dateTo:"2027-01-04"}),["draft","open","sunday"]);
});

test("Shift search defaults to the London week, supports bounded expansion and avoids irrelevant reads",async t => {
  const {add,find,queries} = await fixture(t);
  const week = mondayOf(londonToday());
  add("prior",addDays(week,-1),"mia");
  add("after",addDays(week,7),"mia");
  for (let i = 0; i < 36; i++) add("open" + i,addDays(week,i % 7),null);
  assert.equal((await find("")).length,9);
  const expanded = await find("",{resultLimit:31});
  assert.equal(expanded.length,31);
  assert.ok(expanded.every(hit => hit.id.startsWith("open") && hit.status === "Draft" && hit.route === "#schedule/week/" + week));
  for (const invalid of [{intent:null},{intent:"rota"},{minPence:0},{amountPence:100},{status:"overdue"}]) {
    assert.deepEqual(await find("Mia",invalid),[]);
    assert.equal(queries.length,0);
  }
});

test("Admin shift phrases narrow before reading, preserve privacy and expand just the requested source",async t => {
  const {add,lookup,queries} = await fixture(t);
  const day = "2026-12-17";
  add("assigned",day,"mia");
  add("elsewhere",day,"kate","roastery");
  for (let i=0; i<34; i++) add("open-"+i,day,null);
  const options = {scope:"people",site:"cafe",hidden:true};
  const assigned = await lookup("shifts Mia at the Café 17 Dec 2026", options);
  assert.deepEqual(assigned.results.map(r => r.id), ["assigned"]);
  assert.deepEqual(assigned.dates,{from:day,to:day});
  const working = await lookup("Who’s working at the café 17 Dec 2026");
  assert.deepEqual(working.results.map(hit => hit.id),["assigned"]);
  const first = await lookup("open shifts 17 Dec 2026",options);
  assert.deepEqual(first.more,["Shifts"]);
  assert.equal(first.results.length,8);
  assert.ok(first.results.every(hit => hit.title === "Open shift · Cafe"));
  const more = await lookup("status:open-shift 17 Dec 2026",{...options,source:"Shifts",expand:true});
  assert.deepEqual(more.capped,["Shifts"]);
  assert.equal(more.results.length,30);
  assert.deepEqual(more.results.slice(0,8),first.results);
  assert.deepEqual((await lookup("Draft shifts at the roastery 17 Dec 2026")).results.map(hit => hit.id),["elsewhere"]);
  for (const q of ["shifts today £50","shifts status:overdue","open shifts at the roastery 17 Dec 2026"]) {
    assert.deepEqual((await lookup(q,options)).results,[]);
    assert.equal(queries.length,0);
  }
});
