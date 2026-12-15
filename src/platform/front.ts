import { canonicalSurface, routeNotFound, serviceFor, surfaceHosts, surfaceServices, type Service, type Surface } from "./routes";
import { observeFrontResponse, type FrontMetricsEnv } from "./telemetry";

type FrontEnv = Partial<Record<Service, Fetcher>> & FrontMetricsEnv;

export function frontFor(surface: Surface): ExportedHandler<FrontEnv> {
  return {
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      const respond = observeFrontResponse(env, ctx, surface, request.method, url.pathname);
      const host = surfaceHosts[surface];
      const alias = (surface === "staff" || surface === "trade") && url.hostname === `www.${host}`;
      if ((!alias && url.hostname !== host) || url.port || url.username || url.password) return respond(routeNotFound());
      if ((url.protocol === "http:" || url.protocol === "https:") && (alias || url.protocol === "http:")) {
        url.protocol = "https:";
        url.hostname = host;
        return respond(Response.redirect(url.href, 301));
      }
      if (canonicalSurface(url) !== surface) return respond(routeNotFound());
      const service = serviceFor(surface, url, request.method);
      if (!service || !(surfaceServices[surface] as readonly Service[]).includes(service)) return respond(routeNotFound());
      const binding = env[service];
      if (binding) {
        try {
          // Forward bodies, cookies, validators and upgrades without buffering.
          // Never follow a redirect across a binding or repeat a failed write here.
          return respond(await binding.fetch(new Request(request, { redirect: "manual" })), service);
        } catch { /* A binding failure can leave a write's outcome uncertain. */ }
      }
      return respond(new Response("Service unavailable. Check the current state before retrying.", {
        status: 503, headers: { "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" },
      }), service);
    },
  };
}
