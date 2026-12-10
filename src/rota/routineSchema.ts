import { Env } from "../http";
import { ROTA_SITES } from "./types";

const revisionKey = "rotaPlanning";
const diary = ROTA_SITES.filter(s => s.prefix !== null && !s.adHoc);
const settings = diary.map(s => `'${s.prefix}settings/main'`).join(", ");
const days = diary.map(s => `'${s.prefix}days'`).join(", ");
const setup = (r: string) => `${r}.path IN (${settings}) AND ${r}.deleted = 0`;
const closure = (r: string) => `${r}.collection IN (${days}) AND ${r}.deleted = 0
  AND json_valid(${r}.data) AND json_type(${r}.data, '$.closed') = 'object'`;

const inputs = [
  { table: "rota_shifts" },
  { table: "rota_routines" },
  { table: "rota_routine_occurrences" },
  { table: "rota_sites" },
  { table: "rota_people" },
  { table: "rota_weeks", columns: "published_at, published_shifts", matters: (r: string) => `${r}.published_at IS NOT NULL` },
  { table: "rota_time_off", columns: "status, user_id, from_day, to_day, from_time, to_time, kind", matters: (r: string) => `${r}.status = 'approved'` },
  { table: "users", columns: "active, name, name_key, role", matters: (r: string) => `${r}.active = 1` },
  { table: "docs", columns: "path, collection, doc_id, data, deleted", matters: (r: string) => `(${setup(r)}) OR (${closure(r)})` },
];

export const revisionRead = `SELECT v FROM meta WHERE k = '${revisionKey}'`;

export async function planningRevision(env: Env) {
  const revision = await env.DB.prepare(revisionRead).first<number>("v");
  if (revision === null) throw new Error("The rota planning revision is missing.");
  return revision;
}

export async function migrateRoutines(env: Env) {
  const ddl = [
    `INSERT OR IGNORE INTO meta (k, v) VALUES ('${revisionKey}', 0)`,
    `CREATE TABLE IF NOT EXISTS rota_routines (
      id TEXT PRIMARY KEY,
      source_shift_id TEXT NOT NULL,
      site TEXT NOT NULL,
      weekday INTEGER NOT NULL CHECK(weekday BETWEEN 0 AND 6),
      start TEXT NOT NULL,
      end TEXT NOT NULL,
      break_mins INTEGER NOT NULL,
      job TEXT NOT NULL,
      user_id TEXT NOT NULL,
      starts_on TEXT NOT NULL,
      repeat_every INTEGER NOT NULL CHECK(repeat_every IN (1, 2)),
      ends_on TEXT,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
      version INTEGER NOT NULL DEFAULT 1
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS rota_routines_source_cadence
      ON rota_routines(source_shift_id, starts_on, repeat_every, coalesce(ends_on, ''))`,
    // Keep the occurrence when a shift is moved to another week or removed from the rota altogether.
    `CREATE TABLE IF NOT EXISTS rota_routine_occurrences (
      week TEXT NOT NULL,
      routine_id TEXT NOT NULL,
      shift_id TEXT NOT NULL,
      PRIMARY KEY (week, routine_id)
    ) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS rota_prepare_receipts (
      token TEXT PRIMARY KEY,
      nonce TEXT NOT NULL,
      week TEXT NOT NULL,
      user_id TEXT NOT NULL,
      assignments TEXT NOT NULL,
      added INTEGER NOT NULL,
      open INTEGER NOT NULL
    )`,
  ];
  // A revision belongs to the database write, including edits made by other API routes.
  for (const { table, columns, matters } of inputs) {
    for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
      const rows = operation === "UPDATE" ? ["OLD", "NEW"] : [operation === "INSERT" ? "NEW" : "OLD"];
      const when = matters ? ` WHEN ${rows.map(r => `(${matters(r)})`).join(" OR ")}` : "";
      const of = operation === "UPDATE" && columns ? ` OF ${columns}` : "";
      ddl.push(`CREATE TRIGGER IF NOT EXISTS rota_planning_${table}_${operation.toLowerCase()}
        AFTER ${operation}${of} ON ${table}${when}
        BEGIN UPDATE meta SET v = v + 1 WHERE k = '${revisionKey}'; END`);
    }
  }
  await env.DB.batch(ddl.map(sql => env.DB.prepare(sql)));
}

export async function migrateRoutineTemplateIndex(env: Env) {
  await env.DB.batch([
    env.DB.prepare("DROP INDEX IF EXISTS rota_routines_source_cadence"),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS rota_routines_shift_template
      ON rota_routines(site, weekday, start, end, user_id)`),
  ]);
}

export async function migrateWeekReviews(env: Env) {
  const columns = await env.DB.prepare("PRAGMA table_info(rota_weeks)").all<{ name: string }>();
  if (!columns.results.some(column => column.name === "draft_generation")) {
    try {
      await env.DB.prepare("ALTER TABLE rota_weeks ADD COLUMN draft_generation INTEGER NOT NULL DEFAULT 0").run();
    } catch (error) {
      const current = await env.DB.prepare("PRAGMA table_info(rota_weeks)").all<{ name: string }>();
      if (!current.results.some(column => column.name === "draft_generation")) throw error;
    }
  }
  const changes = `BEGIN UPDATE meta SET v = v + 1 WHERE k = '${revisionKey}'; END`;
  const pending = (row: string) => `${row}.status IN ('open', 'accepted')`;
  await env.DB.batch([
    ...["INSERT", "UPDATE", "DELETE"].map(operation => {
      const rows = operation === "UPDATE" ? ["OLD", "NEW"] : [operation === "INSERT" ? "NEW" : "OLD"];
      return env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS rota_planning_requests_${operation.toLowerCase()}
        AFTER ${operation} ON rota_requests WHEN ${rows.map(pending).join(" OR ")} ${changes}`);
    }),
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS rota_planning_email_prefs AFTER UPDATE OF email, email_prefs ON users
      WHEN NEW.active = 1 AND (NEW.email IS NOT OLD.email OR NEW.email_prefs IS NOT OLD.email_prefs) ${changes}`),
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS rota_planning_week_review AFTER UPDATE OF emailed, draft_generation ON rota_weeks
      WHEN NEW.emailed IS NOT OLD.emailed OR NEW.draft_generation IS NOT OLD.draft_generation ${changes}`),
  ]);
}
