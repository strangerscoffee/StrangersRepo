import type { Env } from "../http";

const revisionKey = "rotaPayroll";
export const payrollRevisionRead = `SELECT v FROM meta WHERE k = '${revisionKey}'`;

// Guard the interval between reading payroll inputs and writing a sign-off. The period fingerprint
// scopes subsequent review to its own inputs.
export async function migratePayroll(env: Env) {
  const ddl = [
    `INSERT OR IGNORE INTO meta (k, v) VALUES ('${revisionKey}', 0)`,
    `CREATE TABLE IF NOT EXISTS rota_payroll_signoffs (
      id INTEGER PRIMARY KEY,
      period TEXT NOT NULL,
      review_version TEXT NOT NULL,
      data_version TEXT NOT NULL,
      signed_at INTEGER NOT NULL,
      signed_by TEXT NOT NULL,
      signed_name TEXT NOT NULL,
      acknowledged_warnings INTEGER NOT NULL CHECK(acknowledged_warnings IN (0, 1)),
      snapshot TEXT NOT NULL,
      csv TEXT NOT NULL,
      UNIQUE(period, review_version)
    )`,
    "CREATE INDEX IF NOT EXISTS rota_payroll_signoffs_period ON rota_payroll_signoffs(period, id DESC)",
  ];
  const sources = [
    ["rota_shifts", "id, site, day, start, end, break_mins, user_id, actual_start, actual_end, actual_break, updated_at"],
    ["rota_weeks", "week, published_at"],
    ["rota_people", "user_id, contract_min, contract_max"],
    ["rota_time_off", "id, status, user_id, from_day, to_day, kind, from_time, to_time, covered_opening, version"],
    ["rota_leave_days", "time_off_id, day, units, unit"],
    ["rota_contract_history", "user_id, from_day, contract_max"],
    ["users", "id, name, active, role"],
  ];
  for (const [table, columns] of sources) {
    for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
      const of = operation === "UPDATE" ? ` OF ${columns}` : "";
      ddl.push(`CREATE TRIGGER IF NOT EXISTS rota_payroll_${table}_${operation.toLowerCase()}
        AFTER ${operation}${of} ON ${table}
        BEGIN UPDATE meta SET v = v + 1 WHERE k = '${revisionKey}'; END`);
    }
  }
  await env.DB.batch(ddl.map(sql => env.DB.prepare(sql)));
}
