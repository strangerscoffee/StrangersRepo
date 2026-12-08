import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { admin, retail, wholesale, startEditorFixture } from "./editor-integration-fixture.mjs";

const base = "/api/admin/crm";
const diary = "https://staffstrangerscoffee.com";
const serviceName = "local-crm-source";
const sourceStatus = "https://crm-fixture.invalid/status";
const consumerId = "crm-consumer-a";
const businessId = "crm-wholesale-a";
const sharedAddress = "same-contact@example.invalid";
const privateMarker = "fixture-address-never-copy";
const orderedAt = Date.now() - 24 * 60 * 60 * 1000;
const consumer = {
  externalId: consumerId,
  name: "Fixture Consumer",
  email: sharedAddress,
  status: "active",
  orderCount: 1,
  lastOrderAt: orderedAt,
  netPaidPence: 2800,
  outstandingPence: 400,
  address: privateMarker,
  orders: [{ reference: "SC-0000C001", at: orderedAt, status: "completed", totalPence: 2800,
    netPaidPence: 2800, payment: "paid", test: false, shippingAddress: privateMarker }],
};
const sourceWorker = `
const calls = [];
let breakNextGeneration = false;
export default { async fetch(request) {
  const url = new URL(request.url);
  if (url.href === ${JSON.stringify(sourceStatus)}) {
    if (request.method === 'POST') breakNextGeneration = true;
    return Response.json(calls);
  }
  const signed = Boolean(request.headers.get('x-strangers-service-signature'));
  const forwardedCredentials = request.headers.has('cookie') || request.headers.has('authorization');
  calls.push({method: request.method, path: url.pathname, limit: url.searchParams.get('limit'), signed, forwardedCredentials});
  if (url.origin === 'https://strangers-coffee-retail-demo.magicloom512.chatgpt.site' &&
      url.pathname === '/api/control/consumer/crm' && request.method === 'GET' && signed && !forwardedCredentials) {
    if (breakNextGeneration && url.searchParams.has('after')) {
      return Response.json({reason: 'fixture-upstream-private-error'}, {status: 503});
    }
    const profile = ${JSON.stringify(consumer)};
    if (breakNextGeneration) profile.name = 'Partially refreshed name';
    return Response.json({schemaVersion: 1, mode: "preview", profiles: [profile], nextCursor: breakNextGeneration ? profile.externalId : null});
  }
  return new Response(null, {status: 404});
} };
`;

let fixture, manager, source;

const cookieOf = response => response.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value))?.split(";")[0];

function request(path, method = "GET", body, cookie = fixture.cookie, origin = admin, headers) {
  return fixture.request(origin, base + path, method, body, cookie, headers);
}

async function successful(response) {
  const body = await response.text();
  assert.ok(response.ok, `${response.status}: ${body}`);
  return JSON.parse(body);
}

before(async () => {
  fixture = await startEditorFixture({ retailWorker: { config: {
    name: serviceName, compatibilityDate: "2026-10-01",
    manifest: { mainModule: "crm-source.mjs", modules: { "crm-source.mjs": { type: "esm", contents: sourceWorker } } },
  } } });
  source = await fixture.runtime.getWorker(serviceName);
  const account = { name: "CRM Test Manager", username: "crm.test.manager", role: "manager", password: "temporary-password" };
  await successful(await fixture.request(admin, "/api/admin/users", "POST", account, fixture.cookie));
  const login = await fixture.request(diary, "/api/auth/change", "POST", {
    username: account.username, password: account.password, newPassword: "manager-fixture-password",
  });
  manager = cookieOf(login);
  assert.ok(manager);

  const db = await fixture.runtime.getD1Database("DB");
  const seed = db.prepare("INSERT INTO wholesale_preview (kind,id,data,version,updated_at) VALUES (?,?,?,1,?)");
  await db.batch([
    seed.bind("customer", businessId, JSON.stringify({ business: "Fixture Wholesale", email: sharedAddress,
      contact: "Business Contact", status: "Active", address: privateMarker, phone: privateMarker }), orderedAt),
    seed.bind("order", "WS-0000000000000000000000000000C001", JSON.stringify({ customerId: businessId,
      business: "Fixture Wholesale", status: "Dispatched", totalPence: 12000, createdAt: orderedAt, preview: false,
      deliveryAddress: privateMarker }), orderedAt),
    seed.bind("order", "WS-0000000000000000000000000000C002", JSON.stringify({ customerId: businessId,
      business: "Fixture Wholesale", status: "Dispatched", totalPence: 990099, createdAt: orderedAt, preview: true }), orderedAt),
  ]);
});

after(async () => fixture?.stop());

const switchFeature = (id, enabled, revision) => request("/features/" + id, "PUT", { enabled, revision });

test("every CRM switch starts off and only an Admin on the Admin origin can change it", async () => {
  const { features } = await successful(await request("/features"));
  const extensions = ["access","ledger","shipping","tab","rules","buying","support"];
  for (const id of extensions) assert.ok(features.some(f => f.id === "account." + id), id);
  assert.equal(features.length, 48);
  assert.ok(features.every(f => !f.enabled && !f.effective && f.revision === 0 && f.changedAt === null));
  assert.equal(new Set(features.map(f => f.id)).size, features.length);
  const path = "/features/workspace", body = { enabled: true };
  assert.equal((await request(path, "PUT", body, "")).status, 401);
  assert.equal((await request(path, "PUT", body, manager)).status, 403);
  for (const origin of [diary, retail, wholesale]) assert.equal((await request(path, "PUT", body, fixture.cookie, origin)).status, 404);
  assert.equal((await request(path, "PUT", body, fixture.cookie, admin, { origin: retail })).status, 403);
  assert.equal((await switchFeature("unknown", true)).status, 404);
  assert.equal((await switchFeature("workspace", "true")).status, 400);
  for (const route of ["/overview", "/customers", "/followups", "/messages", "/activity", "/segments", "/drafts", "/health"]) {
    const result = await request(route);
    assert.equal(result.status, 409, route);
    assert.equal((await result.json()).code, "crm_feature_off");
  }
  assert.equal((await request("/sync", "POST", {})).status, 409);
  assert.deepEqual(await (await source.fetch(sourceStatus)).json(), []);
  const db = await fixture.runtime.getD1Database("DB");
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM crm_delivery_outbox").first("n"), 0);
  let settings = await successful(await switchFeature("customers", true, 0));
  const find = (list, id) => list.features.find(f => f.id === id);
  assert.equal(find(settings, "customers").enabled, true);
  assert.equal(find(settings, "customers").effective, false);
  assert.equal(find(settings, "workspace").enabled, false);
  settings = await successful(await switchFeature("workspace", true, 0));
  assert.deepEqual(settings.features.filter(f=>f.effective).map(f=>f.id).sort(), ["customers", "workspace"]);
  const stale = await switchFeature("workspace", false, 0);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "crm_feature_changed");
  const unchanged = await successful(await switchFeature("workspace", true, 1));
  assert.equal(find(unchanged, "workspace").revision, 1);
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE kind='crm'").first("n"), 2);
  for (const id of ["overview", "insights", "sources.consumer", "sources.wholesale", "segments", "drafts"]) {
    await successful(await switchFeature(id, true));
  }
});

test("CRM data and writes require an administrator on the admin host", async () => {
  assert.equal((await request("/overview", "GET", undefined, "")).status, 401);
  assert.equal((await request("/overview", "GET", undefined, manager)).status, 403);
  assert.equal((await request("/sync", "POST", {}, manager)).status, 403);
  for (const origin of [diary, retail, wholesale]) {
    assert.equal((await request("/overview", "GET", undefined, fixture.cookie, origin)).status, 404, origin);
  }
  for (const origin of [retail, "https://untrusted.example.invalid", "null"]) {
    assert.equal((await request("/sync", "POST", {}, fixture.cookie, admin, { origin })).status, 403, origin);
  }
  const overview = await request("/overview");
  assert.match(overview.headers.get("cache-control"), /\bno-store\b/);
  assert.equal(overview.status, 200);
});

test("source sync separates equal emails, strips unrelated data and preserves test payment status", async () => {
  await successful(await request("/sync", "POST", {}));
  const calls = await (await source.fetch(sourceStatus)).json();
  assert.ok(calls.length > 0, "the consumer source was read");
  for (const { limit, ...call } of calls) {
    assert.deepEqual(call, {
      method: "GET", path: "/api/control/consumer/crm", signed: true, forwardedCredentials: false,
    });
    assert.ok(Number(limit) > 0, "a batch limit is sent to the source");
  }

  const { customers } = await successful(await request("/customers"));
  assert.equal(customers.length, 2, "the consumer and business with the same email are separate profiles");
  const person = customers.find(row => row.source === "consumer");
  const business = customers.find(row => row.source === "wholesale");
  assert.ok(person && business);
  assert.notEqual(person.id, business.id);
  assert.equal(person.name, consumer.name);
  assert.equal(business.name, "Fixture Wholesale");
  assert.equal(business.orderCount, 1, "private test wholesale orders are excluded");

  const personDetail = await successful(await request("/customers/" + encodeURIComponent(person.id)));
  const businessDetail = await successful(await request("/customers/" + encodeURIComponent(business.id)));
  assert.doesNotMatch(JSON.stringify({ customers, personDetail, businessDetail }), new RegExp(privateMarker));
  const { customer } = personDetail;
  assert.equal(customer.permissions.marketing, "unverified");
  assert.equal(customer.netPaidPence, null);
  assert.equal(customer.outstandingPence, null);
  assert.equal(customer.insights.nextOrderAt, null);
  assert.deepEqual(customer.orders.map(order => [order.reference, order.payment, order.netPaidPence, order.test]), [
    ["SC-0000C001", "test", null, true],
  ]);
  assert.doesNotMatch(JSON.stringify(businessDetail), /990099|WS-0000000000000000000000000000C002/);
});

test("saved segments and drafts are durable, validated and isolated from commerce", async () => {
  const db = await fixture.runtime.getD1Database("DB");
  const commerce = () => db.prepare("SELECT kind,id,data,version FROM wholesale_preview ORDER BY kind,id").all();
  const before = await commerce();
  const assertList = async (path, key) => {
    const { [key]: rows } = await successful(await request(path));
    assert.ok(Array.isArray(rows));
    return rows;
  };
  const segmentBody = { name: "Coffee reorders", source: "consumer", rule: "customers" };
  assert.equal((await request("/segments", "POST", { ...segmentBody, rule: "anything-goes" })).status, 400);
  await successful(await request("/segments", "POST", segmentBody));
  const segment = (await assertList("/segments", "segments")).find(row => row.name === segmentBody.name);
  assert.ok(segment?.id);
  assert.equal(segment.source, "consumer");
  assert.equal(segment.rule, "customers");

  const draftBody = { segmentId: segment.id, subject: "Time to top up?", body: "Your usual coffee is ready when you are." };
  const missingSegment = await request("/drafts", "POST", { ...draftBody, segmentId: "missing-segment" });
  assert.equal(missingSegment.status, 404);
  const callsBefore = await (await source.fetch(sourceStatus)).json();
  const created = await successful(await request("/drafts", "POST", draftBody));
  assert.equal(created.eligibleCount, null, "a saved audience has no reviewed delivery count");
  const draft = (await assertList("/drafts", "drafts")).find(row => row.subject === draftBody.subject);
  assert.ok(draft?.id);
  assert.equal(draft.segmentId, segment.id);
  assert.equal(draft.body, draftBody.body);
  assert.equal(draft.eligibleCount, null);
  assert.deepEqual(await db.prepare("SELECT name,source,rule FROM crm_segments WHERE id=?").bind(segment.id).first(), segmentBody);
  assert.deepEqual(await db.prepare("SELECT segment_id AS segmentId,subject,body FROM crm_drafts WHERE id=?")
    .bind(draft.id).first(), draftBody);
  assert.equal((await request("/drafts/" + encodeURIComponent(draft.id) + "/send", "POST", {})).status, 404);
  assert.deepEqual((await commerce()).results, before.results);
  assert.deepEqual(await (await source.fetch(sourceStatus)).json(), callsBefore, "drafting does not contact the commerce provider");
});

test("segment save retries reuse the original record and never restore a deleted segment", async () => {
  const db = await fixture.runtime.getD1Database("DB");
  const path = "/segments";
  const segment = { name: "Replay-safe audience", source: "consumer", rule: "customers" };
  const requestId = crypto.randomUUID();
  const submit = (body, cookie) => request(path, "POST", body, cookie);
  const expectError = async (response, status, code) => {
    assert.equal(response.status, status);
    assert.equal((await response.json()).code, code);
  };
  const expectCreated = async response => {
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { id: requestId });
  };
  const audits = () => db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE kind='crm' AND text='Saved CRM segment'").first("n");
  const initialAudits = await audits();

  for (const invalidId of ["invalid", null, requestId + "\n"]) {
    assert.equal((await submit({ ...segment, requestId: invalidId })).status, 400);
  }
  assert.equal((await submit({ ...segment, requestId }, manager)).status, 403);
  const results = await Promise.all([
    submit({ ...segment, requestId }),
    submit({ ...segment, requestId: requestId.toUpperCase(), name: " " + segment.name + " " }),
  ]);
  for (const response of results) await expectCreated(response);
  await expectCreated(await submit({ ...segment, requestId }));
  assert.equal(await audits(), initialAudits + 1);
  assert.deepEqual(await db.prepare("SELECT name,source,rule FROM crm_segments WHERE id=?").bind(requestId).first(), segment);
  await expectError(await submit({ ...segment, requestId, name: "Different audience" }), 409, "segment_conflict");

  const other = { name: "CRM Second Admin", username: "crm.second.admin", role: "admin", password: "temporary-password" };
  await successful(await fixture.request(admin, "/api/admin/users", "POST", other, fixture.cookie));
  const login = await fixture.request(diary, "/api/auth/change", "POST", {
    username: other.username, password: other.password, newPassword: "second-admin-fixture-password",
  });
  const otherAdmin = cookieOf(login);
  assert.ok(otherAdmin);
  await expectError(await submit({ ...segment, requestId }, otherAdmin), 409, "segment_conflict");

  await successful(await switchFeature("segments", false));
  try {
    await expectError(await submit({ ...segment, requestId }), 409, "crm_feature_off");
  } finally {
    await successful(await switchFeature("segments", true));
  }

  const filler = db.prepare(`INSERT INTO crm_segments (id,name,source,rule,created_at,created_by)
    SELECT 'capacity-'||value,'Capacity fixture','all','customers',0,'fixture' FROM json_each(?)
    LIMIT (SELECT 100-COUNT(*) FROM crm_segments)`);
  await filler.bind(JSON.stringify(Array.from({ length: 100 }, (_, index) => index))).run();
  try {
    assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM crm_segments").first("n"), 100);
    await expectCreated(await submit({ ...segment, requestId }));
    await expectError(await submit({ ...segment, requestId: crypto.randomUUID() }), 409, "segment_limit");
  } finally {
    await db.prepare("DELETE FROM crm_segments WHERE id LIKE 'capacity-%'").run();
  }
  assert.equal(await audits(), initialAudits + 1);

  await successful(await request(path + "/" + requestId, "DELETE", {}));
  assert.deepEqual(await db.prepare("SELECT * FROM crm_deleted_segment_ids WHERE id=?").bind(requestId).first(), { id: requestId });
  await expectError(await submit({ ...segment, requestId }), 409, "segment_conflict");
  assert.equal(await db.prepare("SELECT 1 FROM crm_segments WHERE id=?").bind(requestId).first(), null);
  assert.equal(await audits(), initialAudits + 1);

  const freshRequestId = crypto.randomUUID();
  assert.deepEqual(await successful(await submit({ ...segment, requestId: freshRequestId })), { id: freshRequestId });
  const legacyIds = [];
  for (let i = 0; i < 2; i++) legacyIds.push((await successful(await submit(segment))).id);
  assert.equal(new Set([requestId, freshRequestId, ...legacyIds]).size, 4);
  assert.equal(await audits(), initialAudits + 4);
});

test("an incomplete source refresh leaves the completed directory available", async () => {
  await successful(await request("/sync", "POST", {}));
  await source.fetch(sourceStatus, { method: "POST" });
  await successful(await request("/sync", "POST", {}));
  const directory = await successful(await request("/customers"));
  assert.equal(directory.customers.find(row => row.source === "consumer")?.name, consumer.name);
  await successful(await request("/sync", "POST", {}));
  const overview = await successful(await request("/overview"));
  assert.equal(overview.sources.find(row => row.id === "consumer")?.state, "error");
  assert.doesNotMatch(JSON.stringify(overview), /fixture-upstream-private-error/);
  const after = await successful(await request("/customers"));
  assert.equal(after.customers.find(row => row.source === "consumer")?.name, consumer.name);
});

test("turning off consumer live mode hides an older live snapshot", async () => {
  const db = await fixture.runtime.getD1Database("DB");
  const setMode = mode => db.prepare("UPDATE crm_sources SET mode=? WHERE id='consumer'").bind(mode).run();
  await setMode("live");
  try {
    const directory = await successful(await request("/customers"));
    assert.ok(directory.customers.every(row => row.source !== "consumer"));
    assert.equal((await request("/customers/" + encodeURIComponent("consumer:" + consumerId))).status, 404);
    const overview = await successful(await request("/overview"));
    assert.equal(overview.sources.find(source => source.id === "consumer")?.count, 0);
  } finally {
    await setMode("preview");
  }
});

test("source switches immediately hide published snapshots and stop upstream requests", async () => {
  await successful(await switchFeature("sources.consumer", false));
  const calls = await (await source.fetch(sourceStatus)).json();
  const { customers } = await successful(await request("/customers"));
  assert.deepEqual(customers.map(item => item.source), ["wholesale"]);
  assert.equal((await request("/customers/" + encodeURIComponent("consumer:" + consumerId))).status, 404);
  const { sources } = await successful(await request("/health"));
  assert.equal(sources.find(s=>s.id==="consumer").state, "off");
  await successful(await request("/sync", "POST", {}));
  assert.deepEqual(await (await source.fetch(sourceStatus)).json(), calls);
  await successful(await switchFeature("sources.consumer", true));
  const db = await fixture.runtime.getD1Database("DB");
  await db.prepare("UPDATE crm_sources SET lease_token='fixture-active',lease_until=? WHERE id='consumer'").bind(Date.now()+10_000).run();
  await successful(await switchFeature("sync.schedule", false));
  assert.equal(await db.prepare("SELECT lease_token FROM crm_sources WHERE id='consumer'").first("lease_token"), "fixture-active");
  await successful(await switchFeature("sources.consumer", false));
  assert.equal(await db.prepare("SELECT lease_token FROM crm_sources WHERE id='consumer'").first("lease_token"), null);
});

test("mail templates require both switches and previewing cannot queue a message", async () => {
  await successful(await switchFeature("messages", true));
  const path = "/messages/preview?channel=email&occasion=refill";
  assert.equal((await request(path)).status, 409);
  await successful(await switchFeature("channel.email", true));
  assert.equal((await request(path)).status, 409);
  await successful(await switchFeature("occasion.refill", true));
  const preview = await successful(await request(path));
  assert.match(preview.html, /Strangers Coffee Company/i);
  assert.ok(preview.text && preview.subject);
  const suggestion = () => request("/drafts/suggest","POST",{segmentId:"all-customers",occasion:"general",channel:"email"});
  await successful(await switchFeature("occasion.general",true));
  assert.equal((await suggestion()).status,409);
  await successful(await switchFeature("drafts.assist",true));
  const copy = await successful(await suggestion());
  assert.ok(copy.subject && copy.body);
  assert.doesNotMatch(copy.body,/Priya|Unsubscribe|<html/i);
  const image = await fixture.request(admin, "/admin/crm-media/roastery.jpg");
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("cross-origin-resource-policy"), "cross-origin");
  assert.equal((await request("/features")).headers.get("cross-origin-resource-policy"), "same-origin");
  const db = await fixture.runtime.getD1Database("DB");
  assert.equal(await db.prepare("SELECT COUNT(*) AS n FROM crm_delivery_outbox").first("n"), 0);
  await successful(await switchFeature("workspace", false));
  const settings = await successful(await request("/features"));
  assert.ok(settings.features.every(item => !item.effective));
  assert.ok(settings.features.find(item => item.id === "channel.email").enabled);
  assert.equal((await request(path)).status, 409);
});
