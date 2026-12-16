// One-use exchanges between the diary and an explicitly configured employee origin.
// No raw credential, session cookie, verifier, PIN trust or return URL goes into D1.
import { type Env, SQL_NOW_MS } from "./http";
import type { StaffSession } from "./auth";

export async function migrateStaffTransfers(env: Env): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS staff_transfers (
      challenge TEXT PRIMARY KEY, code_hash TEXT NOT NULL, audience TEXT NOT NULL,
      user_id TEXT NOT NULL, role TEXT NOT NULL, session_ver INTEGER NOT NULL,
      sid TEXT NOT NULL, session_exp INTEGER NOT NULL, code_exp INTEGER NOT NULL, purge_at INTEGER NOT NULL
    )`),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS staff_transfers_exp ON staff_transfers(purge_at)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS rate_limits_window ON rate_limits(window)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS revoked_sessions_exp ON revoked_sessions(exp)"),
  ]);
}

export async function issueTransfer(env: Env, session: StaffSession, audience: string, challenge: string,
  codeHash: string, purgeAt: number): Promise<boolean> {
  // A consumed challenge also stays reserved through the sign-in window.
  const [, issued] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM staff_transfers WHERE purge_at <= ${SQL_NOW_MS}`),
    env.DB.prepare(`INSERT INTO staff_transfers
        (challenge, code_hash, audience, user_id, role, session_ver, sid, session_exp, code_exp, purge_at)
      SELECT ?, ?, ?, id, role, session_ver, ?, ?, ${SQL_NOW_MS} + 30000, ? FROM users
        WHERE id=? AND active=1 AND must_change=0 AND role=? AND session_ver=? AND ? > ${SQL_NOW_MS}
          AND ? > ${SQL_NOW_MS} AND NOT EXISTS (SELECT 1 FROM revoked_sessions WHERE sid=?)
      ON CONFLICT(challenge) DO NOTHING`)
      .bind(challenge, codeHash, audience, session.sid, session.exp, purgeAt, session.user.id, session.user.role,
        session.sessionVersion, session.exp, purgeAt, session.sid),
  ]);
  return issued.meta.changes === 1;
}

export function consumeTransfer(env: Env, audience: string, challenge: string, codeHash: string, adminOnly: boolean) {
  // Recheck the source authority in the very statement spending the grant.
  return env.DB.prepare(`UPDATE staff_transfers SET code_hash=''
    WHERE challenge=? AND code_hash=? AND audience=?
      AND code_exp > ${SQL_NOW_MS} AND purge_at > ${SQL_NOW_MS} AND session_exp > ${SQL_NOW_MS}
      AND (?=0 OR role='admin')
      AND NOT EXISTS (SELECT 1 FROM revoked_sessions r WHERE r.sid=staff_transfers.sid)
      AND EXISTS (SELECT 1 FROM users u WHERE u.id=staff_transfers.user_id AND u.active=1 AND u.must_change=0
        AND u.role=staff_transfers.role AND u.session_ver=staff_transfers.session_ver)
    RETURNING user_id AS id, session_ver, sid, session_exp AS exp`)
    .bind(challenge, codeHash, audience, Number(adminOnly))
    .first<{ id: string; session_ver: number; sid: string; exp: number }>();
}
