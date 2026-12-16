// Run real Worker routes against an isolated SQLite database, including races
// between the session read and the transaction which consumes the hand-off.
import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: { contents: 'export { default as worker } from "./src/index"; export { limitWrites } from "./src/access"; export { beginStaffTransfer } from "./src/auth"',
    resolveDir: process.cwd(), loader: "ts" }, bundle: true, write: false, format: "esm", platform: "browser", target: "es2022",
  plugins: [{ name: "stub", setup(p) {
    p.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "workers", namespace: "stub" }));
    p.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export class DurableObject {}" }));
  }}],
});
const { worker, limitWrites, beginStaffTransfer } = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const staff = "https://staff.example", rota = "https://rota.staff.example", admin = "https://admin.staff.example";
const ctx = { waitUntil() {} };
function fixture(t) {
  const db = new DatabaseSync(":memory:");
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: (a, b) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b)), configurable: true,
  });
  t.after(() => { db.close(); delete crypto.subtle.timingSafeEqual; });
  let statements = 0;
  function prepare(sql, args = []) {
    const read = () => { statements++; return db.prepare(sql); };
    return {
      bind(...values) { return prepare(sql, values); },
      async first() { return read().get(...args) ?? null; },
      async all() { return { results: read().all(...args) }; },
      async run() {
        const query = read();
        if (query.columns().length) return { results: query.all(...args) };
        return { meta: query.run(...args) };
      },
    };
  }
  const DB = { prepare, async batch(items) {
    db.exec("BEGIN");
    try {
      const results = await Promise.all(items.map(stmt => stmt.run()));
      db.exec("COMMIT");
      return results;
    } catch (e) { db.exec("ROLLBACK"); throw e; }
  } };
  const env = { DB, STAFF_HOST_SESSIONS: "2", SETUP_CODE: "fixture", COOKIE_DOMAIN: "staff.example",
    ROTA_HOST: "rota.staff.example", ADMIN_HOST: "admin.staff.example" };
  async function send(url, cookie = "", body) {
    return worker.fetch(new Request(url, { headers: { cookie, "content-type": "application/json" },
      ...(body && { method: "POST", body: JSON.stringify(body) }) }), env, ctx);
  }
  return { db, env, send, statements: () => statements };
}

test("150 staff can save four times per minute for 15 minutes on one IP, preserving isolated ceilings", async t => {
  const { db, env, statements } = fixture(t);
  db.exec("CREATE TABLE rate_limits(ip TEXT NOT NULL, window INTEGER NOT NULL,n INTEGER NOT NULL, PRIMARY KEY(ip,window))");
  t.mock.method(Date, "now", () => 9000000);
  t.mock.method(Math, "random", () => 0.9);
  const request = new Request(staff, { headers: { "cf-connecting-ip": "192.0.2.21" } });
  const save = id => limitWrites(request, env, ctx, id);
  const count = ip => db.prepare("SELECT n FROM rate_limits WHERE ip=?").get(ip)?.n;
  for (let i = 0; i < 60; i++) await Promise.all(Array.from({ length: 150 }, (_, k) => save("p" + k)));
  assert.equal(statements(), 9000, "one call per save across both limits");
  const net = "staff-net:192.0.2.21";
  assert.equal(count(net), 9000);
  assert.equal(count("user:p1"), 60);
  db.exec("UPDATE rate_limits SET n=599 WHERE ip='user:p1'");
  const final = await Promise.allSettled([save("p1"), save("p1"), save("p1")]);
  assert.deepEqual(final.map(r => r.reason?.status ?? 200), [200, 429, 429]);
  assert.equal(count(net), 9001, "refusals at one desk do not exhaust the whole shift");
  await save("p2");
  db.prepare("UPDATE rate_limits SET n=18000 WHERE ip=?").run(net);
  await assert.rejects(save("p2"), { status: 429 });
  assert.equal(count("user:p2"), 61);
  env.WRITE_LIMIT_PER_15_MIN = "1";
  await save();
  await assert.rejects(save(), { status: 429 });
});

const cookie = (response, name = "__Host-sfbb_session") => {
  const c = response.headers.getSetCookie().find(s => s.startsWith(name + "="));
  assert.match(c, /Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=[1-9]/);
  assert.doesNotMatch(c, /Domain=/i);
  return c.split(";")[0];
};
const location = r => {
  assert.equal(r.status, 303);
  assert.match(r.headers.get("cache-control"), /no-store/);
  assert.equal(r.headers.get("referrer-policy"), "no-referrer");
  return r.headers.get("location");
};
const account = { name: "Test Owner", username: "owner", password: "shared-shift-account", code: "fixture" };
const setup = async send => cookie(await send(staff + "/api/auth/setup", "", account));

test("broker transfers a session once to the intended employee host without granting PIN trust", async t => {
  const { db, env, send } = fixture(t);
  const source = await setup(send);
  const initial = await send(rota + "/signin?next=%2F%3Fweek%3Dfixture");
  const state = cookie(initial, "__Host-sfbb_transfer"), issue = location(initial);
  assert.equal(new URL(issue).origin, staff);
  assert.match(location(await send(issue)), /^\/signin\?next=/);
  assert.equal(location(await send(issue.replace(staff, admin), source)), "/signin?transfer=ended");
  const accept = location(await send(issue, source));
  assert.equal(new URL(accept).origin, rota);
  assert.match(new URL(accept).search, /^\?code=[0-9a-f]{64}$/);
  assert.equal(location(await send(accept)), "/signin?transfer=ended");
  assert.equal(location(await send(accept.replace(rota, admin), state)), "/signin?transfer=ended");
  assert.equal(location(await send(issue, source)), "/signin?transfer=ended");
  assert.equal(location(await send(accept, state + "; sfbb_logout_pending=1")), "/signin?transfer=ended");
  const received = await send(accept, state);
  assert.equal(location(received), "/?week=fixture");
  const target = cookie(received);
  assert.notEqual(target, source);
  assert.equal(location(await send(accept, state)), "/signin?transfer=ended");
  const me = async (origin, c) => (await (await send(origin + "/api/auth/me", c)).json());
  assert.equal((await me(staff, target)).user, null);
  assert.equal((await me(rota, source)).user, null);
  assert.equal((await me(rota, target)).user.role, "admin");
  assert.equal((await me(rota, target)).quickSwitch, false);
  assert.equal(db.prepare("SELECT code_hash FROM staff_transfers").get().code_hash, "");
  env.STAFF_HOST_SESSIONS = "1";
  assert.equal((await me(rota, target)).user, null);
  assert.equal((await send(accept, state)).status, 404);
  env.STAFF_HOST_SESSIONS = "2";
  assert.equal((await send(rota + "/api/auth/logout", target, {})).status, 200);
  assert.equal((await me(staff, source)).user, null);
  assert.equal((await me(rota, target)).user, null);
});

test("the exchange verifies the account and revocation when spending a code and keeps redirects local", async t => {
  const { db, send } = fixture(t);
  const source = await setup(send);
  async function start() {
    const begin = await send(admin + "/signin?next=%2F%5Coutside.example");
    const state = cookie(begin, "__Host-sfbb_transfer");
    const accept = location(await send(location(begin), source));
    return () => send(accept, state);
  }
  assert.equal(location(await (await start())()), "/");
  const pending = await send(admin + "/signin");
  const state = cookie(pending, "__Host-sfbb_transfer");
  const accept = location(await send(location(pending), source));
  const signedOut = await send(admin + "/api/auth/logout", state, {});
  assert.equal(signedOut.status, 200);
  assert.ok(signedOut.headers.getSetCookie().some(c => c.startsWith("__Host-sfbb_transfer=;") && c.endsWith("Max-Age=0")));
  assert.equal(location(await send(accept, state)), "/signin?transfer=ended");
  const expire = await start();
  db.exec("UPDATE staff_transfers SET code_exp=0");
  assert.equal(location(await expire()), "/signin?transfer=ended");
  const demote = await start();
  db.exec("UPDATE users SET role='staff'");
  assert.equal(location(await demote()), "/signin?transfer=ended");
  db.exec("UPDATE users SET role='admin'");
  const logout = await start();
  await send(staff + "/api/auth/logout", source, {});
  assert.equal(location(await logout()), "/signin?transfer=ended");
});

test("the packing desk's compact identity proof checks live grants in one statement", async t => {
  const { db, send, env, statements } = fixture(t);
  const token = await setup(send);
  const proof = async () => {
    const before = statements();
    const result = await worker.fetch(new Request(staff + "/api/auth/me", { headers: {
      cookie: token, "x-sc-session-check": "1", "x-sc-order-access": "1",
    } }), env, ctx);
    assert.equal(result.status, 200);
    assert.deepEqual(result.headers.getSetCookie(), []);
    assert.equal(statements() - before, 1);
    return result.headers.get("x-sc-order-access");
  };
  assert.equal(await proof(), "1");
  db.exec("UPDATE users SET role='staff'");
  assert.equal(await proof(), "0");
  db.exec("INSERT INTO staff_order_access(user_id, enabled, updated_at, updated_by) SELECT id,1,1,'fixture' FROM users");
  assert.equal(await proof(), "1");
  db.exec("UPDATE staff_order_access SET enabled=0");
  assert.equal(await proof(), "0");
  db.exec("UPDATE users SET active=0");
  assert.equal(await proof(), "0");
});

test("a busy login desk cannot charge blocked attempts, and a released slot can be reused", async t => {
  const { db, send } = fixture(t);
  await setup(send);
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const period = Math.floor(now / 900000) * 900000;
  db.prepare("INSERT OR REPLACE INTO rate_limits(ip,window,n) VALUES ('login:local',?,30)").run(period);
  const login = () => send(staff + "/api/auth/login", "", account);
  assert.equal((await login()).status, 429);
  const count = () => db.prepare("SELECT n FROM rate_limits WHERE ip='login:local' AND window=?").get(period).n;
  assert.equal(count(), 30);
  const waiting = login();
  const timer = setTimeout(() => db.prepare("UPDATE rate_limits SET n=29 WHERE ip='login:local' AND window=?").run(period), 100);
  t.after(() => clearTimeout(timer));
  assert.equal((await waiting).status, 200);
  assert.equal(count(), 29);
});

test("rotation on cutover stops a previous mode's cookies from resuming after rollback", async t => {
  const { db, send, env } = fixture(t);
  const { readFileSync } = await import("node:fs");
  const rotate = () => db.exec(readFileSync(new URL("../scripts/rotate-staff-sessions.sql", import.meta.url), "utf8"));
  const me = async token => (await (await send(staff + "/api/auth/me", token)).json()).user;
  env.STAFF_HOST_SESSIONS = "1";
  const before = await setup(send);
  assert.equal((await me(before)).role, "admin");
  rotate();
  env.STAFF_HOST_SESSIONS = "2";
  assert.equal(await me(before), null);
  const after = cookie(await send(staff + "/api/auth/login", "", account));
  assert.equal((await me(after)).role, "admin");
  rotate();
  env.STAFF_HOST_SESSIONS = "1";
  assert.equal(await me(before), null);
  assert.equal(await me(after), null);
});

test("an account change during the last correct password try refuses sign-in without stranding the account", async t => {
  const { db, send } = fixture(t);
  await setup(send);
  db.exec(`UPDATE users SET failed=4;
    CREATE TRIGGER revoke_pending_login AFTER UPDATE OF failed ON users WHEN NEW.failed=5
    BEGIN UPDATE users SET session_ver=session_ver+1 WHERE id=NEW.id; END;`);
  const stale = await send(staff + "/api/auth/login", "", account);
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.headers.getSetCookie(), []);
  assert.equal(db.prepare("SELECT failed FROM users").get().failed, 4);
  db.exec("DROP TRIGGER revoke_pending_login");
  assert.equal((await send(staff + "/api/auth/login", "", account)).status, 200);
});

test("the notification cursor still requires the exact signed session at commit", async t => {
  const { db, env, send } = fixture(t);
  const token = await setup(send);
  const seen = at => send(staff + "/api/auth/notifications/seen", token, { at });
  assert.deepEqual(await (await seen(57)).json(), { seen: 57 });
  assert.deepEqual(await (await seen(12)).json(), { seen: 57 });
  const prepare = env.DB.prepare;
  env.DB.prepare = sql => {
    if (sql.startsWith("UPDATE users SET notif_seen")) db.exec("UPDATE users SET session_ver=session_ver+1");
    return prepare(sql);
  };
  assert.equal((await seen(90)).status, 409);
  assert.equal(db.prepare("SELECT notif_seen FROM users").get().notif_seen, 57);
});

test("an interrupted host logout blocks the same session on a sibling, without exposing an identity or authorising a marker", async t => {
  const { db, env, send } = fixture(t);
  const source = await setup(send);
  const start = await send(rota + "/signin");
  const state = cookie(start, "__Host-sfbb_transfer");
  const dest = cookie(await send(location(await send(location(start), source)), state));
  const profile = await (await send(staff + "/api/auth/me", source)).json();
  const { logoutScope } = profile;
  assert.deepEqual(Object.keys(logoutScope).sort(), ["domain", "tag"]);
  assert.equal(logoutScope.domain, "staff.example");
  assert.match(logoutScope.tag, /^[a-f0-9]{64}$/);
  assert.equal(profile.cookieDomain, undefined);
  const marker = "sfbb_end_" + logoutScope.tag + "=1";
  assert.ok(!marker.includes(profile.user.id));
  const proof = async (url, cookie) => (await worker.fetch(new Request(url, { headers: {
    cookie, "x-sc-session-check": "1",
  } }), env, ctx)).json();
  assert.deepEqual((await proof(rota + "/api/auth/me", dest)).logoutScope, logoutScope);
  assert.deepEqual((await proof(staff + "/api/wholesale/session", source)).logoutScope, logoutScope);
  assert.equal((await proof(staff + "/api/auth/me", marker)).user, null);
  assert.equal((await send("https://untrusted.staff.example/api/auth/me", source + "; " + marker)).status, 404);
  const independent = cookie(await send(staff + "/api/auth/login", "", account));
  assert.ok((await proof(staff + "/api/auth/me", independent + "; " + marker)).user);
  const oldTab = await worker.fetch(new Request(staff + "/api/auth/logout", { method: "POST",
    headers: { cookie: independent, "x-expected-logout-tag": logoutScope.tag } }), env, ctx);
  assert.equal(oldTab.status, 409);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM revoked_sessions").get().n, 0);
  // No logout request from the initial host reached the server.
  assert.equal((await send(rota + "/api/rota/me", dest + "; " + marker)).status, 401);
  assert.equal((await proof(staff + "/api/auth/me", source)).user, null);
  assert.equal((await proof(rota + "/api/auth/me", dest)).user, null);
  assert.ok((await proof(staff + "/api/auth/me", independent)).user);
});

test("concurrent transfers go to local sign-in on a replaced verifier without restarting the redirect chain", async t => {
  const { env, send } = fixture(t);
  const source = await setup(send);
  const first = await send(admin + "/signin");
  const second = await send(admin + "/signin?next=%2F%3Ftab%3Dorders");
  const newest = cookie(second, "__Host-sfbb_transfer");
  const older = await send(location(await send(location(first), source)), newest);
  assert.equal(location(older), "/signin?transfer=ended");
  assert.deepEqual(older.headers.getSetCookie(), []);
  assert.equal(await beginStaffTransfer(new Request(admin + location(older)), env), null);
  const current = await send(location(await send(location(second), source)), newest);
  assert.equal(location(current), "/?tab=orders");
  assert.ok(cookie(current));
});

test("conditional writes cannot create a missing revision or delete a newer diary record", async t => {
  const { db, send } = fixture(t);
  const token = await setup(send);
  const save = (op, body) => send(staff + "/api/db/" + op, token, body);
  const note = { path: "handover/current", data: { text: "initial" } };
  const day = { path: "days/2026-12-12", data: { opening: {} } };
  for (const entry of [note, day]) {
    const missing = await save("set", { ...entry, ifVersion: 123 });
    assert.equal(missing.status, 409, await missing.text());
    assert.equal(db.prepare("SELECT seq FROM docs WHERE path=?").get(entry.path), undefined);
    const created = await save("set", { ...entry, ifVersion: 0 });
    assert.equal(created.status, 200);
    const {ver} = await created.json();
    const changed = await save("set", { ...entry, ifVersion: ver });
    assert.equal(changed.status, 200);
    const latest = (await changed.json()).ver;
    assert.ok(latest > ver);
    assert.equal((await save("set", { ...entry, ifVersion: ver })).status, 409);
    if (entry === note) {
      for (const ifVersion of [0, ver])
        assert.equal((await save("delete", { path: entry.path, ifVersion })).status, 409);
      assert.equal(db.prepare("SELECT seq FROM docs WHERE path=? AND deleted=0").get(entry.path).seq, latest);
      assert.equal((await save("delete", { path: entry.path, ifVersion: latest })).status, 200);
      assert.equal((await save("set", { ...entry, ifVersion: 0 })).status, 200);
    }
  }
});

test("a session revoked between permission checks and a diary commit cannot write or advance the revision", async t => {
  const { db, env, send } = fixture(t);
  let token = await setup(send);
  const create = { path: "handover/new", data: { text: "handover" }, ifVersion: 0 };
  const existing = { path: "handover/current", data: { text: "initial" } };
  assert.equal((await send(staff + "/api/db/set", token, existing)).status, 200);
  const original = db.prepare("SELECT path,data,seq FROM docs ORDER BY path").all();
  const current = db.prepare("SELECT v FROM meta WHERE k='seq'").get().v;
  const originalBatch = env.DB.batch;
  for (const [op, data] of [
    ["set", create],
    ["set", { path: "days/2026-12-12", data: { opening: {} } }],
    ["update", { path: existing.path, patch: { text: "unauthorised change" } }],
    ["delete", { path: existing.path }],
  ]) {
    env.DB.batch = statements => {
      db.exec("UPDATE users SET session_ver=session_ver+1");
      return originalBatch(statements);
    };
    const reply = await send(staff + "/api/db/" + op, token, data);
    assert.equal(reply.status, 401, await reply.text());
    assert.deepEqual(db.prepare("SELECT path,data,seq FROM docs ORDER BY path").all(), original);
    assert.equal(db.prepare("SELECT v FROM meta WHERE k='seq'").get().v, current);
    env.DB.batch = originalBatch;
    token = cookie(await send(staff + "/api/auth/login", "", account));
  }
});
