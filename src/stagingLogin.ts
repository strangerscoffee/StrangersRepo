// Staging's one built-in login: the username "strangers" and the password whose salt and hash are in staging-login.json
// (npm run staging:login makes a new one). It opens every staging address, and signs in to staging as its admin.
// src/staging.ts loads this with a dynamic import, only on staging.
import { hashPassword, newId } from "./auth";
import { safeEqual, SQL_NOW_MS, type Env } from "./http";

export const ADMIN = { id: "ad0000000000000000000001", name: "Staging admin", username: "strangers" };

/** The password as it was made, three groups of five, however it was typed. Null for anything that can't be it. */
function tidy(typed: unknown): string | null {
  const plain = typeof typed === "string" ? typed.toLowerCase().replace(/[\s\p{Pd}]/gu, "") : "";
  return /^[a-hjkmnp-z2-9]{15}$/.test(plain) ? plain.match(/.{5}/g)!.join("-") : null;
}

/** The built-in password if that is what was typed, or null. */
async function builtInPassword(env: Env, typed: unknown): Promise<string | null> {
  const password = tidy(typed);
  const { hash } = await hashPassword(password ?? "x", env.STAGING_LOGIN_SALT);
  return await safeEqual(hash, env.STAGING_LOGIN_HASH!) ? password : null;
}

const isAdmin = (username: unknown) => typeof username === "string" && username.trim().toLowerCase() === ADMIN.username;

export async function isStagingLogin(env: Env, username: unknown, password: unknown): Promise<boolean> {
  return !!await builtInPassword(env, password) && isAdmin(username);
}

/** Staging's admin, made if missing and put right if someone testing changed, locked or switched it off. */
export async function builtInAdmin(env: Env): Promise<{ id: string; session_ver: number }> {
  const { id, name, username } = ADMIN, hash = env.STAGING_LOGIN_HASH!, salt = env.STAGING_LOGIN_SALT!;
  const before = "(SELECT v FROM secrets WHERE k='staging_login_salt')"; // the login the last time anyone got here
  const results = await env.DB.batch<{ id: string; session_ver: number }>([
    // After a new login, the made-up people who had the old one get it too.
    env.DB.prepare(`UPDATE users SET pin_hash=?2, pin_salt=?3 WHERE id<>?1 AND pin_salt<>?3 AND pin_salt=${before}`).bind(id, hash, salt),
    env.DB.prepare(`UPDATE wholesale_accounts SET password_hash=?2, password_salt=?3 WHERE password_salt<>?3 AND password_salt=${before}`).bind(id, hash, salt),
    env.DB.prepare("INSERT INTO secrets (k, v) VALUES ('staging_login_salt', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").bind(salt),
    // Its name and username are its own. Anyone else who has one gets a few letters added.
    env.DB.prepare("UPDATE users SET name=name||' '||?3, name_key=name_key||' '||?3 WHERE name_key=?2 AND id<>?1").bind(id, name.toLowerCase(), newId(4)),
    env.DB.prepare("UPDATE users SET username=username||'-'||?3 WHERE username=?2 AND id<>?1").bind(id, username, newId(4)),
    env.DB.prepare(`INSERT INTO users (id, name, name_key, username, role, pin_hash, pin_salt, created_at, created_by, updated_at, last_login_at)
      VALUES (?, ?, ?, ?, 'admin', ?, ?, ${SQL_NOW_MS}, 'Staging', ${SQL_NOW_MS}, ${SQL_NOW_MS})
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, name_key=excluded.name_key, username=excluded.username, role='admin', active=1, must_change=0,
        pin_hash=excluded.pin_hash, pin_salt=excluded.pin_salt, failed=0, locked_until=0, last_login_at=excluded.last_login_at
      RETURNING id, session_ver`).bind(id, name, name.toLowerCase(), username, hash, salt),
  ]);
  return results.at(-1)!.results[0];
}

/** A sign-in on the site itself with the built-in password, passed on as it was made however it was typed. */
export async function siteLogin(req: Request, env: Env, staff: boolean): Promise<Request> {
  if (Number(req.headers.get("content-length") ?? Infinity) > 4096) return req;
  let body = await req.text();
  try {
    const typed = JSON.parse(body), password = tidy(typed.password) && await builtInPassword(env, typed.password);
    if (password) {
      if (staff && isAdmin(typed.username)) await builtInAdmin(env);
      body = JSON.stringify({ ...typed, password });
    }
  } catch { /* not JSON: the site says so */ }
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  return new Request(req.url, { method: req.method, headers, body });
}
