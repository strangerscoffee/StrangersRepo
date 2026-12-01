import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { loadSchemaModule } from "../scripts/migrate-d1.mjs";

const bundle = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../", import.meta.url)), contents: `
    export * from "./src/wholesale/publicTrackingQueue";
    export { royalMailCollectionCutoff, handleRoyalMailSetupChecks } from "./src/royalMailSetupChecks";
    export { readRoyalMailPolicy, loadRoyalMailConnections } from "./src/royalMailAppSettings";` },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { boundedPublicTrackingCandidates, createPublicTrackingQueue, recentPublicTrackingCollection,
  royalMailCollectionCutoff, handleRoyalMailSetupChecks, readRoyalMailPolicy, loadRoyalMailConnections } =
  await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"));

function parcel(shipment, due_at, ready, label_downloaded_at = 1) {
  return { shipment, due_at, ready_for_dispatch: Number(ready), has_custody: 0, label_downloaded_at };
}

function lookups(rows, batch, cutoff, skip = []) {
  const queue = createPublicTrackingQueue(rows, batch, cutoff);
  const observed = [];
  for (let row = queue.next(); row; row = queue.next()) {
    if (skip.includes(row.shipment)) continue; // Changed booking or failed claim.
    observed.push(row.shipment);
    queue.recordLookup(row);
  }
  return observed;
}

test("bounded candidates include the oldest of both lanes, even behind a large backlog", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE parcels(shipment TEXT PRIMARY KEY, due_at INTEGER, ready_for_dispatch INTEGER, has_custody INTEGER, label_downloaded_at INTEGER)");
  const insert = db.prepare("INSERT INTO parcels VALUES(?,?,?,?,?)");
  for (let n = 0; n < 500; n++) insert.run("A" + String(n).padStart(3, "0"), n, 1, 0, 1);
  // A Ready order can still contain an individual box that Royal Mail already holds.
  insert.run("B", 600, 1, 1, 1);
  insert.run("C", 700, 0, 0, 1);
  insert.run("D", 800, 0, 0, 1);
  const rows = db.prepare(boundedPublicTrackingCandidates("SELECT * FROM parcels WHERE due_at<=?")).all(750, 6);
  assert.deepEqual(rows.map(row => row.shipment), ["A000", "A001", "A002", "A003", "A004", "A005", "B", "C"]);
  assert.deepEqual(lookups(rows, 3, null), ["A000", "A001", "B"]);
  assert.deepEqual(lookups(rows, 3, null, ["A000", "B"]), ["A001", "A002", "C"]);
  assert.deepEqual(lookups(rows, 3, null, ["B", "C"]), ["A000", "A001", "A002"]);
});

test("collection uses the same lookup budget and reserves delivery checks", () => {
  const rows = [
    parcel("delivery-1", 1, false), parcel("delivery-2", 2, false), parcel("delivery-3", 3, false),
    parcel("handover-1", 4, true), parcel("handover-2", 5, true), parcel("handover-3", 6, true, 51),
  ];
  assert.deepEqual(lookups(rows, 3, null), ["delivery-1", "delivery-2", "handover-1"]);
  assert.deepEqual(lookups(rows, 3, 50), ["handover-1", "handover-2", "delivery-1"]);
  assert.deepEqual(lookups(rows, 6, 50), ["handover-1", "handover-2", "delivery-1", "delivery-2", "delivery-3", "handover-3"]);
  assert.deepEqual(lookups(rows, 3, 50, ["handover-1", "handover-2"]), ["delivery-1", "delivery-2", "handover-3"]);
  assert.deepEqual(lookups(rows.slice(3), 3, null), ["handover-1", "handover-2", "handover-3"]);
});

test("the daily window follows UK local time including midnight and both clock changes", () => {
  const read = (cutoff, now) => recentPublicTrackingCollection(cutoff, Date.parse(now));
  assert.equal(read(null, "2026-07-10T13:30Z"), null);
  assert.equal(read("14:30", "2026-12-01T14:29Z"), null);
  assert.equal(read("14:30", "2026-12-01T14:30Z"), Date.parse("2026-12-01T14:30Z"));
  assert.equal(read("14:30", "2026-12-01T16:30Z"), null);
  assert.equal(read("14:30", "2026-07-10T13:30Z"), Date.parse("2026-07-10T13:30Z"));
  assert.equal(read("23:30", "2026-12-02T00:15Z"), Date.parse("2026-12-01T23:30Z"));
  assert.equal(read("01:30", "2026-10-25T00:45Z"), null);
  assert.equal(read("01:30", "2026-10-25T01:30Z"), Date.parse("2026-10-25T01:30Z"));
  assert.equal(read("01:30", "2026-03-29T01:00Z"), Date.parse("2026-03-29T01:00Z"));
});

test("the public monitor uses the handover time saved through Setup checks for its active carrier and connection", async t => {
  const runtime = new Miniflare({ host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false }, workers: [{ config: {
    name: "collection-time", compatibilityDate: "2026-10-01",
    manifest: { modulesRoot: fileURLToPath(new URL("../", import.meta.url)), mainModule: "index.js", modules: {
      "index.js": { type: "esm", contents: "export default {fetch() {return new Response();}};" },
    } }, env: { DB: { type: "d1", name: "collection-time" } },
  } }] });
  t.after(() => runtime.dispose());
  const env = { DB: await runtime.getD1Database("DB"), WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY: "fixture-account" };
  const { applySchema } = await loadSchemaModule();
  await applySchema(env);
  const path = "https://fixture.test/checks";
  const policy = await readRoyalMailPolicy(env);
  const connections = await loadRoyalMailConnections(env, policy);
  async function save(carrier) {
    const { scope, version } = await (await handleRoyalMailSetupChecks(new Request(path), env, "Owner")).json();
    const req = new Request(path, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({
      scope, ifVersion: version, id: "collection", confirmed: true, evidence: { carrier, cutoff: "13:30", site: "roastery", owner: "dispatchLead" },
    }) });
    assert.equal((await handleRoyalMailSetupChecks(req, env, "Owner")).status, 200);
  }
  const read = (active = connections) => royalMailCollectionCutoff(env, policy, active, "royalMail");
  assert.equal(await read(), null);
  await save("parcelforce");
  assert.equal(await read(), null);
  await save("both");
  assert.equal(await read(), "13:30");
  await save("royalMail");
  assert.equal(await read(), "13:30");
  const other = await loadRoyalMailConnections({ ...env, WHOLESALE_ROYAL_MAIL_CLICK_DROP_KEY: "other-account" }, policy);
  assert.equal(await read(other), null);
});
