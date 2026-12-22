// Sample accounts and rota for staging (src/stagingSeed.ts): five weeks worked, this week and next published, a draft
// after that, with absence, a sickness form, an extra hours claim, a swap and open shifts.
import { reviewed, SAMPLE_ID, type Seeder, type Unit } from "./stagingSeed";
import { nameKey } from "./auth";
import { snapshotOf } from "./rota/changes";
import { addDays, mondayOf } from "./rota/util";

interface Sample { name: string; role: "admin" | "manager" | "staff"; min: number; max: number; site: string; also: string[]; pattern?: Record<string, unknown>; started: number }
// Plainly invented people. Phone numbers are from the ranges Ofcom keeps for drama, and example.com takes no email.
const PEOPLE: Sample[] = [
  { name: "Rowan Ashby", role: "admin", min: 0, max: 16, site: "roastery", also: ["cafe", "asg"], started: 1500 },
  { name: "Marlow Finch", role: "manager", min: 35, max: 40, site: "roastery", also: ["cafe", "asg"], started: 1100 },
  { name: "Tilly Marsh", role: "staff", min: 32, max: 40, site: "cafe", also: ["asg"], started: 900 },
  { name: "Jonah Reeve", role: "staff", min: 16, max: 24, site: "roastery", also: ["factory"], started: 420 },
  { name: "Priya Sandell", role: "staff", min: 24, max: 40, site: "cafe", also: ["roastery"], started: 700 },
  { name: "Callum Wick", role: "staff", min: 24, max: 32, site: "cafe", also: [], started: 260 },
  { name: "Elsie Thorne", role: "staff", min: 24, max: 32, site: "asg", also: ["cafe"], started: 610 },
  { name: "Dev Larkin", role: "staff", min: 12, max: 24, site: "asg", also: ["cafe"], pattern: { mon: "off", tue: "off", wed: { from: "10:00", to: "18:00" } }, started: 80 },
  { name: "Nora Quill", role: "staff", min: 20, max: 30, site: "asg", also: [], pattern: { sun: "off" }, started: 340 },
  { name: "Fergus Holt", role: "staff", min: 24, max: 40, site: "roastery", also: ["factory"], started: 980 },
];
const username = (name: string) => name.toLowerCase().replace(" ", ".");
const ORDERS = ["Marlow Finch", "Tilly Marsh", "Fergus Holt"]; // who may see wholesale orders

/** For the Sample data page. */
export const sampleStaff = PEOPLE.map(p => ({ name: p.name, username: username(p.name), what: p.role + (ORDERS.includes(p.name) ? ", with wholesale orders" : "") }));

async function accounts(s: Seeder) {
  if (!s.state.hash || !s.state.salt) throw new Error("The password has gone. Press Start again.");
  const taken = await s.db.prepare("SELECT name FROM users WHERE id NOT LIKE ? AND (name_key IN (SELECT value FROM json_each(?)) OR username IN (SELECT value FROM json_each(?)))")
    .bind(SAMPLE_ID + "%", JSON.stringify(PEOPLE.map(p => nameKey(p.name))), JSON.stringify(PEOPLE.map(p => username(p.name)))).first<{ name: string }>();
  if (taken) throw new Error(`An account you made is also called ${taken.name}. Rename it in Admin, then try again.`);
  await s.insert("users", ["id", "name", "name_key", "username", "role", "pin_hash", "pin_salt", "must_change", "active", "created_at", "created_by", "updated_at", "email", "start_date", "phone", "home_address"],
    await Promise.all(PEOPLE.map(async (p, i) => {
      const at = s.at(s.day(-p.started), "09:00");
      return [await s.id("user:" + p.name), p.name, nameKey(p.name), username(p.name), p.role, s.state.hash!, s.state.salt!, 0, 1, at, "Sample data", at, username(p.name) + "@example.com", s.day(-p.started), "07700 9001" + String(20 + i), `${i + 1} Sample Terrace, Sampleton, ZZ1 1AE`];
    })));
  const now = s.at(s.today, "00:00");
  await s.insert("rota_people", ["user_id", "contract_hours", "contract_min", "contract_max", "primary_site", "sites", "pattern", "updated_at"],
    await Promise.all(PEOPLE.map(async p => [await s.id("user:" + p.name), p.max, p.min, p.max, p.site, JSON.stringify(p.also), JSON.stringify(p.pattern ?? {}), now])));
  await s.insert("staff_order_access", ["user_id", "enabled", "version", "updated_at", "updated_by"], await Promise.all(ORDERS.map(async name => [await s.id("user:" + name), 1, 1, now, "Sample data"])));
  await s.insert("rota_sites", ["site", "opens_at", "closes_at", "min_people", "day_hours"], [
    ["roastery", "08:30", "16:30", 1, "{}"], ["cafe", "09:00", "17:00", 1, JSON.stringify({ sun: { opensAt: "10:00", closesAt: "16:00" } })], ["asg", "08:30", "16:30", 1, "{}"]]);
}

/* ---------- shifts ---------- */

// [site, start, end, break, job, who works it Monday to Sunday ("" = open shift, null = no shift that day)]
type Slot = [string, string, string, number, string, (string | null)[]];
const SLOTS: Slot[] = [
  ["roastery", "08:00", "16:00", 30, "opens", ["Marlow", "Marlow", "Marlow", "Marlow", "Marlow", "Fergus", null]],
  ["roastery", "09:00", "17:00", 30, "closes", ["Fergus", "Fergus", "Fergus", "Fergus", "Jonah", "Jonah", null]],
  ["cafe", "08:30", "16:30", 30, "opens", ["Tilly", "Tilly", "Tilly", "Priya", "Tilly", "Priya", "Tilly"]],
  ["cafe", "09:30", "17:30", 30, "closes", ["Priya", "Priya", "Callum", "Callum", "Callum", "Callum", "Priya"]],
  ["cafe", "11:00", "15:00", 0, "", [null, null, null, null, "Dev", "Dev", ""]],
  ["asg", "08:00", "14:00", 0, "opens", ["Elsie", "Elsie", "Elsie", "Nora", "Elsie", "Nora", null]],
  ["asg", "11:00", "17:00", 0, "closes", ["Nora", "Nora", "Dev", "Dev", "Nora", "Elsie", null]],
  ["factory", "10:00", "14:00", 0, "", [null, null, "Jonah", null, null, null, null]],
  ["office", "10:00", "13:00", 0, "", [null, "Rowan", null, "Rowan", null, null, null]],
];
const FIRST_WEEK = -5, DRAFT_WEEK = 2;
/** Next week Callum is on holiday from Wednesday, so those shifts are open. */
const away = (week: number, person: string | null, d: number) => week === 1 && person === "Callum" && d >= 2 && d <= 4;

const weekUnit = (n: number) => async (s: Seeder) => {
  const week = addDays(mondayOf(s.today), 7 * n), made = s.at(addDays(week, -10), "14:00"), past = n < 0;
  const ids = new Map(await Promise.all(PEOPLE.map(async p => [p.name.split(" ")[0], await s.id("user:" + p.name)] as const)));
  const planner = ids.get("Rowan")!, shifts = [];
  for (const [i, [site, start, end, breakMins, job, who]] of SLOTS.entries()) for (const [d, person] of who.entries()) {
    if (person === null || (past && !person)) continue; // nobody took a past open shift
    const day = addDays(week, d);
    shifts.push({ id: await s.id(`shift:${i}:${d}:${n}`), site, day, start, end, breakMins, job, userId: person && !away(n, person, d) ? ids.get(person)! : null,
      note: site === "factory" ? "Bagging day" : "", late: n === -1 && person === "Jonah" && site === "factory", stayed: n === -2 && person === "Tilly" && d === 4 });
  }
  await s.insert("rota_shifts", ["id", "site", "day", "start", "end", "break_mins", "job", "user_id", "note", "updated_at", "updated_by", "actual_start", "actual_end", "actual_break", "adjust_note", "adjusted_by", "adjusted_at"],
    shifts.map(x => [x.id, x.site, x.day, x.start, x.end, x.breakMins, x.job, x.userId, x.note, made, planner,
      ...(x.late ? ["10:25", x.end, x.breakMins, "Late", planner, s.at(x.day, "15:00")] : x.stayed ? [x.start, "17:15", x.breakMins, "Stayed late", planner, s.at(x.day, "17:30")] : [null, null, null, "", null, null])]));
  if (past) {
    const at = s.at(addDays(week, -8), "11:00");
    const snapshot = snapshotOf(shifts.map(({ id, site, day, start, end, breakMins, job, userId, note }) => ({ id, site, day, start, end, breakMins, job, userId, note })), [], at);
    await s.insert("rota_weeks", ["week", "published_at", "published_by", "changed_at", "changes", "published_shifts"], [[week, at, planner, made, 0, JSON.stringify(snapshot)]]);
  } else await s.insert("rota_weeks", ["week", "changed_at", "changes"], [[week, made, 0]]);
};

const publish = (n: number) => {
  const week = (s: Seeder) => addDays(mondayOf(s.today), 7 * n);
  return reviewed<string>("Rota: publishing", async s => {
    if ((await s.db.prepare("SELECT published_at AS at FROM rota_weeks WHERE week=?").bind(week(s)).first<{ at: number | null }>())?.at) return null;
    return (await s.call("rowan.ashby", "GET", `rota/api/rota/week/publish?week=${week(s)}`)).token;
  }, (s, token) => s.call("rowan.ashby", "POST", "rota/api/rota/week/publish", { week: week(s), token, email: false }));
};

const shiftId = (s: Seeder, slot: number, d: number, n: number) => s.id(`shift:${slot}:${d}:${n}`);

/** After publishing, one shift is added next week, so the rota shows a change not sent yet. */
async function lateChange(s: Seeder) {
  const day = addDays(mondayOf(s.today), 7 + 5);
  await s.call("rowan.ashby", "POST", "rota/api/rota/shifts", { site: "asg", day, start: "10:00", end: "14:00", breakMins: 0, job: "", userId: null, note: "Extra pair of hands for the Saturday market", requestKey: "sample-late-change" });
}

const asked = (s: Seeder, shift: string, kind: string) => s.db.prepare("SELECT id FROM rota_requests WHERE shift_id=? AND kind=?").bind(shift, kind).first();
async function claim(s: Seeder) {
  const shift = await shiftId(s, 3, 3, 1); // Callum's Thursday at the Cafe
  if (!await asked(s, shift, "claim")) await s.call("tilly.marsh", "POST", "rota/api/rota/requests", { kind: "claim", shiftId: shift, message: "Happy to do this one." }, { mail: true });
}
async function swap(s: Seeder) {
  const shift = await shiftId(s, 8, 3, 1); // Rowan's own Thursday in the Office
  if (!await asked(s, shift, "cover")) await s.call("rowan.ashby", "POST", "rota/api/rota/requests", { kind: "cover", shiftId: shift, toUserId: (await s.person("jonah.reeve")).id, message: "Could you take this one? I have a meeting." });
}

/* ---------- absence ---------- */

const yearFrom = (day: string) => `${Number(day.slice(0, 4)) - (day.slice(5) < "04-01" ? 1 : 0)}-04-01`;
const yearTo = (from: string) => `${Number(from.slice(0, 4)) + 1}-03-31`;
const LONGEST_AHEAD = 60;

async function leaveSettings(s: Seeder) {
  const { version, settings } = await s.call("", "GET", "rota/api/rota/leave/admin");
  if (settings?.enabled) return;
  await s.call("", "PUT", "rota/api/rota/leave/settings", { enabled: true, yearStart: "04-01", bankHolidayPolicy: "included", limits: { roastery: 2, cafe: 2, asg: 2 }, countUnpaid: false, reminders: true, ifVersion: version });
}
const allowance = (p: Sample) => async (s: Seeder) => {
  const { id } = await s.person(username(p.name));
  const years = [...new Set([s.day(-20), s.today, s.day(LONGEST_AHEAD)].map(yearFrom))];
  const { results } = await s.db.prepare("SELECT from_day FROM rota_leave_allowances WHERE user_id=?").bind(id).all<{ from_day: string }>();
  for (const from of years.filter(y => !results.some(r => r.from_day === y))) {
    const five = p.min >= 30;
    await s.call("", "PUT", "rota/api/rota/leave/allowances", { userId: id, from, to: yearTo(from), unit: "days", entitlement: five ? 28 : 20, carry: 0, openingUsed: 0,
      weekly: five ? [1, 1, 1, 1, 1, 0, 0] : [1, 1, 1, 1, 1, 1, 1], excludedDates: [], bankHolidays: [], changeReason: "Sample allowance", ifVersion: 0 });
  }
};
/** Asked for by the person, or recorded as approved by the admin filling staging. */
const absence = (key: string, name: string, kind: string, from: (s: Seeder) => string, length: number, reason: string, approved: boolean, mail = false) => {
  const requestKey = "sample-absence-" + key, who = approved ? "" : username(name);
  const dates = async (s: Seeder) => { const start = from(s); return { kind, from: start, to: addDays(start, length - 1), reason, ...(approved ? { userId: (await s.person(username(name))).id } : {}) }; };
  return reviewed<unknown[]>("Rota: holidays", async s => {
    if (await s.db.prepare("SELECT id FROM rota_time_off WHERE user_id=? AND request_key=?").bind((await s.person(username(name))).id, requestKey).first()) return null;
    return (await s.call(who, "POST", "rota/api/rota/leave/preview", await dates(s))).days;
  }, async (s, days) => s.call(who, "POST", "rota/api/rota/leave/requests", { ...await dates(s), requestKey, expectedCharges: days, ...(approved ? { approved: true } : {}) }, { mail }));
};
const monday = (n: number, d = 0) => (s: Seeder) => addDays(mondayOf(s.today), 7 * n + d);

async function blackout(s: Seeder) {
  const from = monday(9)(s), title = "Sample stocktake week";
  if (await s.db.prepare("SELECT id FROM rota_leave_blocks WHERE title=?").bind(title).first()) return;
  await s.call("", "POST", "rota/api/rota/leave/blocks", { from, to: addDays(from, 4), site: null, title });
}

const sick = (key: string, who: string, n: number, d: number, body: Record<string, unknown>) => async (s: Seeder) => {
  const from = monday(n, d)(s);
  await s.call(who, "POST", "rota/api/rota/sickness", { requestKey: "sample-sickness-" + key, kind: "off", from, to: from, vomiting: false, doctor: false, workAccident: false, declared: true, ...body });
};

const extra = (key: string, who: string, slot: number, d: number, end: string, reason: string, approve = false) => async (s: Seeder) => {
  const requestKey = "sample-extra-" + key, { id } = await s.person(who), [, start, , breakMins] = SLOTS[slot];
  const saved = () => s.db.prepare("SELECT id, status, version FROM rota_extra_hours WHERE user_id=? AND request_key=?").bind(id, requestKey).first<{ id: string; status: string; version: number }>();
  if (!await saved()) await s.call(who, "POST", "rota/api/rota/extra-hours", { requestKey, kind: "longer", shiftId: await shiftId(s, slot, d, -1), start, end, breakMins, reason });
  const row = await saved();
  if (approve && row?.status === "pending") await s.call("", "POST", `rota/api/rota/extra-hours/${row.id}/decide`, { ifVersion: row.version, action: "approve", note: "Thank you." });
};

export const peopleUnits = (): Unit[] => [{ label: "People", run: accounts }];

export const rotaUnits = (): Unit[] => [
  ...[...Array(DRAFT_WEEK - FIRST_WEEK + 1).keys()].map(i => ({ label: "Rota: shifts", run: weekUnit(FIRST_WEEK + i) })),
  ...publish(0), ...publish(1), { label: "Rota: a change to send", run: lateChange },
  { label: "Rota: holidays", run: leaveSettings }, ...PEOPLE.map(p => ({ label: "Rota: allowances", run: allowance(p) })), { label: "Rota: holidays", run: blackout },
  ...[
    absence("callum", "Callum Wick", "annual", monday(1, 2), 3, "Visiting family", true),
    absence("priya", "Priya Sandell", "annual", monday(3), 5, "A week away", true),
    absence("tilly", "Tilly Marsh", "unpaid", monday(2, 1), 1, "Appointment", true),
    absence("fergus-past", "Fergus Holt", "annual", monday(-7), 2, "", true),
    absence("elsie", "Elsie Thorne", "annual", monday(4), 3, "Long weekend", false, true),
    absence("jonah", "Jonah Reeve", "unpaid", monday(6, 1), 2, "Moving house", false),
  ].flat(),
  { label: "Rota: sickness", run: sick("nora", "nora.quill", -1, 0, { category: "Cold or flu", details: "Temperature and a cough." }) },
  { label: "Rota: sickness", run: sick("elsie", "elsie.thorne", -3, 1, { kind: "early", leftAt: "11:30", category: "Stomach upset", details: "Felt unwell mid-morning.", vomiting: true }) },
  { label: "Rota: extra hours", run: extra("priya", "priya.sandell", 3, 1, "18:15", "Stayed to finish the deep clean.") },
  { label: "Rota: extra hours", run: extra("fergus", "fergus.holt", 1, 2, "17:45", "Late delivery to unload.", true) },
  { label: "Rota: swaps and open shifts", run: claim }, { label: "Rota: swaps and open shifts", run: swap },
];
