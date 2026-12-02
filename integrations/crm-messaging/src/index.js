import { DurableObject } from "cloudflare:workers";
import { serve, serveAttempt } from "./service.js";

export class CrmProviderAttempt extends DurableObject {
  fetch(request) {
    return serveAttempt(request, this.env, this.ctx.storage);
  }
}

export default { fetch: serve };
