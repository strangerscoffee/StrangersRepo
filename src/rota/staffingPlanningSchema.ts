import type { Env } from "../http";
import { ROTA_SITES } from "./types";

export async function migrateStaffingPlanning(env: Env) {
  const trainingCollections = ROTA_SITES.filter(site => site.prefix !== null).map(site => `'${site.prefix}staff'`).join(", ");
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS rota_staffing_inputs (
      site TEXT NOT NULL,
      day TEXT NOT NULL,
      sales_pence INTEGER CHECK(sales_pence BETWEEN 0 AND 100000000),
      expected_pence INTEGER CHECK(expected_pence BETWEEN 0 AND 100000000),
      target_per_hour_pence INTEGER CHECK(target_per_hour_pence BETWEEN 1 AND 100000000),
      version INTEGER NOT NULL,
      updated_by TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (site, day)
    ) WITHOUT ROWID`),
    ...["INSERT", "UPDATE", "DELETE"].map(operation => {
      const rows = operation === "UPDATE" ? ["OLD", "NEW"] : [operation === "INSERT" ? "NEW" : "OLD"];
      const match = rows.map(row => `${row}.collection IN (${trainingCollections}) AND ${row}.deleted = 0`);
      return env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS rota_planning_training_${operation.toLowerCase()}
        AFTER ${operation} ON docs WHEN (${match.join(") OR (")})
        BEGIN UPDATE meta SET v = v + 1 WHERE k = 'rotaPlanning'; END`);
    }),
  ]);
}
