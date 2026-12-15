import { json, readJson } from "../http";
import { observeRoyalMailPublicPage, type RoyalMailPageBrowser } from "../royalMailPublicPage";

interface TrackingEnv {
  ROYAL_MAIL_BROWSER?: RoyalMailPageBrowser;
  WORKER_VERSION?: WorkerVersionMetadata;
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    const browser = env.ROYAL_MAIL_BROWSER;
    if (request.method === "GET" && path === "/v1/ready") {
      return json({ ready: !!browser, version: env.WORKER_VERSION?.id ?? null }, browser ? 200 : 503);
    }
    if (request.method !== "POST" || path !== "/v1/observe") return new Response(null, { status: 404 });
    if (!browser) return new Response(null, { status: 503 });

    let input: unknown;
    try { input = await readJson(request, 256); }
    catch { return new Response(null, { status: 400 }); }
    if (!input || typeof input !== "object" || Array.isArray(input)) return new Response(null, { status: 400 });
    const { reference, useFormScript } = input as { reference?: unknown; useFormScript?: unknown };
    if (Object.keys(input).length !== 2 || typeof reference !== "string" || typeof useFormScript !== "boolean" ||
        globalThis.SCWholesalePreparation.royalMailTrackingNumber(reference) !== reference) {
      return new Response(null, { status: 400 });
    }
    return json(await observeRoyalMailPublicPage(browser, reference, { useFormScript }));
  },
} satisfies ExportedHandler<TrackingEnv>;
