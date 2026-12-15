import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "../http";
import application from "../index";
import { canonicalSurface, routeNotFound, serviceFor, type Service } from "./routes";

export { ConsumerEditorStore, LiveHub, QuickBooksReceiptAlarm } from "../index";

abstract class BoundApplication extends WorkerEntrypoint<Env> {
  protected abstract service: Service;

  fetch(request: Request) {
    const url = new URL(request.url);
    const surface = canonicalSurface(url);
    if (!surface || serviceFor(surface, url, request.method) !== this.service) return routeNotFound();
    // Every binding uses the existing request pipeline, including fresh access
    // checks, transaction boundaries and post-commit work.
    return application.fetch(request, this.env, this.ctx);
  }
}

export class PlatformCoreV1 extends BoundApplication { protected service = "CORE" as const; }
export class WorkforceV1 extends BoundApplication { protected service = "WORKFORCE" as const; }
export class TradeV1 extends BoundApplication { protected service = "TRADE" as const; }
export class CrmV1 extends BoundApplication { protected service = "CRM" as const; }
export class ConsumerV1 extends BoundApplication { protected service = "CONSUMER" as const; }

export default {
  fetch: routeNotFound,
  scheduled: application.scheduled,
  queue: application.queue,
};
