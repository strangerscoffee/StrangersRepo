import { serviceEntrypoints, type Service, type Surface } from "./routes";

export interface FrontMetricsEnv { FRONT_METRICS?: AnalyticsEngineDataset }

type Responder = (response: Response, service?: Service) => Response;
const unchanged: Responder = response => response;
const statusGroups = ["other", "1xx", "2xx", "3xx", "4xx", "5xx"];

function routeClass(method: string, path: string) {
  const read = method === "GET" || method === "HEAD";
  if (path === "/api/live") return "live";
  if (/^\/(?:api|consumer-auth)(?:\/|$)/.test(path)) return read ? "api-read" : "api-write";
  if (!read) return "form";
  if (/^\/(?:_releases|_blob|consumer-media|consumer-product-media|wholesale\/images)(?:\/|$)/.test(path) ||
      /\.(?:css|js|mjs|svg|png|jpe?g|gif|ico|webp|avif|woff2?|webmanifest)$/i.test(path)) return "asset";
  return "document";
}

export function observeFrontResponse(env: FrontMetricsEnv, ctx: ExecutionContext, surface: Surface, method: string, path: string): Responder {
  try {
    const dataset = env.FRONT_METRICS;
    if (dataset) return recordResponses(dataset, ctx, surface, routeClass(method, path));
  } catch { /* Binding initialization should leave routing available. */ }
  return unchanged;
}

function recordResponses(dataset: AnalyticsEngineDataset, ctx: ExecutionContext, surface: Surface, route: string): Responder {
  const start = performance.now();
  return (response: Response, service?: Service) => {
    try {
      const point: AnalyticsEngineDataPoint = {
        indexes: [surface],
        blobs: [service ? serviceEntrypoints[service] : "front", route, statusGroups[Math.floor(response.status / 100)] ?? "other"],
        doubles: [performance.now() - start],
      };
      // The task receives fixed labels and elapsed time only. The original
      // response, including any stream or socket, goes straight to the caller.
      ctx.waitUntil(Promise.resolve().then(() => dataset.writeDataPoint(point)).catch(() => {}));
    } catch { /* Keep the response if the telemetry task cannot be scheduled. */ }
    return response;
  };
}
