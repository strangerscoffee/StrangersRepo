import { type Env, json } from "./http";
import { ensureSchema } from "./schema";
import { siteOrigins } from "./staging";

export const RETAIL_SITES_ORIGIN = "https://strangers-coffee-retail-demo.magicloom512.chatgpt.site";
const PREVIEW_ORIGIN = siteOrigins.shop;
const KEY_NAME = "retail_service_v1";
const SERVICE_VERSION = "STRANGERS-RETAIL-SERVICE-V1";
const MAX_BODY_BYTES = 32 * 1024;
const ACCOUNT_API = /^\/api\/account(?:\/orders)?$/;
const ADMIN_API = /^\/api\/control\/consumer(?:\/settings|\/crm(?:\/support(?:\/(?:statuses|HELP-[A-F0-9]{8}))?)?|\/contacts|\/collection(?:\/[a-z0-9-]{1,40})?|\/orders(?:\/SC-[A-F0-9]{8})?|\/products(?:\/[a-z0-9][a-z0-9-]{0,99})?|\/product-photos(?:\/[a-f0-9]{64})?|\/support(?:\/HELP-[A-F0-9]{8})?)?$/;
const AUTH_API = /^\/consumer-auth-service\/(?:register|setup|login|forgot|reset|logout)$/;
const ORDER_API = /^\/consumer-orders-service\/orders(?:\/SC-[A-F0-9]{8})?$/;
const SUPPORT_API = /^\/consumer-support-service\/message$/;
const BRIDGE_API = /^\/consumer-bridge\/(?:exchange|revoke|session|availability|catalogue|collection|product-photos\/[a-f0-9]{64})$/;
export const PRODUCT_UPLOAD_LIMIT = 310 * 1024;
const ENCODED_SECRET = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const encoder = new TextEncoder();

interface KeyMaterial {
  publicKey: JsonWebKey;
  signingKey: CryptoKey;
  clientKey: CryptoKey;
}

interface RequestOptions {
  method: string;
  body?: string;
  client?: string | null;
  session?: string | null;
  signal?: AbortSignal;
}

// Save only completed key imports. Cloudflare I/O belongs to the current request.
const keyCache = new WeakMap<Env["DB"], KeyMaterial>();
const boundKeys = new WeakMap<Env, { fingerprint: string; material: KeyMaterial }>();
const invalidKey = () => new Error("Invalid retail service key material.");

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeSecret(value: string): Uint8Array<ArrayBuffer> {
  if (!ENCODED_SECRET.test(value)) throw new Error("Invalid retail service key material.");
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=";
  return Uint8Array.from(atob(padded), character => character.charCodeAt(0));
}

async function loadKey(env: Env): Promise<KeyMaterial> {
  // A private Worker secret lets this service start during a D1 outage or a
  // staff schema upgrade. Never silently change signing identity on an error.
  const bound = env.RETAIL_SERVICE_SIGNING_KEY;
  if (bound !== undefined) {
    if (typeof bound !== "string" || bound.length > 2048) throw invalidKey();
    const fingerprint = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(bound))));
    const previous = boundKeys.get(env);
    if (previous?.fingerprint === fingerprint) return previous.material;
    const material = await importMaterial(bound).catch(() => { throw invalidKey(); });
    boundKeys.set(env, { fingerprint, material });
    return material;
  }
  const cached = keyCache.get(env.DB);
  if (cached) return cached;

  const find = () => env.DB.prepare("SELECT v FROM secrets WHERE k = ?").bind(KEY_NAME).first<{ v: string }>();
  // An existing service key is independent of every workforce migration.
  // Only a local first install may create a key on a request. A production
  // restore without the original key must never become a new authority.
  let row = await find().catch(error => {
    if (/no such table:\s*(?:main\.)?secrets\b/i.test(String(error))) return null;
    throw error;
  });
  if (!row && env.SCHEMA_DEPLOY_ONLY === "1") throw new Error("The retail service key is unavailable.");
  if (!row) {
    await ensureSchema(env);
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    if (!("privateKey" in pair) || !pair.privateKey) throw new Error("Could not create the retail service key.");
    const privateKey = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const clientSalt = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    await env.DB.prepare("INSERT OR IGNORE INTO secrets (k, v) VALUES (?, ?)")
      .bind(KEY_NAME, JSON.stringify({ privateKey, clientSalt })).run();
    row = await find();
  }
  if (!row) throw new Error("The retail service key is unavailable.");

  const material = await importMaterial(row.v).catch(() => { throw invalidKey(); });
  keyCache.set(env.DB, material);
  return material;
}

async function importMaterial(value: string): Promise<KeyMaterial> {
  const { privateKey, clientSalt } = JSON.parse(value) as { privateKey: JsonWebKey; clientSalt: string };
  const { kty, crv, x, y, d } = privateKey;
  if (kty !== "EC" || crv !== "P-256" || !x || !y || !d || ![x, y, d].every(v => ENCODED_SECRET.test(v))) throw invalidKey();
  const publicKey = { kty, crv, x, y };
  const algorithm = { name: "ECDSA", namedCurve: "P-256" };
  const [signingKey, clientKey, verifyingKey] = await Promise.all([
    crypto.subtle.importKey("jwk", privateKey, algorithm, false, ["sign"]),
    crypto.subtle.importKey("raw", decodeSecret(clientSalt), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
    crypto.subtle.importKey("jwk", publicKey, algorithm, false, ["verify"]),
  ]);
  // Check a rotation before advertising its public identity or signing traffic.
  const signature = { name: "ECDSA", hash: "SHA-256" };
  const proof = encoder.encode(SERVICE_VERSION);
  const sample = await crypto.subtle.sign(signature, signingKey, proof);
  if (!await crypto.subtle.verify(signature, verifyingKey, sample, proof)) throw invalidKey();
  return { publicKey, signingKey, clientKey };
}

export async function retailServicePublicKey(env: Env): Promise<Response> {
  return json({ key: (await loadKey(env)).publicKey });
}

function retailServiceUrl(path: string): URL {
  const url = new URL(path, RETAIL_SITES_ORIGIN);
  if (url.origin !== RETAIL_SITES_ORIGIN || path !== url.pathname + url.search
      || ![ACCOUNT_API, ADMIN_API, AUTH_API, ORDER_API, SUPPORT_API, BRIDGE_API].some(pattern => pattern.test(url.pathname))) {
    throw new Error("Invalid retail service destination.");
  }
  return url;
}

export async function retailServiceRequest(env: Env, path: string, { method, body, client, session, signal }: RequestOptions): Promise<Response> {
  const url = retailServiceUrl(path);
  const content = encoder.encode(body ?? "");
  const limit = method === "POST" && path === "/api/control/consumer/product-photos" ? PRODUCT_UPLOAD_LIMIT : MAX_BODY_BYTES;
  if (content.byteLength > limit || session && !ENCODED_SECRET.test(session)) {
    throw new Error("Invalid retail service request.");
  }
  const ip = client && /^[0-9a-f:.]{3,45}$/i.test(client) ? client.toLowerCase() : "unavailable";
  signal?.throwIfAborted();
  const { signingKey, clientKey } = await loadKey(env);
  signal?.throwIfAborted();
  const [digest, clientDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", content),
    crypto.subtle.sign("HMAC", clientKey, encoder.encode(ip)),
  ]);
  const time = String(Math.floor(Date.now() / 1000));
  const nonce = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const clientId = base64Url(new Uint8Array(clientDigest));
  const bodyDigest = base64Url(new Uint8Array(digest));
  const origin = method === "GET" || method === "HEAD" ? "" : PREVIEW_ORIGIN;
  const input = [SERVICE_VERSION, method, url.origin, path, time, nonce, clientId, session ?? "", origin, bodyDigest].join("\n");
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signingKey, encoder.encode(input));
  const headers = new Headers({
    accept: "application/json",
    "x-strangers-service-time": time,
    "x-strangers-service-nonce": nonce,
    "x-strangers-service-client": clientId,
    "x-strangers-service-digest": bodyDigest,
    "x-strangers-service-signature": base64Url(new Uint8Array(signature)),
  });
  if (session) headers.set("authorization", "Bearer " + session);
  if (origin) headers.set("origin", origin);
  if (body !== undefined) headers.set("content-type", "application/json");
  return fetch(url, { method, headers, body, redirect: "manual", signal: signal ?? AbortSignal.timeout(8000) });
}
