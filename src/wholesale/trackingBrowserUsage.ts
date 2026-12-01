import type { Env } from "../http";

const dayMs = 86_400_000;
export const trackingBrowserUsageTable = "wholesale_royal_mail_public_daily_usage";

export function trackingUsageUtcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

export async function ensureTrackingBrowserUsage(env: Env): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS ${trackingBrowserUsageTable} (
      day TEXT PRIMARY KEY, lookup_count INTEGER NOT NULL, matched_count INTEGER NOT NULL,
      browser_ms_total INTEGER NOT NULL, metered_count INTEGER NOT NULL
    ) WITHOUT ROWID`),
    // Only run the retention cutoff when a new UTC date is added.
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS wholesale_royal_mail_daily_usage_retention
      AFTER INSERT ON ${trackingBrowserUsageTable} BEGIN
        DELETE FROM ${trackingBrowserUsageTable}
        WHERE day < date((SELECT max(day) FROM ${trackingBrowserUsageTable}),'-13 days');
      END`),
  ]);
}

interface DailyUsage {
  day: string;
  lookups: number;
  matched: number;
  browserMs: number;
  metered: number;
}

export async function readDailyTrackingBrowserUsage(env: Env, now = Date.now()): Promise<DailyUsage[]> {
  const { results } = await env.DB.prepare(`SELECT day,lookup_count lookups,matched_count matched,
    browser_ms_total browserMs,metered_count metered
    FROM ${trackingBrowserUsageTable} WHERE day BETWEEN ? AND ? AND lookup_count>0 ORDER BY day DESC`)
    .bind(trackingUsageUtcDay(now - 7 * dayMs), trackingUsageUtcDay(now)).all<DailyUsage>();
  return results;
}
