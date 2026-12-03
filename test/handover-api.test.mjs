// Shop notes & handover (the owner's request, 3 Dec 2026): handover/<id> notes on Today, kept per site until cleared.
// Staff add notes and clear them in their own name, change only their own note's text and can't delete them.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startServer, SETUP_CODE } from "./harness.mjs";

let srv, ADMIN, A, B;
const cookieOf = (response) => (response.headers.getSetCookie().find((value) => /^sfbb_session=[\w-]/.test(value)) || "").split(";")[0];
async function request(method, path, body, cookie = ADMIN) {
  const headers = { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookie ? { cookie } : {}) };
  const response = await fetch(srv.base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json(), cookie: cookieOf(response) };
}
const db = (op, body, cookie = ADMIN) => request("POST", "/api/db/" + op, body, cookie);
async function account(name, username) {
  const created = await request("POST", "/api/admin/users", { name, username, role: "staff", password: "temporary-private-password" });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const login = await request("POST", "/api/auth/change", { username, password: "temporary-private-password", newPassword: username + "-own-password" }, null);
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { name, cookie: login.cookie, me: "web:" + name };
}

before(async () => {
  srv = await startServer({ writeLimit: 3000 });
  const setup = await request("POST", "/api/auth/setup", { name: "Handover Admin", username: "handover.admin", password: "handover-admin-password", code: SETUP_CODE }, null);
  assert.equal(setup.status, 200); ADMIN = setup.cookie;
  A = await account("Hand Alice", "hand.alice");
  B = await account("Hand Bob", "hand.bob");
});
after(async () => { await srv?.stop(); });

test("staff leave and clear handover notes in their own name, per site", async () => {
  const note = (who, text) => ({ text, day: "2026-12-03", by: who.me, at: Date.now(), cleared: null });
  for (const prefix of ["", "sites/cafe/"]) {
    const path = prefix + "handover/n1";
    assert.equal((await db("set", { path, data: note(A, "Order more blue roll") }, A.cookie)).status, 200);
    // Not in someone else's name.
    const forged = await db("set", { path: prefix + "handover/n2", data: note(A, "Forged") }, B.cookie);
    assert.equal(forged.status, 403, JSON.stringify(forged.body));
    // Another person can clear it, in their own name only, and can't rewrite it.
    const forgedClear = await db("update", { path, patch: { cleared: { by: A.me, at: Date.now() } } }, B.cookie);
    assert.equal(forgedClear.status, 403, JSON.stringify(forgedClear.body));
    const rewrite = await db("update", { path, patch: { text: "Changed" } }, B.cookie);
    assert.equal(rewrite.status, 403, JSON.stringify(rewrite.body));
    assert.equal((await db("update", { path, patch: { cleared: { by: B.me, at: Date.now() } } }, B.cookie)).status, 200);
    const saved = await db("get", { path }, A.cookie);
    assert.equal(saved.body.data.text, "Order more blue roll");
    assert.equal(saved.body.data.cleared.by, B.me);
    // Undo, then the author edits their own note.
    assert.equal((await db("update", { path, patch: { cleared: null } }, B.cookie)).status, 200);
    assert.equal((await db("update", { path, patch: { text: "Order more blue roll (2 cases)" } }, A.cookie)).status, 200);
    // Staff can't delete notes; an admin can.
    assert.equal((await db("delete", { path }, A.cookie)).status, 403);
    assert.equal((await db("delete", { path })).status, 200);
  }
  const wrong = await db("set", { path: "handover/n3", data: { ...note(A, "x"), text: 12 } }, A.cookie);
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.code, "invalid_data");
});

test("checklist notes: items ticked one at a time in your own name, cleared once all are ticked", async () => {
  const path = "sites/cafe/handover/c1";
  const items = { a: { t: "Oat milk (6 cartons)", n: 0, done: null }, b: { t: "Takeaway lids", n: 1, done: null } };
  assert.equal((await db("set", { path, data: { kind: "checklist", text: "Stock run needed", items, day: "2026-12-03", by: A.me, at: Date.now(), cleared: null } }, A.cookie)).status, 200);
  // Two people tick different items without overwriting each other.
  assert.equal((await db("update", { path, patch: { items: { a: { done: { by: A.me, at: Date.now() } } } } }, A.cookie)).status, 200);
  assert.equal((await db("update", { path, patch: { items: { b: { done: { by: B.me, at: Date.now() } } } } }, B.cookie)).status, 200);
  let saved = (await db("get", { path }, A.cookie)).body.data;
  assert.equal(saved.items.a.done.by, A.me);
  assert.equal(saved.items.b.done.by, B.me);
  assert.equal(saved.items.a.t, "Oat milk (6 cartons)");
  // Not in someone else's name; can't turn a checklist into a note.
  assert.equal((await db("update", { path, patch: { items: { a: { done: { by: B.me, at: 1 } } } } }, A.cookie)).status, 403);
  assert.equal((await db("update", { path, patch: { kind: "note" } }, A.cookie)).status, 403);
  // Add, edit and remove items; anyone can untick.
  assert.equal((await db("update", { path, patch: { items: { c: { t: "Kitchen roll", n: 2, done: null } } } }, B.cookie)).status, 200);
  assert.equal((await db("update", { path, patch: { items: { c: { t: "Kitchen roll (2 packs)" } } } }, A.cookie)).status, 200);
  assert.equal((await db("update", { path, patch: { items: { b: { done: null } } } }, A.cookie)).status, 200);
  saved = (await db("get", { path }, A.cookie)).body.data;
  assert.equal(saved.items.c.t, "Kitchen roll (2 packs)");
  assert.equal(saved.items.b.done, null);
  // Staff can't clear it while items are unticked.
  const early = await db("update", { path, patch: { cleared: { by: A.me, at: Date.now() } } }, A.cookie);
  assert.equal(early.status, 403, JSON.stringify(early.body));
  assert.equal((await db("update", { path, patch: { items: { c: null } } }, A.cookie)).status, 200);
  assert.equal((await db("update", { path, patch: { items: { b: { done: { by: A.me, at: Date.now() } } } } }, A.cookie)).status, 200);
  assert.equal((await db("update", { path, patch: { cleared: { by: A.me, at: Date.now() } } }, A.cookie)).status, 200);
  // Kept as a record after clearing.
  saved = (await db("get", { path }, B.cookie)).body.data;
  assert.equal(saved.cleared.by, A.me);
  assert.equal(saved.items.c, null);
  const wrong = await db("update", { path, patch: { items: "Oat milk" } }, A.cookie);
  assert.equal(wrong.status, 400);
});
