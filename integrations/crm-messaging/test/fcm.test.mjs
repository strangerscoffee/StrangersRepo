import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { test } from "node:test";
import { fcmReady, sendFcm } from "../src/fcm.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  FCM_PROJECT_ID: "fixture-push",
  FCM_CLIENT_EMAIL: "crm-bridge@fixture-push.iam.gserviceaccount.com",
  FCM_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }),
};
const item = {
  destination: "prefix-opaque:" + "abc_-".repeat(38),
  subject: "Coffee is on the way",
  text: "Your order has been dispatched.",
  requestId: "crm-test-request-0001",
};
const oauth = "https://oauth2.googleapis.com/token";
const send = "https://fcm.googleapis.com/v1/projects/fixture-push/messages:send";
const token = () => Response.json({ token_type: "Bearer", access_token: "fixture.oauth-bearer" });
const acceptance = () => Response.json({ name: "projects/fixture-push/messages/0:12345678%abc012" });
async function rejectBeforeNetwork(config, notification) {
  let calls = 0;
  const result = await sendFcm(config, notification, async () => {
    calls++;
    return new Response(null, { status: 400 });
  });
  assert.equal(calls, 0, "Invalid inputs must not start a provider request");
  assert.equal(result.state, "rejected");
}

test("signs the OAuth grant and publishes only to the configured FCM project", async () => {
  assert.equal(fcmReady(env), true);
  const endpoints = [];
  const result = await sendFcm(env, item, async (url, options) => {
    endpoints.push(url);
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "manual");
    assert.ok(options.signal instanceof AbortSignal);
    if (url === oauth) {
      const form = new URLSearchParams(options.body);
      assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      const [head, payload, signature] = form.get("assertion").split(".");
      assert.deepEqual(JSON.parse(Buffer.from(head, "base64url")), { alg: "RS256", typ: "JWT" });
      const claims = JSON.parse(Buffer.from(payload, "base64url"));
      assert.equal(claims.iss, env.FCM_CLIENT_EMAIL);
      assert.equal(claims.scope, "https://www.googleapis.com/auth/firebase.messaging");
      assert.equal(claims.aud, oauth);
      assert.ok(Math.abs(claims.iat - Date.now() / 1_000) <= 5);
      assert.equal(claims.exp - claims.iat, 300);
      assert.equal(verify("RSA-SHA256", Buffer.from(`${head}.${payload}`), publicKey, Buffer.from(signature, "base64url")), true);
      assert.equal(options.headers.authorization, undefined);
      return token();
    }
    assert.equal(url, send);
    assert.equal(options.headers.authorization, "Bearer fixture.oauth-bearer");
    assert.deepEqual(JSON.parse(options.body), {
      message: { token: item.destination, notification: { title: item.subject, body: item.text } },
    });
    return acceptance();
  });
  assert.deepEqual(endpoints, [oauth, send]);
  assert.deepEqual(result, { state: "accepted", providerId: "fcm:" + Buffer.from("0:12345678%abc012").toString("base64url") });
});

test("requires complete credentials, an opaque destination and a bounded message body", async () => {
  for (const config of [{}, { ...env, FCM_PROJECT_ID: "fixture-push/../../" },
    { ...env, FCM_CLIENT_EMAIL: "fake@example.org" }, { ...env, FCM_PRIVATE_KEY: "broken" }]) {
    assert.equal(fcmReady(config), false);
    await rejectBeforeNetwork(config, item);
  }
  for (const invalid of [{ ...item, destination: "https://external.example/push" },
    { ...item, subject: "" }, { ...item, text: "é".repeat(2_048) }]) {
    await rejectBeforeNetwork(env, invalid);
  }
});

test("keeps marketing push off until the receiving client can display the signed opt-out", async () => {
  const unsubscribeUrl = "https://admin.staffstrangerscoffee.com/crm/unsubscribe?t=payload.signature";
  await rejectBeforeNetwork(env, { ...item, unsubscribeUrl });
  const ready = { ...env, FCM_MARKETING_OPT_OUT_READY: "true" };
  for (const invalid of ["https://outside.example/crm/unsubscribe?t=payload.signature",
    unsubscribeUrl + "&t=another.token", unsubscribeUrl + "#elsewhere",
    "https://admin.staffstrangerscoffee.com/crm/unsubscribe?preview=1"]) {
    await rejectBeforeNetwork(ready, { ...item, unsubscribeUrl: invalid });
  }
  const result = await sendFcm(ready, { ...item, unsubscribeUrl }, async (url, options) => {
    if (url === oauth) return token();
    assert.equal(url, send);
    assert.deepEqual(JSON.parse(options.body).message.data, { crm_unsubscribe_url: unsubscribeUrl });
    return acceptance();
  });
  assert.equal(result.state, "accepted");
});

test("rejects incomplete or refused authentication without attempting notification delivery", async () => {
  for (const response of [() => Response.json({ token_type: "Bearer", access_token: "invalid\nheader" }),
    () => new Response(null, { status: 403 }), () => { throw new Error("Connection lost"); }]) {
    const endpoints = [];
    const result = await sendFcm(env, item, async url => {
      endpoints.push(url);
      return response();
    });
    assert.deepEqual(endpoints, [oauth]);
    assert.equal(result.state, "rejected");
    assert.equal(result.status, 403);
    assert.equal(result.providerId, undefined);
  }
});

test("push quota refusals retain the provider's wait at either the token or delivery step", async () => {
  for (const limitedAt of [oauth, send]) {
    const calls = [];
    const now = Date.now();
    const outcome = await sendFcm(env, item, async url => {
      calls.push(url);
      return url === limitedAt ? new Response(null, { status: 429, headers: { "retry-after": "900" } }) : token();
    });
    assert.deepEqual(calls, limitedAt === oauth ? [oauth] : [oauth, send]);
    assert.equal(outcome.status, 429);
    assert.ok(outcome.retryAt >= now + 900_000);
  }
});

test("never resubmits a notification when acceptance cannot be established", async () => {
  for (const [expected, response] of [
    ["rejected", () => new Response(null, { status: 400 })],
    ["rejected", () => new Response(null, { status: 429 })],
    ["unknown", () => new Response(null, { status: 503 })],
    ["unknown", () => new Response(null, { status: 200 })],
    ["unknown", () => Response.json({ name: "projects/other-project/messages/0:123" })],
    ["unknown", () => { throw new DOMException("Timeout", "TimeoutError"); }],
  ]) {
    const endpoints = [];
    const result = await sendFcm(env, item, async url => {
      endpoints.push(url);
      return url === oauth ? token() : response();
    });
    assert.deepEqual(endpoints, [oauth, send]);
    assert.equal(result.state, expected);
    assert.equal(result.providerId, undefined);
  }
});
