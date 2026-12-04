export const HISTORY_SCHEDULER_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS qb_history_scheduler (
    realm TEXT NOT NULL,generation TEXT NOT NULL,automation_version INTEGER NOT NULL,
    last_slot INTEGER NOT NULL,recent_slots INTEGER NOT NULL DEFAULT 1,next_stage INTEGER NOT NULL CHECK(next_stage BETWEEN 0 AND 3),
    PRIMARY KEY(realm,generation,automation_version)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS qb_history_scheduler_stages (
    realm TEXT NOT NULL,generation TEXT NOT NULL,automation_version INTEGER NOT NULL,stage TEXT NOT NULL,
    slot INTEGER NOT NULL,sequence INTEGER NOT NULL DEFAULT 0,lease TEXT NOT NULL,lease_until INTEGER NOT NULL,done INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(realm,generation,automation_version,stage)
  ) WITHOUT ROWID`,
];
