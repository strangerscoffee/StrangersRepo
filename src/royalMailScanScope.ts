import type { Env } from "./http";
import { RoyalMailError } from "./royalMail";
import type { loadRoyalMailConnections } from "./royalMailAppSettings";
import { bookingConnection } from "./royalMailRecovery";

export async function royalMailScanScope(connections: Awaited<ReturnType<typeof loadRoyalMailConnections>>) {
  if (!connections.booking.key || !connections.tracking) return null;
  return bookingConnection(JSON.stringify([connections.booking.key, connections.tracking.clientId, connections.tracking.clientSecret]));
}

export function isRoyalMailTrackingRejection(error: unknown) {
  return error instanceof RoyalMailError && error.code === "royal_mail_auth" &&
    (error.status === 401 || error.status === 403);
}

export async function readRoyalMailTrackingRejection(env: Env, scope: string | null) {
  if (!scope) return null;
  return await env.DB.prepare("SELECT checked_at FROM wholesale_royal_mail_tracking_access WHERE connection_scope=? AND rejected=1")
    .bind(scope).first<number>("checked_at");
}

export async function recordRoyalMailTrackingAccess(env: Env, scope: string, startedAt: number, rejected: boolean) {
  await env.DB.prepare(`INSERT INTO wholesale_royal_mail_tracking_access(connection_scope,checked_at,rejected) VALUES(?,?,?)
    ON CONFLICT(connection_scope) DO UPDATE SET checked_at=excluded.checked_at,rejected=excluded.rejected
    WHERE excluded.checked_at>=checked_at`).bind(scope, startedAt, Number(rejected)).run();
}
