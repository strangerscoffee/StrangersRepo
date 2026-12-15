import { errorCode } from "./errors";
import type { Env } from "./http";
import { schemaCurrent } from "./schema";
import { systemHealth } from "./systemHealth";

const entries = [
  ["Admin", "/admin/admin.js"], ["Staff orders", "/orders/orders.js"],
  ["Kitchen diary", "/diary/shell.js"], ["Rota", "/rota/rota.js"],
  ["Wholesale", "/wholesale/wholesale.js"], ["Shop", "/shop/shop.js"],
  ["Consumer", "/consumer-preview/assets/app.js"],
];
const hash = /^[0-9a-f]{20}$/;
const commit = /^[0-9a-f]{40}$/;
const version = /^\d{4}\.\d{2}\.\d{2}\.\d{4}$/;
type History = { id: string; source: string; version: string };
type Manifest = {
  current: string; version?: string; verifiedFiles?: number; source: string; files: string[]; history?: History[]; retained?: string[];
  byGraph?: Record<string, string>; byContent?: Record<string, string>; byAdmin?: Record<string, string>;
};

// Probe fixed entry points on this Worker's own asset binding. No upstream provider writes,
// user-supplied addresses, or authenticated requests to a different environment.
export async function releaseEvidence(env: Env, url: URL) {
  const res = await env.ASSETS.fetch(new Request(new URL("/_releases/manifest.json", url)));
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  const manifest = await res.json<Manifest>();
  if (!hash.test(manifest.current) || !Array.isArray(manifest.files)) return null;
  const { current, byAdmin, byGraph, byContent } = manifest;
  const files = new Set(manifest.files);
  const retained = new Set(manifest.retained || []);
  const history = (manifest.history || []).slice(0, 8).filter(row => row && hash.test(row.id)
    && retained.has(row.id) && commit.test(row.source) && version.test(row.version) && row.source !== manifest.source)
    .map(({ id, source, version }) => ({ id, source, version }));
  const assets = await Promise.all(entries.map(async ([name, path]) => {
    const id = (path.startsWith("/admin/") ? byAdmin?.[path] : undefined) ?? byGraph?.[path] ?? byContent?.[path] ?? current;
    if (!files.has(path) || !hash.test(id)) return { name, id: null, state: "missing" };
    try {
      const asset = await env.ASSETS.fetch(new Request(new URL("/_releases/" + id + path, url), { method: "HEAD" }));
      await asset.body?.cancel();
      const valid = asset.ok && /^(?:text|application)\/(?:java|ecma)script\b/i.test(asset.headers.get("content-type") || "")
        && asset.headers.get("content-length") !== "0";
      return { name, id, state: valid ? "current" : "invalid" };
    } catch {
      return { name, id, state: "unavailable" };
    }
  }));
  const verifiedFiles = manifest.verifiedFiles;
  return { id: current, verifiedFiles: verifiedFiles && Number.isSafeInteger(verifiedFiles) && verifiedFiles > 0 ? verifiedFiles : null,
    source: commit.test(manifest.source) ? manifest.source : null,
    version: manifest.version && version.test(manifest.version) ? manifest.version : null, assets, history };
}

async function incidents(env: Env, now: number) {
  // Each row represents a distinct report. Its lifetime occurrence count can predate this window.
  const { results } = await env.DB.prepare(`SELECT key,app,source,first_at,last_at,count,COUNT(*) OVER() AS total
      FROM errors WHERE last_at BETWEEN ? AND ? ORDER BY last_at DESC,key LIMIT 20`)
    .bind(now - 86_400_000, now).all<{ key: string; app: string; source: string; first_at: number; last_at: number; count: number; total: number }>();
  const names = new Map(Object.entries({ diary: "Kitchen diary", orders: "Staff orders", rota: "Rota", admin: "Admin",
    signin: "Staff login", wholesale: "Wholesale", worker: "Server", shop: "Shop", consumer: "Consumer" }));
  return { total: results[0]?.total ?? 0, reports: results.map(row => ({
    code: errorCode(row.key), app: names.get(row.app) || "Other", type: row.source === "server" ? "Request" : "Page",
    first: row.first_at, last: row.last_at, occurrences: row.count,
  })) };
}

export async function reliability(env: Env, url: URL, now = Date.now()) {
  const [health, release, schema, errors] = await Promise.all([
    systemHealth(env, now), releaseEvidence(env, url).catch(() => null),
    schemaCurrent(env).catch(() => null), incidents(env, now).catch(() => null),
  ]);
  const version = env.WORKER_VERSION;
  const worker = version && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(version.id)
    && Number.isFinite(Date.parse(version.timestamp))
    ? { id: version.id, uploadedAt: Date.parse(version.timestamp) } : null;
  return { ...health, worker, release, schema, incidents: errors };
}
