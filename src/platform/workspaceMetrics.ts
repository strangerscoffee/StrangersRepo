import { databaseSample } from "./workspaceDatabase.ts";
import { workspaceBrowser } from "./workspaceBrowser.ts";
import type { App } from "../hosts";
import type { Env } from "../http";

// Keep metrics independent of the database they measure. Only labels from this
// closed list reach Analytics Engine, never URLs, term strings, staff IDs or amounts.
function classify(path: string) {
  if (path === "/api/admin/roasting") return "roasting";
  if (path === "/api/admin/overview") return "overview";
  if (path === "/api/auth/me") return "identity";
  if (path === "/api/auth/login") return "sign-in";
  if (path === "/api/rota/me") return "my-shifts";
  if (path === "/api/rota/week") return "week";
  if (path === "/api/staff-orders/orders") return "packing-queue";
  if (path.startsWith("/api/staff-orders/")) return "packing";
  if (path.startsWith("/api/db/")) return "diary";
  if (path.startsWith("/api/rota/")) return "workforce";
  if (path.startsWith("/api/admin/search")) return "search";
  if (path.startsWith("/api/admin/crm/")) return "crm";
  if (path.startsWith("/api/admin/reporting") || path.startsWith("/api/admin/insights")) return "reports";
  if (path.startsWith("/api/admin/wholesale/quickbooks")) return "accounting";
  if (path.startsWith("/api/admin/wholesale/")) return "trade-admin";
  if (path.startsWith("/api/wholesale/")) return "trade";
  if (path.startsWith("/api/retail/")) return "consumer";
}

export function workspaceMeasurement(env: Pick<Env, "WORKSPACE_METRICS">, req: Request, path: string) {
  try { return measureWorkspace(env.WORKSPACE_METRICS, req, path); }
  catch { /* Lazy binding failure must leave the application available. */ }
}

export function measureWorkspace(dataset: AnalyticsEngineDataset | undefined, req: Request, path: string) {
  if (!dataset) return;
  const group = classify(path);
  if (!group) return;
  const started = performance.now();
  const read = ["GET", "HEAD"].includes(req.method) ||
    (req.method === "POST" && /^\/api\/db\/(get|query|poll|profiles)$/.test(path));
  const operation = read ? "read" : "write";
  const validator = req.headers.get("x-sc-order-revision");
  const conditional = !!(validator && validator !== "initial") || req.headers.has("if-none-match");
  const db = !["identity", "sign-in", "consumer", "trade"].includes(group) && Math.random() < 0.1
    ? databaseSample() : undefined;
  const record = (response: Response, retried: boolean) => {
    try {
      const unchanged = response.status === 304 || (group === "packing-queue" && validator && response.ok &&
        validator === response.headers.get("x-sc-order-revision"));
      dataset.writeDataPoint({
        indexes: [group],
        blobs: [operation, unchanged ? "unchanged" : conditional ? "revalidated" : "ordinary"],
        doubles: [Math.max(0, performance.now() - started), response.status, retried ? 1 : 0, ...(db?.values() ?? [])],
      });
    } catch { /* Loss of observation cannot suppress a committed save. */ }
  };
  return Object.assign(record, {
    database: db?.instrument,
    staffProof: group === "identity" ? (app: App, response: Response) => workspaceBrowser(dataset, req, app, response) : undefined,
  });
}
