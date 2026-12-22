// Offline only. No Worker, application schema, provider clients or network bindings.
// Only the current, credential-free Admin JSON envelope is supported. See docs/backup-drill.md.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync, gunzipSync } from 'node:zlib';

const header = Buffer.from('STRANGERS-ADMIN-GCM-1\n');
const maxPlain = 128 * 1024 * 1024;
const maxCompressed = 32 * 1024 * 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const requireValid = ok => { if (!ok) throw new Error('Invalid backup'); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const text = value => typeof value === 'string' && value.length > 0;
const fields = (obj, expected) => requireValid(object(obj) && Object.keys(obj).length === expected.length &&
  expected.every(name => Object.hasOwn(obj, name)));

function readFile(path, max) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    requireValid(st.isFile() && st.size > 0 && st.size <= max);
    const bytes = Buffer.alloc(st.size);
    for (let n = 0; n < bytes.length;) {
      const got = readSync(fd, bytes, n, bytes.length - n);
      requireValid(got > 0);
      n += got;
    }
    requireValid(fstatSync(fd).size === st.size);
    return bytes;
  } finally { closeSync(fd); }
}

// Publish a complete file without ever overwriting a destination or following a
// symlink. The operator supplies a private local staging directory.
function publish(path, bytes) {
  const directory = dirname(path);
  const st = lstatSync(directory);
  requireValid(st.isDirectory() && !(st.mode & 0o077) && st.uid === process.getuid());
  const tmp = join(directory, '.' + randomBytes(16).toString('hex'));
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
    linkSync(tmp, path);
  } finally { unlinkSync(tmp); }
  const parent = openSync(directory, 'r');
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

function seal(plain, key) {
  const compressed = gzipSync(plain);
  requireValid(compressed.length <= maxCompressed);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(header);
  return Buffer.concat([header, iv, cipher.update(compressed), cipher.final(), cipher.getAuthTag()]);
}

function unseal(archive, key) {
  const start = header.length;
  requireValid(archive.length > start + 28 && archive.subarray(0, start).equals(header));
  const cipher = createDecipheriv('aes-256-gcm', key, archive.subarray(start, start + 12));
  cipher.setAAD(header);
  cipher.setAuthTag(archive.subarray(-16));
  // Don't inflate, inspect or release plaintext until final() authenticates it.
  const compressed = Buffer.concat([cipher.update(archive.subarray(start + 12, -16)), cipher.final()]);
  return gunzipSync(compressed, { maxOutputLength: maxPlain });
}

// Reject credentials even in nested settings and stringified SQL JSON columns.
// Payment and sync tokens in the export are QuickBooks record versions.
function checkFields(value, depth = 0) {
  requireValid(depth < 96);
  if (typeof value === 'string') {
    if (/^\s*[{[]/.test(value)) {
      let nested;
      try { nested = JSON.parse(value); } catch { return; } // e.g. free text beginning with a bracket
      checkFields(nested, depth + 1);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) checkFields(item, depth + 1);
  } else if (object(value)) {
    for (const [name, item] of Object.entries(value)) {
      const label = name.toLowerCase().replace(/[^a-z0-9]/g, '');
      requireValid(!/(password|passkey|pinhash|pinsalt|quickhash|quicksalt|accesstoken|refreshtoken|sessiontoken|secret|privatekey|apikey|credential|oauthnonce|authorization|bearer|signingkey|cookie)/.test(label));
      requireValid(!['pin','token','sessions','sessionid','sessionver','challenge','setupcode','proto','constructor'].includes(label));
      checkFields(item, depth + 1);
    }
  }
}

// The event ledger and its projections are exported in one read transaction.
// Reconcile green stock in lot-version order. Wall clocks may agree or drift.
function verifyRoasting({ lots, batches, events, stockState }, stockCounts) {
  const londonDay = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  const byId = rows => {
    const index = new Map(rows.map(row => [row.id, row]));
    requireValid(index.size === rows.length && rows.every(row => text(row.id)));
    return index;
  };
  const lotsById = byId(lots), batchesById = byId(batches);
  const changes = new Map(), releases = new Map(), requests = new Set(), attempts = new Set();
  const codes = new Set(), stock = new Map();
  for (const row of stockState) {
    fields(row, ['coffee','revision','dirty']);
    requireValid(text(row.coffee) && !stock.has(row.coffee) && count(row.revision) && row.revision > 0 &&
      [0,1].includes(row.dirty));
    stock.set(row.coffee, row);
  }
  const counted = new Set();
  for (const row of stockCounts) {
    requireValid(stock.has(row.coffee) && !counted.has(row.coffee) && count(row.grams));
    counted.add(row.coffee);
  }
  for (const row of stockState) requireValid(row.dirty || counted.has(row.coffee));
  for (const row of lots) {
    fields(row, ['id','coffee','title','code','supplier','grams','version']);
    requireValid(text(row.coffee) && text(row.title) && text(row.code) && text(row.supplier) && count(row.grams));
    // Match the SQL NOCASE constraint, which folds only ASCII letters.
    const code = JSON.stringify([row.coffee, row.code.replace(/[A-Z]/g, c => c.toLowerCase())]);
    requireValid(!codes.has(code));
    codes.add(code);
    changes.set(row.id, []);
  }
  const batchCodes = new Set();
  for (const row of batches) {
    fields(row, 'id code lot_id day at operator note green roasted released_at released_by released_day'.split(' '));
    requireValid(lotsById.has(row.lot_id) && text(row.code) && !batchCodes.has(row.code) &&
      text(row.operator) && typeof row.note === 'string' && count(row.at) && row.day === londonDay.format(row.at) &&
      count(row.green) && count(row.roasted) && row.roasted > 0 && row.roasted <= row.green);
    batchCodes.add(row.code);
  }
  let batchCount = 0;
  for (const row of events) {
    fields(row, 'request_id attempt action actor_id actor payload at'.split(' '));
    const id = row.request_id, p = JSON.parse(row.payload);
    requireValid(object(p) && text(id) && !requests.has(id) && text(row.attempt) && !attempts.has(row.attempt) &&
      text(row.actor_id) && text(row.actor) && count(row.at) && row.at > 0);
    requests.add(id);
    attempts.add(row.attempt);
    switch (row.action) {
      case 'lot': {
        const lot = lotsById.get(id);
        requireValid(lot && p.coffee === lot.coffee && p.code === lot.code && p.supplier === lot.supplier &&
          count(p.grams) && p.grams > 0);
        changes.get(id).push({ version: 0, grams: p.grams });
        break;
      }
      case 'recount':
        requireValid(lotsById.has(p.lotId) && count(p.ifVersion) && p.ifVersion > 0 && count(p.grams));
        changes.get(p.lotId).push({ version: p.ifVersion, grams: p.grams });
        break;
      case 'batch': {
        batchCount++;
        const b = batchesById.get(id);
        requireValid(b && b.operator === row.actor && b.at === row.at && b.lot_id === p.lotId && b.note === p.note &&
          b.green === p.greenGrams && b.roasted === p.roastedGrams && count(p.ifVersion) && p.ifVersion > 0 &&
          ['held','released'].includes(p.status));
        changes.get(p.lotId).push({ version: p.ifVersion, used: b.green });
        if (p.status === 'held') break;
        requireValid(!releases.has(id));
        releases.set(id, row);
        break;
      }
      case 'release':
        requireValid(batchesById.has(p.batchId) && !releases.has(p.batchId));
        releases.set(p.batchId, row);
        break;
      case 'stock':
        requireValid(stock.has(p.coffee) && count(p.ifVersion) && p.ifVersion < stock.get(p.coffee).revision && count(p.grams));
        break;
      case 'settings':
        requireValid(count(p.ifVersion) && count(p.chargeGrams) && count(p.yieldGrams) &&
          p.yieldGrams > 0 && p.yieldGrams <= p.chargeGrams);
        break;
      default: throw new Error('Unknown roasting action');
    }
  }
  for (const lot of lots) {
    const entries = changes.get(lot.id).sort((a, b) => a.version - b.version);
    requireValid(entries.length > 0 && entries.length === lot.version);
    let grams = 0;
    for (const [version, entry] of entries.entries()) {
      grams = entry.grams ?? grams - entry.used;
      requireValid(entry.version === version && count(grams));
    }
    requireValid(grams === lot.grams);
  }
  requireValid(batchCount === batches.length);
  for (const batch of batches) {
    const release = releases.get(batch.id);
    requireValid(!release || stock.has(lotsById.get(batch.lot_id).coffee));
    requireValid(batch.released_day === (release ? londonDay.format(release.at) : null) &&
      batch.released_at === (release?.at ?? null) &&
      batch.released_by === (release?.actor ?? null));
  }
}

function validate(backup) {
  checkFields(backup);
  const tables = new Map();
  function group(name, obj, keys, metadata = []) {
    const names = keys.split(' ');
    fields(obj, [...names, ...metadata]);
    for (const table of names) {
      const rows = obj[table];
      requireValid(Array.isArray(rows) && rows.every(object));
      tables.set(name + table, rows);
    }
  }
  // Earlier version-one exports predate migration 123. If present, the
  // roasting section must be complete and pass the same integrity checks.
  const hasRoasting = Object.hasOwn(backup, 'roasting');
  // Exports made before migration 127 have no email orders section.
  const hasEmailOrders = Object.hasOwn(backup, 'emailOrders');
  // Exports made before migration 128 have no shop sales section.
  const hasShopSales = Object.hasOwn(backup, 'shopSales');
  group('', backup, 'docs users wholesalePreview wholesaleAccounts staffOrderAccess wholesaleOrderEmails royalMailShipments royalMailBoxPlans royalMailCustody wholesaleAnnouncement wholesaleTabs wholesaleEmailOutbox slackOrderDelivery',
    ['kind','version','at','by','documentSequence','staffAuthenticationRestorePolicy','rota','quickbooks','wholesaleInvoices','royalMailSettings','emailDelivery','notificationRestorePolicy','salesHistory', ...(hasRoasting ? ['roasting'] : []), ...(hasEmailOrders ? ['emailOrders'] : []), ...(hasShopSales ? ['shopSales'] : [])]);
  requireValid(backup.kind === 'strangers-kitchen-diary-backup' && backup.version === 1 &&
    count(backup.at) && backup.at > 0 && backup.at <= Date.now() + 300_000 && text(backup.by) && count(backup.documentSequence) &&
    text(backup.staffAuthenticationRestorePolicy) && text(backup.notificationRestorePolicy));
  group('rota.', backup.rota, 'rota_shifts rota_shift_creations rota_weeks rota_sites rota_people rota_time_off rota_requests rota_routines rota_routine_occurrences rota_prepare_receipts rota_payroll_signoffs rota_staffing_inputs rota_leave_state rota_leave_settings rota_leave_allowances rota_leave_days rota_leave_blocks rota_leave_events rota_sickness rota_leave_notices rota_contract_history rota_bradford_review rota_extra_hours');
  group('sales.', backup.salesHistory, 'settings stockCounts forecastDecisions forecastObservations imports products rows');
  if (hasRoasting) {
    group('roasting.', backup.roasting, 'lots batches events stockState');
    verifyRoasting(backup.roasting, backup.salesHistory.stockCounts);
  }
  if (hasEmailOrders) {
    group('emailOrders.', backup.emailOrders, 'emails senders', ['settings']);
    requireValid(backup.emailOrders.settings === null || object(backup.emailOrders.settings));
  }
  if (hasShopSales) group('shopSales.', backup.shopSales, 'sites products');
  group('email.', backup.emailDelivery, 'messages events suppressions staffJobs', ['weeklyRun']);
  const qb = backup.quickbooks, ledger = backup.wholesaleInvoices;
  group('qb.', qb, 'installation mappings companies exports historyLinks historyAliases observations paymentLinks paymentVoids internalShopCustomers paymentReservations paymentReservationAudit paymentApplications paymentSplits paymentEvidenceHolds paymentCapabilityAudit paymentLiveApprovalAudit verifications events reconciliation productItems',
    ['mode','settings','exportSequence']);
  group('invoices.', ledger, 'settings invoices numberCorrections billingReviews reminderHolds reminders billingAccounts invoicedInQuickBooks batches batchItems reconciliationSnapshots productNumbers', ['sequence','automatic']);
  group('automatic.', ledger.automatic, 'settings items');
  if (backup.royalMailSettings !== null) fields(backup.royalMailSettings, ['enabled','version','updated_at']);
  fields(qb.settings, ['active_environment','live_approval']);
  requireValid(qb.mode === 'disconnected-on-restore' && qb.settings.active_environment === 'sandbox' &&
    qb.settings.live_approval === null && count(qb.exportSequence) && count(ledger.sequence));
  const wholesale = new Set(), docs = new Set(), users = new Set(), invoices = new Set(), exports = new Map();
  function unique(set, id) {
    requireValid(!set.has(id));
    set.add(id);
  }
  for (const row of backup.users) {
    fields(row, 'id name username role active created_at last_login_at email email_prefs start_date phone home_address'.split(' '));
    requireValid(text(row.id) && ['admin','manager','staff'].includes(row.role));
    unique(users, row.id);
  }
  for (const row of backup.docs) {
    fields(row, ['path','data','seq','employee_privacy_version','updatedAt','updatedBy']);
    requireValid(text(row.path) && object(row.data) && count(row.seq) && row.seq <= backup.documentSequence &&
      (row.employee_privacy_version === null || count(row.employee_privacy_version)));
    unique(docs, row.path);
  }
  for (const row of backup.wholesalePreview) {
    requireValid(['customer','order','catalogue'].includes(row.kind) && text(row.id) && object(JSON.parse(row.data)));
    unique(wholesale, row.kind + ':' + row.id);
  }
  for (const row of backup.wholesaleAccounts) fields(row, 'id customer_id username active approval_status created_at last_login_at'.split(' '));
  for (const row of ledger.invoices) {
    const { totals } = JSON.parse(row.data);
    requireValid(count(row.seq) && row.seq > 0 && row.seq <= ledger.sequence && count(totals?.grossPence) &&
      count(totals.netPence) && count(totals.vatPence) && totals.netPence + totals.vatPence === totals.grossPence);
    unique(invoices, row.seq);
  }
  for (const row of qb.exports) {
    requireValid(count(row.id) && row.id > 0 && row.id <= qb.exportSequence && invoices.has(row.invoice_id) &&
      ['linked','review'].includes(row.state) && row.email_state !== 'sending');
    requireValid(!exports.has(row.id));
    exports.set(row.id, row);
  }
  const reservations = new Map();
  for (const row of qb.paymentReservations) {
    requireValid(text(row.id) && !reservations.has(row.id) && count(row.amount_pence) &&
      count(row.applied_pence) && count(row.requested_pence) && row.requested_pence > 0 &&
      row.amount_pence + row.applied_pence <= row.requested_pence);
    reservations.set(row.id, row);
  }
  for (const row of qb.paymentApplications) {
    const reservation = reservations.get(row.reservation_id), linked = exports.get(row.export_id);
    requireValid(reservation && reservation.environment === row.environment && reservation.realm_id === row.realm_id &&
      reservation.payment_id === row.payment_id && count(row.amount_pence) && row.amount_pence > 0 &&
      row.amount_pence <= reservation.requested_pence && linked && linked.invoice_id === row.invoice_id &&
      linked.environment === row.environment && linked.realm_id === row.realm_id);
  }
  for (const row of backup.wholesaleEmailOutbox) requireValid(['sent','skipped','unknown'].includes(row.state) &&
    row.claim_token === null && row.lease_until === null);
  for (const row of backup.slackOrderDelivery) requireValid(['sent','unknown'].includes(row.state));
  for (const row of backup.emailDelivery.staffJobs) requireValid(['sent','skipped','failed','unknown'].includes(row.state));
  for (const row of [...qb.paymentApplications, ...qb.paymentSplits]) requireValid(['confirmed','refused','uncertain'].includes(row.status));
  for (const row of ledger.reminders) requireValid(row.status !== 'sending');
  for (const row of ledger.batchItems) requireValid(row.state !== 'working');
  return tables;
}

// Stage every exported table as inert JSON. There is no live D1 schema, no
// triggers and no opportunity for a restored payload to become executable SQL.
function drill(plain) {
  const backup = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  // The Worker emits compact JSON. Refuse ambiguous duplicate keys or lossy re-encoding.
  requireValid(Buffer.from(JSON.stringify(backup)).equals(plain));
  const tables = validate(backup);
  const db = new DatabaseSync(':memory:');
  let total = 0;
  try {
    db.exec(`PRAGMA temp_store=MEMORY;
      CREATE TABLE quarantine(section TEXT NOT NULL, position INTEGER NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)),
      PRIMARY KEY(section,position)) WITHOUT ROWID; BEGIN;`);
    const insert = db.prepare('INSERT INTO quarantine VALUES (?,?,?)');
    const read = db.prepare('SELECT position,payload FROM quarantine WHERE section=? ORDER BY position');
    for (const [section, rows] of tables) {
      rows.forEach((row, i) => insert.run(section, i, JSON.stringify(row)));
      let n = 0;
      for (const row of read.iterate(section)) {
        requireValid(row.position === n && JSON.stringify(rows[n]) === row.payload);
        n++;
      }
      requireValid(n === rows.length);
      total += n;
    }
    db.exec('COMMIT');
    requireValid(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok');
  } finally { db.close(); }
  return { snapshotUTC: new Date(backup.at).toISOString(), sections: tables.size, rows: total,
    documents: backup.docs.length, invoices: backup.wholesaleInvoices.invoices.length,
    exports: backup.quickbooks.exports.length };
}

function main(args) {
  const [mode, file, receipt, destination] = args;
  requireValid((mode === 'seal' && args.length === 3) || (mode === 'drill' && args.length === 3) ||
    (mode === 'recover' && args.length === 4));
  requireValid(!process.stdin.isTTY);
  const key = Buffer.alloc(33);
  try {
    let size = 0;
    while (size < key.length) {
      const n = readSync(0, key, size, key.length - size);
      if (!n) break;
      size += n;
    }
    requireValid(size === 32);
    const secret = key.subarray(0, 32);
    if (mode === 'seal') {
      const input = readFile(file, maxPlain);
      const gz = input[0] === 31 && input[1] === 139;
      if (gz) requireValid(input.length <= maxCompressed);
      const plain = gz ? gunzipSync(input, { maxOutputLength: maxPlain }) : input;
      const result = drill(plain);
      const archive = seal(plain, secret);
      requireValid(unseal(archive, secret).equals(plain));
      publish(receipt, archive);
      return { mode, sha256: digest(archive), ...result };
    }
    const archive = readFile(file, maxCompressed + header.length + 28);
    requireValid(digest(archive) === receipt);
    const plain = unseal(archive, secret);
    const result = drill(plain);
    if (mode === 'recover') publish(destination, plain);
    return { mode, sha256: receipt, ...result };
  } finally { key.fill(0); }
}

if (import.meta.main) {
  try { console.log(JSON.stringify(main(process.argv.slice(2)))); }
  catch {
    console.error('Backup drill failed. Check the archive, receipt, key, supported export format and private destination. No records were submitted.');
    process.exitCode = 1;
  }
}
