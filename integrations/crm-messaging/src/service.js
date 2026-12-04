import { deliverOnce } from "./attempt.js";
import { fcmReady, sendFcm } from "./fcm.js";
import { channels, deliveryItem, occasionsFor, origin, purposeOf, readJson } from "./protocol.js";
import { prepareTwilio, sendTwilio, twilioConfig } from "./twilio.js";

const json = (body, status = 200, retryAt) => Response.json(body, { status, headers: { "cache-control": "no-store",
  ...(retryAt ? { "retry-after": String(Math.max(1, Math.ceil((retryAt - Date.now()) / 1000))) } : {}) } });
const unavailable = status => json({ accepted: false }, status);
const maxRequestBytes = 24576;
const deliverPath = "/v1/deliver";
const marketingPushReady = env => env.FCM_MARKETING_OPT_OUT_READY === "true";

export function capabilities(env) {
  const ready = Object.fromEntries(channels.map(channel => {
    if (channel === "push") {
      const available = fcmReady(env) ? occasionsFor(channel).filter(item =>
        purposeOf(item) === "service" || marketingPushReady(env)).map(item => item.id) : [];
      return [channel, available];
    }
    const config = twilioConfig(env, channel);
    const available = config ? config.templates ? [...config.templates.keys()] : occasionsFor(channel).map(item => item.id) : [];
    return [channel, available];
  }));
  return { channels: Object.fromEntries(channels.map(channel => [channel, ready[channel].length > 0])), occasions: ready };
}

function requestPath(request) {
  const url = new URL(request.url);
  return url.origin === origin && !url.search ? url.pathname : "";
}

async function itemFromRequest(request, env) {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return { status: 415 };
  try {
    const body = await readJson(request, maxRequestBytes);
    const item = deliveryItem(body, request.headers.get("idempotency-key"), env.CRM_UNSUBSCRIBE_ORIGIN);
    return item ? { item, body } : { status: 422 };
  } catch (error) {
    return { status: error instanceof RangeError ? 413 : 400 };
  }
}

export async function serve(request, env) {
  const path = requestPath(request);
  if (path === "/v1/capabilities" && request.method === "GET") return json(capabilities(env));
  if (path !== deliverPath || request.method !== "POST") return unavailable(404);
  const parsed = await itemFromRequest(request, env);
  if (!parsed.item) return unavailable(parsed.status);
  try {
    const id = parsed.item.requestId;
    return await env.CRM_DELIVERY_ATTEMPTS.getByName(id).fetch(request.url, {
      method: "POST", headers: { "content-type": "application/json", "idempotency-key": id },
      body: JSON.stringify(parsed.body),
    });
  } catch {
    return unavailable(503);
  }
}

function prepare(env, item, fetcher) {
  if (item.channel === "push") {
    return fcmReady(env) && (item.purpose === "service" || marketingPushReady(env))
      ? () => sendFcm(env, item, fetcher) : { status: 403 };
  }
  const request = prepareTwilio(env, item);
  return request.status ? request : () => sendTwilio(request, fetcher);
}

export async function serveAttempt(request, env, storage, fetcher = fetch) {
  if (requestPath(request) !== deliverPath || request.method !== "POST") return unavailable(404);
  const parsed = await itemFromRequest(request, env);
  if (!parsed.item) return unavailable(parsed.status);
  try {
    const result = await deliverOnce(storage, parsed.item, item => prepare(env, item, fetcher));
    return json(result.body, result.status, result.retryAt);
  } catch {
    return unavailable(503);
  }
}
