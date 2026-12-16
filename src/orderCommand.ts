// An operation ID is scoped to one authenticated employee. Store only a
// fingerprint and a reference to the committed version, never the request
// body, delivery details or a copy of an old order that may now be private.
import { ApiError, type Env, invalid } from "./http";
import { redactErrorText } from "./errors";

export async function migrateOrderCommands(db: D1Database) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS order_commands (
      attempt TEXT PRIMARY KEY, actor_id TEXT NOT NULL, operation TEXT NOT NULL, digest TEXT NOT NULL,
      order_id TEXT NOT NULL, version INTEGER NOT NULL, committed_at INTEGER NOT NULL,
      UNIQUE(actor_id,operation)
    ) WITHOUT ROWID`),
    db.prepare("CREATE INDEX IF NOT EXISTS order_commands_expiry ON order_commands(committed_at)"),
  ]);
}

export type OrderOperation = { actorId: string; key: string; digest: string };

export async function orderOperation(req: Request, actorId: string, body: Record<string, unknown>): Promise<OrderOperation | undefined> {
  const key = req.headers.get("idempotency-key");
  if (key === null) return undefined; // Older clients still get compare-and-swap.
  if (!/^[A-Za-z0-9_-]{16,96}$/.test(key)) throw invalid("Check the order operation ID.");
  const input = JSON.stringify([new URL(req.url).pathname, body]);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
  return { actorId, key, digest: Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("") };
}

// A later version supersedes a receipt. The caller still has to check current
// visibility and the write grant before returning the normal response.
export async function matchesOrderCommand(env: Env, op: OrderOperation, id: string, version: number) {
  const row = await env.DB.prepare(`SELECT order_id,version,digest FROM order_commands
    WHERE actor_id=? AND operation=?`).bind(op.actorId, op.key)
    .first<{ order_id: string; version: number; digest: string }>();
  if (!row) return false;
  if (row.order_id !== id || row.digest !== op.digest) {
    throw new ApiError(409, "operation_conflict", "The order operation was already used for another change. Refresh orders.");
  }
  return row.version === version;
}

export function recordOrderCommand(env: Env, attempt: string, op: OrderOperation | undefined, id: string, version: number, at: number) {
  // Must immediately follow the guarded update. A losing CAS inserts nothing,
  // so the existing changes() guard on the outbox sees the same 0 or 1.
  return env.DB.prepare(`INSERT INTO order_commands(attempt,actor_id,operation,digest,order_id,version,committed_at)
    SELECT ?,?,?,?,?,?,? WHERE changes()=1`)
    .bind(attempt, op?.actorId ?? "", op?.key ?? attempt, op?.digest ?? "", id, version, at);
}

export function orderAudit(env: Env, attempt: string, actor: string, kind: string, event: string, email: boolean, extra: string) {
  const entry = (queued: boolean) => redactErrorText(event + (queued ? " Customer email queued." : "") + extra).slice(0, 300);
  // Immediately after the optional email. An attempt nonce is server generated,
  // unique to this execution even if a caller sends the same command twice.
  return env.DB.prepare(`INSERT INTO audit_log(at,kind,actor,text)
    SELECT committed_at,?,?,CASE WHEN changes()=1 THEN ? ELSE ? END FROM order_commands WHERE attempt=?`)
    .bind(kind, actor, entry(email), entry(false), attempt);
}
