// The made-up records behind the pictures. Every name, address, amount and date here is invented; the only real
// details are the four sites' public names. Records are made through the site's own API wherever there is one, so
// they stay valid as the site changes. The order matters: ids and "random" values come out the same each run.
import { SETUP_CODE } from "../../test/harness.mjs";

const DAY = 86400000;
const quote = (value) => "'" + String(value).replaceAll("'", "''") + "'";
const sessionOf = (response) => (response.headers.getSetCookie().find((c) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(c)) || "").split(";")[0];
const requestId = (n) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

export async function seed(site, HOSTS, NOW) {
  let clock = NOW;
  const at = (days, hour = 9, minute = 0) => { clock = Date.parse(day(days) + `T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00Z`); return clock; };
  // 10 November 2026 is in winter time, so UK days and UTC days agree apart from the hour before 25 October, which nothing here uses.
  const day = (days) => new Date(NOW + days * DAY).toISOString().slice(0, 10);
  let admin = "";
  async function send(method, address, body, cookie = admin) {
    const split = address.indexOf("/");
    const response = await site.request(HOSTS[address.slice(0, split)], address.slice(split), method, body, cookie, { "x-picture-now": String(clock) });
    const text = await response.text();
    if (!response.ok) throw new Error(`Made-up records: ${method} ${address} answered ${response.status} ${text.slice(0, 400)}`);
    return { data: text ? JSON.parse(text) : {}, session: sessionOf(response) };
  }
  const get = async (address, cookie) => (await send("GET", address, undefined, cookie)).data;
  const post = async (address, body, cookie) => (await send("POST", address, body, cookie)).data;
  const put = async (address, body, cookie) => (await send("PUT", address, body, cookie)).data;
  const patch = async (address, body, cookie) => (await send("PATCH", address, body, cookie)).data;

  /* ---------- people ---------- */
  at(-29, 8); // sign-ins last 30 days, so these still work when the pictures are taken
  admin = (await send("POST", "diary/api/auth/setup", { name: "Nora Sample", username: "nora", password: "picture-admin-password", code: SETUP_CODE })).session;
  const people = { nora: { id: (await get("diary/api/auth/me")).user.id, name: "Nora Sample", session: admin } };
  async function person(key, name, role, profile) {
    const { user } = await post("diary/api/admin/users", { name, username: key, role, password: "picture-first-password" });
    const { session } = await send("POST", "diary/api/auth/change", { username: key, password: "picture-first-password", newPassword: `picture-${key}-password` }, "");
    people[key] = { id: user.id, name, session };
    await put("rota/api/rota/people/" + user.id, profile);
  }
  await put("rota/api/rota/people/" + people.nora.id, { primarySite: "roastery", contractMax: 40 });
  await person("alex", "Alex Morgan", "staff", { primarySite: "cafe", contractMin: 24, contractMax: 32 });
  await person("beth", "Beth Carter", "staff", { primarySite: "cafe", sites: ["roastery"], contractMin: 16, contractMax: 24 });
  await person("jamie", "Jamie Singh", "staff", { primarySite: "roastery", sites: ["cafe"], contractMin: 24, contractMax: 30 });
  await person("taylor", "Taylor Brooks", "staff", { primarySite: "asg", sites: ["cafe"], contractMin: 20, contractMax: 28 });
  await person("cameron", "Cameron Ellis", "manager", { primarySite: "cafe", contractMax: 40 });
  await put(`diary/api/admin/users/${people.alex.id}/orders-access`, { enabled: true, ifVersion: 0 });

  /* ---------- diary ---------- */
  const save = (path, data) => post("diary/api/db/set", { path, data });
  const by = (who) => "web:" + people[who].name;
  const check = (id, t) => ({ id, t });
  const setup = (name, manager) => ({
    units: [{ id: "milk", name: "Milk fridge", kind: "fridge" }, { id: "food", name: "Food fridge", kind: "fridge" }, { id: "freezer", name: "Freezer", kind: "freezer" }],
    opening: [check("o1", "Fridges and freezers are working"), check("o2", "Everyone is fit for work and in clean clothes"), check("o3", "Food preparation areas are clean"), check("o4", "Handwashing and cleaning materials are stocked")],
    closing: [check("c1", "No food is left out"), check("c2", "Food past its use-by date is thrown away"), check("c3", "Dirty cloths are changed"), check("c4", "Waste is removed and new bags are in place")],
    weekly: [check("w1", "Extra checks are up to date"), check("w2", "Staff training is up to date"), check("w3", "Probe thermometer is checked")],
    closedDays: [], hide: {}, info: { address: "Norwich", manager, note: "" }, startDate: day(-28), startSet: true,
  });
  const SITES = [["", "Roastery", "Nora Sample"], ["sites/cafe/", "Cafe", "Cameron Ellis"], ["sites/asg/", "ASG", "Cameron Ellis"]];
  for (const [prefix, name, manager] of SITES) {
    at(-29);
    await save(prefix + "settings/main", setup(name, manager));
    const all = (ids) => Object.fromEntries(ids.map((id) => [id, true]));
    for (let n = -9; n < 0; n++) {
      const morning = at(n, 8, 5), evening = at(n, 16, 40);
      const reading = (v) => ({ am: { v, by: by("alex"), at: morning } });
      await save(`${prefix}days/${day(n)}`, {
        date: day(n), temps: { milk: reading([3.1, 3.4, 2.9, 3.6][-n % 4]), food: reading([4, 4.2, 3.8][-n % 3]), freezer: reading([-19, -19.4, -18.8][-n % 3]) },
        opening: { items: all(["o1", "o2", "o3", "o4"]), by: by("alex"), at: morning, allDone: { by: by("alex"), at: morning } },
        closing: { items: all(["c1", "c2", "c3", "c4"]), by: by("beth"), at: evening, allDone: { by: by("beth"), at: evening } },
        problems: { text: n === -3 ? "Milk delivery came late; temperatures were fine." : "", by: by("beth"), at: evening },
        signed: { by: by("nora"), at: evening, name: "Nora Sample" },
      });
    }
    const sunday = at(-2, 16, 50);
    await save(`${prefix}weeks/${day(-8)}`, { week: day(-8), items: all(["w1", "w2", "w3"]), by: by("nora"), at: sunday, notes: { text: "", by: by("nora"), at: sunday }, signed: { by: by("nora"), at: sunday, name: "Nora Sample" } });
    const started = at(0, 8, 10);
    await save(`${prefix}days/${day(0)}`, {
      date: day(0), temps: { milk: { am: { v: 3.4, by: by("alex"), at: started } }, food: { am: { v: 4.1, by: by("alex"), at: started } } },
      opening: { items: all(["o1", "o2", "o3"]), by: by("alex"), at: started },
    });
    const job = (name, freq, last, how) => ({ name, how, freq, who: "", createdAt: NOW - 90 * DAY, lastAt: NOW - last * DAY, lastBy: by("beth"), log: [{ at: NOW - last * DAY, by: by("beth"), note: "" }] });
    at(-20);
    for (const [id, record] of [["fridges", job("Clean inside the fridges", "weekly", 5, "Empty, wash with sanitiser and dry.")], ["grinder", job("Deep clean the grinders", "monthly", 40, "Remove the burrs and brush out.")], ["shelves", job("Wipe down the dry store", "fortnightly", 6, "Move everything and wipe the shelves.")]]) await save(prefix + "cleaning/" + id, record);
    await save(prefix + "extras/probe", job("Check the probe thermometer", "monthly", 12, "Iced water should read between -1 and 1°C."));
    for (const [id, record] of [["alarm", job("Test the fire alarm", "weekly", 9, "Press a different call point each week.")], ["lights", job("Test the emergency lighting", "monthly", 14, "Switch off and check every light.")]]) await save(prefix + "fire/" + id, record);
  }
  const morning = at(-1, 9, 20);
  await save("deliveries/d1", { date: day(-1), at: morning, supplier: "Sample Dairy", supplierId: null, items: "Milk and oat drink", chilled: 3.8, frozen: null, noTemp: false, packaging: "ok", order: "ok", outcome: "accepted", note: "", by: by("alex") });
  await save("deliveries/d2", { date: day(-4), at: at(-4, 10), supplier: "Sample Bakery", supplierId: null, items: "Cakes and pastries", chilled: 9.4, frozen: null, noTemp: false, packaging: "ok", order: "ok", outcome: "rejected", note: "Arrived too warm, so it was sent back.", by: by("beth") });
  await save("suppliers/s1", { name: "Sample Dairy", supplies: "Milk", contact: "Order desk", phone: "01603 000001", email: "orders@dairy.example", address: "", rating: "", notes: "", by: by("nora"), at: at(-20) });
  await save("suppliers/s2", { name: "Sample Bakery", supplies: "Cakes and pastries", contact: "Order desk", phone: "01603 000002", email: "orders@bakery.example", address: "", rating: "", notes: "", by: by("nora"), at: at(-20) });
  await save("allergens/a1", { name: "Flat white", source: "", contains: ["Milk"], notes: "Ask about other milks.", kind: "drink", by: by("nora"), at: at(-20) });
  await save("allergens/a2", { name: "Almond croissant", source: "", contains: ["Cereals containing gluten", "Eggs", "Milk", "Nuts"], notes: "", kind: "food", by: by("nora"), at: at(-20) });
  await save("proveit/p1", { date: day(-6), method: "Reheating", food: "Soup", reading: 82, unit: "°C", pass: true, action: "", by: by("jamie"), at: at(-6, 11) });
  await save("maintenance/m1", { title: "Back door sticks", area: "Kitchen", details: "Needs a hard push to close.", priority: "soon", status: "open", reportedBy: by("beth"), reportedAt: at(-3, 12), at: clock, log: [] });
  await save("maintenance/m2", { title: "Dishwasher leaking", area: "Kitchen", details: "Small puddle under the front.", priority: "urgent", status: "open", reportedBy: by("jamie"), reportedAt: at(-1, 15), at: clock, log: [] });
  await save("handover/h1", { text: "Oat drink is low; order more before Thursday.", day: day(-1), by: by("beth"), at: at(-1, 16, 45), cleared: null });
  await save("reviews/" + day(-12), { date: day(-12), answers: {}, notes: "Nothing to change.", by: by("nora"), at: at(-12, 15) });

  /* ---------- rota ---------- */
  at(-29);
  for (const id of ["roastery", "cafe", "asg"]) await put("rota/api/rota/sites/" + id, { opensAt: "08:00", closesAt: "17:00", minPeople: 1 });
  const monday = -1; // 9 November 2026 is the Monday of this week
  const shift = (site, days, start, end, who, job = "") => post("rota/api/rota/shifts", { site, day: day(days), start, end, breakMins: 30, job, userId: who ? people[who].id : null });
  for (const week of [-14, -7, 0, 7]) {
    at(Math.min(-2, monday + week - 10));
    for (let d = 0; d < 5; d++) {
      await shift("cafe", monday + week + d, "07:30", "15:30", d < 4 ? "alex" : "beth", "opens");
      if (week !== 7 || d !== 2) await shift("cafe", monday + week + d, "11:00", "17:30", d < 3 ? "beth" : "cameron", "closes");
      await shift("roastery", monday + week + d, "08:00", "16:30", d % 2 ? "nora" : "jamie", "opens");
      await shift("asg", monday + week + d, "08:00", "16:00", d < 4 ? "taylor" : "", "opens");
    }
    await shift("cafe", monday + week + 5, "09:00", "17:00", "cameron");
    await shift("roastery", monday + week + 5, "09:00", "17:00", "jamie");
    if (week < 7) {
      const review = await get("rota/api/rota/week/publish?week=" + day(monday + week));
      await post("rota/api/rota/week/publish", { week: day(monday + week), token: review.token });
    }
  }
  at(-28);
  await put("rota/api/rota/leave/settings", { enabled: true, yearStart: "04-01", bankHolidayPolicy: "credit-worked", limits: {}, ifVersion: 0 });
  for (const key of ["nora", "alex", "beth", "jamie", "taylor", "cameron"]) {
    await put("rota/api/rota/leave/allowances", { userId: people[key].id, from: "2026-04-01", to: "2027-03-31", unit: "days", entitlement: 28, carry: 0, openingUsed: 0, weekly: [1, 1, 1, 1, 1, 0, 0], excludedDates: [], bankHolidays: [], changeReason: "Agreed for the year", ifVersion: 0 });
  }
  async function leave(who, from, to, n, approve) {
    const body = { kind: "annual", from: day(from), to: day(to), reason: "" };
    const preview = await post("rota/api/rota/leave/preview", body, people[who].session);
    const { absence } = await post("rota/api/rota/leave/requests", { ...body, requestKey: requestId(900 + n), expectedCharges: preview.days }, people[who].session);
    if (approve) await patch("rota/api/rota/leave/requests/" + absence.id, { status: "approved", ifVersion: 1 });
  }
  at(-18); await leave("beth", 13, 17, 1, true);
  at(-15); await leave("taylor", 16, 19, 2, true);
  at(-6); await leave("alex", 27, 31, 3, false);
  at(-1, 7, 10);
  await post("rota/api/rota/sickness", { requestKey: requestId(950), kind: "off", from: day(-12), to: day(-12), category: "Cold or flu", details: "Sample answer", vomiting: false, doctor: false, workAccident: false, declared: true }, people.jamie.session);
  await get("admin/api/rota/sickness"); // opening Sickness marks its forms as seen, so do that before any picture

  /* ---------- wholesale ---------- */
  at(-28);
  const customers = {};
  for (const [key, business, contact, address, postcode, terms] of [
    ["harbour", "Harbour Bridge Coffee", "Priya Sample", "1 Sample Quay, Norwich", "NR1 1AA", "net-30"],
    ["orchard", "Orchard Yard", "Owen Sample", "2 Sample Lane, Norwich", "NR2 1AA", "net-30"],
    ["meadow", "Meadow House", "Megan Sample", "3 Sample Road, Norwich", "NR3 1AA", "net-14"],
    ["station", "Station Road Bakery", "Sasha Sample", "4 Sample Street, Norwich", "NR4 1AA", "net-30"],
    ["birch", "Birch & Rye", "Bryn Sample", "5 Sample Row, Norwich", "NR5 1AA", "net-7"],
  ]) customers[key] = (await post("admin/api/admin/wholesale/customers", { business, contact, email: key + "@example.test", phone: "01603 000010", status: "Active", paymentTerms: terms, address, postcode })).customer;
  const account = await post(`admin/api/admin/wholesale/customers/${customers.harbour.id}/account`, { username: "harbour" });
  const buyer = (await send("POST", "wholesale/api/wholesale/auth/change-password", { username: "harbour", password: account.temporaryPassword, newPassword: "picture-harbour-password" }, "")).session;
  const { products } = await get("wholesale/api/wholesale/catalogue", buyer);
  let made = 0;
  async function order(days, hour, key, lines, delivery = "Delivery") {
    at(days, hour);
    return (await post("diary/api/staff-orders/orders", { requestId: requestId(++made), customerId: customers[key].id, source: "Email", emailCustomer: false, delivery, reference: "PO-" + (400 + made), customerNote: "",
      lines: lines.map(([productId, quantity, pack = "kilo", grind = "beans"]) => ({ productId, pack, grind, quantity })) })).order.id;
  }
  const read = async (id) => (await get("admin/api/admin/wholesale")).orders.find((row) => row.id === id);
  async function move(id, status, more = {}) {
    const row = await read(id);
    await patch("admin/api/admin/wholesale/orders/" + id, { ifVersion: row.version, status, customerId: row.customerId, note: "", trackingUrl: "", ...more });
  }
  const COLLECT = "Roastery collection";
  for (const [days, key, lines, delivery] of [
    [-34, "harbour", [["brazil", 8], ["house", 4]]], [-33, "orchard", [["house", 10]]], [-30, "station", [["brazil", 6], ["decaf", 1]]],
    [-27, "harbour", [["brazil", 8], ["house", 4]]], [-26, "meadow", [["rocko", 6]], COLLECT], [-24, "birch", [["house", 7]]],
    [-20, "harbour", [["brazil", 9], ["house", 4]]], [-19, "orchard", [["house", 12]]], [-16, "station", [["brazil", 7], ["decaf", 2]]],
    [-13, "harbour", [["brazil", 10], ["house", 5]]], [-12, "meadow", [["rocko", 8]], COLLECT], [-6, "harbour", [["brazil", 10], ["house", 5], ["rocko", 2, "quarter", "filter"]]],
  ]) {
    const id = await order(days, 9, key, lines, delivery);
    at(days + 1, 14);
    await move(id, "Dispatched");
  }
  const packing = await order(-1, 10, "orchard", [["house", 8], ["brazil", 4]]);
  await move(packing, "Preparing", { schedule: { dispatchDate: day(0), every: 0 } });
  const ready = await order(-1, 11, "meadow", [["rocko", 6, "kilo", "filter"]], COLLECT);
  await move(ready, "Preparing"); await move(ready, "Ready");
  const standing = await order(-1, 12, "station", [["brazil", 6], ["decaf", 2]]);
  await move(standing, "New", { schedule: { dispatchDate: day(2), every: 1 } });
  await order(0, 8, "birch", [["house", 6], ["brazil", 2, "quarter"]]);
  const newest = await order(0, 9, "harbour", [["brazil", 10], ["house", 5], ["decaf", 1]]);
  at(0, 9, 30);
  await move(newest, "New", { schedule: { dispatchDate: day(0), every: 0 } });
  const row = await read(newest);
  await put(`diary/api/staff-orders/orders/${newest}/tab`, { ifVersion: row.version, onTab: true });

  const invoicing = await get("admin/api/admin/wholesale/invoice-settings");
  const settings = await put("admin/api/admin/wholesale/invoice-settings", { ...invoicing.settings, ifVersion: invoicing.version,
    seller: { legalName: "Sample Supplier Limited", address: "1 Sample Street\nNorwich NR1 1AA", vatNumber: "SAMPLE-VAT", companyNumber: "SAMPLE", email: "accounts@example.test", phone: "01603 000000" },
    priceBasis: "exclusive", vatRates: [{ id: "zero", label: "Zero", basisPoints: 0 }, { id: "standard", label: "Standard", basisPoints: 2000 }],
    defaultCoffeeRateId: "zero", deliveryRateId: "standard", invoicePrefix: "SAMPLE-", firstInvoiceNumber: 1000, paymentInstructions: "Sample payment details.", confirmed: true });
  const dispatched = (await get("admin/api/admin/wholesale")).orders.filter((o) => o.status === "Dispatched").sort((a, b) => a.createdAt - b.createdAt).slice(0, 7);
  for (const sold of dispatched) {
    clock = sold.createdAt + 2 * DAY;
    const input = { orderVersion: sold.version, settingsVersion: settings.version, invoiceDate: new Date(clock).toISOString().slice(0, 10), supplyDate: new Date(clock).toISOString().slice(0, 10) };
    await post(`admin/api/admin/wholesale/orders/${sold.id}/invoice`, { ...input, requestId: requestId(700 + Number(sold.reference.slice(3))) });
  }

  /* ---------- customers (CRM) and roasting ---------- */
  at(0, 9, 40);
  for (const feature of ["workspace", "sources.wholesale", "overview", "customers", "insights", "activity", "account.tasks", "account.people", "account.billing", "account.buying", "account.standing", "account.prices"]) await put("admin/api/admin/crm/features/" + feature, { enabled: true });
  await post("admin/api/admin/crm/sync", {});
  const { today, rows } = await get("admin/api/admin/roasting");
  let lot = 0;
  for (const [coffee, code, grams, count] of [["brazil", "BR-101", 60000, 12000], ["house", "HB-103", 60000, 9000], ["rocko", "ET-202", 30000, 4000], ["decaf", "CO-012", 24000, 3000]]) {
    const stock = rows.find((r) => r.coffee === coffee);
    if (!stock) continue;
    await post("admin/api/admin/roasting", { action: "lot", requestId: requestId(800 + ++lot), coffee, code, supplier: "Sample Green Coffee", grams });
    await post("admin/api/admin/roasting", { action: "stock", countedDay: today, requestId: requestId(800 + ++lot), coffee, ifVersion: stock.stockVersion, grams: count });
  }
  clock = NOW;
  await get("diary/api/auth/me");
  const db = await site.runtime.getD1Database("DB");
  return { db, quote, people, buyer, products, customers, orders: { packing, ready, standing, newest }, day };
}
