// Sample diary records for staging (src/stagingSeed.ts): four weeks at the Roastery, Cafe and ASG. The Factory's diary
// isn't started, as on the real site. Shapes: docs/data-model.md.
import type { Seeder, Unit } from "./stagingSeed";
import { addDays, dow, mondayOf } from "./rota/util";

const OPENING = ["Fridges, chilled displays and freezers working properly", "Other equipment (coffee machine, ovens, dishwasher) working properly", "Staff fit for work and wearing clean work clothes",
  "Food preparation areas clean and disinfected", "No evidence of pests", "Handwash basins stocked with soap and paper towels; hot water at all sinks", "Allergen information accurate for everything on sale today", "Probe thermometer working and clean"];
const CLOSING = ["Food past its use-by date thrown away", "Food in fridges covered, labelled and dated", "Food preparation areas cleaned and disinfected", "Equipment and utensils cleaned (including milk jugs and steam wand)",
  "Waste removed and new bin bags in place", "Dirty cloths and aprons removed for washing", "Floors swept and mopped", "Allergen information updated for tomorrow's items"];
const WEEKLY = ["Behind and under equipment swept and mopped", "Probe thermometer checked in iced and boiling water", "Dry stores checked for dates and damage"];
const list = (prefix: string, texts: string[]) => texts.map((t, i) => ({ id: prefix + (i + 1), t }));

interface Site { id: string; prefix: string; closed: number[]; address: string; opens: string; closes: string; people: string[]; units: [string, "fridge" | "freezer", number][] }
/** Closed days are 0 for Sunday, as the diary keeps them. */
export const SITES: Site[] = [
  { id: "roastery", prefix: "", closed: [0], address: "1 Sample Yard, Sampleton, ZZ1 1AA", opens: "08:10", closes: "16:45", people: ["Marlow Finch", "Fergus Holt", "Jonah Reeve"], units: [["Milk fridge", "fridge", 3.4], ["Sample store freezer", "freezer", -19.2]] },
  { id: "cafe", prefix: "sites/cafe/", closed: [], address: "2 Sample Street, Sampleton, ZZ1 1AB", opens: "08:40", closes: "17:15", people: ["Tilly Marsh", "Priya Sandell", "Callum Wick"], units: [["Under-counter fridge", "fridge", 3.1], ["Cake display", "fridge", 4.6], ["Kitchen freezer", "freezer", -18.8]] },
  { id: "asg", prefix: "sites/asg/", closed: [0], address: "3 Sample Green, Sampleton, ZZ1 1AC", opens: "08:05", closes: "16:40", people: ["Elsie Thorne", "Nora Quill", "Dev Larkin"], units: [["Bar fridge", "fridge", 3.8], ["Ice cream freezer", "freezer", -20.1]] },
];
type Docs = Parameters<Seeder["docs"]>[0];
const DAYS_BACK = 27;
const isOpen = (site: Site, day: string) => !site.closed.includes((dow(day) + 1) % 7);
const by = (name: string) => "web:" + name;

/** A temperature near `base` that is the same whenever it's worked out. */
const wobble = (base: number, n: number) => Math.round((base + ((n * 37) % 11 - 5) / 10) * 10) / 10;

async function settings(s: Seeder) {
  const started = s.day(-70), at = s.at(started, "10:00");
  await s.docs(SITES.map(site => ({ path: site.prefix + "settings/main", by: "Marlow Finch", at, data: {
    units: site.units.map(([name, kind], i) => ({ id: "u" + (i + 1), name, kind })), opening: list("o", OPENING), closing: list("c", CLOSING), weekly: list("w", WEEKLY),
    closedDays: site.closed, hide: {}, proveOff: [], trainingOff: [], info: { address: site.address, manager: "Marlow Finch", note: "" },
    startDate: s.day(-DAYS_BACK), startSet: true, updatedBy: by("Marlow Finch"), updatedAt: at,
  } })));
}

const PROBLEMS: Record<string, Record<number, [string, string]>> = {
  roastery: { 5: ["Grinder tripped its breaker mid-morning. Reset, and running again by 11:00.", "Fergus Holt"] },
  cafe: { 3: ["Cake display read 9.1°C at opening. Door seal had slipped; reseated and back to 4.4°C within the hour. Two cakes thrown away.", "Priya Sandell"], 12: ["Oat milk delivery short by one case. Supplier sending the rest tomorrow.", "Tilly Marsh"] },
  asg: { 8: ["Dishwasher left cloudy glasses. Rinse aid refilled and rewashed.", "Nora Quill"] },
};

const days = (site: Site) => async (s: Seeder) => {
  const docs = [], last = [...Array(DAYS_BACK + 1).keys()].find(back => back && isOpen(site, s.day(-back)))!;
  for (let back = DAYS_BACK; back >= 0; back--) {
    const day = s.day(-back);
    if (!isOpen(site, day)) continue;
    const opener = site.people[back % 3], closer = site.people[(back + 1) % 3];
    const opened = s.at(day, site.opens), shut = s.at(day, site.closes);
    // ASG was closed for a day; the Cafe missed two closing checks once; one site's last open day still needs signing off.
    if (site.id === "asg" && back === 15) {
      docs.push({ path: site.prefix + "days/" + day, by: "Marlow Finch", at: opened, data: { date: day, closed: { reason: "Water off in the street", by: by("Marlow Finch"), at: opened } } });
      continue;
    }
    const hot = site.id === "cafe" && back === 3;
    const temps = Object.fromEntries(site.units.map(([, , base], i) => ["u" + (i + 1), { am: { v: hot && i === 1 ? 9.1 : wobble(base, back + i * 3), by: by(opener), at: opened + 6e5 } }]));
    const ticks = (prefix: string, skip: string[] = []) => Object.fromEntries([...Array(8).keys()].map(i => prefix + (i + 1)).filter(id => !skip.includes(id)).map(id => [id, true]));
    const data: Record<string, unknown> = { date: day, temps, opening: { items: ticks("o", back === 0 && site.id === "asg" ? ["o5", "o7", "o8"] : []), by: by(opener), at: opened, allDone: { by: by(opener), at: opened } } };
    if (back === 0) {
      // Today is part done: temperatures still to do at ASG, closing checks to do everywhere.
      if (site.id === "asg") { delete data.temps; delete (data.opening as Record<string, unknown>).allDone; }
    } else {
      const missed = site.id === "cafe" && back === 9 ? ["c6", "c8"] : [];
      data.closing = { items: ticks("c", missed), by: by(closer), at: shut, ...(missed.length ? {} : { allDone: { by: by(closer), at: shut } }) };
      if (!(site.id === "cafe" && back === last)) data.signed = { by: by(closer), at: shut + 3e5, name: closer };
    }
    const problem = PROBLEMS[site.id][back];
    if (problem) data.problems = { text: problem[0], by: by(problem[1]), at: opened + 72e5 };
    docs.push({ path: site.prefix + "days/" + day, by: closer, at: back ? shut : opened, data });
  }
  await s.docs(docs);
};

async function weeks(s: Seeder) {
  const docs = [], thisWeek = mondayOf(s.today);
  for (const site of SITES) for (let n = 4; n >= 1; n--) {
    const week = addDays(thisWeek, -7 * n), who = "Marlow Finch";
    if (addDays(week, 6) < s.day(-DAYS_BACK)) continue;
    const end = s.at(addDays(week, site.closed.length ? 5 : 6), site.closes), signed = !(n === 1 && site.id === "asg");
    docs.push({ path: site.prefix + "weeks/" + week, by: who, at: end, data: { week, items: { w1: true, w2: true, ...(signed ? { w3: true } : {}) }, by: by(who), at: end,
      ...(n === 2 ? { notes: { text: "Good week. Remind everyone to date the milk when it's opened.", by: by(who), at: end } } : {}), ...(signed ? { signed: { by: by(who), at: end, name: who } } : {}) } });
  }
  await s.docs(docs);
}

// [name, how, how often, who, days since it was last done]. A few are overdue.
type Job = [string, string, string, string, number];
const CLEANING: Job[] = [
  ["Coffee machine deep clean", "Backflush with detergent, soak baskets and wipe the group seals.", "weekly", "Closer", 4],
  ["Fridge shelves and seals", "Empty one shelf at a time, wash in hot soapy water, sanitise and dry.", "weekly", "Opener", 10],
  ["Extractor and vents", "Remove the filters and wash. Wipe the hood.", "monthly", "Duty manager", 21],
  ["Behind the fridges", "Pull forward, vacuum the coils, mop.", "monthly", "Duty manager", 38],
  ["Descale the kettle and boiler", "Follow the label on the descaler, then rinse twice.", "fortnightly", "Closer", 6],
];
const EXTRAS: Job[] = [
  ["First aid box check", "Everything in date and restocked.", "monthly", "Duty manager", 34],
  ["Water filter date", "Check the date on the cartridge and order a new one if it's within a month.", "monthly", "Duty manager", 12],
];
const FIRE: Job[] = [
  ["Fire alarm test", "Set off a different call point each week; check the alarm is heard everywhere, then reset. Note which call point.", "weekly", "Duty manager", 3],
  ["Escape routes and fire doors", "Fire exits unlocked and clear inside and out, exit signs in place, fire doors close fully and aren't wedged open.", "weekly", "Duty manager", 9],
  ["Emergency lighting test", "Short test: switch the lights to battery (test key) and check every emergency light comes on; report any that don't.", "monthly", "Duty manager", 18],
  ["Fire drill", "Evacuate everyone to the assembly point; note how long it took, who took part and anything to improve.", "six-monthly", "Manager", 120],
  ["Fire extinguisher service", "Serviced by a competent engineer, who tags each one. Keep their certificate.", "yearly", "Manager (engineer)", 200],
];
const EVERY: Record<string, number> = { weekly: 7, fortnightly: 14, monthly: 30, "six-monthly": 182, yearly: 365 };

async function jobs(s: Seeder) {
  const docs = [];
  for (const [n, site] of SITES.entries()) for (const [collection, list] of [["cleaning", CLEANING], ["extras", EXTRAS], ["fire", FIRE]] as const) {
    for (const [i, [name, how, freq, who, since]] of list.entries()) {
      // The Cafe is the one with overdue jobs; the others are a few days ahead of it.
      const ago = n === 1 ? since : Math.min(since, Math.max(1, EVERY[freq] - 2));
      const person = site.people[i % 3], created = s.at(s.day(-70), "10:00");
      const log = [0, 1, 2].map(k => ago + k * EVERY[freq]).filter(d => d <= 400)
        .map((d, k) => ({ at: s.at(s.day(-d), "15:20"), by: by(site.people[(i + k) % 3]), note: collection === "fire" && i === 0 ? ["Front call point", "Back door call point", "Kitchen call point"][k] : "" }));
      docs.push({ path: `${site.prefix}${collection}/sample-${i + 1}`, by: person, at: log[0].at, data: { name, how, freq, who, createdAt: created, log, lastAt: log[0].at, lastBy: log[0].by, lastSet: false } });
    }
  }
  await s.docs(docs);
}

async function today(s: Seeder) {
  const docs: Docs = [], note = (site: Site, id: string, back: number, person: string, data: object) =>
    docs.push({ path: site.prefix + "handover/" + id, by: person, at: s.at(s.day(-back), "15:50"), data: { day: s.day(-back), by: by(person), at: s.at(s.day(-back), "15:50"), cleared: null, ...data } });
  const [roastery, cafe, asg] = SITES;
  note(roastery, "sample-1", 1, "Fergus Holt", { text: "Pallet of sample green coffee arriving before 10. The gate code is on the board." });
  note(cafe, "sample-1", 1, "Callum Wick", { text: "Only four oat milks left. A delivery is due first thing." });
  note(cafe, "sample-2", 2, "Tilly Marsh", { text: "Card reader two is slow to wake. Hold the green button for three seconds." });
  note(cafe, "sample-3", 1, "Priya Sandell", { text: "Ready for the weekend", kind: "checklist", items: Object.fromEntries(["Fold takeaway boxes", "Fill the sugar jars", "Write the cake labels", "Bring up two cases of cups"].map((t, i) =>
    ["i" + (i + 1), { t, n: i + 1, done: i < 2 ? { by: by("Priya Sandell"), at: s.at(s.day(-1), "16:20") } : null }])) });
  note(asg, "sample-1", 3, "Nora Quill", { text: "Plumber coming to look at the hand basin. Ring Marlow when they're done.", cleared: { by: by("Elsie Thorne"), at: s.at(s.day(-2), "11:05") } });
  note(asg, "sample-2", 1, "Dev Larkin", { text: "New sample menu goes up tomorrow. The old ones are under the till." });

  const issue = (site: Site, id: string, back: number, title: string, area: string, details: string, priority: string, extra: Record<string, unknown> = {}) => {
    const at = s.at(s.day(-back), "11:30"), person = site.people[0];
    docs.push({ path: site.prefix + "maintenance/" + id, by: person, at, data: { title, area, details, priority, status: "open", reportedBy: by(person), reportedAt: at, at, log: [], ...extra } });
  };
  issue(roastery, "sample-1", 6, "Chaff bin wheel broken", "Roasting room", "One wheel has cracked, so the bin drags.", "soon");
  issue(cafe, "sample-1", 2, "Hand basin tap drips", "Kitchen", "Drips constantly, worse when the hot is used.", "urgent", { assignee: by("Marlow Finch"), assigneeName: "Marlow Finch" });
  issue(cafe, "sample-2", 19, "Loose shelf in the store", "Store cupboard", "Left bracket has come away from the wall.", "later");
  const fixed = s.at(s.day(-7), "14:00");
  issue(asg, "sample-1", 11, "Light out over the till", "Front of house", "Flickered for a day, then went out.", "soon", { status: "done", doneBy: by("Marlow Finch"), doneAt: fixed, fixNote: "New tube fitted.", log: [{ at: fixed, by: by("Marlow Finch"), what: "Done", note: "New tube fitted." }] });
  await s.docs(docs);
}

const ALLERGENS: [string, string[], string, "drink" | "food"][] = [
  ["Flat white", ["Milk"], "Oat option available.", "drink"], ["Oat flat white", ["Cereals containing gluten"], "", "drink"], ["Mocha", ["Milk", "Soya"], "", "drink"],
  ["Sample carrot cake", ["Cereals containing gluten", "Eggs", "Milk", "Nuts"], "Walnuts in the topping.", "food"], ["Sample cheese scone", ["Cereals containing gluten", "Milk", "Mustard"], "", "food"],
  ["Sample vegan brownie", ["Soya"], "Made on a line that handles nuts.", "food"],
];

async function records(s: Seeder) {
  const docs: Docs = [];
  for (const [n, site] of SITES.entries()) {
    const add = (path: string, back: number, person: string, data: Record<string, unknown>) => docs.push({ path: site.prefix + path, by: person, at: s.at(s.day(-back), "10:15"), data });
    for (let i = 0; i < 7; i++) {
      const back = 1 + i * 4 + n, person = site.people[i % 3], at = s.at(s.day(-back), "09:20"), warm = n === 1 && i === 2;
      add(`deliveries/sample-${i + 1}`, back, person, { date: s.day(-back), at, supplier: i % 2 ? "Example Bakery" : "Sample Valley Dairy", supplierId: i % 2 ? "sample-2" : "sample-1", items: i % 2 ? "Cakes and scones" : "Milk, cream", chilled: warm ? 9.4 : wobble(4, i + n), frozen: null, noTemp: false,
        packaging: "ok", order: "ok", outcome: warm ? "rejected" : "accepted", note: warm ? "Milk at 9.4°C. Sent back with the driver." : "", by: by(person) });
      const [method, food, reading] = ([["probeIce", "", 0.2], ["probeBoil", "", 99.6], ["reheat", "Sample soup", 82], ["chill", "Milk", 4.1], ["cook", "Sample quiche", 78], ["hold", "Sample soup", 67], ["reheat", "Sample pie", n === 1 ? 68 : 79]] as const)[i];
      const pass = !(method === "reheat" && reading < 75);
      add(`proveit/sample-${i + 1}`, back, person, { date: s.day(-back), method, food, reading, unit: "°C", pass, action: pass ? "" : "Back in the oven for ten minutes, then 81°C.", by: by(person), at });
    }
    ALLERGENS.forEach(([name, contains, notes, kind], i) => add(`allergens/sample-${i + 1}`, 30, "Marlow Finch", { name, source: "", contains, notes, kind, by: by("Marlow Finch"), at: s.at(s.day(-30), "10:15") }));
    const supplier = (i: number, data: Record<string, unknown>) => add(`suppliers/sample-${i}`, 60, "Marlow Finch", { address: "Sampleton, ZZ1 1AD", rating: "5", notes: "", by: by("Marlow Finch"), at: s.at(s.day(-60), "10:15"), ...data });
    supplier(1, { name: "Sample Valley Dairy", supplies: "Milk, cream, butter", contact: "Orders desk", phone: "01632 960101", email: "orders@sample-valley.example.com" });
    supplier(2, { name: "Example Bakery", supplies: "Cakes, scones", contact: "Bakery office", phone: "01632 960102", email: "hello@example-bakery.example.com" });
    supplier(3, { name: "Made-up Paper Co", supplies: "Cups, lids, napkins", contact: "Sales", phone: "01632 960103", email: "sales@made-up-paper.example.com" });
    const contact = (i: number, data: Record<string, unknown>) => add(`contacts/sample-${i}`, 60, "Rowan Ashby", { person: "", outOfHours: "", email: "", account: "", notes: "", by: by("Rowan Ashby"), at: s.at(s.day(-60), "10:15"), visibility: "shared-business", ...data });
    contact(1, { type: "Plumber", name: "Example Plumbing", phone: "01632 960111", outOfHours: "07700 900111" });
    contact(2, { type: "Pest control", name: "Sample Pest Services", phone: "01632 960112", account: "SAMPLE-22" });
    contact(3, { type: "Coffee machine engineer", name: "Made-up Machines", phone: "01632 960113" });
    const review = (back: number, notes: string, yes: string[]) => add(`reviews/${s.day(-back)}`, back, "Marlow Finch", { date: s.day(-back), by: by("Marlow Finch"), at: s.at(s.day(-back), "16:00"), notes,
      answers: Object.fromEntries(["problems", "repeat", "reviewed", "supplier", "supplierContacts", "menu", "allergen", "equipment", "cleaning", "staff", "refresher", "openClose", "complaints", "probes", "extrasDone", "proveIt", "pests", "methods"]
        .map(k => [k, { a: yes.includes(k) ? "Yes" : "No", d: k === "problems" ? "Cake display warm once; seal reseated." : "" }])) });
    const good = ["reviewed", "supplierContacts", "allergen", "cleaning", "refresher", "openClose", "probes", "extrasDone", "proveIt", "methods"];
    review(n === 1 ? 36 : 12, "All in order.", good); review(n === 1 ? 64 : 40, "Ask the dairy for a later delivery slot.", [...good, "problems"]); // the Cafe's next one is overdue
    add("inspections/sample-1", 200, "Rowan Ashby", { inspectionDate: s.day(-200), inspector: "Sample Inspector", authority: "Sampleton Council", visitType: "Routine inspection", rating: 5, scores: { hygiene: "5", structure: "5", management: "0" }, revisitDate: "",
      summary: "A made-up inspection for staging.", goodPoints: ["Diary up to date", "Clear allergen labels"], issues: [
        { id: "i1", issue: "Paint flaking above the sink", area: "Kitchen", priority: "Low", action: "Rub down and repaint", deadline: s.day(-170), ref: "", done: true, doneBy: by("Marlow Finch"), doneAt: s.at(s.day(-180), "12:00"), fixNote: "Repainted." },
        ...(n === 1 ? [{ id: "i2", issue: "Seal on the cake display is worn", area: "Front of house", priority: "Medium", action: "Fit a new seal", deadline: s.day(14), ref: "", done: false }] : [])],
      notes: "", source: "", createdBy: by("Rowan Ashby"), createdAt: s.at(s.day(-199), "09:00"), updatedBy: by("Rowan Ashby"), updatedAt: s.at(s.day(-199), "09:00"), history: [] });
  }
  await s.docs(docs);
}

async function documents(s: Seeder) {
  const docs: Docs = [], who = "Rowan Ashby", at = s.at(s.day(-90), "09:00");
  const meta = { notes: "", source: "", createdBy: by(who), createdAt: at, updatedBy: by(who), updatedAt: at, history: [] };
  for (const [n, site] of SITES.entries()) {
    const add = (path: string, data: Record<string, unknown>) => docs.push({ path: site.prefix + path, by: who, at, data: { ...meta, ...data } });
    const row = (hazard: string, whoHarmed: string, existingControls: string, likelihood: number, severity: number, furtherAction = "") => ({ hazard, whoHarmed, existingControls, likelihood, severity, furtherAction, actionBy: furtherAction ? "Marlow Finch" : "", dueDate: furtherAction ? s.day(21) : "", done: false });
    add("plans/sample-1", { type: "risk", title: "Hot drinks and hot surfaces", assessor: who, date: s.day(-90), reviewDate: s.day(n === 1 ? -5 : 275), rows: [
      row("Scalds from hot drinks", "Customers, staff", "Lids on takeaways; drinks carried on trays.", 2, 3), row("Burns from the steam wand", "Staff", "Training on the first day; cloth kept by the machine.", 2, 2, "Add a reminder card by the machine"), row("Slips on wet floors", "Everyone", "Wet floor sign; mop up straight away.", 2, 3)] });
    add("onboarding/sample-1", { category: "Getting started", title: "Your first week", audience: "All staff", owner: "Marlow Finch", date: s.day(-90), reviewDate: s.day(275), summary: "What to expect in the first five days.", visibility: "shared-business", sections: [
      { heading: "Day one", body: "A tour, the fire exits, where to wash your hands and how the diary works." }, { heading: "By the end of the week", body: "Open and close with someone else, and finish your allergen training." }] });
  }
  const accident = (id: string, back: number, username: string, person: string, data: Record<string, unknown>) => (async () => docs.push({ path: "sites/cafe/accidents/" + id, by: person, at: s.at(s.day(-back), "13:40"), data: {
    date: s.day(-back), time: "13:20", place: "Kitchen", person, personType: "Employee", contact: "", hospital: "No", timeOff: "None", witnesses: "", riddor: "Not reportable", by: by(person), byName: person, at: s.at(s.day(-back), "13:40"), ownerUserId: (await s.person(username)).id, ...data } }))();
  await accident("sample-1", 10, "tilly.marsh", "Tilly Marsh", { what: "Caught a finger on the tin opener.", injury: "Small cut", firstAid: "Washed and covered with a blue plaster.", action: "Tin opener replaced." });
  await accident("sample-2", 45, "priya.sandell", "Priya Sandell", { what: "Splashed by the steam wand.", injury: "Minor scald to the hand", firstAid: "Cool water for twenty minutes.", action: "Went through steaming again with the team." });
  await s.docs(docs);
}

const TOPICS = ["hygiene", "cross", "cleaning", "chilling", "cooking", "allergens", "diary", "l2"];
async function training(s: Seeder) {
  const docs: Docs = [];
  for (const site of SITES) for (const [i, name] of site.people.entries()) {
    const username = name.toLowerCase().replace(" ", "."), done = TOPICS.slice(0, i === 2 ? 5 : i === 1 ? 7 : 8);
    docs.push({ path: `${site.prefix}staff/sample-${username.replace(".", "-")}`, by: "Rowan Ashby", at: s.at(s.day(-30), "12:00"), data: { name, role: i ? "Barista" : "Team leader", start: s.day(-400 + i * 90), notes: "", personId: "", ownerUserId: (await s.person(username)).id, sites: [site.id], at: s.at(s.day(-30), "12:00"),
      topics: Object.fromEntries(done.map((t, k) => [t, { date: s.day(-300 + i * 80 + k * 6), by: by("Marlow Finch") }])) } });
  }
  await s.docs(docs);
}

export const diaryUnits = (): Unit[] => [
  { label: "Diary: setup", run: settings }, ...SITES.map(site => ({ label: "Diary: " + site.id + " days", run: days(site) })), { label: "Diary: weeks", run: weeks },
  { label: "Diary: cleaning, extra and fire checks", run: jobs }, { label: "Diary: handover and problems", run: today },
  { label: "Diary: deliveries, allergens and reviews", run: records }, { label: "Diary: documents and accident book", run: documents }, { label: "Diary: training", run: training },
];
