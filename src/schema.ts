// The release applies the schema before activating a Worker. Local and legacy environments can initialise it on demand.
import { CRM_SCHEMA, SEGMENT_RETRY_SCHEMA } from "./crmSchema";
import { BIKE_CONNECTION_SCHEMA } from "./bikeCourier/connectionSchema";
import { BIKE_CANCEL_SCHEMA, BIKE_OUTBOX_SCHEMA, BIKE_REPLY_SCHEMA } from "./wholesale/bikeCourierOutboxSchema";
import { ApiError, type Env } from "./http";
import { DISPATCH_QUEUE_KEY, DISPATCH_QUEUE_ORDERS, LEGACY_DISPATCH_QUEUE_ORDERS } from "./wholesale/dispatchQueueCandidates";
import { ensureTrackingBrowserUsage } from "./wholesale/trackingBrowserUsage";
import { ensureTrackingCheckHistory, ensureTrackingCheckHistorySources } from "./wholesale/trackingCheckHistory";
import { ensureTrackingReconciliationSchema } from "./wholesale/trackingReconciliationSchema";
import { ensureTrackingReferenceHistory } from "./wholesale/trackingReferenceHistory";
import { migrateHolidayReminders, migrateLeave } from "./rota/leave/schema";
import { migrateRoutineOccurrences, migrateRoutines, migrateRoutineTemplateIndex, migrateWeekReviews } from "./rota/routineSchema";
import { migratePayroll } from "./rota/payrollSchema";
import { migrateSickness } from "./rota/sickness";
import { migrateExtraHours } from "./rota/extraHours";
import { migrateStaffingPlanning } from "./rota/staffingPlanningSchema";
import { migrateInvites } from "./wholesaleImport";
import { migrateCataloguePhotoLookup } from "./wholesale/photoLookup";
import { migrateAnnouncement } from "./wholesaleAnnouncement";
import { migrateResets } from "./wholesaleReset";
import { migrateInsights } from "./insights";
import { migrateReporting } from "./reporting";
import { migrateQuickBooks } from "./quickbooks/schema";
import { migratePaymentAllocationEvidence, migratePaymentCancellationHolds, migratePaymentReservations } from "./quickbooks/paymentReservationSchema";
import { migrateInternalShopPayments } from "./quickbooks/internalShopPayments";
import { migrateQuickBooksRuntime } from "./quickbooks/runtimeSchema";
import { digest as sha256 } from "./quickbooks/crypto";

import {migrateQuickBooksAppSettings} from "./quickbooks/appSettings";

const SCHEMA = [
  // Every diary document, stored by path (see docs/data-model.md).
  `CREATE TABLE IF NOT EXISTS docs (
    path        TEXT PRIMARY KEY,           -- e.g. 'sites/cafe/days/2026-10-27'
    collection  TEXT NOT NULL,              -- e.g. 'sites/cafe/days'
    doc_id      TEXT NOT NULL,              -- e.g. '2026-10-27'
    data        TEXT,                       -- JSON; NULL when deleted
    updated_at  INTEGER NOT NULL,           -- ms since epoch
    source      TEXT NOT NULL,              -- 'web'; 'claude' on rows copied from the old Claude diary
    deleted     INTEGER NOT NULL DEFAULT 0, -- tombstone (deletes are kept as rows; the page's polling relies on it)
    claude_data TEXT,                       -- unused since the Claude sync was removed
    seq         INTEGER NOT NULL DEFAULT 0, -- change counter used by the page's live polling
    updated_by  TEXT                        -- 'web:<name>', for auditing
  )`,
  "CREATE INDEX IF NOT EXISTS docs_collection ON docs(collection, deleted)",
  "CREATE INDEX IF NOT EXISTS docs_web_changes ON docs(source, updated_at)",
  "CREATE INDEX IF NOT EXISTS docs_collection_seq ON docs(collection, seq)",
  // A range of days at one site (the rota's closed days), without reading every day ever recorded.
  "CREATE INDEX IF NOT EXISTS docs_collection_doc ON docs(collection, doc_id)",
  // Small key/value table: 'seq' (bumped on every write) and 'lastApplyAt'.
  "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL)",
  // Sessions signed out on their own (POST /api/auth/logout), until they'd have expired anyway.
  "CREATE TABLE IF NOT EXISTS revoked_sessions (sid TEXT PRIMARY KEY, exp INTEGER NOT NULL)",
  "INSERT OR IGNORE INTO meta (k, v) VALUES ('seq', 0), ('lastApplyAt', 0)",
  // Change counters for live pages on several devices (GET /api/changes): the rota's and the accounts'.
  "INSERT OR IGNORE INTO meta (k, v) VALUES ('rota', 0), ('accounts', 0)",
  // Staff accounts (sign in with username + password). Records use 'web:<name>' as the user id.
  `CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,             -- random
    name          TEXT NOT NULL,                -- as shown on records, e.g. 'Sam Patel'
    name_key      TEXT NOT NULL UNIQUE,         -- lower-cased name, so two people can't share a name on records
    username      TEXT UNIQUE,                  -- lower-case sign-in name, e.g. 'sam.patel'
    role          TEXT NOT NULL,                -- 'admin' | 'manager' | 'staff'
    pin_hash      TEXT NOT NULL,                -- password hash (the column names date from 4-6 digit PINs)
    pin_salt      TEXT NOT NULL,
    must_change   INTEGER NOT NULL DEFAULT 0,   -- 1 = choose a new password at next sign-in
    active        INTEGER NOT NULL DEFAULT 1,
    session_ver   INTEGER NOT NULL DEFAULT 1,   -- bump to sign this person out everywhere
    failed        INTEGER NOT NULL DEFAULT 0,   -- wrong passwords or quick PINs in a row
    locked_until  INTEGER NOT NULL DEFAULT 0,   -- ms since epoch
    created_at    INTEGER NOT NULL,
    created_by    TEXT,
    updated_at    INTEGER NOT NULL,
    last_login_at INTEGER,
    quick_hash    TEXT,                         -- 4-digit quick-switch PIN hash (NULL = not set)
    quick_salt    TEXT
  )`,
  // Server-generated secrets (the session signing key), created on first use.
  "CREATE TABLE IF NOT EXISTS secrets (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  // Per-IP write counters for rate limiting.
  "CREATE TABLE IF NOT EXISTS rate_limits (ip TEXT NOT NULL, window INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (ip, window))",
  // The staff rota (src/rota.ts, docs/data-model.md). Its own tables, because it needs per-row rules.
  `CREATE TABLE IF NOT EXISTS rota_shifts (
    id          TEXT PRIMARY KEY,
    site        TEXT NOT NULL,                -- roastery | cafe | asg | factory
    day         TEXT NOT NULL,                -- YYYY-MM-DD
    start       TEXT NOT NULL,                -- HH:MM, UK time
    end         TEXT NOT NULL,                -- HH:MM, after start
    break_mins  INTEGER NOT NULL DEFAULT 0,   -- unpaid
    job         TEXT NOT NULL DEFAULT '',     -- 'opens' | 'closes' | ''
    user_id     TEXT,                         -- users.id; NULL = open shift
    note        TEXT NOT NULL DEFAULT '',
    updated_at  INTEGER NOT NULL,
    updated_by  TEXT NOT NULL,                -- users.id
    actual_start TEXT,                        -- amended on the day (HH:MM); NULL = as planned
    actual_end   TEXT,
    actual_break INTEGER,                     -- unpaid minutes actually taken; NULL = as planned
    adjust_note  TEXT NOT NULL DEFAULT '',    -- why, for example "went home sick"
    adjusted_by  TEXT,
    adjusted_at  INTEGER
  )`,
  "CREATE INDEX IF NOT EXISTS rota_shifts_day ON rota_shifts(day)",
  "CREATE INDEX IF NOT EXISTS rota_shifts_user_day ON rota_shifts(user_id, day)",
  `CREATE TABLE IF NOT EXISTS rota_weeks (
    week          TEXT PRIMARY KEY,           -- the Monday, YYYY-MM-DD
    published_at  INTEGER,                    -- NULL = draft
    published_by  TEXT,
    changed_at    INTEGER,                    -- last shift change in the week
    changes       INTEGER NOT NULL DEFAULT 0  -- shift changes since it was last published
  )`,
  `CREATE TABLE IF NOT EXISTS rota_sites (
    site        TEXT PRIMARY KEY,
    opens_at    TEXT,                         -- HH:MM; NULL = not set
    closes_at   TEXT,
    min_people  INTEGER NOT NULL DEFAULT 1,   -- wanted on shift for every open hour
    day_hours   TEXT NOT NULL DEFAULT '{}'    -- JSON {"sat"|"sun"|…: {"opensAt","closesAt"}}: days with other hours
  )`,
  `CREATE TABLE IF NOT EXISTS rota_people (
    user_id         TEXT PRIMARY KEY,         -- users.id
    contract_hours  REAL,                     -- per week; NULL = none (kept equal to contract_max)
    contract_min    REAL,                     -- contracted hours a week, at least; NULL = none
    contract_max    REAL,                     -- and at most; more is overtime; NULL = none
    sites           TEXT NOT NULL DEFAULT '[]', -- JSON site ids they can get to; [] = any
    pattern         TEXT NOT NULL DEFAULT '{}', -- JSON {"mon":{"from","to"}|"any"|"off", …}; missing day = any
    updated_at      INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rota_time_off (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,
    from_day    TEXT NOT NULL,                -- inclusive
    to_day      TEXT NOT NULL,                -- inclusive
    reason      TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL,                -- requested | approved | declined | cancelled
    decided_by  TEXT, decided_at INTEGER,
    created_at  INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rota_requests (
    id          TEXT PRIMARY KEY,
    kind        TEXT NOT NULL,                -- claim (take an open shift) | cover (give my shift away)
    shift_id    TEXT NOT NULL,
    from_user   TEXT NOT NULL,                -- who asked
    to_user     TEXT,                         -- cover: who's asked (NULL = anyone)
    taker       TEXT,                         -- who will take the shift
    message     TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL,                -- open | accepted | approved | declined | cancelled
    decided_by  TEXT, decided_at INTEGER,
    created_at  INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS rota_requests_shift ON rota_requests(shift_id, status)",
  "CREATE INDEX IF NOT EXISTS rota_requests_status ON rota_requests(status, decided_at)",
  "CREATE INDEX IF NOT EXISTS rota_time_off_user ON rota_time_off(user_id, to_day)",
  "CREATE INDEX IF NOT EXISTS rota_time_off_status ON rota_time_off(status, from_day)",
  // Account and admin events for the admin section's Activity and Security pages (src/audit.ts): who added or
  // changed an account, lockouts, failed sign-ins, backups made by hand. Never passwords or PINs.
  `CREATE TABLE IF NOT EXISTS audit_log (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    at      INTEGER NOT NULL,                 -- ms since epoch
    kind    TEXT NOT NULL,                    -- e.g. user_added, role_changed, locked, signin_failed, backup
    actor   TEXT,                             -- who did it (a name), NULL for the system
    text    TEXT NOT NULL                     -- what happened, in words
  )`,
  "CREATE INDEX IF NOT EXISTS audit_log_at ON audit_log(at)",
  // Errors from the site's pages and the Worker, one row per error and page with a count (src/errors.ts).
  `CREATE TABLE IF NOT EXISTS errors (
    key TEXT PRIMARY KEY, source TEXT NOT NULL, app TEXT NOT NULL, page TEXT NOT NULL, message TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '', ua TEXT NOT NULL DEFAULT '', who TEXT, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, count INTEGER NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS errors_last ON errors(last_at)",
];

/*
 * Migrations: numbered, run once each, in order, and recorded in schema_migrations (id, name, applied_at). Add new ones
 * at the end with the next id; never change or reorder one that has shipped. Each also checks before it changes
 * anything, so it's safe if two Worker instances start at once, and on databases from before this list (which
 * already have some of these changes): running one again changes nothing.
 */
interface Migration { id: number; name: string; run(env: Env): Promise<void> }

const columns = async (env: Env, table: string) =>
  new Set((await env.DB.prepare(`SELECT name FROM pragma_table_info('${table}')`).all<{ name: string }>()).results.map((c) => c.name));
const runAll = (env: Env, steps: string[]) => (steps.length ? env.DB.batch(steps.map((s) => env.DB.prepare(s))).then(() => undefined) : Promise.resolve());

const MIGRATIONS: Migration[] = [
  { id: 1, name: "rota: amended hours on shifts", async run(env) {
    const has = await columns(env, "rota_shifts");
    await runAll(env, [["actual_start", "TEXT"], ["actual_end", "TEXT"], ["actual_break", "INTEGER"], ["adjust_note", "TEXT NOT NULL DEFAULT ''"], ["adjusted_by", "TEXT"], ["adjusted_at", "INTEGER"]]
      .filter(([c]) => !has.has(c)).map(([c, type]) => `ALTER TABLE rota_shifts ADD COLUMN ${c} ${type}`));
  } },
  { id: 2, name: "rota: opening hours by day", async run(env) {
    if (!(await columns(env, "rota_sites")).has("day_hours")) await runAll(env, ["ALTER TABLE rota_sites ADD COLUMN day_hours TEXT NOT NULL DEFAULT '{}'"]);
  } },
  { id: 3, name: "rota: contract ranges (min and max), from the old single contract_hours", async run(env) {
    if ((await columns(env, "rota_people")).has("contract_min")) return;
    await runAll(env, ["ALTER TABLE rota_people ADD COLUMN contract_min REAL", "ALTER TABLE rota_people ADD COLUMN contract_max REAL",
      "UPDATE rota_people SET contract_min = contract_hours, contract_max = contract_hours WHERE contract_hours IS NOT NULL"]);
  } },
  // Before usernames and passwords (when people signed in with name + PIN): each account gets a username made from
  // its name, and must choose a password at next sign-in (their old PIN works for that sign-in).
  { id: 4, name: "accounts: usernames and choosing a password", async run(env) {
    const has = await columns(env, "users");
    if (has.has("username") && has.has("must_change")) return;
    const steps: string[] = [];
    if (!has.has("username")) steps.push("ALTER TABLE users ADD COLUMN username TEXT");
    if (!has.has("must_change")) steps.push("ALTER TABLE users ADD COLUMN must_change INTEGER NOT NULL DEFAULT 0");
    steps.push(
      "UPDATE users SET username = lower(replace(trim(name), ' ', '.')), must_change = 1 WHERE username IS NULL",
      // Same name twice is already impossible (name_key is unique), but keep usernames unique regardless.
      "UPDATE users SET username = username || '-' || substr(id, 1, 4) WHERE rowid NOT IN (SELECT min(rowid) FROM users GROUP BY username)",
    );
    await runAll(env, steps);
  } },
  { id: 5, name: "accounts: quick PINs", async run(env) {
    if (!(await columns(env, "users")).has("quick_hash")) await runAll(env, ["ALTER TABLE users ADD COLUMN quick_hash TEXT", "ALTER TABLE users ADD COLUMN quick_salt TEXT"]);
  } },
  // Notifications (the diary's bell): the time up to which this person has seen them, on any device.
  { id: 6, name: "accounts: notifications seen", async run(env) {
    if (!(await columns(env, "users")).has("notif_seen")) await runAll(env, ["ALTER TABLE users ADD COLUMN notif_seen INTEGER NOT NULL DEFAULT 0"]);
  } },
  { id: 7, name: "accounts: unique usernames", async run(env) {
    await runAll(env, ["CREATE UNIQUE INDEX IF NOT EXISTS users_username ON users(username)"]);
  } },
  // The fields pages sort diary lists by, so a site's latest 400 days (or deliveries, or Prove it records) are read
  // straight off an index however many years have built up (src/docs.ts queryStatement). The expressions must match
  // that query's exactly.
  { id: 8, name: "diary: indexes for lists by date, week and time", async run(env) {
    await runAll(env, ["date", "week", "at"].map((f) =>
      `CREATE INDEX IF NOT EXISTS docs_by_${f} ON docs(collection, deleted, json_extract(data, '$.${f}'), doc_id)`));
  } },
  // Rota emails (src/email/): each person's address (set by admins) and which emails they want; and, per week, what
  // each person was last emailed about it, so "Publish changes" emails only the people whose shifts changed.
  { id: 9, name: "rota emails: addresses, preferences and what was sent", async run(env) {
    const users = await columns(env, "users"), weeks = await columns(env, "rota_weeks");
    await runAll(env, [
      ...(users.has("email") ? [] : ["ALTER TABLE users ADD COLUMN email TEXT"]),
      ...(users.has("email_prefs") ? [] : ["ALTER TABLE users ADD COLUMN email_prefs TEXT NOT NULL DEFAULT '{}'"]),
      ...(weeks.has("emailed") ? [] : ["ALTER TABLE rota_weeks ADD COLUMN emailed TEXT"]),
    ]);
  } },
  { id: 10, name: "admin overview: notices an admin has dismissed", async run(env) {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS admin_dismissed (key TEXT PRIMARY KEY, at INTEGER NOT NULL, by TEXT)").run();
  } },
  { id: 11, name: "wholesale preview: shared orders, customers and catalogue settings", async run(env) {
    await runAll(env, [
      "CREATE TABLE IF NOT EXISTS wholesale_preview (kind TEXT NOT NULL CHECK(kind IN ('order', 'customer', 'catalogue')), id TEXT NOT NULL, data TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL, PRIMARY KEY(kind, id))",
      "CREATE INDEX IF NOT EXISTS wholesale_preview_updated ON wholesale_preview(kind, updated_at DESC, id)",
    ]);
  } },
  { id: 12, name: "wholesale customer accounts and isolated sessions", async run(env) {
    await runAll(env, [
      "CREATE TABLE IF NOT EXISTS wholesale_accounts (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL UNIQUE, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, password_salt TEXT NOT NULL, must_change INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1, approval_status TEXT NOT NULL DEFAULT 'approved' CHECK(approval_status IN ('pending', 'approved', 'rejected')), session_ver INTEGER NOT NULL DEFAULT 1, failed INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_login_at INTEGER)",
      "CREATE TABLE IF NOT EXISTS wholesale_sessions (hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES wholesale_accounts(id) ON DELETE CASCADE, session_ver INTEGER NOT NULL, expires_at INTEGER NOT NULL)",
      "CREATE INDEX IF NOT EXISTS wholesale_sessions_expiry ON wholesale_sessions(expires_at)",
      "CREATE INDEX IF NOT EXISTS wholesale_sessions_account ON wholesale_sessions(account_id)",
      "CREATE INDEX IF NOT EXISTS wholesale_customer_orders ON wholesale_preview(kind, json_extract(data, '$.customerId'), updated_at DESC)",
    ]);
  } },
  { id: 13, name: "wholesale immutable VAT invoices and payment records", async run(env) {
    await runAll(env, [
      "CREATE TABLE IF NOT EXISTS wholesale_invoice_settings (id INTEGER PRIMARY KEY CHECK(id = 1), data TEXT NOT NULL, version INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS wholesale_invoices (seq INTEGER PRIMARY KEY AUTOINCREMENT, invoice_number TEXT NOT NULL UNIQUE, order_id TEXT NOT NULL UNIQUE, customer_id TEXT NOT NULL, request_key TEXT NOT NULL, data TEXT NOT NULL, issued_at INTEGER NOT NULL, issued_by TEXT NOT NULL, paid INTEGER NOT NULL DEFAULT 0 CHECK(paid IN (0,1)), paid_date TEXT, paid_at INTEGER, payment_reference TEXT NOT NULL DEFAULT '', payment_version INTEGER NOT NULL DEFAULT 1)",
      "CREATE INDEX IF NOT EXISTS wholesale_invoices_customer ON wholesale_invoices(customer_id, seq DESC)",
    ]);
  } },
  { id: 14, name: "verified employee privacy metadata", async run(env) {
    // Existing JSON fields were client-writable. Only a validated new write can verify them.
    if (!(await columns(env, "docs")).has("employee_privacy_version")) {
      try { await env.DB.prepare("ALTER TABLE docs ADD COLUMN employee_privacy_version INTEGER").run(); }
      catch (error) { if (!(await columns(env, "docs")).has("employee_privacy_version")) throw error; }
    }
    // Claim this cutover in the same transaction as its one-time counters. Concurrent isolates must not
    // invalidate sessions created after another isolate has already completed the migration.
    await env.DB.batch([
      env.DB.prepare("UPDATE meta SET v=v+1 WHERE k='seq' AND NOT EXISTS(SELECT 1 FROM schema_migrations WHERE id=14)"),
      env.DB.prepare("UPDATE users SET session_ver=session_ver+1 WHERE NOT EXISTS(SELECT 1 FROM schema_migrations WHERE id=14)"),
      env.DB.prepare("INSERT OR IGNORE INTO schema_migrations(id,name,applied_at) VALUES(14,?,?)").bind("verified employee privacy metadata", Date.now()),
    ]);
  } },
  { id: 15, name: "QuickBooks sandbox connection", run: migrateQuickBooks },
  { id: 16, name: "QuickBooks environments and durable accounting operations", run: migrateQuickBooksRuntime },
  { id: 17, name: "Encrypted QuickBooks app settings", run: migrateQuickBooksAppSettings },
  { id: 18, name: "Read-only staff wholesale order access", run: async env => {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS staff_order_access (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)), version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL)").run();
  } },
  { id: 19, name: "Wholesale new-order emails", run: async env => {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS wholesale_order_emails (id INTEGER PRIMARY KEY CHECK(id = 1), data TEXT NOT NULL, version INTEGER NOT NULL, updated_at INTEGER NOT NULL)").run();
  } },
  { id: 20, name: "Wholesale new-order Slack posts", run: async env => {
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS slack_order_posts (order_id TEXT PRIMARY KEY, payload TEXT NOT NULL, send_after INTEGER NOT NULL, created_at INTEGER NOT NULL, sent_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS slack_order_posts_due ON slack_order_posts (sent_at, send_after)"),
    ]);
  } },
  { id: 21, name: "Wholesale insights and QuickBooks sales history", run: migrateInsights },
  { id: 22, name: "Wholesale customer tabs", run: async env => {
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS wholesale_tabs (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, cleared_at INTEGER NOT NULL, data TEXT NOT NULL)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_tabs_cleared ON wholesale_tabs (cleared_at)"),
    ]);
  } },
  { id: 23, name: "Wholesale invites", run: migrateInvites },
  { id: 24, name: "Rota holiday allowances, calendar and absence records", run: migrateLeave },
  // The owner's decision (13 Nov 2026): every wholesale business whose payment terms were still "To be agreed" (or never
  // set) moves to "30 days from invoice". Businesses already on other terms are left alone; orders keep their snapshots.
  // Runs once; businesses added later start on "To be agreed" as usual.
  { id: 25, name: "Wholesale businesses on To be agreed move to 30 days from invoice", run: async env => {
    const now = Date.now();
    const result = await env.DB.prepare("UPDATE wholesale_preview SET data = json_set(data, '$.paymentTerms', 'net-30'), version = version + 1, updated_at = ? WHERE kind = 'customer' AND COALESCE(json_extract(data, '$.paymentTerms'), 'to-agree') NOT IN ('before-dispatch', 'net-7', 'net-14', 'net-30', 'net-60', 'custom')").bind(now).run();
    const changed = result.meta?.changes || 0;
    if (changed) await env.DB.prepare("INSERT INTO audit_log (at, kind, actor, text) VALUES (?, 'wholesale_terms_bulk', 'system', ?)").bind(now, `Payment terms set to 30 days from invoice for ${changed} wholesale ${changed === 1 ? "business" : "businesses"} that were on To be agreed.`).run();
  } },
  { id: 26, name: "Self-certified sickness forms", run: migrateSickness },
  // The diary's morning and end-of-day Slack reminders (src/slackDiary.ts): one row per site, day and slot, so each
  // is sent once.
  { id: 27, name: "Diary Slack reminders", run: async env => {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS slack_diary_posts (site TEXT NOT NULL, day TEXT NOT NULL, slot TEXT NOT NULL, created_at INTEGER NOT NULL, sent_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, PRIMARY KEY (site, day, slot))").run();
  } },
  { id: 28, name: "Wholesale password reset links", run: migrateResets },
  { id: 29, name: "Wholesale ordering page announcement", run: migrateAnnouncement },
  { id: 30, name: "Recoverable wholesale notification delivery", run: async env => {
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS wholesale_email_outbox (event_key TEXT PRIMARY KEY,order_id TEXT NOT NULL,payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'queued',attempts INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL,next_attempt_at INTEGER NOT NULL,attempted_at INTEGER,first_attempt_at INTEGER,lease_until INTEGER,claim_token TEXT,uncertain INTEGER NOT NULL DEFAULT 0,sent_at INTEGER,last_error TEXT)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_email_outbox_due ON wholesale_email_outbox(state,next_attempt_at,lease_until)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS slack_order_delivery (order_id TEXT PRIMARY KEY,state TEXT NOT NULL,claim_token TEXT,lease_until INTEGER,attempted_at INTEGER,updated_at INTEGER NOT NULL,last_error TEXT)"),
      // Preserve historical sent markers: legacy acknowledged sends and interrupted claims cannot be distinguished.
      env.DB.prepare("INSERT OR IGNORE INTO slack_order_delivery(order_id,state,updated_at,last_error) SELECT order_id,CASE WHEN sent_at IS NOT NULL THEN 'sent' WHEN attempts>=6 THEN 'failed' ELSE 'queued' END,created_at,last_error FROM slack_order_posts"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS slack_order_delivery_lease ON slack_order_delivery(state,lease_until)"),
    ]);
  } },
  { id: 31, name: "Email delivery feedback and suppression", run: async env => {
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS email_delivery_messages (id TEXT PRIMARY KEY,provider_id TEXT,recipient TEXT NOT NULL,recipient_name TEXT NOT NULL,subject TEXT NOT NULL,stream TEXT NOT NULL,about TEXT NOT NULL,accepted_at INTEGER NOT NULL)"),
      env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS email_delivery_provider ON email_delivery_messages(provider_id) WHERE provider_id IS NOT NULL"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS email_delivery_recent ON email_delivery_messages(accepted_at DESC)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS email_delivery_recipient ON email_delivery_messages(recipient)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS email_delivery_events (id TEXT PRIMARY KEY,provider_id TEXT,type TEXT NOT NULL,event_at INTEGER NOT NULL,received_at INTEGER NOT NULL,recipients TEXT NOT NULL,reason TEXT NOT NULL,ingest_id TEXT NOT NULL)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS email_delivery_event_message ON email_delivery_events(provider_id,type,event_at)"),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS email_suppressions (email TEXT PRIMARY KEY,active INTEGER NOT NULL,source TEXT NOT NULL,event_at INTEGER NOT NULL,event_id TEXT NOT NULL)"),
    ]);
  } },
  // Holiday for extra hours and reminders about holiday left to take (src/rota/leave/accrual.ts, reminders.ts).
  { id: 32, name: "Holiday reminders and contract history", run: migrateHolidayReminders },
  // Bradford Factor review: an absence left out (with a reason) or joined to the spell before (src/rota/sickness.ts).
  { id: 33, name: "Bradford Factor review", run: async (env) => {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS rota_bradford_review (time_off_id TEXT PRIMARY KEY, excluded_reason TEXT, continues INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL)").run();
  } },
  // The private staff profile (src/profile.ts) and each person's primary site on the rota.
  { id: 34, name: "Staff profile and primary site", run: async (env) => {
    const users = await columns(env, "users"), people = await columns(env, "rota_people");
    await runAll(env, [
      ...(users.has("start_date") ? [] : ["ALTER TABLE users ADD COLUMN start_date TEXT"]),
      ...(users.has("phone") ? [] : ["ALTER TABLE users ADD COLUMN phone TEXT"]),
      ...(users.has("home_address") ? [] : ["ALTER TABLE users ADD COLUMN home_address TEXT"]),
      ...(users.has("profile_version") ? [] : ["ALTER TABLE users ADD COLUMN profile_version INTEGER NOT NULL DEFAULT 0"]),
      ...(people.has("primary_site") ? [] : ["ALTER TABLE rota_people ADD COLUMN primary_site TEXT"]),
    ]);
  } },
  // What each week looked like when it was last published (src/rota/changes.ts), to show what's changed since.
  { id: 35, name: "Published week snapshot", run: async (env) => {
    if (!(await columns(env, "rota_weeks")).has("published_shifts")) await env.DB.prepare("ALTER TABLE rota_weeks ADD COLUMN published_shifts TEXT").run();
  } },
  { id: 36, name: "Operational totals and Insights snapshots", run: migrateReporting },
  { id: 37, name: "Recoverable staff email delivery", run: async env => {
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS staff_email_outbox (
        event_key TEXT PRIMARY KEY,batch_key TEXT NOT NULL,scope TEXT NOT NULL,user_id TEXT NOT NULL,kind TEXT NOT NULL,
        payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'queued',attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,next_attempt_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,
        first_attempt_at INTEGER,lease_until INTEGER,claim_token TEXT,uncertain INTEGER NOT NULL DEFAULT 0,sent_at INTEGER,last_error TEXT
      )`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS staff_email_outbox_due ON staff_email_outbox(state,next_attempt_at,lease_until)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS staff_email_outbox_scope ON staff_email_outbox(scope,user_id,kind,state)"),
    ]);
  } },
  // Automatic invoicing (src/autoInvoice.ts, the owner's request of 23 Nov 2026): its switches, one row per dispatched
  // order or cleared tab it handles, the QuickBooks items made for each coffee and size, each coffee's product number,
  // and whether QuickBooks has emailed an automatically exported invoice.
  { id: 38, name: "Automatic invoicing", run: async env => {
    await env.DB.batch([
      env.DB.prepare("CREATE TABLE IF NOT EXISTS wholesale_auto_invoicing (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL, version INTEGER NOT NULL, updated_at INTEGER NOT NULL)"),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_auto_invoices (
        source TEXT PRIMARY KEY, customer_id TEXT NOT NULL, business TEXT NOT NULL DEFAULT '', invoice_id INTEGER, state TEXT NOT NULL DEFAULT 'pending',
        reason TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_auto_invoices_due ON wholesale_auto_invoices(state,retry_at)"),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS quickbooks_product_items (environment TEXT NOT NULL, realm_id TEXT NOT NULL, product_key TEXT NOT NULL,
        item_id TEXT NOT NULL, name TEXT NOT NULL, sku TEXT NOT NULL DEFAULT '', created_remote INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
        PRIMARY KEY(environment, realm_id, product_key))`),
      env.DB.prepare("CREATE TABLE IF NOT EXISTS wholesale_product_numbers (product_id TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, created_at INTEGER NOT NULL)"),
    ]);
    const has = await columns(env, "quickbooks_exports");
    for (const [name, type] of [["auto", "INTEGER NOT NULL DEFAULT 0"], ["email_to", "TEXT NOT NULL DEFAULT ''"], ["email_state", "TEXT NOT NULL DEFAULT ''"], ["email_at", "INTEGER NOT NULL DEFAULT 0"], ["email_error", "TEXT NOT NULL DEFAULT ''"]])
      if (!has.has(name)) await env.DB.prepare(`ALTER TABLE quickbooks_exports ADD COLUMN ${name} ${type}`).run();
  } },
  { id: 39, name: "QuickBooks processing safeguards", run: async env => {
    const has = await columns(env, "quickbooks_exports");
    if (!has.has("manual_retry")) await env.DB.prepare("ALTER TABLE quickbooks_exports ADD COLUMN manual_retry INTEGER NOT NULL DEFAULT 0").run();
    await env.DB.batch([
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_auto_invoices_invoice ON wholesale_auto_invoices(invoice_id)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS quickbooks_queued_invoice_events ON quickbooks_events(environment,realm_id,entity_id) WHERE entity='Invoice' AND state='queued'"),
    ]);
  } },
  { id: 40, name: "QuickBooks paid invoice review", run: async env => {
    const has = await columns(env, "quickbooks_exports");
    if (!has.has("paid_review_version")) await env.DB.prepare("ALTER TABLE quickbooks_exports ADD COLUMN paid_review_version INTEGER NOT NULL DEFAULT 0").run();
  } },
  { id: 41, name: "QuickBooks voided invoices and payments", run: async env => {
    const has = await columns(env, "quickbooks_observations");
    if (!has.has("payment_voided")) await env.DB.prepare("ALTER TABLE quickbooks_observations ADD COLUMN payment_voided INTEGER NOT NULL DEFAULT 0").run();
    const at = Date.now();
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS quickbooks_payment_links (
        export_id INTEGER NOT NULL REFERENCES quickbooks_exports(id), payment_id TEXT NOT NULL,
        PRIMARY KEY(export_id,payment_id))`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS quickbooks_payment_link_id ON quickbooks_payment_links(payment_id,export_id)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS quickbooks_pending_payment_event ON quickbooks_events(environment,realm_id,entity_id) WHERE entity='Payment' AND state IN ('queued','processing')"),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS quickbooks_payment_voids (
        environment TEXT NOT NULL, realm_id TEXT NOT NULL, payment_id TEXT NOT NULL, confirmed_at INTEGER NOT NULL,
        PRIMARY KEY(environment,realm_id,payment_id))`),
      // Recheck earlier invoice void reports against QuickBooks, whose old review reason also covered removals.
      env.DB.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
        SELECT 'void-recheck:'||e.id,e.environment,e.realm_id,'Invoice',e.remote_id,'refresh',?,?
        FROM quickbooks_exports e JOIN quickbooks_observations o ON o.export_id=e.id
        WHERE e.state='linked' AND o.status='review' AND (o.reason IN ('The QuickBooks invoice was voided or removed. Review it before using its balance.',
          'QuickBooks net, VAT or total amounts differ from the issued invoice.')
          OR EXISTS(SELECT 1 FROM quickbooks_events q WHERE q.environment=e.environment AND q.realm_id=e.realm_id
            AND q.entity='Invoice' AND q.entity_id=e.remote_id AND q.operation='void'))
        ON CONFLICT(event_key) DO NOTHING`).bind(at, at),
    ]);
  } },
  { id: 42, name: "QuickBooks balance verification", run: async env => {
    const has = await columns(env, "quickbooks_observations");
    for (const [column, definition] of [["due_date", "TEXT"], ["invoice_issue", "TEXT NOT NULL DEFAULT ''"]]) {
      if (has.has(column)) continue;
      try {
        await env.DB.prepare(`ALTER TABLE quickbooks_observations ADD COLUMN ${column} ${definition}`).run();
      } catch (error) {
        // Another request may have added this column since our first read.
        const duplicate = /\bduplicate column name:\s*(\w+)/i.exec(String(error))?.[1];
        if (duplicate !== column || !(await columns(env, "quickbooks_observations")).has(column)) throw error;
      }
    }
    const at = Date.now();
    await env.DB.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
      SELECT 'balance-recheck:'||e.id,e.environment,e.realm_id,'Invoice',e.remote_id,'refresh',?,?
      FROM quickbooks_exports e LEFT JOIN quickbooks_observations o ON o.export_id=e.id
      WHERE e.environment='production' AND e.state='linked' AND (o.status IS NULL OR o.status='review' OR o.outstanding_pence IS NULL)
      ON CONFLICT(event_key) DO NOTHING`).bind(at,at).run();
  } },
  { id: 43, name: "Recheck QuickBooks invoice addresses", run: async env => {
    const at = Date.now(), legacy = "The QuickBooks billing or delivery address differs.";
    await env.DB.prepare(`INSERT INTO quickbooks_events(event_key,environment,realm_id,entity,entity_id,operation,event_at,created_at)
      SELECT 'address-recheck:'||e.id,e.environment,e.realm_id,'Invoice',e.remote_id,'refresh',?,?
      FROM quickbooks_exports e JOIN quickbooks_observations o ON o.export_id=e.id
      WHERE e.environment='production' AND e.state='linked' AND e.remote_id<>''
        AND (o.invoice_issue=? OR (o.status='review' AND o.reason=?))
      ON CONFLICT(event_key) DO NOTHING`).bind(at, at, legacy, legacy).run();
  } },
  { id: 44, name: "Invoice billing reviews and payment reminders", run: async env => {
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_invoice_billing_reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT, review_key TEXT NOT NULL UNIQUE,
        invoice_id INTEGER NOT NULL REFERENCES wholesale_invoices(seq), export_id INTEGER NOT NULL REFERENCES quickbooks_exports(id),
        customer_id TEXT NOT NULL, environment TEXT NOT NULL, remote_id TEXT NOT NULL, remote_address_hash TEXT NOT NULL,
        choice TEXT NOT NULL CHECK(choice IN ('strangers','quickbooks')), address TEXT NOT NULL, postcode TEXT NOT NULL,
        actor TEXT NOT NULL, created_at INTEGER NOT NULL)`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_billing_review_export ON wholesale_invoice_billing_reviews(export_id,id DESC)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_billing_review_customer ON wholesale_invoice_billing_reviews(customer_id,environment,id DESC)"),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_invoice_reminder_holds (
        invoice_id INTEGER PRIMARY KEY REFERENCES wholesale_invoices(seq), reason TEXT NOT NULL,
        version INTEGER NOT NULL, actor TEXT NOT NULL, updated_at INTEGER NOT NULL)`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_invoice_reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT, review_key TEXT NOT NULL UNIQUE, invoice_id INTEGER NOT NULL REFERENCES wholesale_invoices(seq),
        recipient TEXT NOT NULL, amount_pence INTEGER NOT NULL, due_date TEXT NOT NULL, actor TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('sending','accepted','failed','unknown')), created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_invoice_reminder_history ON wholesale_invoice_reminders(invoice_id,id DESC)"),
    ]);
  } },
  { id: 45, name: "Wholesale billing accounts, batches and month-end reviews", run: async env => {
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_invoice_accounts (
        customer_id TEXT PRIMARY KEY, cadence TEXT NOT NULL CHECK(cadence IN ('dispatch','monthly')), version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, updated_by TEXT NOT NULL)`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_invoice_coverage (
        order_id TEXT PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES wholesale_invoices(seq) ON DELETE CASCADE)`),
      env.DB.prepare(`INSERT OR IGNORE INTO wholesale_invoice_coverage(order_id,invoice_id)
        SELECT order_id,seq FROM wholesale_invoices WHERE substr(order_id,1,3)='WS-' ORDER BY seq`),
      env.DB.prepare(`INSERT OR IGNORE INTO wholesale_invoice_coverage(order_id,invoice_id)
        SELECT member.value,i.seq FROM wholesale_invoices i,json_each(i.data,'$.orderIds') member
        WHERE member.type='text' ORDER BY i.seq`),
      env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS wholesale_invoice_add_coverage AFTER INSERT ON wholesale_invoices BEGIN
        INSERT INTO wholesale_invoice_coverage(order_id,invoice_id)
          SELECT new.order_id,new.seq WHERE substr(new.order_id,1,3)='WS-'
          UNION SELECT value,new.seq FROM json_each(new.data,'$.orderIds') WHERE type='text';
      END`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_invoice_coverage_invoice ON wholesale_invoice_coverage(invoice_id)"),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_invoice_batches (
        id TEXT PRIMARY KEY, period TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('draft','approved')), by_id TEXT NOT NULL,
        by_name TEXT NOT NULL, delivery TEXT NOT NULL CHECK(delivery IN ('issue','export','email')), environment TEXT NOT NULL,
        realm_id TEXT NOT NULL, generation TEXT NOT NULL, created_at INTEGER NOT NULL, approved_at INTEGER)`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_invoice_batches_recent ON wholesale_invoice_batches(created_at DESC)"),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_invoice_batch_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id TEXT NOT NULL REFERENCES wholesale_invoice_batches(id) ON DELETE CASCADE,
        position INTEGER NOT NULL, customer_id TEXT NOT NULL, business TEXT NOT NULL, recipient TEXT NOT NULL, data TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'waiting' CHECK(state IN ('waiting','working','issued','failed')),
        reason TEXT NOT NULL DEFAULT '', invoice_id INTEGER REFERENCES wholesale_invoices(seq),
        lease_owner TEXT, lease_until INTEGER NOT NULL DEFAULT 0, UNIQUE(batch_id,position))`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_invoice_batch_queue ON wholesale_invoice_batch_items(state,lease_until,id)"),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_invoice_closes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, period TEXT NOT NULL, data TEXT NOT NULL, by_name TEXT NOT NULL, created_at INTEGER NOT NULL)`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_invoice_closes_period ON wholesale_invoice_closes(period,id DESC)"),
    ]);
  } },
  { id: 46, name: "Orders already invoiced in QuickBooks", run: async env => {
    // Orders invoiced by hand in QuickBooks before automatic invoicing (the owner's request, 26 Nov 2026): matched to the
    // QuickBooks invoice so they stop showing as unbilled, without the website issuing or emailing anything.
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_invoiced_elsewhere (
        order_id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, environment TEXT NOT NULL, realm_id TEXT NOT NULL,
        remote_id TEXT NOT NULL, doc_number TEXT NOT NULL, txn_date TEXT NOT NULL, total_pence INTEGER NOT NULL,
        order_total_pence INTEGER NOT NULL, actor TEXT NOT NULL, created_at INTEGER NOT NULL)`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_invoiced_elsewhere_remote ON wholesale_invoiced_elsewhere(environment,realm_id,remote_id)"),
      env.DB.prepare(`CREATE VIEW IF NOT EXISTS wholesale_billed_orders AS
        SELECT order_id FROM wholesale_invoice_coverage UNION ALL SELECT order_id FROM wholesale_invoiced_elsewhere`),
    ]);
  } },
  { id: 47, name: "Royal Mail wholesale shipments", run: async env => {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_royal_mail_shipments (
      order_id TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK (state IN ('booking','review','created','labelled','dispatched','failed')),
      operation TEXT NOT NULL,
      order_version INTEGER NOT NULL,
      provider_id INTEGER,
      tracking_number TEXT,
      carrier_status TEXT,
      carrier_event_at TEXT,
      weight_grams INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`).run();
  } },
  { id: 48, name: "Royal Mail label review details", run: async env => {
    const table = "wholesale_royal_mail_shipments";
    for (const [column, definition] of [
      ["shipping_fingerprint", "TEXT"], ["review_required", "INTEGER NOT NULL DEFAULT 0"], ["problem", "TEXT"],
    ]) {
      if ((await columns(env, table)).has(column)) continue;
      try { await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run(); }
      catch (error) { if (!(await columns(env, table)).has(column)) throw error; }
    }
  } },
  { id: 49, name: "Royal Mail request and check times", run: async env => {
    const table = "wholesale_royal_mail_shipments";
    for (const column of ["requested_at", "checked_at", "refresh_after"]) {
      if ((await columns(env, table)).has(column)) continue;
      try { await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER`).run(); }
      catch (error) { if (!(await columns(env, table)).has(column)) throw error; }
    }
  } },
  { id: 50, name: "Royal Mail confirmed delivery address", run: async env => {
    const table = "wholesale_royal_mail_shipments";
    for (const column of ["destination_address", "destination_postcode"]) {
      if ((await columns(env, table)).has(column)) continue;
      try { await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`).run(); }
      catch (error) { if (!(await columns(env, table)).has(column)) throw error; }
    }
  } },
  { id: 51, name: "Wholesale Royal Mail booking settings", run: async env => {
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_royal_mail_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        enabled INTEGER NOT NULL CHECK (enabled IN (0,1)),
        version INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`),
      env.DB.prepare("INSERT OR IGNORE INTO wholesale_royal_mail_settings (id, enabled, version, updated_at) VALUES (1,0,0,0)"),
    ]);
  } },
  { id: 52, name: "Encrypted Royal Mail credentials", run: async env => {
    const table = "wholesale_royal_mail_settings";
    for (const column of ["booking_config", "tracking_config"]) {
      if ((await columns(env, table)).has(column)) continue;
      try { await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`).run(); }
      catch (error) { if (!(await columns(env, table)).has(column)) throw error; }
    }
  } },
  { id: 53, name: "Staff WebAuthn credentials and challenges", run: async env => {
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS staff_passkeys (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        rp_id TEXT NOT NULL,
        credential_id TEXT NOT NULL,
        public_key TEXT NOT NULL,
        counter INTEGER NOT NULL,
        transports TEXT NOT NULL,
        device_type TEXT NOT NULL,
        backed_up INTEGER NOT NULL,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        UNIQUE (rp_id, credential_id)
      )`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS staff_passkeys_owner ON staff_passkeys(user_id, rp_id)"),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS staff_passkey_challenges (
        id TEXT PRIMARY KEY,
        purpose TEXT NOT NULL CHECK (purpose IN ('login','register')),
        challenge TEXT NOT NULL,
        origin TEXT NOT NULL,
        rp_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        browser_token TEXT,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        session_id TEXT,
        session_ver INTEGER,
        session_role TEXT,
        name TEXT
      )`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS staff_passkey_challenges_expiry ON staff_passkey_challenges(expires_at)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS staff_passkey_challenges_owner ON staff_passkey_challenges(user_id)"),
    ]);
  } },
  { id: 54, name: "Wholesale dispatch label downloads and booking recovery", run: async env => {
    const table = "wholesale_royal_mail_shipments";
    for (const [column, definition] of [
      ["label_downloaded_at", "INTEGER"], ["recovery_attempts", "INTEGER NOT NULL DEFAULT 0"],
      ["recovery_due_at", "INTEGER"], ["booking_connection", "TEXT"],
    ]) {
      if ((await columns(env, table)).has(column)) continue;
      try { await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run(); }
      catch (error) { if (!(await columns(env, table)).has(column)) throw error; }
    }
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS wholesale_royal_mail_recovery_due
      ON wholesale_royal_mail_shipments(COALESCE(recovery_due_at, updated_at + 60000), order_id)
      WHERE provider_id IS NULL AND state IN ('booking','review') AND recovery_due_at IS NOT 0`).run();
    await env.DB.batch([
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS wholesale_dispatch_queue_orders ON wholesale_preview(${DISPATCH_QUEUE_KEY}) WHERE ${LEGACY_DISPATCH_QUEUE_ORDERS}`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_elsewhere_customer ON wholesale_invoiced_elsewhere(customer_id,environment)"),
    ]);
  } },
  { id: 55, name: "Wholesale Royal Mail setup checks", run: async env => {
    const shipments = "wholesale_royal_mail_shipments";
    if (!(await columns(env, shipments)).has("booking_account_scope")) {
      try { await env.DB.prepare("ALTER TABLE wholesale_royal_mail_shipments ADD COLUMN booking_account_scope TEXT").run(); }
      catch (error) { if (!(await columns(env, shipments)).has("booking_account_scope")) throw error; }
    }
    await env.DB.batch([
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS wholesale_royal_mail_setup_evidence
        ON wholesale_royal_mail_shipments(booking_connection, (tracking_number IS NULL), updated_at DESC, order_id)
        WHERE provider_id > 0 AND review_required = 0 AND state IN ('labelled','dispatched')`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_royal_mail_setup_checks (
        id INTEGER PRIMARY KEY CHECK (id = 1), scope_key TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 0, scope TEXT, automated TEXT, manual TEXT NOT NULL DEFAULT '{}'
      )`),
      env.DB.prepare("INSERT OR IGNORE INTO wholesale_royal_mail_setup_checks (id, scope_key) VALUES (1, hex(randomblob(32)))"),
    ]);
  } },
  { id: 56, name: "Wholesale Royal Mail generated label history", run: async env => {
    const table = "wholesale_royal_mail_shipments";
    for (const [column, definition] of [["service_code", "TEXT"], ["label_order_created_at", "INTEGER"]]) {
      if ((await columns(env, table)).has(column)) continue;
      try { await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run(); }
      catch (error) { if (!(await columns(env, table)).has(column)) throw error; }
    }
    await env.DB.batch([
      // A legacy/adopted booking can have no outbound timestamp. Keep its original order date as an explicit fallback.
      env.DB.prepare(`UPDATE wholesale_royal_mail_shipments SET label_order_created_at=(
        SELECT json_extract(o.data,'$.createdAt') FROM wholesale_preview o
        WHERE o.kind='order' AND o.id=wholesale_royal_mail_shipments.order_id AND json_type(o.data,'$.createdAt')='integer'
          AND json_extract(o.data,'$.createdAt') BETWEEN 1 AND 8640000000000000)
        WHERE label_order_created_at IS NULL AND COALESCE(requested_at,0)=0`),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS wholesale_royal_mail_label_history
        ON wholesale_royal_mail_shipments(COALESCE(NULLIF(requested_at,0), label_order_created_at, 0) DESC,order_id DESC)
        WHERE provider_id > 0 AND state IN ('labelled','dispatched')`),
    ]);
  } },
  { id: 57, name: "Retain unconfirmed Royal Mail booking identifiers for recovery", run: async env => {
    const table = "wholesale_royal_mail_shipments";
    if ((await columns(env, table)).has("candidate_provider_id")) return;
    try { await env.DB.prepare("ALTER TABLE wholesale_royal_mail_shipments ADD COLUMN candidate_provider_id INTEGER").run(); }
    catch (error) { if (!(await columns(env, table)).has("candidate_provider_id")) throw error; }
  } },
  { id: 58, name: "Retain the original Royal Mail postage response separately from recovery checks", run: async env => {
    const table = "wholesale_royal_mail_shipments";
    if ((await columns(env, table)).has("request_problem")) return;
    try { await env.DB.prepare("ALTER TABLE wholesale_royal_mail_shipments ADD COLUMN request_problem TEXT").run(); }
    catch (error) { if (!(await columns(env, table)).has("request_problem")) throw error; }
  } },
  { id: 59, name: "Sealed boxes for wholesale Royal Mail consignments", run: async env => {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_royal_mail_box_plans (
      order_id TEXT PRIMARY KEY, revision TEXT NOT NULL, weights TEXT NOT NULL, shipping_fingerprint TEXT NOT NULL, contents TEXT
    )`).run();
    const table = "wholesale_royal_mail_box_plans";
    if (!(await columns(env, table)).has("contents")) {
      try { await env.DB.prepare("ALTER TABLE wholesale_royal_mail_box_plans ADD COLUMN contents TEXT").run(); }
      catch (error) { if (!(await columns(env, table)).has("contents")) throw error; }
    }
  } },
  { id: 60, name: "Carrier scan evidence for wholesale delivery issues", run: async env => {
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_royal_mail_scan_checks (
        shipment_id TEXT PRIMARY KEY, booking_operation TEXT NOT NULL, number TEXT NOT NULL, connection_scope TEXT NOT NULL,
        lease TEXT NOT NULL, next_at INTEGER NOT NULL, checked_at INTEGER, outcome TEXT, description TEXT, event_at TEXT
      )`),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS wholesale_royal_mail_scan_parent ON wholesale_royal_mail_shipments(substr(order_id,1,35))
        WHERE provider_id>0 AND review_required=0 AND state IN ('labelled','dispatched')`),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS wholesale_royal_mail_scan_dispatch ON wholesale_preview(json_extract(data,'$.dispatchedAt'),id)
        WHERE kind='order' AND json_extract(data,'$.status')='Dispatched'`),
    ]);
  } },
  { id: 61, name: "Retire a historical wholesale test postage request", run: async env => {
    const table = "wholesale_royal_mail_shipments";
    if (!(await columns(env, table)).has("retired_operation")) {
      try { await env.DB.prepare("ALTER TABLE wholesale_royal_mail_shipments ADD COLUMN retired_operation TEXT").run(); }
      catch (error) { if (!(await columns(env, table)).has("retired_operation")) throw error; }
    }
    // Match the reported request without publishing its order reference. Recheck the operation
    // and all carrier evidence at the write so a recovered booking is left alone.
    const minute = Date.parse("2026-11-28T12:48:00Z");
    const expected = "cf195670643b261fdc5d09f2d1a9bcd321812a7c39e3c73f30ccfad087013495";
    const unresolved = `state='review' AND recovery_due_at=0 AND retired_operation IS NULL
      AND provider_id IS NULL AND candidate_provider_id IS NULL AND review_required=0
      AND label_downloaded_at IS NULL AND tracking_number IS NULL AND carrier_status IS NULL
      AND carrier_event_at IS NULL AND booking_account_scope IS NULL`;
    const { results } = await env.DB.prepare(`SELECT order_id,operation,requested_at FROM wholesale_royal_mail_shipments
      WHERE requested_at>=? AND requested_at<? AND ${unresolved}`).bind(minute, minute + 60_000)
      .all<{ order_id: string; operation: string; requested_at: number }>();
    for (const row of results) {
      if (await sha256(row.order_id) !== expected) continue;
      await env.DB.prepare(`UPDATE wholesale_royal_mail_shipments SET retired_operation=operation
        WHERE order_id=? AND operation=? AND requested_at=? AND ${unresolved}`)
        .bind(row.order_id, row.operation, row.requested_at).run();
      break;
    }
  } },
  { id: 62, name: "Verified Royal Mail custody for wholesale dispatch", run: async env => {
    const table = "wholesale_royal_mail_scan_checks";
    for (const [name, definition] of [["provider_id", "INTEGER"], ["unavailable_at", "INTEGER"]]) {
      if (!(await columns(env, table)).has(name)) {
        try { await env.DB.prepare(`ALTER TABLE wholesale_royal_mail_scan_checks ADD COLUMN ${name} ${definition}`).run(); }
        catch (error) { if (!(await columns(env, table)).has(name)) throw error; }
      }
    }
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_royal_mail_custody (
        shipment_id TEXT NOT NULL, booking_operation TEXT NOT NULL, provider_id INTEGER NOT NULL,
        number TEXT NOT NULL, booking_connection TEXT NOT NULL, event_at INTEGER NOT NULL,
        event_code TEXT NOT NULL, event_kind TEXT NOT NULL DEFAULT 'physical_scan', observed_at INTEGER NOT NULL,
        completion_checked_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (shipment_id, booking_operation, provider_id, number, booking_connection)
      )`),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS wholesale_dispatch_queue_guided_orders ON wholesale_preview(${DISPATCH_QUEUE_KEY}) WHERE ${DISPATCH_QUEUE_ORDERS}`),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_royal_mail_custody_retry ON wholesale_royal_mail_custody(completion_checked_at,shipment_id)"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_royal_mail_booking_provider ON wholesale_royal_mail_shipments(provider_id,booking_connection) WHERE provider_id>0"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_royal_mail_tracking_number ON wholesale_royal_mail_shipments(tracking_number) WHERE tracking_number IS NOT NULL"),
    ]);
  } },
  // The balance of each QuickBooks invoice matched to an order by hand (wholesale_invoiced_elsewhere), read like the
  // website's own invoices (src/quickbooks/matchedObservations.ts), so a paid or not-yet-due one doesn't need review.
  { id: 63, name: "Balances of QuickBooks invoices matched by hand", run: async env => {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS quickbooks_matched_observations (
      environment TEXT NOT NULL, realm_id TEXT NOT NULL, remote_id TEXT NOT NULL,
      status TEXT NOT NULL, outstanding_pence INTEGER, due_date TEXT, sync_token TEXT NOT NULL DEFAULT '',
      read_started_at INTEGER NOT NULL, observed_at INTEGER NOT NULL,
      PRIMARY KEY (environment, realm_id, remote_id)
    )`).run();
  } },
  { id: 64, name: "Royal Mail Tracking API access status", run: async env => {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_royal_mail_tracking_access (
      connection_scope TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, rejected INTEGER NOT NULL CHECK(rejected IN (0, 1))
    )`).run();
  } },
  // A multi-box order booked as one Parcelforce consignment (the owner's request, 30 Nov 2026; src/royalMailConsignment.ts):
  // the booking row `WS-…-C<n>` keeps each box's weight and package tracking number, and each box's row (`WS-…-B<k>`)
  // copies the booking with `consignment_of` naming it.
  { id: 65, name: "Royal Mail consignments for multi-box orders", run: async env => {
    const table = "wholesale_royal_mail_shipments";
    for (const column of ["consignment_of", "package_weights", "package_numbers"]) {
      if ((await columns(env, table)).has(column)) continue;
      try { await env.DB.prepare(`ALTER TABLE wholesale_royal_mail_shipments ADD COLUMN ${column} TEXT`).run(); }
      catch (error) { if (!(await columns(env, table)).has(column)) throw error; }
    }
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_royal_mail_consignment ON wholesale_royal_mail_shipments(consignment_of) WHERE consignment_of IS NOT NULL").run();
  } },
  { id: 66, name: "Public Royal Mail tracking observations", run: async env => {
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_royal_mail_public_tracking (
        shipment_id TEXT PRIMARY KEY, booking_operation TEXT NOT NULL, booking_connection TEXT NOT NULL,
        provider_id INTEGER NOT NULL, number TEXT NOT NULL, lease TEXT, next_at INTEGER NOT NULL,
        checked_at INTEGER, last_result TEXT CHECK(last_result IN ('observed','unavailable','blocked','rate-limited')),
        status TEXT CHECK(status IN ('awaiting','in-transit','out-for-delivery','delivered','exception')), observed_at INTEGER
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_royal_mail_public_monitor (
        id INTEGER PRIMARY KEY CHECK(id=1), lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
        pause_until INTEGER NOT NULL DEFAULT 0
      )`),
      env.DB.prepare("INSERT OR IGNORE INTO wholesale_royal_mail_public_monitor(id) VALUES(1)"),
    ]);
  } },
  { id: 67, name: "Royal Mail public tracking evidence and retry state", run: async env => {
    for (const [table, column, definition] of [
      ["wholesale_royal_mail_public_tracking", "expecting_at", "INTEGER"],
      ["wholesale_royal_mail_public_tracking", "unavailable_reason",
        "TEXT CHECK(unavailable_reason IN ('different-page','reference-mismatch','status-unreadable','page-unavailable'))"],
      ["wholesale_royal_mail_public_monitor", "unreadable_count", "INTEGER NOT NULL DEFAULT 0"],
    ]) {
      if ((await columns(env, table)).has(column)) continue;
      try { await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run(); }
      catch (error) { if (!(await columns(env, table)).has(column)) throw error; }
    }
    await env.DB.prepare("CREATE INDEX IF NOT EXISTS wholesale_royal_mail_custody_number ON wholesale_royal_mail_custody(number)").run();
  } },
  { id: 68, name: "Royal Mail tracking leases, evidence times and monitor health", run: async env => {
    const checks = "wholesale_royal_mail_public_tracking";
    const monitor = "wholesale_royal_mail_public_monitor";
    for (const [table, fields] of [
      [checks, [["status_since_at", "INTEGER"], ["lease_until", "INTEGER NOT NULL DEFAULT 0"],
        ["consecutive_failures", "INTEGER NOT NULL DEFAULT 0"], ["failure_source", "TEXT"]]],
      [monitor, [["failure_signature", "TEXT"], ["failure_parcels", "TEXT NOT NULL DEFAULT '[]'"],
        ["failure_window_at", "INTEGER NOT NULL DEFAULT 0"], ["pause_reason", "TEXT"],
        ["lookup_count", "INTEGER NOT NULL DEFAULT 0"], ["matched_count", "INTEGER NOT NULL DEFAULT 0"],
        ["browser_ms_total", "INTEGER NOT NULL DEFAULT 0"], ["metered_count", "INTEGER NOT NULL DEFAULT 0"]]],
    ] as const) {
      const existing = await columns(env, table);
      for (const [column, definition] of fields) {
        if (existing.has(column)) continue;
        try { await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run(); }
        catch (error) { if (!(await columns(env, table)).has(column)) throw error; }
      }
    }
    // Older Workers advanced the ordinary polling deadline when they claimed a parcel.
    // The global monitor lease still fences in-flight writes from the previous version.
    const expires = Date.now() + 2 * 60_000;
    await env.DB.prepare(`UPDATE ${checks} SET lease_until=?,next_at=min(next_at,?)
      WHERE lease IS NOT NULL AND lease_until=0`).bind(expires,expires).run();
  } },
  { id: 69, name: "Royal Mail collection-day tracking comparisons", run: ensureTrackingReconciliationSchema },
  { id: 70, name: "Preserve physical booking assignments for Royal Mail tracking references", run: ensureTrackingReferenceHistory },
  { id: 71, name: "Distinguish Royal Mail returns from customer deliveries", run: async env => {
    const table = "wholesale_royal_mail_public_tracking";
    for (const field of ["returned_at","return_delivered_at"]) {
      if ((await columns(env, table)).has(field)) continue;
      try { await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${field} INTEGER`).run(); }
      catch (error) { if (!(await columns(env, table)).has(field)) throw error; }
    }
  } },
  { id: 72, name: "Strangers parcel tracking check history", run: ensureTrackingCheckHistory },
  { id: 73, name: "Daily browser usage for Strangers parcel tracking", run: ensureTrackingBrowserUsage },
  { id: 74, name: "Staff requests to confirm wholesale collection handover", run: async env => {
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_collection_handovers (
        order_id TEXT PRIMARY KEY,
        order_version INTEGER NOT NULL,
        booking_token TEXT NOT NULL,
        booking_evidence TEXT NOT NULL,
        plan_revision TEXT,
        staff_id TEXT NOT NULL,
        staff_name TEXT NOT NULL,
        requested_at INTEGER NOT NULL
      )`),
      env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS wholesale_collection_handover_order_changed
        AFTER UPDATE OF version ON wholesale_preview
        WHEN OLD.kind='order' AND OLD.version<>NEW.version
        BEGIN
          DELETE FROM wholesale_collection_handovers WHERE order_id=OLD.id AND order_version<>NEW.version;
        END`),
      env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS wholesale_collection_handover_order_deleted
        AFTER DELETE ON wholesale_preview WHEN OLD.kind='order'
        BEGIN
          DELETE FROM wholesale_collection_handovers WHERE order_id=OLD.id;
        END`),
    ]);
  } },
  { id: 75, name: "WhatsApp connection and local bike courier notifications", run: async env => {
    const statements = [...BIKE_CONNECTION_SCHEMA, ...BIKE_OUTBOX_SCHEMA];
    await env.DB.batch(statements.map(statement => env.DB.prepare(statement)));
  } },
  { id: 76, name: "Source attribution for Royal Mail tracking check history", run: ensureTrackingCheckHistorySources },
  { id: 77, name: "Unified CRM projections, segments and drafts", run: async env => {
    await env.DB.batch(CRM_SCHEMA.map(statement => env.DB.prepare(statement)));
  } },
  { id: 78, name: "Admin CRM feature controls, contact holds and delivery ledger", run: async env => {
    const [{CRM_FEATURE_SCHEMA},{CRM_FOLLOWUP_SCHEMA},{CRM_DELIVERY_SCHEMA},{CRM_TRIGGER_SCHEMA},{CRM_CAMPAIGN_SCHEMA}] = await Promise.all([
      import("./crmFeatures"),import("./crmFollowups"),import("./crmDeliveryModel"),import("./crmTriggers"),import("./crmCampaigns"),
    ]);
    const statements=[...CRM_FEATURE_SCHEMA,...CRM_FOLLOWUP_SCHEMA,...CRM_DELIVERY_SCHEMA,...CRM_TRIGGER_SCHEMA,...CRM_CAMPAIGN_SCHEMA];
    await env.DB.batch(statements.map(sql=>env.DB.prepare(sql)));
  } },
  { id: 79, name: "Location-scoped CRM account management", run: async env => {
    const { ACCOUNT_SCHEMA } = await import("./crmSchema");
    await env.DB.batch(ACCOUNT_SCHEMA.map(sql => env.DB.prepare(sql)));
  } },
  { id: 80, name: "Reviewed Live QuickBooks history for Customers and Insights", run: async env => {
    const { HISTORY_SCHEMA } = await import("./quickbooks/historySchema");
    await env.DB.batch(HISTORY_SCHEMA.map(sql => env.DB.prepare(sql)));
  } },
  { id: 81, name: "Unattended Live QuickBooks history and customer identity evidence", run: async env => {
    const { SMART_HISTORY_SCHEMA } = await import("./quickbooks/historySmartSchema");
    await env.DB.batch(SMART_HISTORY_SCHEMA.map(sql => env.DB.prepare(sql)));
  } },
  { id: 82, name: "QuickBooks history progress and retry checkpoints", run: async env => {
    const existing = await columns(env, "qb_history_automation");
    for (const [name, definition] of [
      ["last_attempt", "INTEGER NOT NULL DEFAULT 0"], ["last_progress", "INTEGER NOT NULL DEFAULT 0"],
      ["failure_kind", "TEXT NOT NULL DEFAULT ''"],
    ]) {
      if (existing.has(name)) continue;
      try { await env.DB.prepare(`ALTER TABLE qb_history_automation ADD COLUMN ${name} ${definition}`).run(); }
      catch (error) { if (!(await columns(env, "qb_history_automation")).has(name)) throw error; }
    }
  } },
  { id: 83, name: "Verified ownership of manually matched QuickBooks invoice balances", run: async env => {
    const matches = "wholesale_invoiced_elsewhere", balances = "quickbooks_matched_observations";
    const [matchColumns, balanceColumns] = await Promise.all([columns(env,matches), columns(env,balances)]);
    const additions: string[] = [];
    if (!matchColumns.has("remote_customer_id")) additions.push(`ALTER TABLE ${matches} ADD COLUMN remote_customer_id TEXT NOT NULL DEFAULT ''`);
    if (!balanceColumns.has("ownership_issue")) additions.push(`ALTER TABLE ${balances} ADD COLUMN ownership_issue TEXT NOT NULL DEFAULT ''`);
    if (!balanceColumns.has("observed_customer_id")) additions.push(`ALTER TABLE ${balances} ADD COLUMN observed_customer_id TEXT`);
    if (!balanceColumns.has("read_floor_at")) additions.push(`ALTER TABLE ${balances} ADD COLUMN read_floor_at INTEGER NOT NULL DEFAULT 0`);
    const sameInvoice = "environment=NEW.environment AND realm_id=NEW.realm_id AND remote_id=NEW.remote_id";
    const revision = (token:string) => `substr('00000000000000000000000000000000'||${token},-32)`;
    const validRevision = "typeof(NEW.sync_token)='text' AND length(NEW.sync_token) BETWEEN 1 AND 32 AND NEW.sync_token NOT GLOB '*[^0-9]*'";
    const newerRevision = `(${validRevision} AND (sync_token='' OR ${revision('NEW.sync_token')}>${revision('sync_token')}))`;
    const steps = [
      ...additions.map(sql=>env.DB.prepare(sql)),
      // Pre-upgrade observations have no proof of the QuickBooks customer they were read from.
      env.DB.prepare(`UPDATE quickbooks_matched_observations AS m SET status='review',outstanding_pence=NULL,due_date=NULL,
        ownership_issue=CASE WHEN ownership_issue='' THEN 'unverified' ELSE ownership_issue END,observed_at=0,
        read_floor_at=MAX(read_floor_at,read_started_at) WHERE observed_customer_id IS NULL AND EXISTS(
        SELECT 1 FROM wholesale_invoiced_elsewhere x WHERE x.environment=m.environment AND x.realm_id=m.realm_id
          AND x.remote_id=m.remote_id)`),
      // The outgoing Worker omits observed_customer_id. BEFORE INSERT also runs before its UPSERT conflict arm.
      // Keep a proven observation for the same/older revision. A newer or unversioned reading requires fresh proof.
      env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS qb_ignore_legacy_matched_observation BEFORE INSERT ON ${balances}
        WHEN NEW.observed_customer_id IS NULL BEGIN
          INSERT INTO ${balances}(environment,realm_id,remote_id,status,sync_token,read_started_at,observed_at,ownership_issue,observed_customer_id,read_floor_at)
            SELECT NEW.environment,NEW.realm_id,NEW.remote_id,'review',CASE WHEN ${validRevision} THEN NEW.sync_token ELSE '' END,
              NEW.read_started_at,0,'unverified','',NEW.read_started_at WHERE EXISTS(SELECT 1 FROM ${matches} WHERE ${sameInvoice})
            ON CONFLICT(environment,realm_id,remote_id) DO NOTHING;
          UPDATE ${balances} SET status='review',outstanding_pence=NULL,due_date=NULL,
            ownership_issue=CASE WHEN ownership_issue='' THEN 'unverified' ELSE ownership_issue END,
            sync_token=CASE WHEN ${newerRevision} THEN NEW.sync_token ELSE sync_token END,
            read_started_at=MAX(read_started_at,NEW.read_started_at)
            WHERE ${sameInvoice} AND (${newerRevision} OR (NOT (${validRevision}) AND NEW.read_started_at>=read_started_at));
          UPDATE ${balances} SET observed_at=0,read_floor_at=MAX(read_floor_at,NEW.read_started_at) WHERE ${sameInvoice};
          SELECT RAISE(IGNORE);
        END`),
      // Earlier Staff queue readers did not check the active realm. Remove its effective balances at disconnect, in the same write.
      env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS qb_retire_matched_company AFTER UPDATE OF status,realm_id,generation,version ON quickbooks_connections
        WHEN OLD.status='connected' AND (NEW.status<>OLD.status OR NEW.realm_id<>OLD.realm_id OR NEW.generation<>OLD.generation OR NEW.version<>OLD.version)
        BEGIN UPDATE ${balances} SET status='review',outstanding_pence=NULL,due_date=NULL,
          ownership_issue=CASE WHEN ownership_issue='' THEN 'unverified' ELSE ownership_issue END,observed_at=0
          WHERE environment=OLD.environment AND realm_id=OLD.realm_id; END`),
      ...["INSERT","DELETE"].map(operation => {
        const row = operation === "INSERT" ? "NEW" : "OLD";
        return env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS qb_forget_matched_balance_after_${operation.toLowerCase()}
          AFTER ${operation} ON wholesale_invoiced_elsewhere BEGIN DELETE FROM quickbooks_matched_observations
          WHERE environment=${row}.environment AND realm_id=${row}.realm_id AND remote_id=${row}.remote_id; END`);
      }),
    ];
    // Schema activation and the first quarantine are one transaction even if another isolate is initializing concurrently.
    try { await env.DB.batch(steps); }
    catch (error) {
      if (!additions.length || !await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='qb_retire_matched_company'").first()) throw error;
    }
  } },
  { id: 84, name: "Live QuickBooks history checks and verified billing identities", run: async env => {
    const { HISTORY_ALIAS_SCHEMA } = await import("./quickbooks/historyAliasesSchema");
    const { HISTORY_DELTA_SCHEMA } = await import("./quickbooks/historyDeltaSchema");
    const { HISTORY_FEED_SCHEMA } = await import("./quickbooks/historyFeedSchema");
    const { HISTORY_REPORT_SCHEMA } = await import("./quickbooks/historyReportSchema");
    const { HISTORY_SCHEDULER_SCHEMA } = await import("./quickbooks/historySchedulerSchema");
    const steps = [...HISTORY_ALIAS_SCHEMA, ...HISTORY_DELTA_SCHEMA, ...HISTORY_FEED_SCHEMA, ...HISTORY_REPORT_SCHEMA, ...HISTORY_SCHEDULER_SCHEMA];
    await env.DB.batch(steps.map(sql => env.DB.prepare(sql)));
  } },
  { id: 85, name: "QuickBooks history corrections, withheld sales and notification health", run: async env => {
    const { HISTORY_REPORT_REFRESH_SCHEMA } = await import("./quickbooks/historyReportRefreshSchema");
    const { HISTORY_WITHHELD_SCHEMA } = await import("./quickbooks/historyWithheldSchema");
    const { HISTORY_FEED_HEALTH_SCHEMA } = await import("./quickbooks/historyFeedHealthSchema");
    const steps = [...HISTORY_REPORT_REFRESH_SCHEMA, ...HISTORY_WITHHELD_SCHEMA, ...HISTORY_FEED_HEALTH_SCHEMA];
    await env.DB.batch(steps.map(sql => env.DB.prepare(sql)));
  } },
  { id: 86, name: "QuickBooks payment event cooldown and retention lookups", run: async env => {
    await env.DB.batch([
      env.DB.prepare("CREATE INDEX IF NOT EXISTS quickbooks_pending_event_identity ON quickbooks_events(environment,realm_id,entity,entity_id) WHERE state IN ('queued','processing')"),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS quickbooks_event_state_age ON quickbooks_events(state,created_at,event_key)"),
    ]);
  } },
  { id: 87, name: "Keep physical handover witness across internal note edits", run: async env => {
    await env.DB.batch([
      env.DB.prepare("DROP TRIGGER IF EXISTS wholesale_collection_handover_order_changed"),
      env.DB.prepare(`CREATE TRIGGER wholesale_collection_handover_order_changed
        AFTER UPDATE OF version ON wholesale_preview
        WHEN OLD.kind='order' AND OLD.version<>NEW.version AND (
          json_remove(OLD.data,'$.note','$.trackingUrl') IS NOT json_remove(NEW.data,'$.note','$.trackingUrl')
          OR coalesce(json_extract(OLD.data,'$.trackingUrl'),'') IS NOT coalesce(json_extract(NEW.data,'$.trackingUrl'),''))
        BEGIN
          DELETE FROM wholesale_collection_handovers WHERE order_id=OLD.id AND order_version<>NEW.version;
        END`),
    ]);
  } },
  { id: 88, name: "Record completed rota shift creates", run: async env => {
    // Keep the receipt when a shift is deleted so a delayed retry cannot restore it.
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS rota_shift_creations (
      user_id TEXT NOT NULL, request_key TEXT NOT NULL, shift_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, request_key)
    )`).run();
  } },
  { id: 89, name: "Remember deleted CRM segment IDs for save retries", run: async env => {
    await env.DB.batch(SEGMENT_RETRY_SCHEMA.map(sql => env.DB.prepare(sql)));
  } },
  { id: 90, name: "Separate QuickBooks export links from invoice number conflicts", run: async env => {
    const table = "quickbooks_exports", existing = await columns(env, table);
    for (const [column, definition] of [["number_conflict", "TEXT NOT NULL DEFAULT ''"], ["write_attempted_at", "INTEGER NOT NULL DEFAULT 0"]]) {
      if (existing.has(column)) continue;
      try { await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run(); }
      catch (error) { if (!(await columns(env, table)).has(column)) throw error; }
    }
  } },
  { id: 91, name: "Record issued invoice number corrections", run: async env => {
    await env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS wholesale_invoice_number_corrections (
        invoice_id INTEGER PRIMARY KEY REFERENCES wholesale_invoices(seq),
        request_key TEXT NOT NULL UNIQUE,
        original_number TEXT NOT NULL UNIQUE CHECK(length(original_number) BETWEEN 1 AND 21),
        corrected_number TEXT NOT NULL UNIQUE CHECK(length(corrected_number) BETWEEN 1 AND 12 AND corrected_number NOT GLOB '*[^0-9]*'
          AND corrected_number<>original_number),
        export_id INTEGER NOT NULL REFERENCES quickbooks_exports(id),
        environment TEXT NOT NULL CHECK(environment='production'),
        realm_id TEXT NOT NULL CHECK(length(realm_id) BETWEEN 1 AND 32 AND realm_id NOT GLOB '*[^0-9]*'),
        actor_id TEXT NOT NULL,
        corrected_at INTEGER NOT NULL CHECK(corrected_at>0),
        original_invoice TEXT NOT NULL CHECK(json_valid(original_invoice)),
        original_export TEXT NOT NULL CHECK(json_valid(original_export))
      )`),
      env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS wholesale_invoice_number_corrections_no_replace
        BEFORE INSERT ON wholesale_invoice_number_corrections WHEN EXISTS (
          SELECT 1 FROM wholesale_invoice_number_corrections c WHERE c.invoice_id=NEW.invoice_id OR c.request_key=NEW.request_key
            OR c.original_number=NEW.original_number OR c.corrected_number=NEW.corrected_number
        ) BEGIN SELECT RAISE(IGNORE); END`),
      ...["UPDATE", "DELETE"].map(operation => env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS wholesale_invoice_number_corrections_no_${operation.toLowerCase()}
        BEFORE ${operation} ON wholesale_invoice_number_corrections BEGIN
          SELECT RAISE(ABORT,'Invoice number correction records are immutable');
        END`)),
    ]);
  } },
  { id: 92, name: "Bike courier WhatsApp replies", run: async env => {
    // The connection table is migration 75's; created here too (unchanged) for databases that never had it.
    await env.DB.batch([...BIKE_CONNECTION_SCHEMA, ...BIKE_REPLY_SCHEMA].map(statement => env.DB.prepare(statement)));
    const existing = await columns(env, "bike_courier_connection");
    for (const column of ["webhook_verified_at", "subscribed_at"]) {
      if (existing.has(column)) continue;
      try { await env.DB.prepare(`ALTER TABLE bike_courier_connection ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`).run(); }
      catch (error) { if (!(await columns(env, "bike_courier_connection")).has(column)) throw error; }
    }
  } },
  { id: 93, name: "Record QuickBooks invoice posting recovery", run: async env => {
    const table = "quickbooks_exports", existing = await columns(env, table);
    for (const [column, definition] of [
      ["recovery_state", "TEXT NOT NULL DEFAULT ''"],
      ["recovery_checks", "TEXT NOT NULL DEFAULT '[]'"],
      ["recovery_checked_at", "INTEGER NOT NULL DEFAULT 0"],
      ["recovery_retry_at", "INTEGER NOT NULL DEFAULT 0"],
      ["recovery_resolved_at", "INTEGER NOT NULL DEFAULT 0"],
      ["recovery_refusal", "TEXT NOT NULL DEFAULT ''"],
    ]) {
      if (existing.has(column)) continue;
      try { await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run(); }
      catch (error) { if (!(await columns(env, table)).has(column)) throw error; }
    }
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS quickbooks_recovered_today ON quickbooks_exports(recovery_resolved_at DESC,id DESC)
      WHERE environment='production' AND state='linked' AND recovery_resolved_at>0`).run();
  } },
  { id: 94, name: "Bike courier collection hours", run: async env => {
    // NULL = the usual hours (BIKE_COURIER_HOURS); Admin → Bike courier saves its own.
    if (!(await columns(env, "bike_courier_connection")).has("hours")) {
      try { await env.DB.prepare("ALTER TABLE bike_courier_connection ADD COLUMN hours TEXT").run(); }
      catch (error) { if (!(await columns(env, "bike_courier_connection")).has("hours")) throw error; }
    }
  } },
  { id: 95, name: "Staff rota routines and prepared week approvals", run: migrateRoutines },
  { id: 96, name: "Index staff rota routines by shift template", run: migrateRoutineTemplateIndex },
  { id: 97, name: "Bike courier cancellations", run: async env => {
    await env.DB.batch([...BIKE_CONNECTION_SCHEMA, ...BIKE_CANCEL_SCHEMA].map(statement => env.DB.prepare(statement)));
    const existing = await columns(env, "bike_courier_connection");
    for (const [column, definition] of [["cancel_template", "TEXT NOT NULL DEFAULT 'strangers_bike_cancelled'"], ["cancel_verified", "INTEGER NOT NULL DEFAULT 0"]]) {
      if (existing.has(column)) continue;
      try { await env.DB.prepare(`ALTER TABLE bike_courier_connection ADD COLUMN ${column} ${definition}`).run(); }
      catch (error) { if (!(await columns(env, "bike_courier_connection")).has(column)) throw error; }
    }
  } },
  { id: 98, name: "Guard reviewed staff rota week changes", run: migrateWeekReviews },
  { id: 99, name: "Staff rota occurrence overrides and routine history", run: migrateRoutineOccurrences },
  { id: 100, name: "Staff rota payroll sign-offs", run: migratePayroll },
  { id: 101, name: "QuickBooks receipt register and catch-up", run: async env => {
    const { migratePaymentReceipts } = await import("./quickbooks/paymentReceiptSchema");
    await migratePaymentReceipts(env);
  } },
  { id: 102, name: "QuickBooks payment reservations and reviewed applications", run: migratePaymentReservations },
  { id: 103, name: "QuickBooks internal shop payment identity", run: migrateInternalShopPayments },
  { id: 104, name: "QuickBooks reservation allocation evidence", run: migratePaymentAllocationEvidence },
  { id: 105, name: "Prioritize recent QuickBooks receipts and reuse verified snapshot reads", run: async env => {
    const { migratePaymentReceiptSpeed } = await import("./quickbooks/paymentReceiptSchema");
    await migratePaymentReceiptSpeed(env);
  } },
  { id: 106, name: "Release reviewed payment holds on ineligible orders", run: migratePaymentCancellationHolds },
  { id: 107, name: "Receipt evidence holds and reviewed invoice splits", run: async env => {
    const { migratePaymentSplit } = await import("./quickbooks/paymentSplitSchema");
    await migratePaymentSplit(env);
  } },
  { id: 108, name: "Project QuickBooks payment register reads", run: async env => {
    const { migratePaymentRegister } = await import("./quickbooks/paymentRegisterProjection");
    await migratePaymentRegister(env);
  } },
  { id: 109, name: "QuickBooks financial health checks", run: async env => {
    const { migratePaymentHealth } = await import("./quickbooks/paymentHealth");
    await migratePaymentHealth(env);
  } },
  { id: 110, name: "Index invoice numbers and totals for Admin search", run: async env => {
    await env.DB.batch([
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS wholesale_invoices_gross_amount ON wholesale_invoices(
        (CASE WHEN json_valid(data) THEN
          CASE WHEN json_type(data,'$.totals.grossPence')='integer' THEN data->>'$.totals.grossPence' END
        END),seq DESC)`),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS wholesale_invoices_number_search ON wholesale_invoices(invoice_number COLLATE NOCASE)`),
    ]);
  } },
  { id: 111, name: "Scheduled job evidence and live overview indexes", run: async env => {
    const { scheduledJobHealthSchema } = await import("./scheduledJobHealth");
    await env.DB.batch([
      env.DB.prepare(scheduledJobHealthSchema),
      env.DB.prepare("CREATE INDEX IF NOT EXISTS reporting_open_orders_day ON reporting_open_orders(day) WHERE day>''"),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS wholesale_standing_request_queue ON wholesale_preview(json_extract(data,'$.createdAt'),id)
        WHERE kind='order' AND json_extract(data,'$.standingRequest.status')='requested'
          AND json_extract(data,'$.preview')=0 AND json_extract(data,'$.deletedAt') IS NULL`),
    ]);
  } },
  { id: 112, name: "Insights stock counts and forecast decisions", run: async env => {
    const { migrateInsightsPlanning } = await import("./insightsPlanningStore");
    await migrateInsightsPlanning(env);
  } },
  { id: 113, name: "Rota staffing plan and training revisions", run: migrateStaffingPlanning },
  { id: 114, name: "Anonymous retail checkout diagnostics", run: async env => {
    const { migrateCheckoutDiagnostics } = await import("./checkoutDiagnostics");
    await migrateCheckoutDiagnostics(env);
  } },
  { id: 115, name: "Wholesale catalogue photo lookup", run: migrateCataloguePhotoLookup },
  { id: 116, name: "Indexed CRM consumer reorder reviews", run: async env => {
    const { migrateCrmReorderReview } = await import("./crmSync");
    await migrateCrmReorderReview(env);
  } },
  { id: 117, name: "Index dispatched wholesale orders for customer trends", run: async env => {
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS wholesale_dispatched_trends
      ON wholesale_preview(kind,json_extract(data,'$.createdAt'),json_extract(data,'$.customerId'))
      WHERE kind='order' AND json_type(data,'$.createdAt')='integer'
        AND json_extract(data,'$.preview')=0 AND json_extract(data,'$.deletedAt') IS NULL
        AND COALESCE(json_extract(data,'$.skipped'),0)=0 AND json_extract(data,'$.status')='Dispatched'`).run();
  } },
  { id: 118, name: "Transactional workspace revisions and overview snapshots", run: async env => {
    const { migrateWorkspaceRevisions } = await import("./workspaceRevisions");
    await migrateWorkspaceRevisions(env.DB);
  } },
  { id: 119, name: "One-use host transfers and access expiry indexes", run: async env => {
    const { migrateStaffTransfers } = await import("./staffTransfers");
    await migrateStaffTransfers(env);
  } },
  { id: 120, name: "Isolated scheduled work leases", run: async env => {
    const { scheduledWorkSchema } = await import("./scheduledWork");
    await env.DB.prepare(scheduledWorkSchema).run();
  } },
  { id: 121, name: "Versioned order operation receipts", run: async env => {
    const { migrateOrderCommands } = await import("./orderCommand");
    await migrateOrderCommands(env.DB);
  } },
  { id: 122, name: "Compact CRM order facts and open tasks", run: async env => {
    const { migrateCrmOrderFacts } = await import("./crmOrderFacts");
    await migrateCrmOrderFacts(env.DB);
  } },
  { id: 123, name: "Roasting lots, batch releases and stock checks", run: async env => {
    const { migrateRoasting } = await import("./roastingLedger");
    await migrateRoasting(env.DB);
  } },
  { id: 124, name: "Assigned invoice payment follow-ups", run: async env => {
    const table = "wholesale_invoice_reminder_holds";
    if (!(await columns(env, table)).has("collection_case")) {
      try { await env.DB.prepare(`ALTER TABLE ${table} ADD COLUMN collection_case TEXT CHECK(collection_case IS NULL OR json_valid(collection_case))`).run(); }
      catch (error) {
        if (!/duplicate column name:\s*collection_case/i.test(String(error)) || !(await columns(env, table)).has("collection_case")) throw error;
      }
    }
    await env.DB.prepare(`CREATE INDEX IF NOT EXISTS wholesale_invoice_followups_due
      ON ${table}(json_extract(collection_case,'$.reviewOn'),invoice_id) WHERE collection_case IS NOT NULL`).run();
  } },
  { id: 125, name: "Search current QuickBooks receipt names and references", run: async env => {
    await env.DB.batch([
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS qb_receipts_search_reference ON qb_payment_receipts(
        realm_id,connection_generation,connection_version,reference COLLATE NOCASE,payment_id)
        WHERE environment='production' AND currency='GBP' AND reference<>''`),
      env.DB.prepare(`CREATE INDEX IF NOT EXISTS qb_receipts_search_name ON qb_payment_receipts(
        realm_id,connection_generation,connection_version,customer_name,payment_id)
        WHERE environment='production' AND currency='GBP'`),
    ]);
  } },
  { id: 126, name: "Extra hours claims", run: migrateExtraHours },
  { id: 127, name: "Email orders", run: async env => {
    const { migrateEmailOrders } = await import("./emailOrders/store");
    await migrateEmailOrders(env);
  } },
  { id: 128, name: "Shop sales from Zettle", run: async env => {
    const { migrateShopSales } = await import("./shopSales");
    await migrateShopSales(env);
  } },
  { id: 129, name: "Shop sales categories", run: async env => {
    const { migrateShopCategories } = await import("./shopSales");
    await migrateShopCategories(env);
  } },
  { id: 130, name: "Shop sales today", run: async env => {
    const { migrateShopToday } = await import("./shopSales");
    await migrateShopToday(env);
  } },
  { id: 131, name: "Shop sales discounts", run: async env => {
    const { migrateShopDiscounts } = await import("./shopSales");
    await migrateShopDiscounts(env);
  } },
  { id: 132, name: "Shop sales card payments and Zettle fees", run: async env => {
    const { migrateShopFees } = await import("./shopSales");
    await migrateShopFees(env);
  } },
];

async function migrate(env: Env): Promise<void> {
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)").run();
  const done = new Set((await env.DB.prepare("SELECT id FROM schema_migrations").all<{ id: number }>()).results.map((r) => r.id));
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    await m.run(env);
    await env.DB.prepare("INSERT OR IGNORE INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)").bind(m.id, m.name, Date.now()).run();
  }
}

/** The migrations, for tests and the admin section. */
export const MIGRATION_LIST = () => MIGRATIONS.map(({ id, name }) => ({ id, name }));

export async function schemaCurrent(env: Env): Promise<boolean> {
  try {
    const version = await env.DB.prepare(`SELECT COUNT(*) AS applied FROM schema_migrations WHERE id IN (${MIGRATIONS.map(m => m.id).join(",")})`)
      .first<{ applied: number }>();
    return version?.applied === MIGRATIONS.length;
  } catch (error) {
    if (/no such table:\s*schema_migrations/i.test(String(error))) return false;
    throw error;
  }
}

export async function applySchema(env: Env): Promise<void> {
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  await migrate(env);
}

// Only completed initialization can cross request lifetimes. A pending D1 promise
// belongs to its creating request and may never settle after that request ends.
const ready = new WeakSet<Env["DB"]>();

export async function ensureSchema(env: Env): Promise<void> {
  if (ready.has(env.DB)) return;
  if (!await schemaCurrent(env)) {
    if (env.SCHEMA_DEPLOY_ONLY === "1") {
      throw new ApiError(503, "schema_pending", "An update is being prepared. Try again shortly.");
    }
    await applySchema(env);
  }
  ready.add(env.DB);
}
