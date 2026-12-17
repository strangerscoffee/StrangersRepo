// Versioned records shared by wholesale ordering and catalogue management.
import { cleanEmail } from "./email/address";
import type { StaffWritePermission } from "./access";
import { ApiError, type Env, invalid } from "./http";
export type Kind = "order" | "customer" | "catalogue";
export interface Row { id: string; data: string; version: number; updated_at: number }
export interface Versioned { id: string; version: number; updatedAt: number }
const conflict = () => new ApiError(409, "conflict", "This record changed on another device. Reload it before saving.");
export const object = (value: unknown): Record<string, any> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid("Send a JSON object.");
  return value as Record<string, any>;
};
export function text(value: unknown, label: string, max: number, required = false): string {
  if (value === undefined && !required) return "";
  if (typeof value !== "string" || value.trim().length > max || (required && !value.trim())) throw invalid(`Check ${label} (maximum ${max} characters).`);
  return value.trim();
}
export function version(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw invalid("Send the record's ifVersion.");
  return value as number;
}
export const decode = <T>(row: Row): T & Versioned => ({ ...JSON.parse(row.data), id: row.id, version: row.version, updatedAt: row.updated_at });
export async function get<T>(env: Env, kind: Kind, id: string): Promise<(T & Versioned) | null> {
  const row = await env.DB.prepare("SELECT id, data, version, updated_at FROM wholesale_preview WHERE kind = ? AND id = ?").bind(kind, id).first<Row>();
  return row ? decode<T>(row) : null;
}
export async function list<T>(env: Env, kind: Kind, limit = 200): Promise<(T & Versioned)[]> {
  const rows = await env.DB.prepare("SELECT id, data, version, updated_at FROM wholesale_preview WHERE kind = ? ORDER BY updated_at DESC, id LIMIT ?").bind(kind, limit).all<Row>();
  return rows.results.map((row) => decode<T>(row));
}
// Only admin input and trusted imports supply these addresses. A wholesale self-service
// profile save can revoke the old address but cannot make its new address ownership evidence.
export function recordAdminEmails(env: Env, id: string, emails: unknown[]) {
  const valid = [...new Set(emails.map(cleanEmail).filter(Boolean))];
  if (!valid.length) return [];
  return [env.DB.prepare(`INSERT OR IGNORE INTO qb_history_admin_emails(local_id,email)
    SELECT c.id,e.value FROM wholesale_preview c,json_each(?) e WHERE changes()=1 AND c.kind='customer'
    AND c.id=? AND e.value IN (lower(trim(c.data->>'$.email')),lower(trim(c.data->>'$.accountsEmail')))`)
    .bind(JSON.stringify(valid),id)];
}
export async function save<T extends object>(env: Env, kind: Kind, id: string, data: T, expected: number, adminEmails: unknown[] = [], permission?: StaffWritePermission): Promise<T & Versioned> {
  const at = Date.now();
  const payload = JSON.stringify(data);
  const guard = permission?.sql ?? "", args = permission?.args ?? [];
  const write = expected === 0
    ? env.DB.prepare(`INSERT INTO wholesale_preview (kind, id, data, version, updated_at)
        SELECT ?, ?, ?, 1, ? WHERE 1=1${guard} ON CONFLICT(kind, id) DO NOTHING`).bind(kind, id, payload, at, ...args)
    : env.DB.prepare(`UPDATE wholesale_preview SET data = ?, version = version + 1, updated_at = ?
        WHERE kind = ? AND id = ? AND version = ?${guard}`).bind(payload, at, kind, id, expected, ...args);
  const before = kind === "customer" && expected > 0 ? [
      // Bind outstanding links to the lifetime of the saved address, including a change away and back again.
      env.DB.prepare(`DELETE FROM wholesale_invites WHERE customer_id = ? AND used_at IS NULL AND EXISTS (
        SELECT 1 FROM wholesale_preview WHERE kind = 'customer' AND id = ? AND version = ?
        AND lower(trim(COALESCE(json_extract(data, '$.email'), ''))) <> lower(trim(COALESCE(json_extract(?, '$.email'), '')))
      )${guard}`).bind(id, id, expected, payload, ...args),
      env.DB.prepare(`UPDATE wholesale_resets SET used_at = ? WHERE used_at IS NULL AND account_id IN (
        SELECT a.id FROM wholesale_accounts a JOIN wholesale_preview c ON c.kind = 'customer' AND c.id = a.customer_id
        WHERE c.id = ? AND c.version = ?
        AND lower(trim(COALESCE(json_extract(c.data, '$.email'), ''))) <> lower(trim(COALESCE(json_extract(?, '$.email'), '')))
      )${guard}`).bind(at, id, expected, payload, ...args),
  ] : [];
  const after = kind === "customer" ? recordAdminEmails(env,id,adminEmails) : [];
  const result = before.length || after.length ? (await env.DB.batch([...before,write,...after]))[before.length] : await write.run();
  if (!result.meta.changes) {
    await permission?.check(env);
    throw conflict();
  }
  return { ...data, id, version: expected + 1, updatedAt: at };
}
