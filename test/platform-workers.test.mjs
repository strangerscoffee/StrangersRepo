import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { writePlatformTarget } from "../scripts/platform-worker-configs.mjs";
import { admin, consumer, rota, session, setupCode, staff, startPlatform, trade } from "./platform-fixture.mjs";

test("five front Workers preserve host routing and one application's access and writes", async t => {
  const { expect, call, external, runtime, configs } = await startPlatform(t, { metricsSurface: "rota" });
  const cookieName = "sfbb_session";
  const domain = "staffstrangerscoffee.com";
  let adminCookie;
  let workerCookie;
  let employee;
  await t.test("identifies each real host, preserves legacy redirects and blocks direct authority access", async () => {
    const signin = await expect(302, "rota", "/signin?next=%2F%3Fweek%3Dfixture");
    const redirect = new URL(signin.headers.get("location"));
    assert.equal(redirect.origin, staff);
    assert.equal(redirect.searchParams.get("next"), rota + "/?week=fixture");
    assert.equal((await expect(301, "staff", "/signin", { url: "http://www.staffstrangerscoffee.com/signin?next=%2F" })).headers.get("location"), staff + "/signin?next=%2F");
    assert.equal((await expect(301, "trade", "/signin", { url: "https://www.strangerscoffee.trade/signin?ticket=example" })).headers.get("location"), trade + "/signin?ticket=example");
    assert.equal((await expect(302, "trade", "/wholesale-preview/signin?ticket=example")).headers.get("location"), "/wholesale/signin?ticket=example");
    await expect(404, "staff", "/", { url: admin + "/", headers: { "x-forwarded-host": domain } });
    await expect(404, "trade", "/", { url: "https://worker.invalid/", headers: { "x-forwarded-host": "strangerscoffee.trade" } });
    await expect(404, "admin", "/api/admin%2fcrm/features");
    await expect(404, "authority", "/signin", { url: staff + "/signin" });
    await expect(404, "bound-TRADE", "/api/admin/crm/features", { url: admin + "/api/admin/crm/features" });
    await expect(404, "bound-WORKFORCE", "/api/rota/me", { url: trade + "/api/rota/me" });
    await expect(404, "bound-CRM", "/api/admin/crm/features", { url: staff + "/api/admin/crm/features" });
  });

  await t.test("one sign-in serves staff and rota while admin and staff grants stay checked", async () => {
    const setup = await expect(200, "staff", "/api/auth/setup", { method: "POST", body: {
      name: "Avery Example", username: "lab.owner", password: "lab-owner-passphrase", code: setupCode,
    }});
    adminCookie = session(setup, cookieName, domain);
    assert.ok(setup.headers.getSetCookie().some(value => value.startsWith(`${cookieName}=;`) && !value.includes("Domain=")));
    const adminPage = await expect(200, "admin", "/", { cookie: adminCookie });
    assert.match(adminPage.headers.get("cache-control"), /private, no-store/);
    assert.match(await adminPage.text(), /admin\/(?:admin|boot)\.js/);
    await expect(200, "staff", "/api/auth/passkeys", { cookie: adminCookie });
    await expect(404, "rota", "/api/auth/passkeys", { cookie: adminCookie });
    const created = await expect(200, "admin", "/api/admin/users", { method: "POST", cookie: adminCookie, body: {
      name: "Morgan Example", username: "lab.staff", role: "staff", password: "lab-temporary-passphrase",
    }});
    ({ user: employee } = await created.json());
    const changed = await expect(200, "staff", "/api/auth/change", { method: "POST", body: {
      username: "lab.staff", password: "lab-temporary-passphrase", newPassword: "lab-employee-passphrase",
    }});
    workerCookie = session(changed, cookieName, domain);
    await expect(200, "rota", "/api/rota/me", { cookie: workerCookie });
    await expect(403, "admin", "/api/admin/crm/features", { cookie: workerCookie });
    await expect(404, "staff", "/api/admin/crm/features", { cookie: adminCookie });
    await expect(200, "admin", "/api/admin/crm/features", { cookie: adminCookie });
    await expect(404, "rota", "/api/db/get", { method: "POST", cookie: workerCookie, body: { path: "profiles" } });
    await expect(409, "rota", "/api/rota/me", { cookie: workerCookie, headers: { "x-expected-user-id": "other-employee" } });
    await expect(403, "staff", "/api/staff-orders/dispatch-queue", { cookie: workerCookie });
    await expect(200, "admin", `/api/admin/users/${employee.id}/orders-access`, { method: "PUT", cookie: adminCookie, body: { ifVersion: 0, enabled: true } });
    await expect(200, "staff", "/api/staff-orders/dispatch-queue", { cookie: workerCookie });
    await expect(404, "admin", "/api/staff-orders/dispatch-queue", { cookie: adminCookie });
    const upgrade = await call("rota", "/api/live", { cookie: workerCookie, headers: { upgrade: "websocket" } });
    assert.equal(upgrade.status, 101);
    assert.ok(upgrade.webSocket);
    upgrade.webSocket.accept();
    upgrade.webSocket.close();
  });

  await t.test("trade registration, approval and retry use the same writer and buyer scope", async () => {
    const buyers = [];
    for (const name of ["east", "west"]) {
      const account = { address: "1 Test Street, Norwich", postcode: "NR1 1AA", username: `lab.${name}`, password: `lab-${name}-passphrase`, business: `Lab ${name} Café`, contact: "Example Buyer", email: `${name}@example.invalid`, phone: "01603 000000" };
      await expect(201, "trade", "/api/wholesale/auth/register", { method: "POST", body: account });
      await expect(403, "trade", "/api/wholesale/auth/login", { method: "POST", body: account });
      const { accounts } = await (await expect(200, "admin", "/api/admin/wholesale", { cookie: adminCookie })).json();
      const pending = accounts.find(row => row.username === account.username);
      await expect(200, "admin", `/api/admin/wholesale/customers/${pending.customerId}/account`, { method: "PUT", cookie: adminCookie,
        body: { username: account.username, ifVersion: pending.version, active: true, approvalStatus: "approved" } });
      const login = await expect(200, "trade", "/api/wholesale/auth/login", { method: "POST", body: account });
      buyers.push(session(login, "sf_wholesale_session"));
    }
    const [buyer, otherBuyer] = buyers;
    await expect(401, "trade", "/api/wholesale/catalogue", { cookie: adminCookie });
    await expect(401, "admin", "/api/admin/wholesale", { cookie: buyer });
    await expect(404, "trade", "/api/admin/wholesale", { cookie: adminCookie });
    await expect(404, "consumer", "/api/wholesale/catalogue", { cookie: buyer });
    const { customer, products } = await (await expect(200, "trade", "/api/wholesale/catalogue", { cookie: buyer })).json();
    const coffee = products.find(product => product.id === "brazil");
    assert.ok(coffee?.prices.kilo);
    const body = { requestId: crypto.randomUUID(), customerVersion: customer.version, delivery: "Roastery collection",
      lines: [{ productId: coffee.id, pack: "kilo", grind: "beans", quantity: 6, price: coffee.prices.kilo }] };
    const options = { method: "POST", cookie: buyer, body };
    await expect(403, "trade", "/api/wholesale/orders", { ...options, origin: consumer });
    const { order } = await (await expect(201, "trade", "/api/wholesale/orders", options)).json();
    const { order: retry } = await (await expect(200, "trade", "/api/wholesale/orders", options)).json();
    assert.equal(retry.id, order.id);
    await expect(404, "trade", `/api/wholesale/orders/${order.id}`, { cookie: otherBuyer });
    const { order: updated } = await (await expect(200, "admin", `/api/admin/wholesale/orders/${order.id}`, {
      method: "PATCH", cookie: adminCookie, body: { ifVersion: order.version, customerId: customer.id, status: "Preparing", note: "Private packing note" },
    })).json();
    const { order: visible } = await (await expect(200, "trade", `/api/wholesale/orders/${order.id}`, { cookie: buyer })).json();
    assert.equal(visible.status, updated.status);
    assert.equal(visible.note, undefined);
    const db = await runtime.getD1Database("DB", configs.authority.name);
    assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM wholesale_preview WHERE kind='order'").first("n"), 1);
  });

  await t.test("retail has only its own paths and remains isolated from the actual provider", async () => {
    const about = await expect(200, "consumer", "/about/", { cookie: adminCookie });
    const script = /<script[^>]+src="([^"]*\/consumer-preview\/assets\/[^"]+\.js(?:\?[^"]+)?)"/.exec(await about.text())?.[1];
    assert.ok(script);
    const code = await expect(200, "consumer", script);
    assert.match(code.headers.get("cache-control"), /immutable/);
    await expect(404, "staff", script, { cookie: adminCookie });
    await expect(404, "consumer", "/api/auth/me", { cookie: adminCookie });
    await expect(404, "consumer", "/api/admin/consumer/editor", { cookie: adminCookie });
    await expect(404, "admin", "/api/retail/products", { cookie: adminCookie });
    await expect(404, "staff", "/consumer%2Dpreview/assets/storefront-head.js", { cookie: adminCookie });
    await expect(503, "consumer", "/api/retail/products");
    assert.deepEqual(external, []);
  });
});


test("target planning keeps the existing authority and provisioned resources in a review-only artifact", async t => {
  const directory = await mkdtemp(join(tmpdir(), "strangers-platform-target-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = new URL("../wrangler.jsonc", import.meta.url);
  const { config } = ts.parseConfigFileTextToJson(source.pathname, await readFile(source, "utf8"));
  const sourceFile = join(directory, "effective-wrangler.json");
  const output = join(directory, "output");
  const assetsDir = new URL("../public", import.meta.url).pathname;
  await writeFile(sourceFile, JSON.stringify(config));
  await assert.rejects(writePlatformTarget(output, sourceFile, assetsDir), /explicit Cloudflare account_id/);
  config.account_id = "a".repeat(32);
  config.d1_databases[0].database_id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  config.kv_namespaces[0].id = "f".repeat(32);
  config.queues = { producers: [{ binding: "QUICKBOOKS_QUEUE", queue: "fixture-quickbooks" }],
    consumers: [{ queue: "fixture-quickbooks", dead_letter_queue: "fixture-recovery" }] };
  config.services = [{ binding: "CRM_MESSAGING", service: "fixture-crm-messaging" }];
  config.route = "staffstrangerscoffee.com/*";
  await writeFile(sourceFile, JSON.stringify(config));
  await writePlatformTarget(output, sourceFile, assetsDir);
  assert.deepEqual(await readdir(output), ["target-plan.json"]);
  const plan = JSON.parse(await readFile(join(output, "target-plan.json"), "utf8"));
  const authority = plan.workers.authority;
  assert.equal(plan.main, undefined);
  assert.equal(authority.name, config.name);
  assert.match(authority.main, /\/src\/platform\/authority\.ts$/);
  for (const key of ["account_id", "d1_databases", "kv_namespaces", "migrations", "durable_objects", "queues", "services", "triggers"]) {
    assert.deepEqual(authority[key], config[key]);
  }
  for (const worker of Object.values(plan.workers)) {
    assert.equal(worker.workers_dev, false);
    assert.equal(worker.preview_urls, false);
    assert.deepEqual(worker.routes, []);
    assert.equal(worker.route, undefined);
    assert.equal(worker.analytics_engine_datasets, undefined);
  }
  assert.deepEqual(plan.workers.trade.services, [{ binding: "TRADE", service: config.name, entrypoint: "TradeV1" }]);
  await assert.rejects(writePlatformTarget(output, sourceFile, assetsDir, false, "invalid-name"), /dataset name/);
  await writePlatformTarget(output, sourceFile, assetsDir, false, "platform_fixture");
  const observed = JSON.parse(await readFile(join(output, "target-plan.json"), "utf8")).workers;
  assert.equal(observed.authority.analytics_engine_datasets, undefined);
  for (const front of ["staff", "rota", "admin", "trade", "consumer"]) {
    assert.deepEqual(observed[front].analytics_engine_datasets, [{ binding: "FRONT_METRICS", dataset: "platform_fixture" }]);
    assert.deepEqual(observed[front].routes, []);
  }
});


const passkeys = "/api/auth/passkeys";
const sha256 = value => createHash("sha256").update(value).digest();
const clientData = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

function fixturePasskey(rpId) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const key = isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, "base64url")], [-3, Buffer.from(y, "base64url")]]));
  const id = randomBytes(32);
  const common = { id: id.toString("base64url"), rawId: id.toString("base64url"), type: "public-key", clientExtensionResults: {} };
  return {
    registration(challenge, origin) {
      // The flags indicate an attested credential, user verification and user presence.
      const authData = Buffer.concat([sha256(rpId), Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), Buffer.from([0, id.length]), id, key]);
      const attestation = isoCBOR.encode(new Map([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]));
      return { ...common, response: { attestationObject: Buffer.from(attestation).toString("base64url"), clientDataJSON: clientData("webauthn.create", challenge, origin).toString("base64url") } };
    },
    assertion(challenge, origin, userHandle, counter) {
      const signCount = Buffer.alloc(4);
      signCount.writeUInt32BE(counter);
      const authData = Buffer.concat([sha256(rpId), Buffer.from([0x05]), signCount]);
      const data = clientData("webauthn.get", challenge, origin);
      const signature = sign("sha256", Buffer.concat([authData, sha256(data)]), privateKey);
      return { ...common, response: { authenticatorData: authData.toString("base64url"), clientDataJSON: data.toString("base64url"), signature: signature.toString("base64url"), userHandle } };
    },
  };
}

test("opt-in employee sessions bind real passkey and password sign-ins to each trusted host", async t => {
  const { expect } = await startPlatform(t, { hostSessions: true });
  const domain = "staffstrangerscoffee.com";
  const cookieName = "__Host-sfbb_session";
  const owner = { username: "scope.owner", password: "scope-owner-passphrase" };
  const employee = { username: "scope.employee", password: "scope-employee-passphrase" };
  const setup = await expect(200, "staff", "/api/auth/setup", { method: "POST", body: { ...owner, name: "Scope Admin", code: setupCode } });
  const ownerStaff = session(setup, cookieName);
  assert.match(setup.headers.getSetCookie().join("\n"), /sfbb_session=; Path=\/; Domain=staffstrangerscoffee\.com;.*Max-Age=0/);
  const ownerDevice = session(setup, "__Host-sfbb_device");
  await expect(401, "admin", "/api/admin/users", { cookie: ownerStaff });
  assert.equal((await (await expect(200, "admin", "/api/auth/me", { cookie: ownerDevice })).json()).quickSwitch, false);
  await expect(200, "admin", "/signin?next=%2F");
  await expect(200, "rota", "/signin?next=%2F");
  await expect(403, "admin", "/api/auth/login", { method: "POST", origin: staff, body: owner });
  const ownerAdmin = session(await expect(200, "admin", "/api/auth/login", { method: "POST", body: owner }), cookieName);
  const added = await expect(200, "admin", "/api/admin/users", { method: "POST", cookie: ownerAdmin, body: {
    ...employee, name: "Scope Staff", role: "staff", password: "scope-temporary-password",
  }});
  const { user } = await added.json();
  const employeeStaff = session(await expect(200, "staff", "/api/auth/change", { method: "POST", body: {
    username: employee.username, password: "scope-temporary-password", newPassword: employee.password,
  }}), cookieName);
  assert.equal((await (await expect(200, "staff", "/api/auth/me", { cookie: employeeStaff })).json()).cookieDomain, undefined);
  await expect(401, "rota", "/api/rota/me", { cookie: employeeStaff });
  await expect(404, "consumer", passkeys + "/login/options", { method: "POST", body: {} });
  await expect(404, "trade", passkeys + "/login/options", { method: "POST", body: {} });

  const enrollment = await expect(200, "staff", passkeys + "/register/options", { method: "POST", cookie: employeeStaff, body: { password: employee.password } });
  const { challengeId, options } = await enrollment.json();
  assert.equal(options.rp.id, domain);
  const passkey = fixturePasskey(domain);
  await expect(200, "staff", passkeys + "/register/verify", { method: "POST", cookie: employeeStaff,
    body: { challengeId, credential: passkey.registration(options.challenge, staff) } });

  async function rotaPasskey(counter) {
    const response = await expect(200, "rota", passkeys + "/login/options", { method: "POST", body: {} });
    const login = await response.json();
    assert.equal(login.options.rpId, domain);
    const flow = response.headers.getSetCookie().find(value => value.startsWith("__Host-staff-passkey-")).split(";")[0];
    const assertion = { method: "POST", cookie: flow, body: { challengeId: login.challengeId,
      credential: passkey.assertion(login.options.challenge, rota, options.user.id, counter) } };
    await expect(400, "admin", passkeys + "/login/verify", assertion);
    const verified = await expect(200, "rota", passkeys + "/login/verify", assertion);
    return session(verified, cookieName);
  }

  const firstRotaSession = await rotaPasskey(1);
  await expect(200, "rota", "/api/rota/me", { cookie: firstRotaSession });
  await expect(403, "rota", "/api/auth/logout", { method: "POST", cookie: firstRotaSession, origin: staff });
  await expect(200, "rota", "/api/auth/logout", { method: "POST", cookie: firstRotaSession });
  await expect(401, "rota", "/api/rota/me", { cookie: firstRotaSession });
  await expect(200, "staff", passkeys, { cookie: employeeStaff });
  const nextRotaSession = await rotaPasskey(2);
  await expect(200, "admin", `/api/admin/users/${user.id}`, { method: "PATCH", cookie: ownerAdmin, body: { active: false } });
  await expect(401, "rota", "/api/rota/me", { cookie: nextRotaSession });
  await expect(401, "staff", passkeys, { cookie: employeeStaff });
});
