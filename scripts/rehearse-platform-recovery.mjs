// Restore only generated data. Every runtime outbound request reaches a synthetic handler.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, Response as FixtureResponse } from "miniflare";
import { loadSchemaModule } from "./migrate-d1.mjs";

// Never accept alternate service URLs, store paths or credentials.
if (process.argv.length !== 2) {
  console.error(JSON.stringify({ decision: "recovery-blocked", phase: "arguments", reason: "This rehearsal takes no arguments." }));
  process.exit(1);
}

const root = fileURLToPath(new URL("../", import.meta.url));
const name = "strangers-platform-local-rehearsal";
const sourceHost = "https://rehearsal.invalid";
const crmHost = "https://crm-messaging.internal";
const identifier = (prefix, digit) => prefix + digit.repeat(32);
const sid = identifier("AC", "1");
const providerId = identifier("SM", "7");
const providerURL = `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`;
const catalogueURL = "https://strangers-coffee-retail-demo.magicloom512.chatgpt.site/consumer-bridge/catalogue";
const cataloguePrefix = "retail-publication/v1/catalogue/fixture-evidence/";
const photo = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAIHRFWHRDb21tZW50AGZpeHR1cmUtcHJpdmF0ZS1tZXRhZGF0YXYPUMQAAAAUSURBVHicY2Rg+M/AwMDEwMCAoAASQgEFkf1DqAAAAABJRU5ErkJggg==";
const orderId = identifier("WS-", "1");
const fileId = "a".repeat(32);
const pdf = Buffer.from("%PDF-1.4\nSynthetic rehearsal attachment\n%%EOF", "utf8");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const text = value => ({ type: "text", value });

const worker = await build({
  stdin: { resolveDir: root, contents: `
    export { ConsumerEditorStore } from "./src/consumerEditorStore";
    export { CrmProviderAttempt } from "./integrations/crm-messaging/src/index.js";
    import { serve } from "./integrations/crm-messaging/src/service.js";
    import { origin } from "./integrations/crm-messaging/src/protocol.js";
    import { retailServicePublicKey } from "./src/retailService";
    import { sessionUser, trustedDevice, signToken } from "./src/auth";
    import { deliverScheduledWork } from "./src/scheduledWork";
    import { serveBlob } from "./src/assets";
    import { handleConsumerEditorAdmin, readPublishedConsumerMedia } from "./src/consumerEditorClient";
    import { handleConsumerPublicationAdmin, readRetailDisplayCatalogue } from "./src/consumerPublication";
    import { royalMailCustodyJoin } from "./src/royalMailScanState";
    import { runOrderNotifications } from "./src/workers/notificationClient";
    import email from "./src/workers/dispatchEmail";
    export default { async fetch(req, env) {
      const { origin: host, pathname } = new URL(req.url);
      if (host === origin) return serve(req, env);
      if (pathname.startsWith("/editor/")) return handleConsumerEditorAdmin(req, env, pathname.slice(7));
      if (pathname.startsWith("/media/")) return readPublishedConsumerMedia(env, pathname.slice(7));
      if (pathname.startsWith("/file/")) return serveBlob(env, pathname.slice(6));
      if (pathname === "/retail/key") return retailServicePublicKey(env);
      if (pathname === "/access" || pathname === "/later-access") {
        // Probe the original session version with the real cookie verifiers. Credentials stay in this isolate.
        const data = { u: "staff-fixture", v: pathname === "/access" ? 2 : 3, e: Date.now() + 60000 };
        const session = await signToken(env, "", { ...data, s: "fixture-session" });
        const device = await signToken(env, "device.", { ...data, d: "fixture-device" });
        const original = new Request(req.url, { headers: { cookie: "sfbb_session=" + session + "; sfbb_device=" + device } });
        return Response.json({ active: !!await sessionUser(original, env), trusted: await trustedDevice(original, env) });
      }
      if (pathname === "/scheduled/replay") {
        const scheduled = await env.DB.prepare("SELECT id,slot,cron FROM scheduled_work WHERE id='dispatch-emails'").first();
        const result = { accepted: 0, attempts: 0, retries: 0 };
        await deliverScheduledWork({ queue: "strangers-scheduled-delivery", messages: [{
          body: { scheduled }, ack() { result.accepted++; }, retry() { result.retries++; }
        }] }, env, () => [["dispatch-emails", async () => { result.attempts++; }]], async () => { result.retries++; });
        return Response.json(result);
      }
      if (pathname === "/retail/withdraw") return handleConsumerPublicationAdmin(req, env, "publication/catalogue");
      if (pathname === "/retail/catalogue") return Response.json(await readRetailDisplayCatalogue(env, true));
      if (pathname === "/notifications/ready") return email.fetch(new Request("https://notifications.internal/v1/ready"), env);
      if (pathname === "/notifications/recover") return email.fetch(new Request("https://notifications.internal/v1/deliver",
        { method: "POST", body: "{}" }), env);
      if (pathname === "/notifications/rollback") {
        await runOrderNotifications(env, "email");
        return new Response(null, { status: 204 });
      }
      if (pathname === "/custody") {
        const row = await env.DB.prepare(\`SELECT count(*) AS count FROM wholesale_royal_mail_shipments s
          JOIN wholesale_royal_mail_custody c ON \${royalMailCustodyJoin("s", "c")}\`).first();
        return Response.json(row);
      }
      return new Response(null, { status: 404 });
    } };
  ` },
  bundle: true, write: false, platform: "neutral", format: "esm", external: ["cloudflare:workers"],
});
const { applySchema, schemaCurrent, MIGRATION_LIST } = await loadSchemaModule();

function localRuntime(persistencePath, outbound, managed = false) {
  return new Miniflare({
    host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false }, resourcePersistencePath: persistencePath,
    workers: [{ config: {
      name, compatibilityDate: "2026-10-01",
      manifest: { mainModule: "fixture.mjs", modules: {
        "fixture.mjs": { type: "esm", contents: worker.outputFiles[0].text },
      } },
      exports: {
        ConsumerEditorStore: { type: "durable-object", storage: "sqlite" },
        CrmProviderAttempt: { type: "durable-object", storage: "sqlite" },
      },
      env: {
        DB: { type: "d1", name: "main" },
        ...(managed ? { SCHEMA_DEPLOY_ONLY: text("1") } : {}),
        FILES: { type: "kv" },
        RETAIL_PUBLICATION: { type: "r2", name: "publication" },
        RETAIL_CATALOGUE_SNAPSHOT: text("fixture-evidence"),
        CONSUMER_EDITOR: { type: "durable-object", worker: name, exportName: "ConsumerEditorStore" },
        CRM_DELIVERY_ATTEMPTS: { type: "durable-object", worker: name, exportName: "CrmProviderAttempt" },
        RESEND_API_KEY: text("fixture-without-provider-access"),
        TWILIO_ACCOUNT_SID: text(sid),
        TWILIO_API_KEY_SID: text(identifier("SK", "2")),
        TWILIO_API_KEY_SECRET: text("fixture-without-provider-access"),
        TWILIO_SMS_SERVICE_SID: text(identifier("MG", "3")),
        TWILIO_ADVANCED_OPT_OUT_CHANNELS: text("sms"),
      },
    }, dev: { outboundService: { type: "fetcher", handler: outbound } } }],
  });
}

const request = (runtime, path, method = "GET", body) => runtime.dispatchFetch(sourceHost + path, {
  method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
});

async function expectJSON(response, status = 200) {
  const result = await response;
  assert.equal(result.status, status);
  return result.json();
}

function delivery(runtime, suffix) {
  const idempotencyKey = "strangers-crm:restore-fixture-" + suffix;
  const unsubscribeUrl = "https://admin.staffstrangerscoffee.com/crm/unsubscribe?t=synthetic.signature";
  return runtime.dispatchFetch(crmHost + "/v1/deliver", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
    body: JSON.stringify({
      channel: "sms", occasion: "second-order", purpose: "marketing", destination: "+441234567890",
      message: { subject: "Synthetic fixture", text: "Rehearsal only. Unsubscribe: " + unsubscribeUrl },
      idempotencyKey, unsubscribeUrl,
    }),
  });
}

async function filesManifest(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  assert.ok(entries.every(entry => entry.isDirectory() || entry.isFile()), "Snapshots must contain only regular files and directories");
  const result = Object.create(null);
  for (const entry of entries.filter(entry => entry.isFile()).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = join(entry.parentPath, entry.name);
    result[file.slice(directory.length + 1)] = digest(await readFile(file));
  }
  assert.ok(Object.keys(result).length > 0);
  return result;
}

async function seed(runtime, now) {
  const db = await runtime.getD1Database("DB");
  await applySchema({ DB: db });
  const sql = (query, ...values) => db.prepare(query).bind(...values);
  await db.batch([
    sql(`INSERT INTO users(id,name,name_key,role,pin_hash,pin_salt,created_at,updated_at,session_ver)
      VALUES('staff-fixture','Synthetic Staff','synthetic staff','staff','fixture-hash','fixture-salt',?,?,2)`, now, now),
    sql("INSERT INTO staff_order_access(user_id,enabled,version,updated_at,updated_by) VALUES('staff-fixture',0,2,?,'fixture')", now),
    sql("INSERT INTO email_suppressions VALUES('suppression@example.invalid',1,'complaint',?,'fixture')", now),
    sql("INSERT INTO crm_delivery_optouts VALUES('sms','fixture-destination',?)", now),
    sql(`INSERT INTO crm_delivery_consent(source,external_id,channel,occasion,destination_hash,granted,recorded_at,recorded_by,evidence)
      VALUES('wholesale','fixture-customer','sms','second-order','fixture-destination',0,?,'fixture','self-service')`, now),
    sql(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
      VALUES('order',?,?,4,?)`, orderId, JSON.stringify({ status: "Dispatched", preview: false, customerId: "fixture-customer",
        createdAt: now, pence: 2000, deliveryPence: 600 }), now),
    sql(`INSERT INTO admin_overview_views(part,revision,expires_at,data)
      SELECT scope,revision,?,'{}' FROM workspace_revisions WHERE scope='overview'`, now + 3600000),
    sql(`INSERT INTO staff_transfers(challenge,code_hash,audience,user_id,role,session_ver,sid,session_exp,code_exp,purge_at)
      VALUES('challenge','code-hash','rehearsal.invalid','staff-fixture','staff',2,'fixture-session',?1,?1,?1)`, now + 3600000),
    sql(`INSERT INTO staff_passkeys(id,user_id,rp_id,credential_id,public_key,counter,transports,device_type,backed_up,name,created_at)
      VALUES('fixture','staff-fixture','rehearsal.invalid','key','fixture',1,'[]','singleDevice',0,'Test',?)`, now),
    sql(`INSERT INTO staff_passkey_challenges(id,purpose,challenge,origin,rp_id,expires_at)
      VALUES('fixture','login','challenge','https://rehearsal.invalid','rehearsal.invalid',?)`, now + 3600000),
    sql(`INSERT INTO wholesale_accounts(id,customer_id,username,password_hash,password_salt,created_at,updated_at)
      VALUES('buyer','fixture-customer','buyer','fixture','salt',?,?)`, now, now),
    sql("INSERT INTO wholesale_sessions VALUES('session','buyer',1,?)", now + 3600000),
    sql("INSERT INTO wholesale_resets(hash,account_id,email,created_at,expires_at) VALUES('reset','buyer','buyer@example.invalid',?,?)", now, now + 3600000),
    sql(`INSERT INTO scheduled_work(id,cron,slot,issued_at,started_slot,owner,lease_until)
      VALUES('dispatch-emails','*/5 * * * *',?1,?1,?1,'stopped-worker',?2)`, now, now + 60000),
    sql(`INSERT INTO order_commands(attempt,actor_id,operation,digest,order_id,version,committed_at)
      VALUES('fixture','staff-fixture','dispatch-fixture',?,?,4,?)`, digest("fixture"), orderId, now),
    sql(`INSERT INTO wholesale_royal_mail_shipments(order_id,state,operation,order_version,provider_id,
      tracking_number,weight_grams,updated_at,booking_connection)
      VALUES(?,'labelled','fixture-operation',4,17,'AB000000001GB',1000,?,'fixture-connection')`, orderId, now),
    sql(`INSERT INTO wholesale_royal_mail_custody(shipment_id,booking_operation,provider_id,number,event_at,event_code,event_kind,observed_at,booking_connection)
      VALUES(?,'fixture-operation',17,'AB000000001GB',?,'PUBLIC_GOT_IT','public_tracking_page',?,'fixture-connection')`, orderId, now, now),
    sql(`INSERT INTO wholesale_email_outbox(event_key,order_id,payload,state,attempts,created_at,next_attempt_at,first_attempt_at,
      attempted_at,lease_until,claim_token,uncertain) VALUES(?,?,'{}','sending',1,?,?,?,?,?,'expired-claim',1)`,
      "dispatch:" + orderId, orderId, now - 86_400_000, now - 2000, now - 86_400_000, now - 86_400_000, now - 2000),
  ]);

  const files = await runtime.getKVNamespace("FILES");
  await files.put(fileId, pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength),
    { metadata: { contentType: "application/pdf", size: pdf.byteLength, by: "fixture", at: now } });
  const r2 = await runtime.getR2Bucket("RETAIL_PUBLICATION");
  const identity = await expectJSON(request(runtime, "/retail/key"));
  assert.ok(identity.key.x && identity.key.y);
  const edition = JSON.stringify({ schema: 1, state: "active", id: "earlier-edition", publishedAt: now,
    data: [{ id: "withdrawn-product", name: "Rehearsal", available: false, prices: { "250g": 1200 }, grinds: ["Whole bean"] }] });
  await r2.put(cataloguePrefix + "current.json", edition);
  await r2.put(cataloguePrefix + "editions/earlier-edition.json", edition);
  const catalogue = await expectJSON(request(runtime, "/retail/catalogue"));
  assert.equal(catalogue?.products[0]?.id, "withdrawn-product", "A valid edition must be readable before withdrawal");
  assert.equal(catalogue.display.revision, "earlier-edition");
  assert.deepEqual(await expectJSON(request(runtime, "/retail/withdraw", "DELETE")), { state: "withdrawn" });

  const initial = await expectJSON(request(runtime, "/editor/"));
  const createPhoto = async name => (await expectJSON(request(runtime, "/editor/media", "POST",
    { name, type: "image/png", data: photo }), 201)).media.id;
  const published = await createPhoto("published.png");
  const draftOnly = await createPhoto("draft.png");
  const document = initial.draft;
  document.pages.home = { widgets: [{ id: "w-photo", type: "image", image: "media:" + published, alt: "Fixture" }] };
  const draft = await expectJSON(request(runtime, "/editor/", "PUT", { revision: initial.revision, document }));
  const approved = await expectJSON(request(runtime, "/editor/publish", "POST", { revision: draft.revision }));
  document.pages.home.widgets[0].image = "media:" + draftOnly;
  await expectJSON(request(runtime, "/editor/", "PUT", { revision: approved.revision, document }));
  const publishedPhoto = await request(runtime, "/media/" + published);
  assert.equal(publishedPhoto.status, 200);
  return { identity, published, draftOnly, imageDigest: digest(Buffer.from(await publishedPhoto.arrayBuffer())) };
}

// A correct byte copy can still contain usable credentials, stale derived views
// and an interrupted claim. Only the disposable local copy is changed here.
async function verifyWorkspace(runtime, db, now) {
  const migrations = (await db.prepare("SELECT id,name FROM schema_migrations ORDER BY id").all()).results;
  assert.deepEqual(migrations, MIGRATION_LIST(), "Restored migration ledger does not match this build");
  const versions = async () => (await db.prepare("SELECT scope,revision,seq FROM workspace_revisions ORDER BY scope").all()).results;
  const original = await versions();
  assert.deepEqual(original.map(r => r.scope), ["orders", "overview", "overviewTrade"]);
  const expectedEmpty = ["admin_overview_views", "staff_transfers", "staff_passkey_challenges", "staff_passkeys",
    "wholesale_sessions", "wholesale_resets"];
  const counts = async () => (await db.batch(expectedEmpty.map(table =>
    db.prepare(`SELECT count(*) AS n FROM ${table}`)))).map(row => row.results[0].n);
  assert.deepEqual(await counts(), expectedEmpty.map(() => 1), "Missing access or view evidence");
  assert.deepEqual(await expectJSON(request(runtime, "/access")), { active: true, trusted: true });
  assert.deepEqual(await db.prepare("SELECT slot,started_slot,owner FROM scheduled_work WHERE id='dispatch-emails'").first(),
    { slot: now, started_slot: now, owner: "stopped-worker" });
  // The incident ledger says another session version was issued after this
  // snapshot. A single increment from version 2 would revive version 3.
  const lastIssuedStaffVersion = 3;
  await db.batch([
    ...expectedEmpty.map(table => db.prepare("DELETE FROM " + table)),
    db.prepare("UPDATE users SET session_ver=max(session_ver,?)+1,quick_hash=NULL,quick_salt=NULL").bind(lastIssuedStaffVersion),
    db.prepare("UPDATE wholesale_accounts SET session_ver=session_ver+1"),
    db.prepare("UPDATE workspace_revisions SET revision=lower(hex(randomblob(16))),seq=seq+1"),
    // This synthetic source was stopped before capture. A started slot stays
    // consumed even when its lease is cleared after the old owner is fenced.
    db.prepare("UPDATE scheduled_work SET owner=NULL,lease_until=0 WHERE owner='stopped-worker'"),
  ]);
  assert.deepEqual(await counts(), expectedEmpty.map(() => 0), "Stale access or views survived quarantine");
  for (const path of ["/access", "/later-access"]) {
    assert.deepEqual(await expectJSON(request(runtime, path)), { active: false, trusted: false });
  }
  assert.equal(await db.prepare("SELECT session_ver FROM users WHERE id='staff-fixture'").first("session_ver"), lastIssuedStaffVersion + 1);
  assert.deepEqual(await db.prepare("SELECT slot,started_slot,owner,lease_until FROM scheduled_work WHERE id='dispatch-emails'").first(),
    { slot: now, started_slot: now, owner: null, lease_until: 0 });
  assert.deepEqual(await expectJSON(request(runtime, "/scheduled/replay", "POST")), { accepted: 1, attempts: 0, retries: 0 });
  const clean = await versions();
  for (const [i, row] of original.entries()) {
    assert.equal(clean[i].scope, row.scope);
    assert.match(clean[i].revision, /^[a-f0-9]{32}$/);
    assert.notEqual(clean[i].revision, row.revision);
    assert.ok(clean[i].seq > row.seq);
  }

  const receipt = await db.prepare(`SELECT c.order_id,c.version,c.digest FROM order_commands c
    JOIN wholesale_preview p ON p.id=c.order_id AND p.kind='order' AND p.version=c.version
    WHERE c.actor_id='staff-fixture' AND c.operation='dispatch-fixture'`).first();
  assert.deepEqual(receipt, { order_id: orderId, version: 4, digest: digest("fixture") });
  const facts = async () => (await db.prepare("SELECT order_id,customer,created_at,status,total_pence FROM crm_order_facts").all()).results;
  const expected = { order_id: orderId, customer: "fixture-customer", created_at: now, status: "Dispatched", total_pence: 2600 };
  assert.deepEqual(await facts(), [expected], "Restored CRM totals must include the delivery charge exactly once");
  const edit = db.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.pence',2400) WHERE kind='order' AND id=?").bind(orderId);
  // The unique operation constraint must reject a replay AND roll back the
  // preceding source edit, its derived amount and its workspace invalidations.
  await assert.rejects(db.batch([edit, db.prepare(`INSERT INTO order_commands
    (attempt,actor_id,operation,digest,order_id,version,committed_at)
    SELECT 'repeat',actor_id,operation,digest,order_id,version,committed_at FROM order_commands WHERE attempt='fixture'`)]),
    /UNIQUE constraint failed: order_commands.actor_id, order_commands.operation/);
  assert.deepEqual(await versions(), clean);
  assert.deepEqual(await facts(), [expected]);
  assert.equal(await db.prepare("SELECT json_extract(data,'$.pence') AS amount FROM wholesale_preview WHERE id=?")
    .bind(orderId).first("amount"), 2000);
  await edit.run();
  assert.deepEqual(await facts(), [{ ...expected, total_pence: 3000 }]);
  const edited = await versions();
  for (const scope of ["orders", "overviewTrade"]) {
    const before = clean.find(r => r.scope === scope);
    const after = edited.find(r => r.scope === scope);
    assert.ok(after.seq > before.seq && after.revision !== before.revision, "Restored workspace invalidation failed");
  }
  await db.prepare("UPDATE wholesale_preview SET data=json_set(data,'$.pence',2000) WHERE kind='order' AND id=?").bind(orderId).run();
  assert.deepEqual(await facts(), [expected]);
}

async function verify(runtime, media, now) {
  const db = await runtime.getD1Database("DB");
  assert.equal(await schemaCurrent({ DB: db }), true);
  assert.deepEqual(await expectJSON(request(runtime, "/retail/key")), media.identity, "Retail signing identity changed");
  assert.deepEqual(await db.prepare(`SELECT u.session_ver, a.enabled, a.version FROM users u
    JOIN staff_order_access a ON a.user_id=u.id WHERE u.id='staff-fixture'`).first(), { session_ver: 2, enabled: 0, version: 2 });
  await verifyWorkspace(runtime, db, now);
  assert.equal(await db.prepare("SELECT active FROM email_suppressions WHERE email='suppression@example.invalid'").first("active"), 1);
  assert.deepEqual(await db.prepare(`SELECT c.granted, o.opted_at FROM crm_delivery_consent c JOIN crm_delivery_optouts o
    ON o.channel=c.channel AND o.destination_hash=c.destination_hash WHERE c.external_id='fixture-customer'`).first(),
    { granted: 0, opted_at: now });
  assert.deepEqual(await expectJSON(request(runtime, "/custody")), { count: 1 });
  const updateConnection = db.prepare("UPDATE wholesale_royal_mail_shipments SET booking_connection=? WHERE order_id=?");
  await updateConnection.bind("different-connection", orderId).run();
  assert.deepEqual(await expectJSON(request(runtime, "/custody")), { count: 0 });
  await updateConnection.bind("fixture-connection", orderId).run();

  const files = await runtime.getKVNamespace("FILES");
  async function verifyFile() {
    const metadata = (await files.getWithMetadata(fileId)).metadata;
    const response = await request(runtime, "/file/" + fileId);
    assert.equal(response.status, 200, "The recovered attachment must exist");
    assert.equal(digest(Buffer.from(await response.arrayBuffer())), digest(pdf), "The recovered attachment digest must match");
    assert.deepEqual(metadata, { contentType: "application/pdf", size: pdf.byteLength, by: "fixture", at: now });
  }
  await verifyFile();
  const original = await files.getWithMetadata(fileId, { type: "arrayBuffer" });
  await files.delete(fileId);
  await assert.rejects(verifyFile, /attachment must exist/);
  await files.put(fileId, "different fixture bytes");
  await assert.rejects(verifyFile, /attachment digest must match/);
  await files.put(fileId, original.value, { metadata: original.metadata });
  await verifyFile();

  const image = await request(runtime, "/media/" + media.published);
  assert.equal(image.status, 200);
  assert.equal(digest(Buffer.from(await image.arrayBuffer())), media.imageDigest);
  assert.equal((await request(runtime, "/media/" + media.draftOnly)).status, 404);
  assert.equal((await request(runtime, "/editor/media/" + media.published, "DELETE")).status, 409);

  const r2 = await runtime.getR2Bucket("RETAIL_PUBLICATION");
  assert.equal((await (await r2.get(cataloguePrefix + "current.json")).json()).state, "withdrawn");
  assert.equal((await (await r2.get(cataloguePrefix + "editions/earlier-edition.json")).json()).state, "active");
  assert.equal(await expectJSON(request(runtime, "/retail/catalogue")), null);

  assert.equal((await expectJSON(request(runtime, "/notifications/ready"))).ready, true);
  for (const path of ["/notifications/recover", "/notifications/rollback"]) {
    assert.equal((await request(runtime, path, "POST")).status, 204);
    assert.deepEqual(await db.prepare("SELECT state,attempts,uncertain FROM wholesale_email_outbox WHERE event_key=?")
      .bind("dispatch:" + orderId).first(), { state: "unknown", attempts: 1, uncertain: 1 });
  }
  assert.deepEqual(await expectJSON(delivery(runtime, "accepted")), { accepted: true, providerId });
  assert.deepEqual(await expectJSON(delivery(runtime, "uncertain"), 409), { accepted: false });
}

const directory = await mkdtemp(join(tmpdir(), "strangers-recovery-"));
const source = join(directory, "source");
const snapshot = join(directory, "snapshot");
const restored = join(directory, "restored");
const now = Date.now() - 2000;
let runtime;
let outbound = 0;
let restoreOutbound = 0;
let restoredCatalogueRead = 0;
let phase = "seed";
try {
  const started = performance.now();
  runtime = localRuntime(source, async req => {
    if (req.url === catalogueURL && req.method === "GET") return new FixtureResponse(null, { status: 503 });
    assert.equal(req.url, providerURL, "All unexpected outbound calls are blocked");
    assert.equal(req.method, "POST");
    outbound++;
    if (outbound === 1) return FixtureResponse.json({ sid: providerId }, { status: 201 });
    if (outbound === 2) return new FixtureResponse(null, { status: 503 });
    throw new Error("Unexpected synthetic submission");
  });
  const media = await seed(runtime, now);
  assert.deepEqual(await expectJSON(delivery(runtime, "accepted")), { accepted: true, providerId });
  assert.deepEqual(await expectJSON(delivery(runtime, "uncertain"), 409), { accepted: false });
  assert.equal(outbound, 2);
  await runtime.dispose();
  runtime = undefined;
  phase = "capture";
  const sourceManifest = await filesManifest(source);
  await cp(source, snapshot, { recursive: true, force: false, errorOnExist: true });
  assert.deepEqual(await filesManifest(snapshot), sourceManifest);
  await rm(source, { recursive: true });
  phase = "restore";
  const restoring = performance.now();
  await cp(snapshot, restored, { recursive: true, force: false, errorOnExist: true });
  assert.deepEqual(await filesManifest(restored), sourceManifest);
  const databases = Object.keys(sourceManifest).filter(file => file.endsWith(".sqlite"));
  assert.ok(databases.length > 0, "The snapshot must contain SQLite databases");
  for (const file of databases) {
    const sqlite = new DatabaseSync(join(restored, file), { readOnly: true });
    try {
      assert.equal(sqlite.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { sqlite.close(); }
  }

  runtime = localRuntime(restored, req => {
    if (req.url === catalogueURL && req.method === "GET") {
      restoredCatalogueRead++;
      return new FixtureResponse(null, { status: 503 });
    }
    restoreOutbound++;
    throw new Error("Outbound submissions are blocked during restore");
  }, true);
  phase = "verify";
  await verify(runtime, media, now);
  assert.equal(restoredCatalogueRead, 1, "The restored withdrawal was checked during a simulated catalogue outage");
  assert.equal(restoreOutbound, 0, "The recovered state must not attempt any outbound submission");
  console.log(JSON.stringify({
    decision: "local-recovery-verified", productionReadiness: "requires-separate-evidence",
    snapshotFiles: Object.keys(sourceManifest).length, sqliteDatabases: databases.length,
    restoreAndVerifyMilliseconds: Math.round(performance.now() - restoring),
    elapsedMilliseconds: Math.round(performance.now() - started),
    restoredStores: ["main-d1", "files-kv", "publication-r2", "editor-durable-object", "crm-receipt-durable-object"],
    schemaVersion: MIGRATION_LIST().at(-1).id, staffAccessInvalidated: true, scheduledReplays: 0,
    orderReplayBlocked: true, crmFactsReconciled: true, retailIdentityPreserved: true,
    restoredProviderSubmissions: restoreOutbound,
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ decision: "recovery-blocked", phase, reason: error.message }));
  process.exitCode = 1;
} finally {
  await runtime?.dispose();
  await rm(directory, { recursive: true, force: true });
}
