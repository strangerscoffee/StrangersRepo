// This part of Admin Overview is deliberately never persisted. Work against one D1 snapshot,
// keeping personal information, approval details and provider evidence local to this request.
import { FILE_SERVED } from "./errors";
import type { Env } from "./http";
import { dailyHealth } from "./adminOverview";
import { quickbooksSql, receiptsSql, type QuickbooksRow, type ReceiptsRow } from "./systemHealth";
import { scheduledJobsSql, type ScheduledJobRow } from "./scheduledJobHealth";
import { sicknessNotices, sicknessNoticesSql, type NoticeRow } from "./rota/sickness";
import { extraNotices, extraNoticesSql, type ExtraNoticeRow } from "./rota/extraHours";
import { balance, type AllowanceRow, type LeaveDay } from "./rota/leave/model";
import { riskOf } from "./rota/leave/accrualMath";

type UserStatus = {
  id: string; name: string; role: string; active: number; must_change: number; locked_until: number;
  created_at: number; last_login_at: number | null; has_email: number;
};
type RequestInfo = { from_day: string; to_day: string; name: string; total: number };
type Notice = { id: number; text: string };
type Failure = { n: number; t: string };
type Fresh = {
  users: UserStatus; docs: { path: string; data: string }; timeOff: RequestInfo;
  allowances: AllowanceRow; days: LeaveDay & { user_id: string };
  dismissed: { key: string }; profiles: Notice; clocks: Notice; sickness: NoticeRow; extraHours: ExtraNoticeRow;
  heldInvoices: { n: number; source: string; business: string; reason: string };
  sentToday: { n: number }; errs: { n: number; times: number }; serverErrors: { n: number };
  mailFails: Failure; slackFails: Failure; invoice: QuickbooksRow; receipt: ReceiptsRow; jobs: ScheduledJobRow;
};
type Key = keyof Fresh;
type Results = { [K in Key]: Fresh[K][] };

// SQL and projected columns are fixed at module load. Only the positional binds vary per request.
// Return one row per record to avoid D1's per-row size limit on large teams.
type Read = { sql: string; columns: string };
const auditSql = `SELECT recent.id, recent.text FROM (
  SELECT id, text, at FROM audit_log WHERE kind = ? AND at > ? ORDER BY at DESC LIMIT 5
) recent WHERE NOT EXISTS (SELECT 1 FROM admin_dismissed WHERE key = ? || recent.id) ORDER BY recent.at DESC`;
const failureSql = (kinds: string) => `SELECT COUNT(*) OVER() AS n, text AS t FROM audit_log
  WHERE kind IN (${kinds}) AND at > MAX(?,COALESCE((SELECT at FROM admin_dismissed WHERE key=?),0))
  ORDER BY at DESC,id DESC LIMIT 1`;
const reads: Record<Key, Read> = {
  users: { columns: "id name role active must_change locked_until created_at last_login_at has_email",
    sql: `SELECT id,name,role,active,must_change,locked_until,created_at,last_login_at,COALESCE(email,'') <> '' AS has_email
      FROM users ORDER BY active DESC,name_key` },
  docs: { columns: "path data", sql: "SELECT path,data FROM docs WHERE deleted=0 AND path IN (SELECT value FROM json_each(?))" },
  timeOff: { columns: "from_day to_day name total",
    sql: `SELECT t.from_day,t.to_day,u.name,COUNT(*) OVER() AS total
      FROM rota_time_off t JOIN users u ON u.id=t.user_id WHERE t.status='requested' ORDER BY t.from_day LIMIT 3` },
  // Only this year's active allowances and their charged days are needed for the risk calculation.
  allowances: { columns: "user_id from_day to_day data version",
    sql: `SELECT a.user_id,a.from_day,a.to_day,a.data,a.version FROM rota_leave_allowances a
      JOIN users u ON u.id=a.user_id AND u.active=1 WHERE a.from_day<=? AND a.to_day>=?` },
  days: { columns: "user_id status day units unit year_start",
    sql: `SELECT t.user_id,t.status,d.day,d.units,d.unit,d.year_start
      FROM rota_leave_days d JOIN rota_time_off t ON t.id=d.time_off_id
      JOIN rota_leave_allowances a ON a.user_id=t.user_id AND a.from_day=d.year_start
      JOIN users u ON u.id=t.user_id AND u.active=1
      WHERE t.status IN ('requested','approved') AND a.from_day<=? AND a.to_day>=?` },
  dismissed: { columns: "key", sql: "SELECT key FROM admin_dismissed WHERE key IN (SELECT value FROM json_each(?))" },
  profiles: { columns: "id text", sql: auditSql },
  clocks: { columns: "id text", sql: auditSql },
  sickness: { columns: "id name kind from_day to_day left_at user_id created_by", sql: sicknessNoticesSql },
  extraHours: { columns: "id name day site kind start end break_mins planned total", sql: extraNoticesSql },
  heldInvoices: { columns: "n source business reason",
    sql: "SELECT COUNT(*) OVER() AS n,source,business,reason FROM wholesale_auto_invoices WHERE state='held' ORDER BY updated_at DESC,source LIMIT 1" },
  sentToday: { columns: "n", sql: "SELECT COUNT(*) AS n FROM email_delivery_messages WHERE stream='rota' AND accepted_at>?" },
  errs: { columns: "n times", sql: `SELECT COUNT(*) AS n,COALESCE(SUM(count),0) AS times FROM errors
    WHERE last_at>MAX(?,COALESCE((SELECT at FROM admin_dismissed WHERE key='errors'),0)) AND detail<>?` },
  serverErrors: { columns: "n", sql: `SELECT COUNT(*) AS n FROM errors
    WHERE source='server' AND last_at>MAX(?,COALESCE((SELECT at FROM admin_dismissed WHERE key='errors'),0))` },
  mailFails: { columns: "n t", sql: failureSql("'email_failed','wholesale_email_failed','email_delivery_problem'") },
  slackFails: { columns: "n t", sql: failureSql("'slack_failed'") },
  invoice: { columns: "environment status connectedAt checkpoint retrying", sql: quickbooksSql },
  receipt: { columns: "environment status phase covered_through scan_started_at retrying pending", sql: receiptsSql },
  jobs: { columns: "id slot status finished_at last_success_at last_failure_at", sql: scheduledJobsSql },
};
const keys = Object.keys(reads) as Key[];
const statements = keys.map(key => {
  const { sql, columns } = reads[key];
  const fields = columns.split(" ").map(c => `'${c}',x."${c}"`).join(",");
  return `SELECT '${key}' AS source,json_object(${fields}) AS payload FROM (${sql}) x`;
});
// D1 caps compound SELECTs at five terms. Keep the same transaction and read-only semantics,
// grouping bounded row streams with a LIMIT barrier so the planner cannot flatten them.
const blocks: string[] = [];
for (let i = 0; i < statements.length; i += 5) {
  const block = statements.slice(i, i + 5).join("\nUNION ALL\n");
  blocks.push(`SELECT * FROM (${block} LIMIT -1)`);
}
const sql = blocks.join("\nUNION ALL\n");

async function readLive(db: D1Database, args: Record<Key, (number | string)[]>) {
  const rows = Object.fromEntries(keys.map(k => [k, []])) as unknown as Results;
  const missing = new Set<Key>();
  try {
    const result = await db.prepare(sql).bind(...keys.flatMap(key => args[key])).all<{ source: Key; payload: string }>();
    for (const { source, payload } of result.results) rows[source].push(JSON.parse(payload));
  } catch (error) {
    // Capacity and transport failures must not fan out into individual reads.
    if (!/no such (?:table|column|index):/i.test(String(error))) throw error;
    // A single missing optional source must not take out the rest of the dashboard.
    await Promise.all(keys.map(async key => {
      const query = db.prepare(reads[key].sql);
      try {
        const result = await (args[key].length ? query.bind(...args[key]) : query).all();
        Object.assign(rows, { [key]: result.results });
      } catch (error) {
        if (key === "users" || key === "docs" || key === "timeOff") throw error;
        missing.add(key);
      }
    }));
  }
  return { rows, missing };
}

function leaveAtRisk({ users, allowances, days }: Results, today: string) {
  const current = new Map(allowances.map(a => [a.user_id, a]));
  const charged = new Map<string, LeaveDay[]>();
  for (const day of days) {
    if (!charged.has(day.user_id)) charged.set(day.user_id, []);
    charged.get(day.user_id)!.push(day);
  }
  return users.flatMap(user => {
    const row = current.get(user.id);
    if (!row) return [];
    const b = balance(row, charged.get(user.id) || [], today);
    const left = Math.max(0, b.available);
    const risk = riskOf(today, { from: b.from, to: b.to, total: b.total, left, takenOrPlanned: Math.max(0, b.total - b.available) });
    return risk === "act-now" || risk === "at-risk" ? [{ name: user.name, left, deadline: b.to }] : [];
  });
}

export async function overviewLive(env: Env, now: number, today: string, paths: string[], dismissals: string[]) {
  const since = now - 864e5, week = now - 7 * 864e5;
  const { rows, missing } = await readLive(env.DB, {
    users: [], docs: [JSON.stringify(paths)], timeOff: [], allowances: [today, today], days: [today, today],
    dismissed: [JSON.stringify(dismissals)], profiles: ["profile_changed", week, "profile:"], clocks: ["clock_off", since, "clock:"],
    sickness: [week], extraHours: [], heldInvoices: [], sentToday: [since], errs: [since, FILE_SERVED], serverErrors: [now - 3600000],
    mailFails: [since, "email_failed"], slackFails: [since, "slack_failed"], invoice: [], receipt: [], jobs: [],
  });
  const health = dailyHealth(env, now, rows.invoice[0], rows.receipt[0], missing.has("jobs") ? null : rows.jobs);
  let takeBy: ReturnType<typeof leaveAtRisk> = [];
  if (!missing.has("allowances") && !missing.has("days")) {
    try { takeBy = leaveAtRisk(rows, today); } catch { missing.add("allowances"); }
  }
  if ([...missing].some(key => key !== "jobs" && key !== "invoice" && key !== "receipt")) health.push({
    tone: "warn", icon: "warn", title: "Some notices are unavailable", detail: "Check again before relying on today's totals.",
    priority: 3, status: "Unavailable", action: { label: "System health", href: "#system-health" },
  });
  return {
    users: rows.users, documents: rows.docs, timeOff: rows.timeOff, takeBy, health,
    dismissed: new Set(rows.dismissed.map(d => d.key)), profiles: rows.profiles, clocks: rows.clocks, sickness: sicknessNotices(rows.sickness), extraHours: extraNotices(rows.extraHours),
    errs: rows.errs[0], mailFails: rows.mailFails[0], slackFails: rows.slackFails[0], heldInvoices: rows.heldInvoices[0],
    sentToday: rows.sentToday[0], serverErrors: rows.serverErrors[0],
  };
}
