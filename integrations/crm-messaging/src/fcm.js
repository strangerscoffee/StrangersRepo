import { checkedUnsubscribe, readJson, throttled } from "./protocol.js";

const OAUTH_URL = "https://oauth2.googleapis.com/token";
const FCM_ORIGIN = "https://fcm.googleapis.com";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const STEP_TIMEOUT_MS = 4_000;
const MAX_MESSAGE_BYTES = 4_096;
const SIGNING_ALGORITHM = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const CLEAR_REJECTIONS = new Set([400, 404, 410, 413, 422]);
const encode = new TextEncoder();

function configuration(env) {
  const projectId = env?.FCM_PROJECT_ID;
  const clientEmail = env?.FCM_CLIENT_EMAIL;
  const pem = env?.FCM_PRIVATE_KEY;
  if (typeof projectId !== "string" || !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId) ||
      typeof clientEmail !== "string" || clientEmail.length > 254 ||
      !/^[a-z0-9][a-z0-9._-]*@(?:[a-z][a-z0-9-]*\.iam|developer)\.gserviceaccount\.com$/.test(clientEmail) ||
      typeof pem !== "string" || pem.length > 16_384) return null;

  const keyMatch = /^-----BEGIN PRIVATE KEY-----\r?\n([A-Za-z0-9+/=\r\n]+)\r?\n-----END PRIVATE KEY-----$/.exec(pem.trim());
  const key = keyMatch?.[1].replace(/[\r\n]/g, "");
  if (!key || key.length < 512 || key.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(key)) return null;
  return { projectId, clientEmail, key };
}

export function fcmReady(env) {
  return configuration(env) !== null;
}

const base64Url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const jsonPart = data => base64Url(encode.encode(JSON.stringify(data)));

async function assertion(config) {
  const pkcs8 = Uint8Array.from(atob(config.key), byte => byte.charCodeAt(0));
  const signingKey = await crypto.subtle.importKey("pkcs8", pkcs8, SIGNING_ALGORITHM, false, ["sign"]);
  if (signingKey.algorithm.modulusLength < 2048) throw new Error("Invalid push signing key");
  const iat = Math.floor(Date.now() / 1_000);
  const unsigned = jsonPart({ alg: "RS256", typ: "JWT" }) + "." + jsonPart({
    iss: config.clientEmail, scope: FCM_SCOPE, aud: OAUTH_URL, iat, exp: iat + 300,
  });
  const signature = await crypto.subtle.sign(SIGNING_ALGORITHM.name, signingKey, encode.encode(unsigned));
  return unsigned + "." + base64Url(new Uint8Array(signature));
}

async function accessToken(config, fetcher) {
  const body = new URLSearchParams({
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: await assertion(config),
  });
  const response = await fetcher(OAUTH_URL, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(STEP_TIMEOUT_MS),
    headers: { "content-type": "application/x-www-form-urlencoded" }, body,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return response.status === 429 ? throttled(response) : null;
  }
  const data = await readJson(response, 16_384);
  const token = data?.access_token;
  return typeof data?.token_type === "string" && data.token_type.toLowerCase() === "bearer" &&
    typeof token === "string" && token.length <= 4_096 && /^[A-Za-z0-9._~+/-]+={0,2}$/.test(token) ? token : null;
}

const rejected = (reason, status = 422) => ({ state: "rejected", reason, status });
const unknown = () => ({ state: "unknown", reason: "Push acceptance could not be confirmed." });

export async function sendFcm(env, item, fetcher = fetch) {
  const config = configuration(env);
  if (!config) return rejected("Push credentials are not configured.");
  const { destination, subject, text, unsubscribeUrl } = item ?? {};
  if (typeof destination !== "string" || !/^[A-Za-z0-9_:-]{16,4096}$/.test(destination) ||
      typeof subject !== "string" || !subject.trim() || typeof text !== "string" || !text.trim()) {
    return rejected("The push destination or notification is invalid.");
  }

  const message = { token: destination, notification: { title: subject, body: text } };
  if (unsubscribeUrl !== undefined) {
    const url = env.FCM_MARKETING_OPT_OUT_READY === "true" && checkedUnsubscribe(unsubscribeUrl, env.CRM_UNSUBSCRIBE_ORIGIN);
    if (!url) return rejected("The push client has no verified marketing opt-out action.");
    message.data = { crm_unsubscribe_url: url };
  }
  const payload = JSON.stringify({ message });
  if (encode.encode(payload).length > MAX_MESSAGE_BYTES) return rejected("The push notification is too large.");

  let token;
  try {
    token = await accessToken(config, fetcher);
  } catch {
    // Authentication happens before any notification submission and cannot deliver a message.
  }
  if (!token) return rejected("Push authentication could not be completed.", 403);
  if (typeof token !== "string") return token;

  try {
    const response = await fetcher(`${FCM_ORIGIN}/v1/projects/${config.projectId}/messages:send`, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(STEP_TIMEOUT_MS),
      headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: payload,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 429) return throttled(response);
      if ([401, 403].includes(response.status)) return rejected("Push authentication was refused.", 403);
      return CLEAR_REJECTIONS.has(response.status) ? rejected("The push provider refused the notification.") : unknown();
    }
    const data = await readJson(response, 16_384);
    const match = typeof data?.name === "string" && /^projects\/([a-z0-9-]+)\/messages\/([A-Za-z0-9_:.%-]{1,110})$/.exec(data.name);
    if (match && match[1] === config.projectId) {
      // FCM v1 message identifiers can include a percent sign. Keep an opaque identifier for the bridge.
      return { state: "accepted", providerId: "fcm:" + base64Url(encode.encode(match[2])) };
    }
  } catch { /* The request may have reached FCM. Never submit it again on this result. */ }
  return unknown();
}
