import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { SETUP_CODE, startServer } from "./harness.mjs";

const path = "/api/admin/wholesale/customers";
const cals = "00000000-0000-4000-8000-000000000001";
const percent = "00000000-0000-4000-8000-000000000002";
let server, admin;
const search = (q, options = {}, cookie = admin) => fetch(server.base + path + "?" + new URLSearchParams({ q, ...options }),
  { headers: cookie ? { cookie } : {} });
async function customers(q, options) {
  const response = await search(q, options);
  assert.equal(response.status, 200, `${q}: ${response.status === 200 ? "" : await response.clone().text()}`);
  return response.json();
}
const ids = ({ customers }) => customers.map(({ id }) => id);

before(async () => {
  server = await startServer();
  const setup = await fetch(server.base + "/api/auth/setup", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Fixture Admin", username: "owner", password: "owner-password", code: SETUP_CODE }) });
  assert.equal(setup.status, 200);
  admin = setup.headers.getSetCookie().find(value => /^sfbb_session=[\w-]+/.test(value)).split(";")[0];
  server.sql(`INSERT INTO wholesale_preview(kind,id,data,version,updated_at) VALUES
    ('customer','${cals}', '{"business":"Cal’s   & Co. Ltd.","quickbooksName":"North‑Ridge Holdings Ltd. trading as Cal’s & Co.",
      "contact":"Cal Road","email":"orders@example.test","accountsEmail":"cal.ledger+qbo@example.test","phone":"01234567890",
      "postcode":"NR1 2AA","status":"Active","locations":[{"id":"primary","name":"Main location","postcode":"NR1 2AA"},
        {"id":"55555555-5555-4555-8555-555555555555","name":"Dockside — Kitchen","postcode":"NW62ER"}] }',1,7),
    ('customer','${percent}','{"business":"Trade 100%_ Wholesale","status":"On hold","locations":[{"id":"primary","name":"Booth 5%_","postcode":"NR6 2AA"}]}',1,6),
    ('customer','00000000-0000-4000-8000-000000000003','{"business":"Trade 100xx Wholesale","status":"On hold"}',1,5),
    ('catalogue','unrelated','{"business":"Cal’s & Co. Ltd.","quickbooksName":"North‑Ridge Holdings Ltd."}',1,4);
    INSERT INTO wholesale_accounts(id,customer_id,username,password_hash,password_salt,approval_status,active,created_at,updated_at)
      VALUES ('cals-account','${cals}','cals','fixture','fixture','approved',1,1,1);`);
});
after(() => server?.stop());

test("payment linking finds the same Wholesale customer by accounting name, business, email, location or postcode", async () => {
  const mode = { paymentLink: "1" };
  const ordinary = await customers(cals);
  assert.equal(ordinary.count, 1);
  for (const q of ["northridge HOLDINGS", "trading as Cals and Co", "Cals and Co LTD", "CAL.LEDGER+QBO@EXAMPLE.TEST",
    "NR12AA", "Dockside Kitchen", "NW6 2ER", "01234567890"]) {
    assert.deepEqual(await customers(q, mode), ordinary, q);
  }
  for (const q of ["northridge HOLDINGS", "cal.ledger+qbo@example.test", "NR12AA", "Dockside Kitchen", "NW6 2ER"]) {
    assert.equal((await customers(q)).count, 0, q);
  }
  assert.deepEqual(ids(await customers("North Ridge Holdings", { ...mode, status: "Active", approval: "approved" })), [cals]);
  assert.equal((await customers("North Ridge Holdings", { ...mode, status: "Active", approval: "pending" })).count, 0);
  assert.equal((await search("North Ridge Holdings", mode, null)).status, 401);
});

test("payment linking treats SQL wildcard characters literally in customer and location records", async () => {
  const mode = { paymentLink: "1" };
  for (const q of ["%", "_", "100%_", "Booth 5%_"]) assert.deepEqual(ids(await customers(q, mode)), [percent], q);
  assert.equal((await customers("%' OR 1=1 --", mode)).count, 0);
});

test("payment linking counts and pages customers once when multiple stored names match", async t => {
  server.sql(`WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM n WHERE x < 505)
    INSERT INTO wholesale_preview(kind,id,data,version,updated_at)
    SELECT 'customer','00000000-0000-4000-9000-'||printf('%012d',x),
      json_object('business','Account '||x,'quickbooksName','Harbor-Annex Ltd','status','Active',
        'locations',json_array(json_object('id','primary','name','Harbor — Annex'))),1,10 FROM n;
    INSERT INTO wholesale_accounts(id,customer_id,username,password_hash,password_salt,approval_status,active,created_at,updated_at)
    SELECT id,id,id,'fixture','fixture','approved',1,1,1 FROM wholesale_preview WHERE kind='customer' AND id LIKE '00000000-0000-4000-9000-%';`);
  const mode = { paymentLink: "1", status: "Active", approval: "approved" };
  const q = "Harbor Annex";
  const records = [];
  let cursor;
  for (const expected of [200, 200, 105]) {
    const start = performance.now();
    const page = await customers(q, { ...mode, ...(cursor ? { cursor } : {}) });
    t.diagnostic(`${expected} customers in ${(performance.now() - start).toFixed(1)} ms`);
    assert.equal(page.count, 505);
    assert.equal(page.customers.length, expected);
    records.push(...ids(page));
    cursor = page.nextCursor;
  }
  assert.equal(cursor, null);
  assert.equal(new Set(records).size, 505);
  assert.deepEqual(records, [...records].sort());
});
