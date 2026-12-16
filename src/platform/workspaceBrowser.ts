import type { App } from "../hosts";

// Only called after a verified, signed-in staff proof. Browser figures are
// untrusted and kept out of the authoritative route latency series.
export function workspaceBrowser(dataset: AnalyticsEngineDataset, req: Request, app: App, response: Response) {
  try {
    if (!response.ok || req.method !== "GET" || req.headers.get("x-sc-session-check") !== "1" ||
        !["admin", "diary", "rota"].includes(app) || req.headers.get("sec-gpc") === "1" ||
        /^(1|yes)$/i.test(req.headers.get("dnt") ?? "")) return;
    const site = req.headers.get("sec-fetch-site"), origin = req.headers.get("origin");
    if ((site && site !== "same-origin") || (origin && origin !== new URL(req.url).origin)) return;

    response.headers.set("x-sc-workspace-metrics", "1");
    const sample = req.headers.get("x-sc-workspace-sample");
    // Four 8ms time buckets and three counts, with no free text.
    if (!sample || sample.length > 40 || !/^1(?:\.\d{1,4}){7}$/.test(sample)) return;
    const values = sample.split(".").slice(1).map(Number);
    if (values.some((x, i) => x > (i < 4 ? 7500 : 255)) || values[5] > values[4]) return;
    const surface = app === "diary" && req.headers.get("x-sc-order-access") === "1" ? "orders" : app;
    dataset.writeDataPoint({
      indexes: ["browser"], blobs: [surface, "v1"],
      doubles: values.map((x, i) => i < 4 ? x * 8 : x),
    });
  } catch { /* Observability must never delay or break an identity check. */ }
}
