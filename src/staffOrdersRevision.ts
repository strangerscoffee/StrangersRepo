// This validator only lets the signed-in tab keep its existing *exact* page.
// No order payloads are stored in the Worker, the browser cache or a public CDN.
import { staffWritePermission } from "./access";
import type { StaffSession, User } from "./auth";
import { json, type Env } from "./http";
import { digest } from "./quickbooks/crypto";
import { londonToday } from "./rota/util";

const HEADER = "x-sc-order-revision";
const PAGE = "x-sc-order-page";
type QueuePage = { orders: unknown[]; count: number; nextCursor: string | null; detail?: unknown };

// Opt-in only. The tab sends fingerprints, never private fields or order IDs.
// 128 bits of SHA-256 per row keeps even a full 100-row page below 2.3 KB.
// Use the actual public wire bytes, including derived warnings and carrier
// evidence which can change without changing the order version.
const encoder = new TextEncoder();
async function fingerprint(owner: string, row: unknown) {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(owner + JSON.stringify(row)));
  return btoa(String.fromCharCode(...new Uint8Array(hash, 0, 16))).slice(0,22).replaceAll("+","-").replaceAll("/","_");
}

async function manifest(owner: string, revision: string, hashes: string) {
  return `v1.${await digest(JSON.stringify([owner, revision, hashes]))}.${hashes}`;
}

async function previousPage(token: string, owner: string, since: string) {
  if (!/^[a-f0-9]{64}$/.test(since) || token.length > 2268 || !/^v1\.[a-f0-9]{64}\.(?:[a-zA-Z0-9_-]{22}){1,100}$/.test(token)) return null;
  const hashes = token.slice(68);
  if (await manifest(owner, since, hashes) !== token) return null;
  const rows = new Map<string, number>();
  for (let i=0; i<hashes.length; i+=22) rows.set(hashes.slice(i,i+22), i/22);
  return rows;
}

async function encodePage(body: QueuePage, headers: Headers, owner: string, revision: string, since: string, previous: Map<string, number> | null) {
  const { orders, ...metadata } = body;
  if (!orders.length || orders.length > 100) return body;
  const hashes = await Promise.all(orders.map(row => fingerprint(owner, row)));
  headers.set(PAGE, await manifest(owner, revision, hashes.join("")));
  if (!previous || !hashes.some(hash => previous.has(hash))) return body;
  // Replace the entire ordering, so missing rows disappear. The selected
  // detail, totals and cursor always come from the newly authorised page.
  const rows = hashes.map((hash,i) => previous.get(hash) ?? orders[i]);
  const check = await digest(JSON.stringify([revision,orders,body.count,body.nextCursor,body.detail]));
  return { ...metadata, orderDelta: { v: 1, from: since, rows, check } };
}

export async function staffQueueCheck(req: Request, env: Env, user: User, session?: StaffSession) {
  const since = req.headers.get(HEADER);
  if (env.WORKSPACE_READ_MODE === "direct" || !since || !session || new URL(req.url).searchParams.get("view") !== "queue") return null;
  const permission = await staffWritePermission(req, env, user, "staff-orders", session);
  // The grant, session validity and revision must describe the same instant.
  // Take the revision BEFORE reading orders. An intervening write then forces
  // another refresh, never an acknowledgement for data the tab didn't see.
  const row = await env.DB.prepare(`SELECT revision,
      COALESCE((SELECT version FROM staff_order_access WHERE user_id=?),0) AS grantVersion
    FROM workspace_revisions WHERE scope='orders'${permission.sql}`)
    .bind(user.id, ...permission.args).first<{ revision: string; grantVersion: number }>();
  if (!row || !/^[a-f0-9]{32}$/.test(row.revision)) {
    await permission.check(env);
    return null; // No usable validator. Fall back to a fresh, authorised read.
  }
  const day = londonToday();
  const identity = ["orders-v1", env.WORKER_VERSION?.id, req.url, user.id, user.role,
    session.sessionVersion, session.sid, session.exp, row.grantVersion, day];
  const scope = JSON.stringify([...identity, row.revision]);
  const stable = await digest(scope);
  const token = req.headers.get(PAGE);
  const owner = token && session.sid ? await digest(JSON.stringify(identity)) : null;
  const previous = owner && token ? await previousPage(token, owner, since) : null;
  const reusable = token === null || previous !== null;
  return {
    // A validator for a clock-sensitive page is never accepted on this path.
    unchanged: reusable && since === stable,
    async respond(body: QueuePage, clockEvidence?: unknown) {
      const revision = clockEvidence === undefined ? stable : await digest(scope + JSON.stringify(clockEvidence));
      const headers = new Headers({ [HEADER]: revision });
      const result = reusable && since === revision ? { unchanged: true }
        : owner ? await encodePage(body, headers, owner, revision, since, previous) : body;
      await permission.check(env);
      if (day !== londonToday()) return json(body);
      return json(result, 200, headers);
    },
    reuse: () => json({ unchanged: true }, 200, { [HEADER]: stable }),
  };
}
