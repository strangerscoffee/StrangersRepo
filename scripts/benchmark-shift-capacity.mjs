// Local Worker only. Node 24, with the project's locked dependencies installed.
//   node scripts/benchmark-shift-capacity.mjs                   # 10 vs 150, three rounds
//   node scripts/benchmark-shift-capacity.mjs --smoke           # ten people, one round
//   node scripts/benchmark-shift-capacity.mjs --burst           # 250 sign-ins over 30 seconds
//   node scripts/benchmark-shift-capacity.mjs --minutes=1     # paced 10-person control then 150 active
//   node scripts/benchmark-shift-capacity.mjs --people=250    # 250 distinct people reading and saving
//   node scripts/benchmark-shift-capacity.mjs --legacy          # old Worker without queue revisions
// JSON lines. Errors fail the run. Local emulator timings are diagnostics, never production capacity.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { startServer, SETUP_CODE } from '../test/harness.mjs';

const queue = '/api/staff-orders/orders?view=queue&status=open&sort=dispatch&fulfilment=1';
const revision = 'x-sc-order-revision';
// Keep the read mix of the architecture audit. Each position now has an independent sign-in.
const mix = ['mine', 'detail', 'overview', 'orders', 'mine', 'week', 'mine', 'orders', 'adminWeek', 'week'];
const routes = { mine: '/api/rota/me', detail: queue + '&detail=first', overview: '/api/admin/overview',
  orders: queue, week: '/api/rota/week', adminWeek: '/api/rota/week' };
const log = value => console.log(JSON.stringify(value));

export function plan(args) {
  const { values } = parseArgs({ args, options: {
    people: { type: 'string' },
    minutes: { type: 'string' }, burst: { type: 'boolean' }, smoke: { type: 'boolean' }, legacy: { type: 'boolean' }, rounds: { type: 'string' },
  } });
  const people = Number(values.people ?? 150);
  if (values.people !== undefined && (values.burst || values.smoke || !Number.isInteger(people) ||
      people < 20 || people > 250 || people % mix.length !== 0))
    throw Error('Choose a group of 20 to 250, in tens, separately from smoke or login bursts.');
  if (values.minutes !== undefined) {
    const minutes = Number(values.minutes);
    if (values.smoke || values.burst || values.rounds || !Number.isInteger(minutes) || minutes < 1 || minutes > 480)
      throw Error('Use --minutes=1 to 480 separately from burst and round settings.');
    return { sizes: [10, people], rounds: 0, minutes, conditional: !values.legacy, burst: false };
  }
  const rounds = Number(values.rounds ?? (values.smoke || values.burst ? 1 : 3));
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw Error('Choose 1 to 10 rounds.');
  if (values.burst && (values.smoke || values.rounds)) throw Error('Run the 250 sign-in burst separately.');
  return { sizes: values.burst ? [250] : values.smoke ? [10] : [10, people],
    rounds, burst: !!values.burst, conditional: !values.legacy };
}

// Measure until the entire response has been read and parsed. Exclude validation from elapsed
// time. A bad response counts as an error, never as an artificially quick success.
export function summary(samples) {
  const sorted = samples.filter(r => !r.error).map(r => r.ms).sort((a, b) => a - b);
  const percentile = p => sorted.length ? Math.round(sorted[Math.ceil(sorted.length * p) - 1]) : null;
  return { requests: samples.length, errors: samples.length - sorted.length, p50ms: percentile(.50),
    p95ms: percentile(.95), p99ms: percentile(.99), bytes: samples.reduce((sum, r) => sum + r.bytes, 0) };
}

async function request(server, path, { actor, data, headers } = {}) {
  const response = await fetch(server.base + path, {
    method: data ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(45_000),
    body: data ? JSON.stringify(data) : undefined,
    headers: {
      ...(data ? { 'content-type': 'application/json', origin: server.base } : {}),
      ...(actor ? { cookie: actor.cookie, 'x-expected-user-id': actor.id, 'x-expected-user-role': actor.role } : {}),
      ...headers,
    },
  });
  const text = await response.text();
  return { path, status: response.status, headers: response.headers, bytes: Buffer.byteLength(text), body: JSON.parse(text) };
}

function ok(response) {
  assert.equal(response.status, 200, response.path + ' HTTP ' + response.status + ' ' + (response.body.code || ''));
  return response.body;
}

// The tests use a fresh D1 and random fixture credential each time. Seed hashes once but
// obtain every cookie through the real login route. No signing keys or rate-limit overrides.
async function seed(server, size, password) {
  const setup = await request(server, '/api/auth/setup', {
    data: { username: 'fixture.owner', name: 'Fixture owner', password, code: SETUP_CODE },
  });
  ok(setup);
  const now = Date.now();
  const series = count => 'WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<' + count + ')';
  await server.sqlAsync([
    `${series(size)} INSERT INTO users(id,name,name_key,username,role,pin_hash,pin_salt,created_at,updated_at)
     SELECT 'crew-'||i,'Crew '||i,'crew '||i,'crew.'||i,CASE WHEN i%10 IN (3,9) THEN 'admin' ELSE 'staff' END,
     pin_hash,pin_salt,${now},${now} FROM n CROSS JOIN users WHERE username='fixture.owner'`,
    "UPDATE users SET active=0 WHERE username='fixture.owner'",
    `INSERT INTO staff_order_access(user_id,enabled,version,updated_at,updated_by)
     SELECT id,1,1,${now},'crew-3' FROM users WHERE role='staff'`,
    `INSERT INTO docs(path,collection,doc_id,data,updated_at,source,seq)
     VALUES ('settings/main','settings','main','{"units":[],"opening":[{"id":"o1","t":"Check the brew scales"}],"closing":[],"weekly":[],"closedDays":[],"info":{},"startDate":"2020-01-01","startSet":true}',${now},'web',1)`,
    "UPDATE meta SET v=1 WHERE k='seq'",
    // Same 60 customers, 180 orders and intentionally busy 48-shift rota as benchmark-workspace-loading.
    `${series(60)} INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
     SELECT 'customer','customer-'||i,json_object('business','Timing Coffee '||i,'contact','Timing contact '||i,
     'phone','0000','address','Fixture road '||i,'postcode','NR1 1AA','delivery','Roastery collection','active',json('true')),1,${now}-i FROM n`,
    `${series(180)} INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
     SELECT 'order',printf('WS-%032X',i),json_object('customerId','customer-'||((i-1)%60+1),'business','Timing Coffee '||((i-1)%60+1),
     'delivery','Roastery collection','status',CASE WHEN i%3=0 THEN 'Dispatched' WHEN i%3=2 THEN 'Ready' ELSE 'New' END,
     'preview',json('false'),'reference','FIXTURE-'||i,'createdAt',${now}-i*1000,'grams',1000,'packs',1,'pence',1800,'totalPence',1800,'deliveryPence',0,
     'lines',json_array(json_object('productId','brazil','title','Brazil','pack','kilo','grind','beans','quantity',1,'grams',1000)),
     'customerSnapshot',json_object('business','Timing Coffee '||((i-1)%60+1))),1,${now}-i*1000 FROM n`,
    `${series(48)}, crew(u) AS (SELECT id FROM users WHERE active=1) INSERT INTO rota_shifts(id,site,day,start,end,user_id,updated_at,updated_by)
     SELECT 'shift-'||i||'-'||u,'roastery',date('now',printf('%+d days',i-16)),'08:00','16:00',u,${now},'fixture' FROM n CROSS JOIN crew`,
    `INSERT INTO rota_weeks(week,published_at) SELECT DISTINCT date(day,'-6 days','weekday 1'),${now} FROM rota_shifts`,
  ].join(';\n'));
}

async function signIn(server, actor, password) {
  const res = await request(server, '/api/auth/login', { data: { username: actor.username, password } });
  const { user } = ok(res);
  assert.equal(user.id, actor.id);
  assert.equal(user.role, actor.role);
  actor.cookie = res.headers.getSetCookie().find(line => /^sfbb_session=[\w-]/.test(line))?.split(';')[0];
  assert.ok(actor.cookie, 'No active session');
  const proof = await request(server, '/api/auth/me', { actor, headers: { 'x-sc-session-check': '1' } });
  assert.deepEqual(ok(proof).user, { id: actor.id, role: actor.role });
  return res.bytes + proof.bytes;
}

function validate(actor, body, size) {
  switch (actor.view) {
    case 'mine':
      assert.equal(body.user.id, actor.id);
      assert.equal(body.user.role, actor.role);
      break;
    case 'overview':
      assert.equal(body.stats.people.active, size);
      assert.equal(body.stats.rota.published, true);
      break;
    case 'week':
      assert.equal(body.published, true);
      assert.deepEqual(body.people.map(person => person.id), [actor.id]);
      assert.equal(body.shifts.length, 7);
      assert.ok(body.shifts.every(shift => shift.userId === actor.id), 'Another employee’s shift was disclosed');
      break;
    case 'adminWeek':
      assert.equal(body.shifts.length, 7 * size);
      assert.equal(new Set(body.shifts.map(shift => shift.userId)).size, size);
      break;
    case 'detail':
      assert.equal(body.detail.id, body.orders[0].id);
      assert.equal(body.detail.version, body.orders[0].version);
      // falls through
    case 'orders':
      assert.equal(body.count, 120);
      assert.equal(new Set(body.orders.map(order => order.id)).size, 100);
      assert.ok(body.orders.every(order => ['Ready', 'New'].includes(order.status)));
      break;
  }
}

function note(actor, key) {
  const at = Date.now();
  return { path: 'handover/' + key, ifVersion: 0,
    data: { text: key, by: 'web:' + actor.name, at, day: new Date(at).toISOString().slice(0,10), cleared: null } };
}

function checkSaves(server, actors, prefix) {
  const rows = server.readSql(`SELECT path, data, seq, updated_by FROM docs WHERE deleted=0 AND path LIKE 'handover/${prefix}%'`);
  const saved = new Map(rows.map(row => [row.path, row]));
  assert.equal(saved.size, actors.length);
  assert.equal(new Set(rows.map(row => row.seq)).size, actors.length);
  for (const actor of actors) {
    const row = saved.get('handover/' + prefix + actor.id);
    assert.equal(row.seq, actor.savedVersion);
    assert.equal(row.updated_by, 'web:' + actor.name);
    assert.equal(JSON.parse(row.data).text, prefix + actor.id);
  }
}

// Finish with a real conditional-write race, a changed identity and an ended session.
// No deliberate errors enter the latency distributions.
async function checkGuards(server, actors) {
  const [staff, other, admin] = actors;
  const race = note(admin, 'race');
  const responses = await Promise.all(['one', 'two'].map(text => request(server, '/api/db/set', {
    actor: admin, data: { ...race, data: { ...race.data, text } },
  })));
  assert.deepEqual(responses.map(r => r.status).sort(), [200,409]);
  assert.equal(responses.find(r => r.status === 409).body.code, 'conflict');
  const [winner] = server.readSql("SELECT data,seq FROM docs WHERE path='handover/race'");
  assert.equal(winner.seq, responses.find(r => r.status === 200).body.ver);
  assert.equal(JSON.parse(winner.data).text, responses[0].status === 200 ? 'one' : 'two');
  const wrong = await request(server, '/api/db/set', { actor: staff, headers: { 'x-expected-user-id': other.id }, data: note(staff, 'wrong') });
  assert.equal(wrong.status, 409);
  assert.equal(wrong.body.code, 'session_changed');
  ok(await request(server, '/api/auth/logout', { actor: staff, data: {} }));
  const revoked = await request(server, '/api/db/set', { actor: staff, data: note(staff, 'ended') });
  assert.ok([401, 403, 409].includes(revoked.status));
  assert.equal(server.readSql("SELECT path FROM docs WHERE path IN ('handover/wrong','handover/ended')").length, 0);
}

async function run(options) {
  const server = await startServer();
  try {
    assert.match(server.base, /^http:\/\/127\.0\.0\.1:\d+$/);
    const size = Math.max(...options.sizes);
    const password = randomUUID();
    await seed(server, size, password);
    const actors = Array.from({ length: size }, (_, i) => {
      const view = mix[i % mix.length];
      return { id: 'crew-' + (i+1), username: 'crew.' + (i+1), name: 'Crew ' + (i+1), view,
        role: view === 'adminWeek' || view === 'overview' ? 'admin' : 'staff' };
    });
    const results = new Map();
    async function phase(name, group, round, operation, rampMs = 0) {
      const start = performance.now();
      const samples = await Promise.all(group.map(async (actor, i) => {
        if (rampMs) await sleep(Math.max(0, start + i * rampMs / group.length - performance.now()));
        const t = performance.now();
        try {
          const { bytes, check } = await operation(actor);
          const ms = performance.now() - t;
          check();
          return { ms, bytes, view: actor.view };
        } catch (error) {
          return { bytes: 0, error: error.message.slice(0, 180), view: actor.view };
        }
      }));
      const key = name + '-' + group.length;
      const previous = results.get(key) ?? [];
      results.set(key, previous.concat(samples));
      const errors = samples.filter(row => row.error);
      log({ name, sessions: group.length, round, elapsedMs: Math.round(performance.now() - start),
        ...summary(samples), ...(errors.length ? { examples: errors.slice(0, 3) } : {}) });
      assert.equal(errors.length, 0, name + ' failed');
    }
    async function read(actor) {
      const res = await request(server, routes[actor.view], {
        actor, headers: options.conditional && ['orders', 'detail'].includes(actor.view) ? { [revision]: 'initial' } : {},
      });
      actor.revision = res.headers.get(revision);
      return { bytes: res.bytes, check: () => validate(actor, ok(res), size) };
    }
    if (options.burst) {
      await phase('login-proof-read', actors, 1, async actor => {
        const bytes = await signIn(server, actor, password);
        const result = await read(actor);
        return { ...result, bytes: result.bytes + bytes };
      }, 30_000);
    } else {
      for (let i = 0; i < actors.length; i += 8) {
        await Promise.all(actors.slice(i, i+8).map(actor => signIn(server, actor, password)));
      }
      for (const actor of actors.slice(0, 10)) (await read(actor)).check();
    }
    assert.equal(new Set(actors.map(actor => actor.cookie)).size, size);
    log({ uniqueSessions: size, verifiedIdentities: size, sharedLoopback: true });
    if (options.minutes) {
      // Same loaded dataset for both groups. Four real saves, four
      // full reads and four independent identity proofs per person per minute.
      // Measure from the intended start so a saturated runner cannot hide lag.
      for (const n of options.sizes) {
        const group = actors.slice(0, n);
        const cycles = n === 10 ? 2 : options.minutes * 4;
        const start = performance.now();
        for (let cycle = 0; cycle < cycles; cycle++) {
          const prefix = 'shift-' + n + '-' + cycle + '-';
          const samples = await Promise.all(group.map(async (actor, i) => {
            const durations = {};
            for (let part = 0; part < 3; part++) {
              const scheduled = start + 15000 * cycle + 5000 * (part + i / n);
              await sleep(Math.max(0, scheduled - performance.now()));
              const op = ['read', 'proof', 'save'][(i + part) % 3];
              let bytes;
              if (op === 'read') {
                const result = await read(actor);
                result.check();
                bytes = result.bytes;
              } else if (op === 'proof') {
                const res = await request(server, '/api/auth/me', { actor, headers: { 'x-sc-session-check': '1' } });
                assert.deepEqual(ok(res).user, { id: actor.id, role: actor.role });
                bytes = res.bytes;
              } else {
                const res = await request(server, '/api/db/set', { actor, data: note(actor, prefix + actor.id) });
                assert.equal(ok(res).ok, true);
                actor.savedVersion = res.body.ver;
                bytes = res.bytes;
              }
              durations[op] = { view: actor.view, ms: performance.now() - scheduled, bytes };
            }
            return durations;
          }));
          checkSaves(server, group, prefix);
          for (const op of ['read', 'proof', 'save']) {
            const key = 'paced-' + op + '-' + n;
            const rows = samples.map(sample => sample[op]);
            if (!results.has(key)) results.set(key, []);
            results.get(key).push(...rows);
            log({ name: key, cycle: cycle + 1, ...summary(rows) });
          }
        }
      }
    }
    if (!options.burst) for (let round = 1; round <= options.rounds; round++) {
      for (const n of round % 2 ? options.sizes : [...options.sizes].reverse()) {
        const group = actors.slice(0, n);
        await phase('read', group, round, read);
        if (options.conditional) {
          await phase('unchanged', group.filter(a => ['orders', 'detail'].includes(a.view)), round, async actor => {
            assert.ok(actor.revision && actor.revision !== 'initial', 'Missing revision');
            const res = await request(server, routes[actor.view], { actor, headers: { [revision]: actor.revision } });
            return { bytes: res.bytes, check() {
              assert.equal(ok(res).unchanged, true);
              assert.equal(res.headers.get(revision), actor.revision);
            } };
          });
        }
        const prefix = 'run-' + round + '-' + n + '-';
        await phase('save', group, round, async actor => {
          const res = await request(server, '/api/db/set', { actor, data: note(actor, prefix + actor.id) });
          return { bytes: res.bytes, check() {
            assert.equal(ok(res).ok, true);
            actor.savedVersion = res.body.ver;
          } };
        });
        checkSaves(server, group, prefix);
      }
    }
    await checkGuards(server, actors);
    for (const [key, samples] of results) {
      const byView = Object.fromEntries([...new Set(samples.map(r => r.view))].map(view =>
        [view, summary(samples.filter(row => row.view === view))]));
      log({ total: key, ...summary(samples), ...(!key.startsWith('save-') ? { byView } : {}) });
    }
    log({ complete: true, checked: ['distinct users', 'read visibility', 'single winner', 'stale identity', 'revocation',
      ...(!options.burst ? ['persisted saves'] : [])] });
  } finally { await server.stop(); }
}

if (import.meta.main) await run(plan(process.argv.slice(2)));
