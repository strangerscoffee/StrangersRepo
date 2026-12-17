import{test,before,after}from'node:test';import assert from'node:assert/strict';import{createRequire}from'node:module';import{fileURLToPath}from'node:url';
import{startServer,SETUP_CODE}from'./harness.mjs';import{quoted,seedOverview}from'./admin-overview-fixture.mjs';
const {build}=createRequire(import.meta.url)('esbuild');const built=await build({entryPoints:[fileURLToPath(new URL('../src/adminOverview.ts',import.meta.url))],bundle:true,write:false,format:'esm',platform:'neutral',target:'es2022',logLevel:'silent'});const{dailyHealth,dailySiteStatus,dailyOperations,dayStaffing}=await import('data:text/javascript;base64,'+Buffer.from(built.outputFiles[0].text).toString('base64'));
let srv,admin,fixture;
before(async()=>{srv=await startServer();const r=await fetch(srv.base+'/api/auth/setup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'Overview Admin',username:'overview.admin',password:'admin-pass-123',code:SETUP_CODE})});assert.equal(r.status,200);admin=r.headers.getSetCookie().find(s=>/^sfbb_session=[\w-]/.test(s)).split(';')[0];fixture=await seedOverview(srv,admin,{history:210});});
after(async()=>await srv?.stop());
async function get(path,cookie=admin){const r=await fetch(srv.base+path,{headers:{cookie}});return{status:r.status,body:await r.json()};}
test('daily overview counts all real records, keeps absence types separate and queues exclude previews/tombstones',async()=>{
 const {status,body}=await get('/api/admin/overview');assert.equal(status,200);const x=body.daily;assert.equal(x.orders.toPrepare,2);assert.equal(x.orders.grams,3000);assert.equal(x.orders.ready,1);assert.equal(x.pendingAccounts,1);assert.deepEqual(x.leave,{annual:1,other:1});assert.equal(x.annualLeaveMonday,1,'annual leave counts people once and excludes sickness');assert.equal(x.invoices.overdueCount,1);assert.equal(x.invoices.overduePence,124000);assert.equal(x.invoices.outstandingPence,124000);
 const clock=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/London',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(x.asOf));if(clock<'23:59')assert(x.alerts.some(a=>a.title==='Cover needed at Cafe'));assert(x.sites.some(s=>s.id==='asg'&&s.overdue));assert(!x.sites.some(s=>s.id==='factory'));assert.equal(x.nextWeek.week,fixture.next);
 assert.equal(x.orders.prepareToday,1);assert.equal(x.orders.readyToday,1);assert.equal(x.orders.staffHandovers,0);
 for(const [queue,count]of [['prepare',2],['ready',1],['due-prepare',1],['due-ready',1]]){const r=await get('/api/admin/wholesale/orders?queue='+queue);assert.equal(r.status,200);assert.equal(r.body.count,count);assert.equal(r.body.orders.length,count);assert(r.body.orders.every(o=>o.preview===false&&!o.deletedAt));if(queue.startsWith('due-'))assert(r.body.orders.every(o=>o.dispatchDate===fixture.today));}
 assert.equal((await get('/api/admin/wholesale/orders?queue=bad')).status,400);assert.equal((await get('/api/admin/overview','')).status,401);
 for(const role of['staff','manager']){await fetch(srv.base+'/api/admin/users',{method:'POST',headers:{cookie:admin,'content-type':'application/json'},body:JSON.stringify({name:'Private '+role,username:'private.'+role,role,password:'temp-password-123'})});const login=await fetch(srv.base+'/api/auth/change',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'private.'+role,password:'temp-password-123',newPassword:'own-password-123'})});const cookie=login.headers.getSetCookie().find(s=>/^sfbb_session=[\w-]/.test(s))?.split(';')[0];assert(cookie);const denied=await get('/api/admin/overview',cookie);assert.equal(denied.status,403);assert(!JSON.stringify(denied.body).includes('overview-customer'));}
});
test('deadlines use London weekday hours including DST and never invent missing deadlines',()=>{
 const site={id:'cafe',name:'Cafe',dayHours:{tue:{opensAt:'08:00',closesAt:'17:00'}},opensAt:'09:00',closesAt:'18:00'};
 const diary={id:'cafe',name:'Cafe',setUp:true,closed:false,pct:50,status:'Closing checks to do'};
 for(const [day,utc]of [['2026-07-14','2026-07-14T15:30:00Z'],['2026-01-13','2026-01-13T16:30:00Z']]){const s=dailySiteStatus(day,Date.parse(utc),[site],[diary])[0];assert.equal(s.dueAt,'17:00');assert.equal(s.overdue,false);assert.equal(dailySiteStatus(day,Date.parse(utc)+31*60000,[site],[diary])[0].overdue,true);}
 assert.equal(dailySiteStatus('2026-07-14',Date.parse('2026-07-14T22:00Z'),[{...site,dayHours:{},opensAt:null,closesAt:null}],[diary])[0].dueAt,null);
 assert.equal(dailySiteStatus('2026-07-14',Date.now(),[site],[{...diary,status:'Signed off'}])[0].overdue,false);
 assert.equal(dailySiteStatus('2026-07-14',Date.now(),[site],[{...diary,closed:true}])[0].overdue,false);
});
test('draft and finished shifts never produce a live cover alert',()=>{
 const today='2026-07-14',now=Date.parse('2026-07-14T15:30Z'),sites=[{id:'cafe',name:'Cafe',dayHours:{},opensAt:null,closesAt:null}],diaries=[{id:'cafe',name:'Cafe',setUp:true,closed:false,pct:50,status:'Closing checks to do'}];
 const shift={id:'1',site:'cafe',day:today,start:'17:00',end:'20:00',userId:null};const week={sites,shifts:[shift],published:false};assert.equal(dailyOperations(today,now,week,diaries,'/rota/').alerts.length,0);const live=dailyOperations(today,now,{...week,published:true},diaries,'/rota/');assert.equal(live.alerts[0].eyebrow,'Starts in 30 minutes');assert.equal(live.alerts[0].action.href,'/rota/#day/cafe/2026-07-14');assert.equal(dailyOperations(today,now,{...week,published:true,shifts:[{...shift,end:'15:00'}]},diaries,'/rota/').alerts.length,0);
 const multiple=dailyOperations(today,now,{...week,published:true,shifts:[shift,{...shift,id:'2',start:'16:00'},{...shift,id:'3',start:'16:00',end:'19:00'}]},diaries,'/rota/');
 assert.equal(multiple.alerts[0].eyebrow,'Shift in progress');
 assert.equal(multiple.alerts[0].detail,'Today, 16:00–20:00 · 3 unassigned shifts today');
});

test("An unavailable order summary leaves other Admin sources and sign-off state usable", async () => {
  await srv.sqlAsync("ALTER TABLE reporting_order_totals RENAME TO overview_order_totals_unavailable");
  try {
    const { status, body } = await get("/api/admin/overview");
    assert.equal(status, 200);
    assert.equal(body.daily.sources.orders, false);
    assert.equal(body.daily.roast.available, false);
    assert.equal(body.daily.sources.approvals, true);
    assert.equal(body.daily.sources.invoices, true);
    assert.equal(body.daily.pendingAccounts, 1);
    assert.equal(body.daily.invoices.overdueCount, 1);
    assert.ok(body.daily.sites.some(site => site.id === "roastery" && site.done));
  } finally {
    await srv.sqlAsync("ALTER TABLE overview_order_totals_unavailable RENAME TO reporting_order_totals");
  }
});

test('Overview counts all pending time off, shows three requests and only counts contact addresses', async () => {
  const before = (await get('/api/admin/overview')).body;
  const existing = before.daily.leave.annual + before.daily.leave.other;
  const days = ['2018-02-01', '2018-02-02', '2018-02-03', '2018-02-04'];
  const rows = days.map(day => `('sample-${day}', '${fixture.owner}', '${day}', '${day}', 'requested', 0, 'legacy')`);
  try {
    const shifts = [['claim', 'open'], ['claim', 'approved'], ['cover', 'open'], ['cover', 'accepted']];
    const requests = shifts.map(([kind, status], index) => `('overview-request-${index}', ${quoted(kind)}, 'overview-open', ${quoted(fixture.owner)}, ${quoted(status)}, 0)`);
    await srv.sqlAsync(`INSERT INTO rota_time_off (id,user_id,from_day,to_day,status,created_at,kind) VALUES ${rows.join(',')};
      INSERT INTO rota_requests (id,kind,shift_id,from_user,status,created_at) VALUES ${requests.join(',')};
      UPDATE users SET email='overview-hidden@example.invalid',phone='private-phone-marker',home_address='private-address-marker'
      WHERE id='${fixture.owner}'`);
    const { status, body } = await get('/api/admin/overview');
    assert.equal(status, 200);
    assert.equal(body.daily.shiftRequests, before.daily.shiftRequests + 2, 'only open claims and accepted covers need review');
    const notice = body.attention.find(a => a.title === (existing + days.length + body.daily.shiftRequests) + ' rota requests waiting');
    assert.ok(notice, 'the title uses the full count');
    assert.match(notice.detail, /Thu 1 Feb.*Fri 2 Feb.*Sat 3 Feb and more/);
    assert.doesNotMatch(notice.detail, /Sun 4 Feb/);
    assert.equal(body.emails.withAddress, before.emails.withAddress + 1);
    assert.doesNotMatch(JSON.stringify(body), /overview-hidden@example\.invalid|private-phone-marker|private-address-marker/);
  } finally {
    await srv.sqlAsync(`DELETE FROM rota_time_off WHERE id LIKE 'sample-2018-%';
      DELETE FROM rota_requests WHERE id LIKE 'overview-request-%';
      UPDATE users SET email=NULL,phone=NULL,home_address=NULL WHERE id='${fixture.owner}'`);
  }
});

test('Overview keeps the latest five profile and clock events when dismissing notices', async () => {
  const kinds = [['profile_changed', 'profile'], ['clock_off', 'clock']];
  const now = Date.now();
  const rows = kinds.flatMap(([kind]) => Array.from({ length: 6 }, (_, index) =>
    `(${now - index * 1000}, ${quoted(kind)}, ${quoted(`Overview sample ${kind} ${index}. More details.`)})`));
  await srv.sqlAsync(`INSERT INTO audit_log (at,kind,text) VALUES ${rows.join(',')}`);
  const notices = (body, prefix) => body.attention.filter(a => a.dismiss?.startsWith(prefix + ':'));
  try {
    const initial = await get('/api/admin/overview');
    assert.equal(initial.status, 200);
    for (const [kind, prefix] of kinds) {
      const recent = notices(initial.body, prefix);
      assert.equal(recent.length, 5);
      assert.match(recent[0].title, new RegExp(`Overview sample ${kind} 0`));
      const dismissed = await fetch(srv.base + '/api/admin/overview/dismiss', {
        method: 'POST', headers: { cookie: admin, 'content-type': 'application/json' }, body: JSON.stringify({ key: recent[0].dismiss }),
      });
      assert.equal(dismissed.status, 200);
    }
    const after = await get('/api/admin/overview');
    assert.equal(after.status, 200);
    for (const [, prefix] of kinds) {
      assert.deepEqual(notices(after.body, prefix), notices(initial.body, prefix).slice(1));
    }
  } finally {
    await srv.sqlAsync(`DELETE FROM admin_dismissed WHERE key IN (SELECT 'profile:' || id FROM audit_log WHERE text LIKE 'Overview sample profile_changed %')
      OR key IN (SELECT 'clock:' || id FROM audit_log WHERE text LIKE 'Overview sample clock_off %');
      DELETE FROM audit_log WHERE text LIKE 'Overview sample %'`);
  }
});

test('Overview shows the latest Slack issue across diary reminders and wholesale posts after dismissal', async () => {
  const at = Date.now() - 2000;
  const dismissed = 'Wholesale notification WS-OLD could not be posted.';
  const earlier = 'Wholesale notification WS-READY needs delivery review after an interrupted send.';
  const latest = 'Cafe morning diary reminder. Delivery could not be confirmed. Check the Slack channel.';
  try {
    await srv.sqlAsync(`INSERT INTO admin_dismissed (key,at) VALUES ('slack_failed',${at - 1});
      INSERT INTO audit_log (at,kind,text) VALUES (${at - 1},'slack_failed',${quoted(dismissed)}),
        (${at},'slack_failed',${quoted(earlier)}),(${at},'slack_failed',${quoted(latest)})`);
    const {status, body} = await get('/api/admin/overview');
    assert.equal(status, 200);
    const notice = body.attention.find(item => item.dismiss === 'slack_failed');
    assert.equal(notice?.title, '2 Slack notifications need attention');
    assert.equal(notice.detail, latest, 'the later event ID wins when two reports share a timestamp');
    assert.deepEqual(notice.action, {label: 'See activity', go: 'activity'});
  } finally {
    await srv.sqlAsync(`DELETE FROM admin_dismissed WHERE key='slack_failed';
      DELETE FROM audit_log WHERE kind='slack_failed' AND text IN (${[dismissed, earlier, latest].map(quoted).join(',')})`);
  }
});

test("Daily staffing changes at London shift boundaries and the shared projection stays anonymous", () => {
  const today = "2026-07-14";
  const shift = { day: today, site: "Cafe", userId: "private-id", start: "09:00", end: "12:00" };
  const shifts = [shift, { ...shift, site: "Office" }, { ...shift, userId: null },
    { ...shift, userId: "another-private-id", actualStart: "10:00", actualEnd: "13:00" },
    { ...shift, userId: "ignored", day: "2026-07-15" }];
  const staffing = dayStaffing(today, { shifts, published: true });
  assert.doesNotMatch(JSON.stringify(staffing), /private|Office|Cafe|userId|ignored/);
  assert.deepEqual(dayStaffing(today, { shifts, published: false }), []);
  const at = (time, published = true) => dailyOperations(today, Date.parse(today + "T" + time + ":00Z"),
    { sites: [], shifts, staffing, published }, [], "/rota/");
  assert.equal(at("08:30", false).onShift, null);
  assert.deepEqual(at("08:00").onShift, { people: 1, sites: 2 });
  assert.deepEqual(at("08:00").shiftStarts, [{ at: "10:00", starts: 1 }]);
  assert.deepEqual(at("09:00").onShift, { people: 2, sites: 2 });
  assert.deepEqual(at("11:00").onShift, { people: 1, sites: 1 });
  assert.deepEqual(at("12:00").onShift, { people: 0, sites: 0 });
  const timeOff = [{ userId: "private-id", from: today, to: today, fromTime: "10:00", toTime: "11:00", status: "approved" }];
  const edited = dayStaffing(today, { shifts, published: true, timeOff });
  assert.deepEqual(edited.find(slot => slot.at === "10:00"), { at: "10:00", people: 1, sites: 1, starts: 1 });
  assert.deepEqual(edited.find(slot => slot.at === "11:00"), { at: "11:00", people: 2, sites: 2, starts: 2 });
});

test('Today leaves pending first runs in System health until an outcome is overdue', () => {
  const now = Date.parse('2026-12-16T22:03:00Z');
  const first = { id: '', slot: now };
  const job = { id:'crm-sync', slot: now, status:'success', finished_at:now, last_success_at:now, last_failure_at:null };
  const alert = runs => dailyHealth({}, now, undefined, undefined, runs).find(item => item.id === 'ov-jobs');
  assert.equal(alert([first, job]), undefined);
  assert.equal(alert([]), undefined);
  assert.equal(alert([{...first, slot:now - 48 * 3600000}]).status, 'Missing');
  assert.equal(alert([first, {...job, slot:now - 3600000}]).status, 'Stale');
  const failure = alert([first, {...job, status:'failure'}]);
  assert.equal(failure.status, 'Failed');
  assert.equal(failure.detail, '1 failed');
  assert.equal(alert(null).status, 'Unavailable');
});
