import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { build } from "esbuild";
import { retail, startEditorFixture } from "./editor-integration-fixture.mjs";

const { outputFiles: [bundle] } = await build({
  stdin: { contents: 'export * from "./src/consumerPublication"; export * from "./src/retailService";', resolveDir: process.cwd() },
  bundle: true, write: false, format: "esm", platform: "node", target: "node22",
});
const { readRetailDesignEdition, readRetailDisplayCatalogue, retailServicePublicKey } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.contents).toString("base64"));

async function key() {
  const pair = await crypto.subtle.generateKey({name:"ECDSA", namedCurve:"P-256"}, true, ["sign","verify"]);
  const privateKey = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const clientSalt = randomBytes(32).toString("base64url");
  const { kty, crv, x, y } = privateKey;
  return { secret: JSON.stringify({ privateKey, clientSalt }), publicKey: { kty, crv, x, y } };
}

test("a cold signed retail catalogue and its public key require no workforce tables or writes", async t => {
  const { secret, publicKey } = await key();
  const fixture = await startEditorFixture({
    setupAdmin: false,
    bindings: {
      RETAIL_SERVICE_SIGNING_KEY: { type:"text", value:secret },
      SCHEMA_DEPLOY_ONLY: { type:"text", value:"1" },
    },
  });
  t.after(() => fixture.stop());
  const db = await fixture.runtime.getD1Database("DB");
  const tables = async () => (await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name<>'_cf_METADATA'").all()).results;
  const before = await tables();
  const range = await fixture.request(retail, "/api/retail/products");
  assert.equal(range.status, 200);
  assert.ok((await range.json()).products.length);
  const exposed = await fixture.request(retail, "/consumer-auth/service-key");
  assert.deepEqual(await exposed.json(), {key:publicKey});
  assert.deepEqual(await tables(), before);
});

test("an invalid rotation cannot reuse the old secret, fall back to D1, or expose the supplied value", async () => {
  const a = await key(), b = await key();
  let reads = 0;
  const env = { DB: { prepare(sql) {
    assert.match(sql, /^SELECT v FROM secrets/);
    reads++;
    return { bind: () => ({ first: async () => ({v:a.secret}) }) };
  }} };
  const exposed = async () => (await retailServicePublicKey(env)).json();
  assert.deepEqual(await exposed(), {key:a.publicKey});
  env.RETAIL_SERVICE_SIGNING_KEY = b.secret;
  assert.deepEqual(await exposed(), {key:b.publicKey});
  for (const broken of ["", "invalid-key-test", '{"privateKey":null}', "x".repeat(2050)]) {
    env.RETAIL_SERVICE_SIGNING_KEY = broken;
    await assert.rejects(exposed(), { message: "Invalid retail service key material." });
  }
  env.RETAIL_SERVICE_SIGNING_KEY = a.secret;
  assert.deepEqual(await exposed(), {key:a.publicKey});
  assert.equal(reads, 1);
});

test("a restored production store missing its signing key cannot bootstrap another identity on a GET", async () => {
  const statements = [];
  const env = { SCHEMA_DEPLOY_ONLY: "1", DB: { prepare(sql) {
    statements.push(sql);
    return { bind:() => ({ first:async () => null }) };
  }} };
  await assert.rejects(retailServicePublicKey(env), /key is unavailable/);
  assert.deepEqual(statements, ["SELECT v FROM secrets WHERE k = ?"]);
});

function publicationStore(data) {
  let revision = 0;
  const store = {
    reads: 0, bodies: 0, value: null, failure: false,
    update(state = "active", fields = {}) {
      revision++;
      store.value = {schema:1, state, publishedAt:Date.now(), id:crypto.randomUUID(), data, ...fields};
    },
    async get(path, options) {
      store.reads++;
      if (store.failure) throw new Error("R2 unavailable");
      if (!store.value) return null;
      const meta = { size:500, key:path, etag:"etag-" + revision, version:String(revision) };
      if (options?.onlyIf?.etagDoesNotMatch === meta.etag) return meta;
      store.bodies++;
      return { ...meta, body:{}, json:async () => structuredClone(store.value) };
    },
  };
  store.update();
  return store;
}

test("repeated approved designs revalidate in R2 every time without transferring another body", async () => {
  const store = publicationStore({revision:2, document:{schema:1, theme:"heritage", pages:{account:{},checkout:{}}}});
  const read = () => readRetailDesignEdition({ RETAIL_PUBLICATION:store });
  assert.deepEqual((await read()).document.pages, {});
  assert.equal((await read()).revision, 2);
  assert.equal(store.reads, 2);
  assert.equal(store.bodies, 1);
  store.failure = true;
  assert.equal(await read(), undefined);
  store.failure = false;
  store.update("writing");
  assert.equal(await read(), undefined);
  store.update("withdrawn");
  assert.equal(await read(), undefined);
  store.value = null;
  assert.equal(await read(), undefined);
});

test("a stalled key lookup cannot stall browsing or turn fallback stock into a purchase", async t => {
  const product = {id:"fixture", name:"Coffee", available:false, grinds:["Whole bean"], prices:{kilo:1200}, privateNote:"staff"};
  const store = publicationStore([product]);
  const env = {
    RETAIL_CATALOGUE_SNAPSHOT:"generation-1", RETAIL_PUBLICATION:store,
    DB: { prepare:() => ({ bind:() => ({ first:() => new Promise(() => {}) }) }) },
  };
  t.mock.timers.enable({apis:["setTimeout"]});
  const delayed = readRetailDisplayCatalogue(env, true);
  t.mock.timers.tick(1601);
  const display = await delayed;
  assert.equal(display.products[0].available, false);
  assert.equal(display.products[0].privateNote, undefined);
  env.DB = { prepare() { throw new Error("unavailable"); } };
  assert.equal(await readRetailDisplayCatalogue(env, false), null);
  assert.equal(store.reads, 1);
  assert.ok(await readRetailDisplayCatalogue(env, true));
  assert.equal(store.bodies, 1);
  env.RETAIL_CATALOGUE_SNAPSHOT = "generation-2";
  assert.ok(await readRetailDisplayCatalogue(env, true));
  assert.equal(store.bodies, 2);
  store.update("active", {data:[{...product, available:true}]});
  assert.equal(await readRetailDisplayCatalogue(env, true), null);
  store.update("active", {publishedAt:Date.now() - 901000});
  assert.equal(await readRetailDisplayCatalogue(env, true), null);
  store.update("withdrawn");
  assert.equal(await readRetailDisplayCatalogue(env, true), null);
});
