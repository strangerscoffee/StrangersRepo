import type { Env } from "../http";

const minute = 60_000;
const standard = { cron: "*/15 * * * *", interval: 15 * minute, batchSize: 3, awaitingRetry: 120 * minute };
const busy = { cron: "*/5 * * * *", interval: 5 * minute, batchSize: 6, awaitingRetry: 30 * minute };

export function publicTrackingSchedule(env: Env) {
  return env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING_PROFILE === "busy" ? busy : standard;
}

export function nextPublicTrackingSlot(env: Env, now: number) {
  const { interval } = publicTrackingSchedule(env);
  return Math.floor(now / interval) * interval + interval;
}

export function readPublicTrackingPause(env: Env, now: number) {
  // The monitor also reserves the next cron slot, sometimes with an old pause reason.
  return env.DB.prepare(`SELECT pause_until AS until,pause_reason AS reason FROM wholesale_royal_mail_public_monitor
    WHERE id=1 AND pause_until>? AND nullif(trim(pause_reason),'') IS NOT NULL`)
    .bind(nextPublicTrackingSlot(env, now)).first<{ until: number; reason: string }>();
}
