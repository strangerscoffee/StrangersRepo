interface AssetEnv { ASSETS: Fetcher }

// Existing pages retain their release's module graph. Independent files keep their URL across unrelated deploys.
// Local builds without a release manifest use the asset binding's ETag as a fingerprint.
const fingerprints = new WeakMap<Fetcher, Map<string, string>>();
type ReleaseAssets = {
  source: string;
  version?: string;
  current: string;
  files: string[];
  byContent?: Record<string, string>;
  byGraph?: Record<string, string>;
  byAdmin?: Record<string, string>;
};
type PublishedAssets = {
  id: string;
  source: string;
  version?: string;
  files: Set<string>;
  byContent: Map<string, string>;
  byGraph: Map<string, string>;
  byAdmin: Map<string, string>;
};
const releases = new WeakMap<Fetcher, PublishedAssets | null>();
async function currentRelease(env: AssetEnv, url: URL) {
  const cached = releases.get(env.ASSETS);
  if (cached !== undefined) return cached;
  const manifest = await env.ASSETS.fetch(new Request(new URL("/_releases/manifest.json", url)));
  const release = manifest.ok ? await manifest.json<ReleaseAssets>() : null;
  if (!release) await manifest.body?.cancel();
  const result = release ? {
    id: release.current, source: release.source, version: release.version, files: new Set(release.files),
    byContent: new Map(Object.entries(release.byContent ?? {})),
    byGraph: new Map(Object.entries(release.byGraph ?? {})),
    byAdmin: new Map(Object.entries(release.byAdmin ?? {})),
  } : null;
  // Local development has no manifest. A temporary binding failure should be retried on the next page.
  if (result || manifest.status === 404) releases.set(env.ASSETS, result);
  return result;
}
/** The commit these files were built from, or null in a local run. */
export async function releaseSource(env: AssetEnv, url: URL): Promise<string | null> {
  const source = (await currentRelease(env, url).catch(() => null))?.source ?? "";
  return /^[a-f0-9]{40}$/.test(source) ? source : null;
}
async function fingerprint(env: AssetEnv, url: URL, path: string): Promise<string | null> {
  let cache = fingerprints.get(env.ASSETS);
  if (!cache) fingerprints.set(env.ASSETS, cache = new Map());
  if (cache.has(path)) return cache.get(path)!;
  const res = await env.ASSETS.fetch(new Request(new URL(path, url), { method: "HEAD" }));
  const tag = res.ok ? (res.headers.get("etag") || "").replace(/[^A-Za-z0-9]/g, "").slice(0, 16) : "";
  await res.body?.cancel();
  if (!tag) return null;
  cache.set(path, tag);
  return tag;
}
/** A page (HTML) with its own scripts and stylesheets linked by fingerprint. */
export function withFingerprints(
  res: Response, env: AssetEnv, url: URL, aliases?: ReadonlyMap<string, string>, options?: { includeVersion?: boolean; assetProfile?: "admin" },
): Response {
  if (!res.ok || !res.body || !(res.headers.get("content-type") || "").includes("text/html")) return res;
  const release = currentRelease(env, url).catch(() => null);
  const pin = (attr: string, extensions = /\.(js|css)$/) => ({
    async element(e: Element) {
      const v = e.getAttribute(attr);
      if (!v || !/^\/[^/?#]*(\/[^/?#]+)*$/.test(v) || !extensions.test(v)) return;
      const published = await release;
      if (published?.files.has(v)) {
        const profileId = options?.assetProfile === "admin" ? published.byAdmin.get(v) : undefined;
        const contentId = profileId ?? published.byGraph.get(v) ?? published.byContent.get(v);
        const stableId = contentId && /^[a-f0-9]{20}$/.test(contentId) ? contentId : null;
        // The standalone reporter stays reachable when a page outlives its archived module graph.
        if (v !== "/errors.js" || stableId) {
          e.setAttribute(attr, v === "/errors.js" ? v + "?v=" + stableId : "/_releases/" + (stableId ?? published.id) + v);
          return;
        }
      }
      // Font preloads remain canonical in development and when serving a legacy graph.
      if (v.endsWith(".woff2")) return;
      const tag = await fingerprint(env, url, aliases?.get(v) ?? v);
      if (tag) e.setAttribute(attr, `${v}?v=${tag}`);
    },
  });
  return new HTMLRewriter().on("head", { async element(element) {
    const published = await release;
    if (published && /^[a-f0-9]{40}$/.test(published.source)) {
      element.prepend(`<meta name="sc-release" content="${published.source}">`, { html: true });
      if (options?.includeVersion && typeof published.version === "string" && /^\d{4}\.\d{2}\.\d{2}\.\d{4}$/.test(published.version)) {
        element.prepend(`<meta name="sc-version" content="${published.version}">`, { html: true });
      }
    }
  } }).on("script[src]", pin("src"))
    .on('link[rel="stylesheet"][href]', pin("href"))
    .on('link[rel="modulepreload"][href], link[rel="preload"][as="script"][href], link[rel="preload"][as="style"][href]', pin("href"))
    .on('link[rel="preload"][as="font"][href]', pin("href", /\.woff2$/))
    .transform(res);
}

/** A file from public/. Fingerprinted ones (?v=) are kept for a year; otherwise scripts and styles for a minute, then
 * checked again, and images and fonts for a day. */
export async function staticFile(req: Request, env: AssetEnv, p: string): Promise<Response> {
  const res = await env.ASSETS.fetch(req);
  if (!res.ok || !/\.(js|css|svg|png|ico|webp|woff2|webmanifest)$/.test(p)) return res;
  const out = new Response(res.body, res);
  const url = new URL(req.url);
  const pinned = url.pathname.startsWith("/_releases/") || url.searchParams.has("v");
  out.headers.set("cache-control", pinned ? "private, max-age=31536000, immutable" : /\.(svg|png|ico|webp|woff2)$/.test(p) ? "private, max-age=86400" : "private, max-age=60, must-revalidate");
  return out;
}

export const noStore = (res: Response) => {
  const out = new Response(res.body, res);
  out.headers.set("cache-control", "private, no-store");
  out.headers.delete("etag"); out.headers.delete("last-modified");
  return out;
};
export function pageRequest(req: Request, target: URL | string = req.url): Request {
  const fresh = new Request(target, req);
  fresh.headers.delete("if-none-match");
  fresh.headers.delete("if-modified-since");
  return fresh;
}
