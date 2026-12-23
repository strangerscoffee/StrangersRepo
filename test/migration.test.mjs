// Upgrading a database from name + PIN accounts to username + password. Run with `npm test`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { pbkdf2Sync } from "node:crypto";
import { Miniflare } from "miniflare";
import { loadSchemaModule } from "../scripts/migrate-d1.mjs";
import { startServer } from "./harness.mjs";

// The users table as it was when people signed in with name + PIN.
const salt = "0123456789abcdef0123456789abcdef";
const pinHash = "p3000:" + pbkdf2Sync("1234", salt, 3000, 32, "sha256").toString("hex");
const previousCheck = Date.now() - 3600_000;
const OLD = `
CREATE TABLE docs (path TEXT PRIMARY KEY, collection TEXT NOT NULL, doc_id TEXT NOT NULL, data TEXT,
  updated_at INTEGER NOT NULL, source TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, claude_data TEXT,
  seq INTEGER NOT NULL DEFAULT 0, updated_by TEXT);
CREATE TABLE meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL);
INSERT INTO meta VALUES ('seq',8);
CREATE TABLE wholesale_royal_mail_public_tracking (
  shipment_id TEXT PRIMARY KEY, booking_operation TEXT NOT NULL, booking_connection TEXT NOT NULL, provider_id INTEGER NOT NULL,
  number TEXT NOT NULL, lease TEXT, next_at INTEGER NOT NULL, checked_at INTEGER, last_result TEXT, status TEXT, observed_at INTEGER,
  failure_source TEXT
);
INSERT INTO wholesale_royal_mail_public_tracking VALUES
  ('old-active','old-operation','old-account',1,'AB123456789GB','prior-lease',4102444800000,1000,'observed','in-transit',1000,NULL),
  ('old-idle','other-operation','old-account',2,'AB123456788GB',NULL,4102444800000,${previousCheck},'observed','awaiting',${previousCheck},NULL),
  ('old-limited','limited-operation','old-account',3,'AB123456787GB',NULL,4102444800000,${previousCheck},'rate-limited',NULL,NULL,'carrier');
CREATE TABLE wholesale_royal_mail_tracking_checks_history (
  booking_connection TEXT NOT NULL, shipment_id TEXT NOT NULL, booking_operation TEXT NOT NULL,
  provider_id INTEGER NOT NULL, number TEXT NOT NULL, checked_at INTEGER NOT NULL, last_result TEXT NOT NULL,
  status TEXT, failure_reason TEXT, returned_at INTEGER, customer_id TEXT, customer_name TEXT,
  PRIMARY KEY (booking_connection,shipment_id,booking_operation,provider_id,number,checked_at)
) WITHOUT ROWID;
INSERT INTO wholesale_royal_mail_tracking_checks_history
  (booking_connection,shipment_id,booking_operation,provider_id,number,checked_at,last_result) VALUES
  ('old-account','old-limited','limited-operation',3,'AB123456787GB',${previousCheck},'rate-limited'),
  ('old-account','old-limited','limited-operation',3,'AB123456787GB',${previousCheck}-1000,'rate-limited'),
  ('other-account','old-limited','limited-operation',3,'AB123456787GB',${previousCheck},'rate-limited');
INSERT INTO docs (path,collection,doc_id,data,updated_at,source,seq) VALUES
  ('staff/legacy-claimed','staff','legacy-claimed','{"name":"Sam Patel","ownerUserId":"aaaaaaaaaaaaaaaaaaaaaaaa","notes":"retained historical training"}',1,'web',7),
  ('contacts/legacy-shared','contacts','legacy-shared','{"name":"Legacy personal contact","visibility":"shared-business","phone":"07000 000000"}',1,'web',8);
CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, role TEXT NOT NULL,
  pin_hash TEXT NOT NULL, pin_salt TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, session_ver INTEGER NOT NULL DEFAULT 1,
  failed INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, created_by TEXT,
  updated_at INTEGER NOT NULL, last_login_at INTEGER);
INSERT INTO users (id, name, name_key, role, pin_hash, pin_salt, created_at, updated_at)
  VALUES ('aaaaaaaaaaaaaaaaaaaaaaaa', 'Sam Patel', 'sam patel', 'admin', '${pinHash}', '${salt}', 1, 1);
INSERT INTO users (id, name, name_key, role, pin_hash, pin_salt, created_at, updated_at, active) VALUES
  ('bbbbbbbbbbbbbbbbbbbbbbbb','Historical Staff','historical staff','staff','${pinHash}','${salt}',1,1,1),
  ('cccccccccccccccccccccccc','Historical Manager','historical manager','manager','${pinHash}','${salt}',1,1,0);
CREATE TABLE rota_shifts (id TEXT PRIMARY KEY, site TEXT NOT NULL, day TEXT NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL,
  break_mins INTEGER NOT NULL DEFAULT 0, job TEXT NOT NULL DEFAULT '', user_id TEXT, note TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL);
CREATE TABLE rota_sites (site TEXT PRIMARY KEY, opens_at TEXT, closes_at TEXT, min_people INTEGER NOT NULL DEFAULT 1);
CREATE TABLE rota_people (user_id TEXT PRIMARY KEY, contract_hours REAL, sites TEXT NOT NULL DEFAULT '[]', pattern TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL);
INSERT INTO rota_shifts VALUES ('s1', 'cafe', '2030-01-07', '07:00', '15:00', 30, 'opens', 'aaaaaaaaaaaaaaaaaaaaaaaa', '', 1, 'aaaaaaaaaaaaaaaaaaaaaaaa');
INSERT INTO rota_sites VALUES ('cafe', '07:00', '17:00', 2);
INSERT INTO rota_people VALUES ('aaaaaaaaaaaaaaaaaaaaaaaa', 20, '[]', '{}', 1);`;

let srv;
before(async () => { srv = await startServer({ preSql: OLD }); });
after(async () => { await srv?.stop(); });

// Read fixture rows directly. Keep query-plan assertions on the Worker’s SQLite engine.
const readRows = sql => srv.readSql(sql).map(row => ({ ...row }));
const post = (url, body) => fetch(srv.base + url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("PIN accounts get a username from their name and choose a password at next sign-in", async () => {
  const first = await post("/api/auth/login", { username: "sam.patel", password: "1234" });
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { mustChange: true, name: "Sam Patel" });
  assert.equal(first.headers.get("set-cookie"), null, "not signed in until a password is chosen");
  assert.ok(readRows("SELECT session_ver,pin_hash FROM users").every(row => row.session_ver === 2 && row.pin_hash === pinHash), "privacy cutover invalidates every old session/device, including admin and inactive accounts, without changing credentials");

  const change = await post("/api/auth/change", { username: "sam.patel", password: "1234", newPassword: "a-real-password" });
  assert.equal(change.status, 200);
  const cookie = change.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)).split(";")[0];
  const me = await (await fetch(srv.base + "/api/auth/me", { headers: { cookie } })).json();
  assert.equal(me.user.name, "Sam Patel");
  assert.equal(me.user.role, "admin");

  assert.equal((await post("/api/auth/login", { username: "sam.patel", password: "1234" })).status, 401, "the old PIN stops working");
  const again = await post("/api/auth/login", { username: "sam.patel", password: "a-real-password" });
  assert.ok(again.headers.get("set-cookie"));
});

test("rota tables from before day-by-day hours, amended shifts and contract ranges are upgraded in place", async () => {
  const login = await post("/api/auth/login", { username: "sam.patel", password: "a-real-password" });
  const cookie = login.headers.getSetCookie().find((c) => /^sfbb_session=[\w-]/.test(c)).split(";")[0];
  const w = await (await fetch(srv.base + "/api/rota/week?start=2030-01-07", { headers: { cookie } })).json();
  const me = w.people.find((p) => p.name === "Sam Patel");
  assert.deepEqual([me.contractMin, me.contractMax, me.contractHours], [20, 20, 20], "the old contract becomes both ends");
  assert.deepEqual([w.shifts[0].hours, w.shifts[0].adjusted, w.shifts[0].actualStart], [7.5, false, null]);
  const cafe = w.sites.find((s) => s.id === "cafe");
  assert.deepEqual([cafe.opensAt, cafe.minPeople, cafe.dayHours], ["07:00", 2, {}]);
  assert.deepEqual(readRows("SELECT * FROM rota_shift_creations"), [], "existing shifts have no draft creation receipt");
});

test("migrations run once each, in order, and are recorded; the list indexes are used", async () => {
  await post("/api/auth/login", { username: "nobody", password: "x" }); // any API call sets the schema up
  const done = readRows("SELECT id, name FROM schema_migrations ORDER BY id");
  const recent = [
    { id: 94, name: "Bike courier collection hours" },
    { id: 95, name: "Staff rota routines and prepared week approvals" },
    { id: 96, name: "Index staff rota routines by shift template" },
    { id: 97, name: "Bike courier cancellations" },
    { id: 98, name: "Guard reviewed staff rota week changes" },
    { id: 99, name: "Staff rota occurrence overrides and routine history" },
    { id: 100, name: "Staff rota payroll sign-offs" },
    { id: 101, name: "QuickBooks receipt register and catch-up" },
    { id: 102, name: "QuickBooks payment reservations and reviewed applications" },
    { id: 103, name: "QuickBooks internal shop payment identity" },
    { id: 104, name: "QuickBooks reservation allocation evidence" },
    { id: 105, name: "Prioritize recent QuickBooks receipts and reuse verified snapshot reads" },
    { id: 106, name: "Release reviewed payment holds on ineligible orders" },
    { id: 107, name: "Receipt evidence holds and reviewed invoice splits" },
    { id: 108, name: "Project QuickBooks payment register reads" },
    { id: 109, name: "QuickBooks financial health checks" },
    { id: 110, name: "Index invoice numbers and totals for Admin search" },
    { id: 111, name: "Scheduled job evidence and live overview indexes" },
    { id: 112, name: "Insights stock counts and forecast decisions" },
    { id: 113, name: "Rota staffing plan and training revisions" },
    { id: 114, name: "Anonymous retail checkout diagnostics" },
    { id: 115, name: "Wholesale catalogue photo lookup" },
    { id: 116, name: "Indexed CRM consumer reorder reviews" },
    { id: 117, name: "Index dispatched wholesale orders for customer trends" },
    { id: 118, name: "Transactional workspace revisions and overview snapshots" },
    { id: 119, name: "One-use host transfers and access expiry indexes" },
    { id: 120, name: "Isolated scheduled work leases" },
    { id: 121, name: "Versioned order operation receipts" },
    { id: 122, name: "Compact CRM order facts and open tasks" },
    { id: 123, name: "Roasting lots, batch releases and stock checks" },
    { id: 124, name: "Assigned invoice payment follow-ups" },
    { id: 125, name: "Search current QuickBooks receipt names and references" },
    { id: 126, name: "Extra hours claims" },
    { id: 127, name: "Email orders" },
    { id: 128, name: "Shop sales from Zettle" },
    { id: 129, name: "Shop sales categories" },
    { id: 130, name: "Shop sales today" },
    { id: 131, name: "Shop sales discounts" },
    { id: 132, name: "Shop sales card payments and Zettle fees" },
  ];
  assert.deepEqual(done.map(({ id }) => id), [...Array.from({ length: 93 }, (_, index) => index + 1), ...recent.map(({ id }) => id)]);
  assert.deepEqual(done.slice(-recent.length), recent);
  const { MIGRATION_LIST } = await loadSchemaModule();
  assert.deepEqual(MIGRATION_LIST(), done, "the declared migration order and names match the recorded sequence");
  assert.deepEqual(readRows("SELECT id FROM rota_routines"), [], "upgrades do not infer any recurring assignments");
  assert.deepEqual(readRows("SELECT v FROM meta WHERE k='rotaPlanning'"), [{ v: 0 }]);
  assert.deepEqual(readRows("SELECT v FROM meta WHERE k='rotaPayroll'"), [{ v: 0 }]);
  assert.deepEqual(readRows("SELECT id FROM rota_payroll_signoffs"), [], "historical work remains unsigned after upgrade");
  assert.equal(readRows("SELECT COUNT(*) AS n FROM crm_features")[0].n, 0, "upgraded databases start with every CRM switch off");
  assert.equal(readRows("SELECT COUNT(*) AS n FROM crm_delivery_outbox")[0].n, 0);
  assert.deepEqual(readRows("SELECT id, lease, lease_until, pause_until, unreadable_count FROM wholesale_royal_mail_public_monitor"),
    [{id: 1, lease: null, lease_until: 0, pause_until: 0, unreadable_count: 0}]);
  const [active, idle] = readRows("SELECT shipment_id,next_at,lease_until,status_since_at,status,observed_at FROM wholesale_royal_mail_public_tracking ORDER BY shipment_id");
  assert.ok(active.next_at > 1000 && active.next_at <= Date.now() + 2 * 60_000 && active.next_at === active.lease_until);
  assert.equal(idle.next_at, 4102444800000, "existing parcel cooldowns survive upgrade");
  assert.equal(idle.lease_until, 0);
  assert.deepEqual([active.status, active.observed_at, active.status_since_at], ["in-transit", 1000, null]);
  assert.deepEqual(readRows("SELECT type,dflt_value FROM pragma_table_info('wholesale_royal_mail_public_tracking') WHERE name='expecting_at'"),
    [{ type: "INTEGER", dflt_value: null }], "legacy statuses do not imply that pre-advice was observed");
  assert.deepEqual(readRows("SELECT type,dflt_value FROM pragma_table_info('wholesale_royal_mail_public_tracking') WHERE name='unavailable_reason'"),
    [{ type: "TEXT", dflt_value: null }]);
  assert.deepEqual(readRows("SELECT failure_parcels, pause_reason, lookup_count, matched_count, metered_count, browser_ms_total FROM wholesale_royal_mail_public_monitor"),
    [{ failure_parcels: "[]", pause_reason: null, lookup_count: 0, matched_count: 0, metered_count: 0, browser_ms_total: 0 }]);
  assert.deepEqual(readRows("SELECT dflt_value FROM pragma_table_info('wholesale_royal_mail_public_tracking') WHERE name='status_since_at'"),
    [{ dflt_value: null }], "upgrading an existing observation never fabricates a carrier event time");
  assert.deepEqual(readRows("SELECT count(*) AS n FROM wholesale_royal_mail_collection_samples"), [{ n: 0 }]);
  assert.deepEqual(readRows("SELECT shipment_id,provider_id,booking_connection,number FROM wholesale_royal_mail_reference_bookings ORDER BY shipment_id"), [
    {shipment_id:"old-active",provider_id:1,booking_connection:"old-account",number:"AB123456789GB"},
    {shipment_id:"old-idle",provider_id:2,booking_connection:"old-account",number:"AB123456788GB"},
    {shipment_id:"old-limited",provider_id:3,booking_connection:"old-account",number:"AB123456787GB"},
  ], "old public checks reserve their carrier assignments even without a custody receipt or remaining label");
  assert.deepEqual(readRows("SELECT shipment_id,checked_at,last_result,status,customer_name FROM wholesale_royal_mail_tracking_checks_history WHERE shipment_id='old-idle'"),
    [{ shipment_id: "old-idle", checked_at: previousCheck, last_result: "observed", status: "awaiting", customer_name: null }],
    "the upgrade retains the actual recent check and does not infer an earlier customer name");
  assert.deepEqual(readRows(`SELECT booking_connection,checked_at,failure_source FROM wholesale_royal_mail_tracking_checks_history
    WHERE shipment_id='old-limited' ORDER BY booking_connection,checked_at`), [
    {booking_connection:"old-account",checked_at:previousCheck-1000,failure_source:null},
    {booking_connection:"old-account",checked_at:previousCheck,failure_source:"carrier"},
    {booking_connection:"other-account",checked_at:previousCheck,failure_source:null},
  ], "the upgrade recovers a source only for the matching saved attempt");
  const photoLookup = srv.sql("EXPLAIN QUERY PLAN SELECT catalogue_id FROM wholesale_catalogue_photo_refs WHERE ref='source:fixture'");
  assert.match(photoLookup[0].detail, /USING COVERING INDEX .*wholesale_catalogue_photo_refs/);
  const reorderLookup = srv.sql(`EXPLAIN QUERY PLAN SELECT external_id FROM crm_profiles
    WHERE source='consumer' AND generation=1 AND reorder_review IS NOT NULL
      AND json_extract(reorder_review,'$.dueAt') BETWEEN 1 AND 2`);
  assert.match(reorderLookup[0].detail, /USING INDEX crm_profiles_reorder_due.*<expr>>\?/);
  const custodyLookup = srv.sql("EXPLAIN QUERY PLAN SELECT shipment_id FROM wholesale_royal_mail_custody WHERE number='test'");
  assert.match(custodyLookup[0].detail, /USING INDEX wholesale_royal_mail_custody_number/);
  assert.deepEqual(readRows("SELECT enabled, version, booking_config, tracking_config FROM wholesale_royal_mail_settings"),
    [{ enabled: 0, version: 0, booking_config: null, tracking_config: null }]);
  assert.deepEqual(readRows("SELECT connection_scope, checked_at, rejected FROM wholesale_royal_mail_tracking_access"), [],
    "tracking access has no result until the carrier responds");
  assert.deepEqual(readRows("SELECT version, scope, automated, manual, length(scope_key) AS keyLength FROM wholesale_royal_mail_setup_checks"),
    [{ version: 0, scope: null, automated: null, manual: "{}", keyLength: 64 }], "setup checks start unconfirmed");
  assert.deepEqual(readRows("SELECT type,dflt_value FROM pragma_table_info('wholesale_royal_mail_shipments') WHERE name='request_problem'"),
    [{ type: "TEXT", dflt_value: null }], "older attempts retain an unknown original response");
  const shipmentCols = readRows("SELECT name FROM pragma_table_info('wholesale_royal_mail_shipments')").map(row => row.name);
  assert.ok(shipmentCols.includes("retired_operation"));
  assert.deepEqual(readRows("SELECT type,dflt_value FROM pragma_table_info('wholesale_royal_mail_shipments') WHERE name='candidate_provider_id'"),
    [{ type: "INTEGER", dflt_value: null }]);
  for (const column of ["requested_at", "checked_at", "refresh_after", "shipping_fingerprint", "destination_address", "destination_postcode", "recovery_attempts", "recovery_due_at", "booking_connection", "booking_account_scope", "label_downloaded_at", "service_code", "label_order_created_at"]) {
    assert.ok(shipmentCols.includes(column), column);
  }
  const evidencePlan = srv.sql(`EXPLAIN QUERY PLAN SELECT order_id FROM wholesale_royal_mail_shipments
    WHERE booking_connection = 'test' AND provider_id > 0 AND review_required = 0 AND state IN ('labelled','dispatched')
    ORDER BY tracking_number IS NULL, updated_at DESC, order_id LIMIT 12`);
  assert.match(evidencePlan.map(row => row.detail).join(" "), /USING INDEX wholesale_royal_mail_setup_evidence/);
  assert.equal(readRows("SELECT dflt_value FROM pragma_table_info('quickbooks_exports') WHERE name='manual_retry'")[0].dflt_value, "0");
  assert.equal(readRows("SELECT dflt_value FROM pragma_table_info('quickbooks_exports') WHERE name='paid_review_version'")[0].dflt_value, "0");
  assert.equal(readRows("SELECT dflt_value FROM pragma_table_info('quickbooks_observations') WHERE name='payment_voided'")[0].dflt_value, "0");
  assert.equal(readRows("SELECT dflt_value FROM pragma_table_info('quickbooks_observations') WHERE name='invoice_issue'")[0].dflt_value, "''");
  assert.deepEqual(readRows("SELECT id FROM wholesale_auto_invoicing"), [], "automatic invoicing starts switched off");
  const legacy = readRows("SELECT path,data,employee_privacy_version FROM docs ORDER BY path");
  assert.equal(legacy.length, 2);
  assert.ok(legacy.every(row => row.employee_privacy_version === null), "migration never trusts historical owner/shared JSON claims");
  assert.equal(JSON.parse(legacy.find(row => row.path === "staff/legacy-claimed").data).notes, "retained historical training", "the privacy cutover retains the original private content");
  assert.equal(readRows("SELECT v FROM meta WHERE k='seq'")[0].v, 9, "privacy cutover moves the change counter once so older live pages fetch filtered snapshots");
  assert.deepEqual(readRows("SELECT session_ver FROM users ORDER BY id").map(row => row.session_ver), [3, 2, 2], "cutover runs once; only the admin's subsequent password change increments their version again");
  assert.deepEqual(readRows("SELECT kind, id FROM wholesale_preview"), [], "the new preview table starts empty");
  assert.deepEqual(readRows("SELECT seq FROM wholesale_invoices"), [], "invoice migration does not issue documents");
  assert.deepEqual(readRows("SELECT id FROM wholesale_invoice_settings"), [], "seller and VAT details are not invented by migration");
  assert.deepEqual(readRows("SELECT hash FROM wholesale_resets"), [], "reset storage is created without issuing any reset links");
  assert.ok(done.every((r) => r.name), "each has a name");
  // The older rota columns were added by migrations 1-3 on this old database.
  const shiftCols = readRows("SELECT name FROM pragma_table_info('rota_shifts')").map((r) => r.name);
  assert.ok(shiftCols.includes("actual_start") && shiftCols.includes("adjusted_at"));
  const plan = srv.sql("EXPLAIN QUERY PLAN SELECT doc_id, data, seq FROM docs WHERE collection = 'days' AND deleted = 0 ORDER BY json_extract(data, '$.date') DESC, doc_id DESC LIMIT 400");
  assert.match(plan.map((r) => r.detail).join(" "), /USING INDEX docs_by_date/);
});


test("migration 89 remembers deleted segment IDs on an existing CRM database", async t => {
  const runtime = new Miniflare({ host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false }, workers: [{ config: {
    name: "crm-upgrade", compatibilityDate: "2026-10-01",
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: "export default { fetch() { return new Response(); } };" } } },
    env: { DB: { type: "d1", name: "crm-upgrade" } },
  } }] });
  t.after(() => runtime.dispose());
  const DB = await runtime.getD1Database("DB");
  const schema = await loadSchemaModule();
  // Apply the previous release's migrations without installing 89.
  await DB.batch([
    DB.prepare("CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)"),
    DB.prepare("INSERT INTO schema_migrations VALUES (89,'reserved for upgrade test',1)"),
  ]);
  await schema.applySchema({ DB });
  await DB.batch([
    DB.prepare("DELETE FROM schema_migrations WHERE id=89"),
    DB.prepare("INSERT INTO crm_segments VALUES ('legacy-segment','Legacy audience','all','customers',1,'fixture')"),
  ]);
  assert.equal(await schema.schemaCurrent({ DB }), false);
  assert.equal(await DB.prepare("SELECT name FROM sqlite_master WHERE name='crm_deleted_segment_ids'").first(), null);
  await schema.ensureSchema({ DB });
  assert.equal(await schema.schemaCurrent({ DB }), true);
  assert.equal(await DB.prepare("SELECT name FROM crm_segments WHERE id='legacy-segment'").first("name"), "Legacy audience");
  await DB.prepare("DELETE FROM crm_segments WHERE id='legacy-segment'").run();
  assert.deepEqual((await DB.prepare("SELECT * FROM crm_deleted_segment_ids").all()).results, [{ id: "legacy-segment" }]);
});

test("migration 116 finishes on both requests when two Workers add the CRM reorder column together", { timeout: 90000 }, async t => {
  const runtime = new Miniflare({ host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false }, workers: [{ config: {
    name: "crm-reorder", compatibilityDate: "2026-10-01",
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: "export default { fetch() { return new Response(); } };" } } },
    env: { DB: { type: "d1", name: "crm-reorder" } },
  } }] });
  t.after(() => runtime.dispose());
  const db = await runtime.getD1Database("DB");
  const schema = await loadSchemaModule();
  await db.batch([
    db.prepare("CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)"),
    db.prepare("INSERT INTO schema_migrations VALUES (116,'reserved for upgrade test',1)"),
  ]);
  await schema.applySchema({ DB: db });
  await db.prepare("DELETE FROM schema_migrations WHERE id=116").run();
  const column = () => db.prepare("SELECT type FROM pragma_table_info('crm_profiles') WHERE name='reorder_review'").first("type");
  assert.equal(await column(), null);

  // Each request owns its own binding. Hold their initial snapshots until both
  // see the old schema, then let real D1 statements race to add the column.
  const snapshots = Promise.withResolvers();
  let reads = 0, attempts = 0;
  const binding = () => ({
    batch: statements => db.batch(statements),
    prepare(sql) {
      const statement = db.prepare(sql);
      if (sql === "PRAGMA table_info(crm_profiles)") return { async all() {
        const snapshot = await statement.all();
        if (++reads === 2) snapshots.resolve();
        await snapshots.promise;
        return snapshot;
      } };
      if (sql.startsWith("ALTER TABLE crm_profiles ADD COLUMN reorder_review")) attempts++;
      return statement;
    },
  });
  const results = await Promise.allSettled([schema.ensureSchema({ DB: binding() }), schema.ensureSchema({ DB: binding() })]);
  assert.equal(attempts, 2);
  for (const result of results) if (result.status === "rejected") throw result.reason;
  assert.equal(await column(), "TEXT");
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name='crm_profiles_reorder_due'").first("n"), 1);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE id=116").first("n"), 1);
  assert.equal(await schema.schemaCurrent({ DB: db }), true);
});

test("routine migrations keep saved definitions, recognize moved occurrences, and retain skipped occurrences", async t => {
  const runtime = new Miniflare({ host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false }, workers: [{ config: {
    name: "routine-upgrade", compatibilityDate: "2026-10-01",
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: "export default { fetch() { return new Response(); } };" } } },
    env: { DB: { type: "d1", name: "routine-upgrade" } },
  } }] });
  t.after(() => runtime.dispose());
  const DB = await runtime.getD1Database("DB");
  const schema = await loadSchemaModule();
  // Start with the schema through migration 95 and a routine that has already been used.
  await DB.batch([
    DB.prepare("CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)"),
    DB.prepare("INSERT INTO schema_migrations VALUES (96,'reserved for upgrade test',1)"),
    DB.prepare("INSERT INTO schema_migrations VALUES (99,'reserved for upgrade test',1)"),
  ]);
  await schema.applySchema({ DB });
  await DB.batch([
    DB.prepare("DELETE FROM schema_migrations WHERE id IN (96,99)"),
    DB.prepare(`INSERT INTO rota_routines
      (id, source_shift_id, site, weekday, start, end, break_mins, job, user_id, starts_on, repeat_every, ends_on, enabled, version)
      VALUES ('routine', 'source', 'cafe', 0, '08:00', '16:00', 30, 'opens', 'staff', '2026-12-14', 2, NULL, 0, 2)`),
    DB.prepare(`INSERT INTO rota_shifts (id,site,day,start,end,break_mins,job,user_id,updated_at,updated_by)
      VALUES ('moved-shift','office','2026-12-21','08:00','16:00',30,'opens','staff',1,'staff'),
      ('ordinary-shift','cafe','2027-01-11','08:00','16:00',30,'opens','staff',2,'staff')`),
    DB.prepare(`INSERT INTO rota_routine_occurrences VALUES ('2026-12-14','routine','moved-shift'),
      ('2026-12-28','routine','removed-shift'), ('2027-01-11','routine','ordinary-shift')`),
  ]);
  const indexes = DB.prepare(`SELECT name, "unique" AS is_unique FROM pragma_index_list('rota_routines')
    WHERE name IN ('rota_routines_source_cadence', 'rota_routines_shift_template')`);
  assert.deepEqual((await indexes.all()).results, [{ name: "rota_routines_source_cadence", is_unique: 1 }]);
  const routines = DB.prepare("SELECT * FROM rota_routines");
  const occurrences = DB.prepare("SELECT week, routine_id, shift_id FROM rota_routine_occurrences ORDER BY week");
  const savedRoutines = (await routines.all()).results;
  const savedOccurrences = (await occurrences.all()).results;

  assert.equal(await schema.schemaCurrent({ DB }), false);
  await schema.ensureSchema({ DB });
  assert.equal(await schema.schemaCurrent({ DB }), true);
  assert.deepEqual((await indexes.all()).results, [{ name: "rota_routines_shift_template", is_unique: 0 }]);
  assert.deepEqual((await routines.all()).results, savedRoutines.map(row => ({
    ...row, series_id: null, day_offset: 0, note: "", open_shift: 0, superseded: 0,
  })));
  assert.deepEqual((await occurrences.all()).results, savedOccurrences);
  assert.deepEqual((await DB.prepare("SELECT override_kind FROM rota_routine_occurrences ORDER BY week").all()).results,
    [{ override_kind: "edited" }, { override_kind: "skipped" }, { override_kind: null }]);
});
