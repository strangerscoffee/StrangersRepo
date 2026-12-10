import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

// Bike courier replies (the owner's request, 9 Dec 2026): Meta's webhook check, signed deliveries, matching a reply to
// its order, storing and announcing each reply once, and ignoring anyone but the courier.
const root = fileURLToPath(new URL("../", import.meta.url));
const { outputFiles } = await build({ stdin: { resolveDir: root, contents: `
  export * from './src/bikeCourier/replies';
  export * from './src/bikeCourier/connection';
  export * from './src/bikeCourier/connectionSchema';
  export * from './src/wholesale/bikeCourierOutboxSchema';
  export { buildSlackCourierReply } from './src/slackOrderText';` }, bundle: true, platform: "node", format: "esm", write: false });
const lib = await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
const { handleWhatsAppWebhook, handleBikeConnection, bikeCourierReplies, replyText, webhookVerifyToken, buildSlackCourierReply } = lib;

const hook = "https://admin.example.test/api/whatsapp/webhook";
const admin = { id: "boss", name: "Boss", role: "admin" };
const ORDER = "WS-" + "A".repeat(32), OTHER = "WS-" + "B".repeat(32);
let runtime, env, announced;

before(async () => {
  runtime = new Miniflare({ host: "127.0.0.1", port: 0, cf: false, telemetry: { enabled: false }, workers: [{ config: {
    name: "bike-replies", compatibilityDate: "2026-10-01", manifest: { modulesRoot: root, mainModule: "index.js", modules: {
      "index.js": { type: "esm", contents: 'export default { fetch() { return new Response("fixture"); } };' },
    } }, env: { DB: { type: "d1", name: "bike-replies" } },
  } }] });
  const DB = await runtime.getD1Database("DB", "bike-replies");
  await DB.batch([...lib.BIKE_CONNECTION_SCHEMA, ...lib.BIKE_OUTBOX_SCHEMA, ...lib.BIKE_REPLY_SCHEMA,
    "ALTER TABLE bike_courier_connection ADD COLUMN webhook_verified_at INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE bike_courier_connection ADD COLUMN subscribed_at INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE bike_courier_connection ADD COLUMN hours TEXT",
    "ALTER TABLE bike_courier_connection ADD COLUMN cancel_template TEXT NOT NULL DEFAULT 'strangers_bike_cancelled'",
    "ALTER TABLE bike_courier_connection ADD COLUMN cancel_verified INTEGER NOT NULL DEFAULT 0",
    "CREATE TABLE wholesale_preview (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL, PRIMARY KEY(kind,id))",
    "CREATE TABLE audit_log (id INTEGER PRIMARY KEY, at INTEGER, kind TEXT, actor TEXT, text TEXT)",
  ].map(s => DB.prepare(s)));
  await DB.prepare("UPDATE bike_courier_connection SET courier_number='+447700900200',opted_in=1 WHERE id=1").run();
  env = { DB, ADMIN_HOST: "admin.example.test", WHATSAPP_APP_ID: "101", WHATSAPP_LOGIN_CONFIG_ID: "102", WHATSAPP_BUSINESS_ACCOUNT_ID: "103",
    WHATSAPP_PHONE_NUMBER_ID: "104", WHATSAPP_APP_SECRET: "fixture-app-secret", WHATSAPP_TOKEN_KEY: Buffer.alloc(32, 17).toString("base64") };
});
after(async () => { await runtime?.dispose(); });

async function order(id, status, business, sentAgo = 60_000, providerId = "wamid.ready-" + id) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT OR REPLACE INTO wholesale_preview(kind,id,data,version,updated_at) VALUES('order',?,?,1,?)")
      .bind(id, JSON.stringify({ business, status, delivery: "Local bike delivery", preview: false }), now),
    env.DB.prepare(`INSERT OR REPLACE INTO bike_courier_notifications(order_id,kind,recipient,parameters,state,next_at,provider_id,created_at,updated_at)
      VALUES(?,'ready','+447700900200','[]','accepted',?,?,?,?)`).bind(id, now, providerId, now - sentAgo, now - sentAgo),
  ]);
}
beforeEach(async () => {
  announced = [];
  await env.DB.batch(["DELETE FROM bike_courier_replies", "DELETE FROM bike_courier_notifications", "DELETE FROM wholesale_preview"].map(s => env.DB.prepare(s)));
});

function message(fields) {
  return { from: "447700900200", id: "wamid.in-" + Math.random().toString(36).slice(2), timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "On my way" }, ...fields };
}
function delivery(messages, { phone = "104", secret = env.WHATSAPP_APP_SECRET, signature } = {}) {
  const body = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "103", changes: [{ field: "messages",
    value: { messaging_product: "whatsapp", metadata: { phone_number_id: phone }, messages } }] }] });
  const sig = signature ?? "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
  return new Request(hook, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": sig }, body });
}
const send = req => handleWhatsAppWebhook(req, env, undefined, async () => {}, async reply => { announced.push(reply); });

test("Meta's webhook check needs the verify token shown in Admin", async () => {
  const token = await webhookVerifyToken(env);
  assert.match(token, /^sc-[0-9a-f]{40}$/);
  const wrong = await send(new Request(`${hook}?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=12345`));
  assert.equal(wrong.status, 403);
  const right = await send(new Request(`${hook}?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=12345`));
  assert.equal(right.status, 200);
  assert.equal(await right.text(), "12345");
  const settings = await (await handleBikeConnection(new Request("https://admin.example.test/api/admin/wholesale/bike-courier"), env, "", admin)).json();
  assert.equal(settings.replies.verifyToken, token);
  assert.equal(settings.replies.webhookUrl, hook);
  assert.ok(settings.replies.verifiedAt > 0);
  // Only on the admin host.
  await assert.rejects(send(new Request(`https://staff.example.test/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=1`)), { status: 404 });
});

test("an unsigned or wrongly signed delivery is refused and nothing is stored", async () => {
  await order(ORDER, "Ready", "Kiosk");
  await assert.rejects(send(delivery([message()], { signature: "" })), { status: 401 });
  await assert.rejects(send(delivery([message()], { secret: "someone-else" })), { status: 401 });
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM bike_courier_replies").first()).n, 0);
  assert.equal(announced.length, 0);
});

test("a reply quoting a Ready message is matched to its order, stored and announced once", async () => {
  await order(ORDER, "Ready", "Kiosk");
  await order(OTHER, "Ready", "Deli");
  const reply = message({ context: { from: "447864336866", id: "wamid.ready-" + ORDER }, text: { body: "Accepted, there at 2" } });
  assert.equal((await send(delivery([reply]))).status, 200);
  assert.equal((await send(delivery([reply]))).status, 200); // Meta's retry
  assert.equal(announced.length, 1);
  assert.deepEqual({ ...announced[0], sentAt: 0 }, { messageId: reply.id, orderId: ORDER, matched: "reply", business: "Kiosk", text: "Accepted, there at 2", sentAt: 0 });
  const replies = await bikeCourierReplies(env, ORDER);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].text, "Accepted, there at 2");
  assert.equal((await bikeCourierReplies(env, OTHER)).length, 0);
});

test("without a quoted message, a reply goes to the only order waiting for him, and isn't guessed between two", async () => {
  await order(ORDER, "Ready", "Kiosk");
  await order(OTHER, "Dispatched", "Deli");
  await send(delivery([message({ text: { body: "👍" } })]));
  assert.equal(announced[0].orderId, ORDER);
  assert.equal(announced[0].matched, "only");
  await order(OTHER, "Ready", "Deli");
  await send(delivery([message({ text: { body: "Which one?" } })]));
  assert.equal(announced[1].orderId, null);
  assert.equal(announced[1].matched, "");
  // A Ready message over a day old isn't matched.
  await env.DB.prepare("DELETE FROM bike_courier_notifications").run();
  await order(ORDER, "Ready", "Kiosk", 25 * 3600_000);
  await send(delivery([message()]));
  assert.equal(announced[2].orderId, null);
  const list = await (await handleBikeConnection(new Request("https://admin.example.test/api/admin/wholesale/bike-courier/replies"), env, "replies", admin)).json();
  assert.equal(list.replies.length, 3);
  assert.deepEqual(list.replies.map(r => r.business).sort(), [null, null, "Kiosk"].sort());
});

test("messages from anyone but the courier, or to another number, are not stored", async () => {
  await order(ORDER, "Ready", "Kiosk");
  await send(delivery([message({ from: "447700900999" })]));
  await send(delivery([message()], { phone: "999" }));
  assert.equal((await env.DB.prepare("SELECT count(*) AS n FROM bike_courier_replies").first()).n, 0);
  assert.equal(announced.length, 0);
  const why = (await env.DB.prepare("SELECT text FROM audit_log WHERE kind='bike_courier_reply_ignored' ORDER BY id").all()).results.map(r => r.text);
  assert.match(why[0], /a number ending 999, not the courier's number \(ending 200\)/);
  assert.match(why[1], /sent to another WhatsApp number/);
  // Without an opted-in courier nothing is accepted either.
  await env.DB.prepare("UPDATE bike_courier_connection SET opted_in=0 WHERE id=1").run();
  await send(delivery([message()]));
  assert.equal(announced.length, 0);
  await env.DB.prepare("UPDATE bike_courier_connection SET opted_in=1 WHERE id=1").run();
});

test("other kinds of message are described in words, and failures to announce are logged", async () => {
  assert.equal(replyText({ type: "button", button: { text: "Accept" } }), "Accept");
  assert.equal(replyText({ type: "interactive", interactive: { button_reply: { title: "Accept" } } }), "Accept");
  assert.equal(replyText({ type: "reaction", reaction: { emoji: "👍" } }), "Reacted 👍");
  assert.equal(replyText({ type: "image", image: { caption: "Dropped off" } }), "Sent a photo: Dropped off");
  assert.equal(replyText({ type: "audio" }), "Sent a voice message");
  assert.equal(replyText({ type: "text", text: { body: "x".repeat(2000) } }).length, 1000);
  await order(ORDER, "Ready", "Kiosk");
  const res = await handleWhatsAppWebhook(delivery([message()]), env, undefined, async () => {}, async () => { throw new Error("Slack down"); });
  assert.equal(res.status, 200);
  const logged = await env.DB.prepare("SELECT text FROM audit_log WHERE kind='bike_courier_reply_failed'").first();
  assert.match(logged.text, /Slack down/);
});

test("the Slack post quotes him, escaped, with a link to the order", () => {
  const post = buildSlackCourierReply({ orderId: ORDER, business: "Kiosk <b>", matched: "reply", text: "On my way\n<@here>", sentAt: Date.UTC(2026, 11, 9, 14, 30) },
    "https://staff.example.test/orders#" + ORDER);
  assert.match(post.text, /The bike courier replied/);
  assert.match(post.text, /Kiosk &lt;b&gt;/);
  assert.match(post.text, /> On my way\n> &lt;@here&gt;/);
  assert.match(post.text, /<https:\/\/staff\.example\.test\/orders#WS-A+\|Open the order>/);
});

test("turning on replies subscribes the app to the WhatsApp account", async () => {
  // Connect with a stand-in token first.
  const token = "test-token-for-registered-bike-sender";
  const graph = async (input, init) => {
    const url = new URL(input), path = url.pathname.replace("/v27.0/", "");
    if (path === "debug_token") return Response.json({ data: { is_valid: true, app_id: "101", scopes: ["whatsapp_business_management", "whatsapp_business_messaging"] } });
    if (path === "103/phone_numbers") return Response.json({ data: [{ id: "104", display_phone_number: "+44 7864 336866" }] });
    if (path === "104/messages") {
      const body = JSON.parse(init.body);
      assert.equal(body.to, "447700900200");
      assert.equal(body.template.name, "strangers_bike_ready");
      assert.deepEqual(body.template.components[0].parameters.map(p => p.text)[0], "TEST");
      return Response.json({ messages: [{ id: "wamid.test" }] });
    }
    if (path === "103/subscribed_apps") {
      assert.equal(init.method, "POST");
      assert.equal(init.headers.authorization, "Bearer " + token);
      assert.equal(url.searchParams.get("appsecret_proof"), createHmac("sha256", env.WHATSAPP_APP_SECRET).update(token).digest("hex"));
      return Response.json({ success: true });
    }
    assert.fail("Unexpected provider route " + path);
  };
  const call = (route, body) => handleBikeConnection(new Request("https://admin.example.test/api/admin/wholesale/bike-courier/" + route,
    { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env, route, admin, graph);
  const { version } = await env.DB.prepare("SELECT version FROM bike_courier_connection WHERE id=1").first();
  await call("token", { token, ifVersion: version });
  const saved = await (await call("subscribe", {})).json();
  assert.ok(saved.replies.subscribedAt > 0);
  // Send a test message: only once the template is verified, at most once a minute, logged.
  await assert.rejects(call("test", {}), { status: 400 });
  await env.DB.prepare("UPDATE bike_courier_connection SET templates_verified=1,ready_template='strangers_bike_ready' WHERE id=1").run();
  assert.equal((await call("test", {})).status, 200);
  await assert.rejects(call("test", {}), { status: 429 });
  assert.match((await env.DB.prepare("SELECT text FROM audit_log WHERE kind='bike_courier_test'").first()).text, /ending 200/);
  await assert.rejects(handleBikeConnection(new Request("https://admin.example.test/api/admin/wholesale/bike-courier/subscribe", { method: "POST" }),
    env, "subscribe", { id: "s", name: "Staff", role: "manager" }, graph), { status: 403 });
});

test("admins change the collection hours; messages held for the old hours move to the new ones", async () => {
  const put = (body, user = admin) => handleBikeConnection(new Request("https://admin.example.test/api/admin/wholesale/bike-courier/hours",
    { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), env, "hours", user);
  const before = await (await handleBikeConnection(new Request("https://admin.example.test/api/admin/wholesale/bike-courier"), env, "", admin)).json();
  assert.equal(before.hoursSummary, "Mon–Thu 8am–4pm, Fri 8am–11am");
  const now = Date.now();
  await env.DB.prepare(`INSERT INTO bike_courier_notifications(order_id,kind,recipient,parameters,state,next_at,created_at,updated_at,detail)
    VALUES('WS-HELD','ready','+447700900200','[]','pending',?,?,?,'Held until the courier''s hours; eligible to send Mon 1 Jan, 08:00.')`).bind(now + 9e7, now, now).run();
  // Every day, all day: a held message is due now.
  const always = Array.from({ length: 7 }, () => ({ open: 0, close: 1440 }));
  await assert.rejects(put({ version: before.version, hours: always }, { id: "m", name: "Manager", role: "manager" }), { status: 403 });
  await assert.rejects(put({ version: before.version, hours: Array(7).fill(null) }), { status: 400 });
  await assert.rejects(put({ version: before.version - 1, hours: always }), { status: 409 });
  const saved = await (await put({ version: before.version, hours: always })).json();
  assert.equal(saved.hoursSummary, "Mon–Sun 12am–midnight");
  assert.equal(saved.version, before.version + 1);
  const held = await env.DB.prepare("SELECT next_at,detail FROM bike_courier_notifications WHERE order_id='WS-HELD'").first();
  assert.ok(held.next_at <= Date.now());
  assert.equal(held.detail, "");
  assert.match((await env.DB.prepare("SELECT text FROM audit_log WHERE kind='bike_courier_hours'").first()).text, /Mon–Sun/);
  await env.DB.prepare("DELETE FROM bike_courier_notifications WHERE order_id='WS-HELD'").run();
});
