// The admin section's data (admin.staffstrangerscoffee.com, public/admin/): an overview of the diary and the rota,
// people with their account, rota and training details, sites, activity, security and exports. Admins only
// (checked in index.ts before anything here runs). Reads the diary's documents and the rota's tables directly.
import { quarterAwaiting } from "./rota/leave/accrual";
import { newSicknessCount } from "./rota/sickness";
import { pendingClaimCount } from "./rota/extraHours";
import { audit } from "./audit";
import { browserMessagingNoise, deviceOf, errorCode, type ErrorReport, FILE_RECHECK_NOTE, FILE_SERVED, redactErrorText, safeErrorReport, whereOf } from "./errors";
import { emailReady, prefsOf, weeklySitesOf } from "./email/send";
import { User, nameKey } from "./auth";
import { backupFreshness } from "./backup";
import { setDoc } from "./docs";
import { ApiError, Env, invalid, json, readJson } from "./http";
import { addDays, isDay, londonToday, mondayOf, rotaWeekSummary } from "./rota";
import { diaryReminderReady, sendDiaryReminderTest } from "./slackDiary";
import { daySignatureNeedsReview, SLACK_DIARY_SITES, timesText } from "./slackDiaryText";
import { dailyOperations, dayStaffing, londonMinutes } from "./adminOverview";
import { loadClosures, loadSites } from "./rota/load";
import { hoursOn, openState } from "./rota/problems";
import { mins } from "./rota/util";
import { overviewLive } from "./adminOverviewLive";
import { overviewViews } from "./adminOverviewViews";
import { numberConflictMessage } from "./quickbooks/operationTypes";
import { csvCell } from "../public/shared/csv.js";
import { sumWorkedMinutes } from "../public/rota/staffing.js";
import type { Shift } from "./rota/types";

const SITES = [
  { id: "roastery", name: "Roastery", prefix: "", address: "10 Dove Street, Norwich, NR2 1DE" },
  { id: "cafe", name: "Cafe", prefix: "sites/cafe/", address: "21 Pottergate, Norwich, NR2 1DS" },
  { id: "asg", name: "ASG", prefix: "sites/asg/", address: "14 All Saints Green, Norwich, NR1 3NA" },
  { id: "factory", name: "Factory", prefix: "sites/factory/", address: "122 Ber Street, Norwich, NR1 3ES" },
] as const;
const siteOf = (id: string) => SITES.find((s) => s.id === id);
const TOPICS = ["hygiene", "cross", "cleaning", "chilling", "cooking", "allergens", "diary", "l2"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const displayHours = (minutes: number) => Math.round(minutes / 6) / 10;
const sumOvertimeMinutes = (shifts: Shift[], overtime: ReadonlyMap<Shift, number>) =>
  shifts.reduce((total, shift) => total + (overtime.get(shift) ?? 0), 0);

type Doc = Record<string, any>;
const parse = (s: string | null | undefined, fallback: any = null) => { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } };
async function docData(env: Env, path: string): Promise<Doc | null> {
  const r = await env.DB.prepare("SELECT data FROM docs WHERE path = ? AND deleted = 0").bind(path).first<{ data: string }>();
  return parse(r?.data);
}
/** Several documents by path, in one query. */
async function docsByPath(env: Env, paths: string[]): Promise<Map<string, Doc>> {
  const r = await env.DB.prepare("SELECT path, data FROM docs WHERE deleted = 0 AND path IN (SELECT value FROM json_each(?))")
    .bind(JSON.stringify(paths)).all<{ path: string; data: string }>();
  return new Map(r.results.map((x) => [x.path, parse(x.data, {})]));
}
const weekdayOf = (day: string) => new Date(day + "T00:00:00Z").getUTCDay();
const activityDate = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const shortDate = (day: string) => {
  const stamp = Date.parse(day + "T00:00:00Z");
  return Number.isFinite(stamp) ? activityDate.format(stamp) : "date unavailable";
};

interface UserRow {
  id: string; name: string; username: string; role: string; active: number; must_change: number; locked_until: number;
  created_at: number; created_by: string | null; last_login_at: number | null; quick_hash: string | null; email: string | null; email_prefs: string;
  start_date: string | null; phone: string | null; home_address: string | null;
}
const allUsers = (env: Env) => env.DB.prepare(
  "SELECT id, name, username, role, active, must_change, locked_until, created_at, created_by, last_login_at, quick_hash, email, email_prefs, start_date, phone, home_address FROM users ORDER BY active DESC, name_key",
).all<UserRow>().then((r) => r.results);

/* ---------- the diary today ---------- */

/** How far a site's diary page has got today: temperatures, opening checks, closing checks, sign-off. */
function dayProgress(settings: Doc | null, day: Doc | null, date: string) {
  if (!settings) return { setUp: false, closed: false, pct: 0, status: "Not set up" };
  if (day?.closed || (Array.isArray(settings.closedDays) && settings.closedDays.includes(weekdayOf(date)))) {
    return { setUp: true, closed: true, pct: 100, status: day?.closed?.reason ? `Closed: ${day.closed.reason}` : "Closed today" };
  }
  const due = (list: unknown) => (Array.isArray(list) ? list : []).filter((c: any) => c && !c.off && (!c.from || c.from <= date));
  const listDone = (list: unknown, part: Doc | undefined) => {
    const items = due(list);
    return !items.length || !!part?.allDone || items.every((c: any) => part?.items?.[c.id] === true);
  };
  const units = Array.isArray(settings.units) ? settings.units : [];
  const temps = units.every((u: any) => day?.temps?.[u.id]?.am?.v != null);
  const needsReview = daySignatureNeedsReview(day);
  const opening = listDone(settings.opening, day?.opening), closing = listDone(settings.closing, day?.closing), signed = !!day?.signed && !needsReview;
  const pct = [temps, opening, closing, signed].filter(Boolean).length * 25;
  const status = needsReview ? "Sign-off needs review" : signed ? "Signed off" : !temps ? "Temperatures to do" : !opening ? "Opening checks to do" : !closing ? "Closing checks to do" : "Ready to sign off";
  return { setUp: true, closed: false, pct, status };
}

/* ---------- overview ---------- */

// Collapse both rota contexts down to permitted aggregate facts. Keep only unassigned shifts
// for today's changing cover calculation. No names, notes or personal leave balances are stored.
async function planningSummary(env: Env, today: string, week: string, next: string) {
  const [current, following, quarter] = await Promise.all([
    rotaWeekSummary(env, week), rotaWeekSummary(env, next), quarterAwaiting(env),
  ]);
  const counts = (w: typeof current) => ({
    week: w.week, published: w.published, shifts: w.shifts.length,
    open: w.shifts.filter(s => !s.userId).length, problems: w.problems.filter(p => p.severity === "error").length,
  });
  const worked = current.shifts.filter(s => s.userId);
  const sites = SITES.map(s => {
    const here = current.shifts.filter(x => x.site === s.id);
    return {
      id: s.id, name: s.name, hours: displayHours(sumWorkedMinutes(here.filter(x => x.userId))),
      people: new Set(here.map(x => x.userId).filter(Boolean)).size, open: here.filter(x => !x.userId).length,
      inUse: current.sites.find(x => x.id === s.id)?.inUse ?? false,
    };
  });
  return {
    quarter, sites, thisW: counts(current), nextW: counts(following),
    rota: { hours: displayHours(sumWorkedMinutes(worked)), overtime: displayHours(sumOvertimeMinutes(worked, current.overtimeMinutes)), published: current.published },
    cover: {
      published: current.published,
      staffing: dayStaffing(today, current),
      sites: current.sites.map(({ id, name, opensAt, closesAt, dayHours }) => ({ id, name, opensAt, closesAt, dayHours })),
      shifts: current.shifts.filter(s => !s.userId && s.day === today).map(({ site, day, start, end }) => ({ site, day, start, end, userId: null })),
    },
  };
}

// From the five-minute scheduler, stagger away from top-of-hour jobs. Use the same saved
// London hours and closure rules as Rota. Late ticks, slow probes and active leases yield.
export async function warmOverview(env: Env, now: number, clock = Date.now): Promise<boolean> {
  const tick = new Date(now);
  if (tick.getUTCMinutes() % 15 !== 10 || Math.abs(clock() - now) > 120_000) return false;
  const start = clock(), today = londonToday(tick), local = londonMinutes(now);
  const [sites, closures] = await Promise.all([loadSites(env), loadClosures(env, today, today)]);
  if (clock() - start > 250) return false;
  const openingSoon = [...sites.values()].some(site => {
    const opens = hoursOn(site, today).opensAt;
    if (!opens || !openState({ sites, closures }, site.id, today).open) return false;
    const until = mins(opens) - local;
    return until >= 5 && until < 20;
  });
  if (!openingSoon) return false;
  const week = mondayOf(today), next = addDays(week, 7);
  return overviewViews(env, today, next, () => planningSummary(env, today, week, next), true);
}

export async function overview(env: Env, links: { rota: string; diary: string }, user: User) {
  const now = Date.now(), today = londonToday(new Date(now)), week = mondayOf(today), next = addDays(week, 7);
  const paths = SITES.flatMap(s => [`${s.prefix}settings/main`, `${s.prefix}days/${today}`]);
  const [views, live, customerTasks] = await Promise.all([
    overviewViews(env, today, next, () => planningSummary(env, today, week, next)),
    overviewLive(env, now, today, paths, SITES.map(s => `closed:${s.id}:${today}`)),
    import("./crmAccountAttention").then(m => m.accountAttention(env, today, user.name)).catch(() => null),
  ]);
  const { overview: { quarter, thisW, nextW, cover, rota, sites }, overviewTrade: business, backup } = views;
  const { users, timeOff, takeBy, health, dismissed, errs, profiles, clocks, sickness, extraHours, mailFails, heldInvoices, slackFails, sentToday, serverErrors } = live;
  const docs = new Map(live.documents.map(x => [x.path, parse(x.data, {})]));
  const active = users.filter((u) => u.active);
  const diaryToday = SITES.map((s) => ({ id: s.id, name: s.name, ...dayProgress(docs.get(`${s.prefix}settings/main`) ?? null, docs.get(`${s.prefix}days/${today}`) ?? null, today) }));

  const attention: any[] = (customerTasks ?? []).map(t => ({
    tone: "warn", icon: "coffee", title: t.title, detail: t.detail + (t.owner === user.name ? " · Assigned to you" : ""),
    priority: t.due <= today ? 2 : 4, at: Date.parse(t.due), assigned: t.owner === user.name,
    action: { label: "Open customer", href: t.href },
  }));
  for (const u of active.filter((u) => u.locked_until > now)) {
    const until = new Date(u.locked_until).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
    attention.push({ tone: "bad", icon: "lock", title: `${u.name} is locked out`, detail: `Too many wrong tries. Unlocks by itself at ${until}.`, action: { label: "Unlock", act: "unlock", id: u.id } });
  }
  for (const [w, label] of [[thisW, "This week's"], [nextW, "Next week's"]] as const) {
    if (w.published) continue;
    const bits = [`Week of ${shortDate(w.week)}`, w.shifts ? `${w.shifts} shift${w.shifts === 1 ? "" : "s"} planned` : "nothing planned yet"];
    if (w.open) bits.push(`${w.open} open`);
    if (w.problems) bits.push(`${w.problems} problem${w.problems === 1 ? "" : "s"}`);
    attention.push({ tone: "warn", icon: "cal", title: `${label} rota isn't published`, detail: bits.join(" · "), action: { label: "Open rota", href: `${links.rota}#week/${w.week}` } });
  }
  const requestedTimeOff = timeOff[0]?.total ?? 0;
  const { shiftRequests } = business;
  const waiting = requestedTimeOff + shiftRequests;
  if (waiting) {
    const names = timeOff.map((t) => `${t.name}, ${shortDate(t.from_day)}${t.to_day !== t.from_day ? `–${shortDate(t.to_day)}` : ""}`);
    attention.push({
      tone: "warn", icon: "clock", title: `${waiting} rota request${waiting === 1 ? "" : "s"} waiting`,
      detail: [requestedTimeOff ? `Time off: ${names.join("; ")}${requestedTimeOff > 3 ? " and more" : ""}` : "", shiftRequests ? `${shiftRequests} shift swap${shiftRequests === 1 ? "" : "s"}` : ""].filter(Boolean).join(". "),
      action: { label: "Review", href: `${links.rota}#requests` },
    });
  }
  // Holiday: the quarter's extra-hours holiday waiting for approval, and people running out of time to take theirs.
  if (quarter) attention.push({ tone: "warn", icon: "cal", title: `Holiday for extra hours: ${quarter.label} is ready to review`, detail: "Check each person's hours above their minimum contract and approve the holiday they've earned.", action: { label: "Review", href: `${links.rota}#leave-admin` } });
  if (takeBy.length) attention.push({ tone: "warn", icon: "cal", title: `${takeBy.length} ${takeBy.length === 1 ? "person has" : "people have"} holiday left to take`,
    detail: takeBy.slice(0, 4).map((p) => `${p.name}: ${Math.round(p.left * 100) / 100} days by ${shortDate(p.deadline)}`).join("; ") + (takeBy.length > 4 ? " and more" : ""), action: { label: "Review", href: `${links.rota}#leave-admin` } });
  // A site a member of staff marked closed today (managers plan closures ahead in Setup), so an admin sees it the same day.
  const roleOf = new Map(users.map((u) => ["web:" + u.name, u.role]));
  for (const s of SITES) {
    const c = docs.get(`${s.prefix}days/${today}`)?.closed;
    if (!c || roleOf.get(c.by) !== "staff" || dismissed.has(`closed:${s.id}:${today}`)) continue;
    const who = typeof c.by === "string" ? c.by.slice(4) : "Someone";
    attention.push({ tone: "warn", icon: "house", title: `The ${s.name} was marked closed today`, detail: `By ${who}${c.at ? ` at ${new Date(c.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" })}` : ""}: ${String(c.reason || "no reason given").slice(0, 120)}`, action: { label: "Open diary", href: links.diary }, dismiss: `closed:${s.id}:${today}` });
  }
  for (const s of diaryToday.filter((s) => !s.setUp)) {
    attention.push({ tone: "warn", icon: "house", title: `The ${s.name} isn't set up`, detail: "It needs a diary Setup before it's counted in the diary or can have shifts.", action: { label: "Set up", href: `#settings/sites?site=${s.id}` } });
  }
  if (errs && errs.n) {
    attention.push({ tone: "warn", icon: "warn", title: `${errs.n} error${errs.n === 1 ? "" : "s"} on the site in the last day`,
      detail: `Seen ${errs.times} time${errs.times === 1 ? "" : "s"} on staff devices or the server. See what and where.`, action: { label: "See errors", act: "errors" }, dismiss: "errors" });
  }
  // Staff who changed their own profile details (src/profile.ts): who and which fields, never the values.
  for (const c of profiles) attention.push({ dismiss: `profile:${c.id}`, tone: "info", icon: "user", title: c.text.replace(/\.$/, ""), detail: "Their new details are on their profile in People.", action: { label: "See people", go: "people" } });
  // New sickness forms (src/rota/sickness.ts): who and when, until an admin dismisses it.
  for (const c of sickness) attention.push({ dismiss: `sickness:${c.id}`, tone: "info", icon: "heart", title: c.title, detail: c.detail, action: { label: "Open Sickness", go: "sickness" } });
  // Extra hours claims waiting for approval (src/rota/extraHours.ts): each until it's approved or declined.
  for (const c of extraHours) attention.push({ id: `extra:${c.id}`, claims: c.total, tone: "warn", icon: "clock", title: c.title, detail: c.detail, action: { label: "Review", href: "#schedule/requests" } });
  if (extraHours[0]?.total > extraHours.length) attention.push({ id: "extra:more", claims: extraHours[0].total, tone: "warn", icon: "clock", title: `${extraHours[0].total - extraHours.length} more extra hours claims waiting`, detail: "All claims are in People → Requests.", action: { label: "Review", href: "#schedule/requests" } });
  // Devices whose clock needs correcting (src/index.ts flagClock).
  for (const c of clocks) attention.push({ dismiss: `clock:${c.id}`, tone: "warn", icon: "clock", title: c.text.split(". ")[0], detail: "The site uses the right UK time anyway. On the device: Settings → General → Date & Time → Set Automatically.", action: { label: "See activity", go: "activity" } });
  if (mailFails && mailFails.n) {
    attention.push({ tone: "warn", icon: "warn", title: `${mailFails.n} email ${mailFails.n === 1 ? "problem" : "problems"} in the last day`,
      detail: String(mailFails.t || "").slice(0, 160), action: { label: "See activity", go: "activity" }, dismiss: "email_failed" });
  }
  // Automatic invoices that stopped (src/autoInvoice.ts), e.g. a number already taken by an invoice typed into QuickBooks: say which and why.
  if (heldInvoices && heldInvoices.n) {
    attention.push({ tone: "warn", icon: "warn", title: heldInvoices.n === 1 ? `${heldInvoices.business}'s invoice needs attention` : `${heldInvoices.n} automatic invoices need attention`,
      detail: numberConflictMessage(heldInvoices.reason || "").replace(/^QuickBooks: /, "").slice(0, 220), action: {
        label: heldInvoices.n === 1 ? "Review invoice" : "Review automatic invoices",
        href: "#payment-hub?" + new URLSearchParams({ tool: "automatic", ...(heldInvoices.n === 1 ? { focus: heldInvoices.source } : {}) }),
      } });
  }
  if (slackFails && slackFails.n) {
    attention.push({ tone: "warn", icon: "warn", title: `${slackFails.n} Slack ${slackFails.n === 1 ? "notification needs" : "notifications need"} attention`,
      detail: String(slackFails.t || "").slice(0, 160), action: { label: "See activity", go: "activity" }, dismiss: "slack_failed" });
  }
  for (const u of active.filter((u) => u.must_change && !u.last_login_at && now - u.created_at > 2 * 864e5)) {
    const days = Math.floor((now - u.created_at) / 864e5);
    attention.push({ tone: "warn", icon: "user", title: `${u.name} hasn't signed in yet`, detail: `Added ${days} days ago with a temporary password.`, action: { label: "New password", act: "password", id: u.id } });
  }

  const open = diaryToday.filter((s) => s.setUp && !s.closed);
  const operational = dailyOperations(today, now, cover, diaryToday, links.rota);
  operational.alerts.push(...health);
  if (!customerTasks) operational.alerts.push({
    tone: "warn", icon: "coffee", title: "CRM tasks unavailable", detail: "Saved task deadlines could not be loaded.",
    priority: 3, status: "Unavailable", action: { label: "Open CRM", href: "#crm" },
  });
  const provisionedAt = users.reduce((first, user) => Math.min(first, user.created_at), now);
  if (now - (backup?.at ?? provisionedAt) > backupFreshness) {
    operational.alerts.unshift({
      tone: "bad", icon: "db",
      title: backup ? "Nightly backup is overdue" : "No completed backup recorded",
      detail: backup ? "No completed backup in the last 36 hours." : "The site has been set up for more than 36 hours without a completed backup.",
      action: { label: "View backups", act: "go", id: "data" },
    });
  }
  if (serverErrors?.n) operational.alerts.unshift({ tone: "bad", icon: "warn", title: `${serverErrors.n} server error${serverErrors.n === 1 ? "" : "s"} in the last hour`, detail: "Review the affected requests in Activity.", action: { label: "See errors", act: "errors" } });
  return {
    today, week,
    daily: { asOf: now, ...business, ...operational, nextWeek: nextW, thisWeekPublished: thisW.published },
    attention,
    stats: {
      diary: { done: open.filter((s) => s.pct === 100).length, open: open.length },
      rota,
      people: { active: active.length, locked: active.filter((u) => u.locked_until > now).length, notSignedIn: active.filter((u) => !u.last_login_at).length },
      backup,
    },
    diaryToday,
    rotaWeek: sites,
    rotaPublished: thisW.published,
    // Rota email setup, provider acceptances in the last day, and staff with an address.
    emails: { ready: emailReady(env), sentToday: sentToday?.n ?? 0, withAddress: active.filter((u) => u.has_email).length, active: active.length },
  };
}

/* ---------- people ---------- */

async function teamSettings(env: Env) {
  const {results} = await env.DB.prepare(
    "SELECT id, name, role, (email IS NOT NULL AND trim(email) != '') AS hasEmail, email_prefs FROM users WHERE active = 1 ORDER BY name COLLATE NOCASE, id",
  ).all<Pick<UserRow, "id" | "name" | "role" | "email_prefs"> & {hasEmail: number}>();
  return {
    emailReady: emailReady(env),
    people: results.map(person => ({
      id: person.id, name: person.name, role: person.role, hasEmail: !!person.hasEmail,
      emailPrefs: {weekly: prefsOf(person.email_prefs).weekly}, weeklySites: weeklySitesOf(person.email_prefs),
    })),
  };
}

export async function people(env: Env) {
  const now = Date.now(), today = londonToday(), week = mondayOf(today);
  const staffCols = SITES.map((s) => `${s.prefix}staff`);
  const [users, rota, staffDocs, summary, offs] = await Promise.all([
    allUsers(env),
    env.DB.prepare("SELECT user_id, contract_min, contract_max, sites, pattern, primary_site FROM rota_people").all<{ user_id: string; contract_min: number | null; contract_max: number | null; sites: string; pattern: string; primary_site: string | null }>(),
    env.DB.prepare("SELECT collection, data FROM docs WHERE deleted = 0 AND collection IN (SELECT value FROM json_each(?))").bind(JSON.stringify(staffCols)).all<{ collection: string; data: string }>(),
    rotaWeekSummary(env, week),
    env.DB.prepare("SELECT user_id, from_day, to_day, status FROM rota_time_off WHERE status IN ('requested', 'approved') AND to_day >= ? ORDER BY from_day").bind(today).all<{ user_id: string; from_day: string; to_day: string; status: string }>(),
  ]);
  const rotaBy = new Map(rota.results.map((r) => [r.user_id, r]));
  // Training records are kept per site, matched to a person by name; merge every site's copy.
  const training = new Map<string, { topics: Set<string>; signedAt: number | null; sites: Set<string> }>();
  for (const r of staffDocs.results) {
    const d = parse(r.data, {});
    if (typeof d.name !== "string") continue;
    const key = nameKey(d.name);
    const t = training.get(key) || { topics: new Set<string>(), signedAt: null, sites: new Set<string>() };
    for (const k of TOPICS) if (d.topics?.[k]?.date) t.topics.add(k);
    if (d.signed?.at && (!t.signedAt || d.signed.at > t.signedAt)) t.signedAt = d.signed.at;
    const site = SITES.find((s) => `${s.prefix}staff` === r.collection);
    if (site) t.sites.add(site.name);
    training.set(key, t);
  }
  return {
    topics: TOPICS,
    people: users.map((u) => {
      const r = rotaBy.get(u.id), t = training.get(nameKey(u.name));
      const mine = summary.shifts.filter((s) => s.userId === u.id);
      return {
        id: u.id, name: u.name, username: u.username, role: u.role, active: !!u.active, mustChange: !!u.must_change,
        locked: u.locked_until > now, lockedUntil: u.locked_until > now ? u.locked_until : null,
        lastLoginAt: u.last_login_at, createdAt: u.created_at, createdBy: u.created_by, quickPin: !!u.quick_hash,
        email: u.email || null, emailPrefs: prefsOf(u.email_prefs), weeklySites: weeklySitesOf(u.email_prefs),
        // The private staff profile (src/profile.ts): admins only, like everything on this page.
        profile: { startDate: u.start_date || null, phone: u.phone || "", address: u.home_address || "" },
        rota: {
          contractMin: r?.contract_min ?? null, contractMax: r?.contract_max ?? null, sites: parse(r?.sites, []), primarySite: r?.primary_site || null, pattern: parse(r?.pattern, {}),
          weekHours: displayHours(sumWorkedMinutes(mine)), weekOvertime: displayHours(sumOvertimeMinutes(mine, summary.overtimeMinutes)),
          timeOff: offs.results.filter((o) => o.user_id === u.id).slice(0, 3).map((o) => ({ from: o.from_day, to: o.to_day, status: o.status })),
        },
        training: { topics: t ? TOPICS.filter((k) => t.topics.has(k)) : [], signedAt: t?.signedAt ?? null, sites: t ? [...t.sites] : [] },
      };
    }),
  };
}

/* ---------- sites ---------- */

export async function sites(env: Env) {
  const [docs, rotaSites, rotaPeople, users] = await Promise.all([
    docsByPath(env, SITES.map((s) => `${s.prefix}settings/main`)),
    env.DB.prepare("SELECT site, opens_at, closes_at, min_people, day_hours FROM rota_sites").all<{ site: string; opens_at: string | null; closes_at: string | null; min_people: number; day_hours: string }>(),
    env.DB.prepare("SELECT user_id, sites, primary_site FROM rota_people").all<{ user_id: string; sites: string; primary_site: string | null }>(),
    env.DB.prepare("SELECT id FROM users WHERE active = 1").all<{ id: string }>(),
  ]);
  const sitesOf = new Map(rotaPeople.results.map((r) => [r.user_id, [...(r.primary_site ? [r.primary_site] : []), ...(parse(r.sites, []) as string[])]]));
  const count = (list: unknown) => (Array.isArray(list) ? list.filter((c: any) => c && !c.off).length : 0);
  return {
    sites: SITES.map((s) => {
      const set = docs.get(`${s.prefix}settings/main`) ?? null;
      const r = rotaSites.results.find((x) => x.site === s.id);
      const here = users.results.filter((u) => (sitesOf.get(u.id) || []).includes(s.id)).length;
      const anywhere = users.results.filter((u) => !(sitesOf.get(u.id) || []).length).length;
      return {
        id: s.id, name: s.name, address: s.address, setUp: !!set,
        diary: set ? {
          units: Array.isArray(set.units) ? set.units.length : 0, opening: count(set.opening), closing: count(set.closing), weekly: count(set.weekly),
          closedDays: (Array.isArray(set.closedDays) ? set.closedDays : []).filter((d: unknown) => typeof d === "number" && d >= 0 && d <= 6).map((d: number) => WEEKDAYS[d]),
          manager: typeof set.info?.manager === "string" ? set.info.manager : "",
        } : null,
        rota: { opensAt: r?.opens_at ?? null, closesAt: r?.closes_at ?? null, minPeople: r?.min_people ?? 1, dayHours: parse(r?.day_hours, {}) },
        people: here, anywhere,
        slack: slackOf(env, s.id),
      };
    }),
  };
}

/** The site's daily Slack reminders (src/slackDiary.ts): its channel, whether it's connected and when they go. */
function slackOf(env: Env, site: string) {
  const s = SLACK_DIARY_SITES.find((x) => x.id === site);
  return s ? { channel: s.channel, secret: s.secret, connected: diaryReminderReady(env, site), times: timesText(site) } : null;
}

/** Copies one site's diary Setup to a site that has none yet (for example the Roastery's to the Factory). */
async function copySetup(env: Env, user: User, to: string, body: any) {
  const target = siteOf(to), source = siteOf(String(body?.from || ""));
  if (!target || !source || source.id === target.id) throw invalid("Choose a site to copy from.");
  const alreadySetUp = () => new ApiError(409, "conflict", `The ${target.name} is already set up. Change it in the diary's Setup.`);
  if (await docData(env, `${target.prefix}settings/main`)) throw alreadySetUp();
  const src = await docData(env, `${source.prefix}settings/main`);
  if (!src) throw new ApiError(409, "conflict", `The ${source.name} isn't set up, so there's nothing to copy.`);
  const today = londonToday();
  const data: Doc = { ...src, info: { ...(src.info || {}), address: target.address, note: "" }, startDate: today, updatedBy: "web:" + user.name, updatedAt: Date.now() };
  for (const k of ["startSet", "publishedAt", "publishedFrom"]) delete data[k];
  // Checks count from today at the new site, so no earlier day is incomplete.
  for (const k of ["opening", "closing", "weekly"]) if (Array.isArray(data[k])) data[k] = data[k].map((c: Doc) => ({ ...c, from: today }));
  try {
    await setDoc(env, `${target.prefix}settings/main`, data, "web:" + user.name, { ifVersion: 0 });
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) throw alreadySetUp();
    throw error;
  }
  await audit(env, "setup_copied", user.name, `${user.name} copied the ${source.name}'s diary Setup to the ${target.name}`);
  return { ok: true };
}

/* ---------- activity ---------- */

const COLLECTION_LABEL: Record<string, string> = {
  days: "the diary", weeks: "the end-of-week checks", extras: "an extra check", cleaning: "a cleaning job", proveit: "a Prove it check",
  allergens: "an allergen item", allergenDocs: "an allergen PDF", suppliers: "a supplier", contacts: "a contact", staff: "a training record",
  reviews: "the 4-weekly review", plans: "a HACCP or risk document", onboarding: "an onboarding document", inspections: "an EHO inspection",
  deliveries: "a delivery", maintenance: "a maintenance job", fire: "a fire safety check", accidents: "an accident book entry", settings: "the Setup",
};
const who = (by: string | null, names: Map<string, string>) => !by ? "Someone" : by.startsWith("web:") ? by.slice(4) : names.get(by) || "Someone";

export async function activity(env: Env, kind: string, query = new URLSearchParams()) {
  const q = (query.get("q") || "").trim().toLowerCase(), from = query.get("from"), to = query.get("to");
  if (q.length > 120 || (from && !isDay(from)) || (to && !isDay(to)) || (from && to && from > to)) throw invalid("Choose a valid search and date range.");
  const atStart = (day: string) => {
    const at = Date.parse(day + "T00:00:00Z");
    const offset = new Intl.DateTimeFormat("en-GB", {timeZone:"Europe/London",timeZoneName:"longOffset"}).formatToParts(at).find(p => p.type === "timeZoneName")?.value || "";
    return at - (offset === "GMT+01:00" ? 3600000 : 0);
  };
  const fromAt = from ? atStart(from) : 0, until = to ? atStart(addDays(to, 1)) : Date.now() + 600000;
  const want = (k: string) => kind !== "errors" && (!kind || kind === "all" || kind === k);
  type ActivityDoc = { path: string; collection: string; doc_id: string; entry_title: string; deleted: number; updated_at: number; updated_by: string };
  const list = <T>(sql: string, at: string, fields: string[]) => {
    const filter = q ? " AND (" + fields.map(field => `instr(lower(COALESCE(${field},'')),?)>0`).join(" OR ") + ")" : "";
    return env.DB.prepare(`${sql} AND ${at}>=? AND ${at}<?${filter} ORDER BY ${at} DESC LIMIT 120`).bind(fromAt, until, ...(q ? fields.map(() => q) : [])).all<T>();
  };
  const diarySite = "(CASE WHEN path LIKE 'sites/cafe/%' THEN 'Cafe' WHEN path LIKE 'sites/asg/%' THEN 'ASG' WHEN path LIKE 'sites/factory/%' THEN 'Factory' WHEN path LIKE 'config/%' THEN 'all sites' ELSE 'Roastery' END)";
  // The timeline needs a short label, never the contents of a record. Apply the
  // same redactions when filtering so a search cannot match a hidden field.
  const diaryTitle = `CASE
    WHEN collection IN ('staff','accidents','settings','days','weeks') OR collection LIKE '%/staff'
      OR collection LIKE '%/accidents' OR collection LIKE '%/settings' OR collection LIKE '%/days'
      OR collection LIKE '%/weeks' OR NOT json_valid(data) THEN ''
    WHEN json_type(data,'$.title')='text' THEN substr(data->>'$.title',1,60)
    WHEN json_type(data,'$.name')='text' THEN substr(data->>'$.name',1,60)
    WHEN json_type(data,'$.supplier')='text' THEN substr(data->>'$.supplier',1,60)
    ELSE '' END`;
  const [docs, people, weeks, offs, reqs, adjusted, log] = await Promise.all([
    want("diary") ? list<ActivityDoc>(`SELECT path, collection, doc_id, ${diaryTitle} AS entry_title, deleted, updated_at, updated_by
      FROM docs WHERE source='web' AND updated_by IS NOT NULL`, "updated_at", ["updated_by", "collection", "doc_id", diarySite, diaryTitle]) : null,
    want("diary") ? docData(env, "config/people") : null,
    want("rota") ? list<{ week: string; published_at: number; name: string | null }>("SELECT w.week, w.published_at, u.name FROM rota_weeks w LEFT JOIN users u ON u.id=w.published_by WHERE w.published_at IS NOT NULL","w.published_at",["u.name","w.week"]) : null,
    want("rota") ? list<{ from_day: string; to_day: string; status: string; decided_at: number; who: string; by: string | null }>("SELECT t.from_day, t.to_day, t.status, t.decided_at, u.name AS who, d.name AS by FROM rota_time_off t JOIN users u ON u.id=t.user_id LEFT JOIN users d ON d.id=t.decided_by WHERE t.decided_at IS NOT NULL AND t.status IN ('approved','declined')","t.decided_at",["u.name","d.name","t.from_day","t.to_day"]) : null,
    want("rota") ? list<any>("SELECT r.kind, r.status, r.decided_at, s.day, s.site, t.name AS taker, d.name AS by FROM rota_requests r JOIN rota_shifts s ON s.id=r.shift_id LEFT JOIN users t ON t.id=r.taker LEFT JOIN users d ON d.id=r.decided_by WHERE r.decided_at IS NOT NULL AND r.status IN ('approved','declined')","r.decided_at",["d.name","t.name","s.site","s.day"]) : null,
    want("rota") ? list<any>("SELECT s.day, s.site, s.adjust_note, s.adjusted_at, s.actual_start, s.actual_end, u.name AS who, d.name AS by FROM rota_shifts s LEFT JOIN users u ON u.id=s.user_id LEFT JOIN users d ON d.id=s.adjusted_by WHERE s.adjusted_at IS NOT NULL","s.adjusted_at",["u.name","d.name","s.site","s.day"]) : null,
    want("account") ? list<{ at: number; kind: string; text: string }>("SELECT at, kind, text FROM audit_log WHERE kind<>'signin_failed'","at",["text","kind"]) : null,
  ]);
  const names = new Map(Object.entries(people || {}).filter(([, v]) => typeof v === "string") as [string, string][]);
  const items: { kind: string; at: number; text: string; where: string }[] = [];
  for (const d of docs?.results || []) {
    const site = SITES.find((s) => s.prefix && d.path.startsWith(s.prefix)) || SITES[0];
    const col = d.collection.split("/").pop()!;
    const title = d.entry_title;
    let what = d.path === "config/shared" ? "the shared setup" : COLLECTION_LABEL[col] || col;
    if (col === "days" && isDay(d.doc_id)) what = `the diary for ${shortDate(d.doc_id)}`;
    else if (col === "weeks" && isDay(d.doc_id)) what = `the end-of-week checks for the week of ${shortDate(d.doc_id)}`;
    else if (title && col !== "staff" && col !== "accidents" && col !== "settings") what += ` (${title.slice(0, 60)})`;
    items.push({ kind: "diary", at: d.updated_at, text: `${who(d.updated_by, names)} ${d.deleted ? "removed" : "updated"} ${what}`, where: d.path.startsWith("config/") ? "Kitchen Diary · all sites" : `Kitchen Diary · ${site.name}` });
  }
  for (const w of weeks?.results || []) items.push({ kind: "rota", at: w.published_at, text: `${w.name || "Someone"} published the rota for the week of ${shortDate(w.week)}`, where: "Rota" });
  for (const t of offs?.results || []) items.push({ kind: "rota", at: t.decided_at, text: `${t.by || "Someone"} ${t.status} ${t.who}'s time off, ${shortDate(t.from_day)}${t.to_day !== t.from_day ? `–${shortDate(t.to_day)}` : ""}`, where: "Rota" });
  for (const r of reqs?.results || []) items.push({ kind: "rota", at: r.decided_at, text: `${r.by || "Someone"} ${r.status} ${r.taker ? `${r.taker} taking` : "a request for"} a shift on ${shortDate(r.day)}`, where: `Rota · ${siteOf(r.site)?.name || r.site}` });
  for (const s of adjusted?.results || []) items.push({ kind: "rota", at: s.adjusted_at, text: `${s.by || "Someone"} amended ${s.who ? `${s.who}'s` : "a"} shift on ${shortDate(s.day)}: ${s.actual_start}–${s.actual_end}${s.adjust_note ? `, ${s.adjust_note}` : ""}`, where: `Rota · ${siteOf(s.site)?.name || s.site}` });
  for (const l of log?.results || []) {
    const legacyWholesale = /^email_(sent|failed)$/.test(l.kind) && /\b(?:wholesale (?:order|invite|password reset)|(?:order confirmation|shipped email for|collected email for|standing order (?:change|skip)|standing order request (?:approved|declined)) WS-[A-F0-9]{32}|test new-order email)\b/i.test(l.text);
    const where = l.kind.startsWith("wholesale_email_") || legacyWholesale ? "Wholesale emails"
      : l.kind.startsWith("wholesale_") ? "Wholesale"
      : l.kind === "email_delivery_problem" || l.kind === "email_tracking_failed" ? "Email delivery"
      : l.kind.startsWith("email_") && l.kind !== "email_changed" ? "Rota emails"
      : l.kind === "backup" ? "Backups" : l.kind === "setup_copied" ? "Kitchen Diary"
      : l.kind === "clock_off" ? "Devices" : l.kind.startsWith("profile_") ? "Staff profiles" : "Accounts";
    let text = redactErrorText(l.text);
    // Stored audit entries may predate credential redaction. A match against
    // their original text must still match a safe field before it is returned.
    if (q && !text.toLowerCase().includes(q) && !l.kind.toLowerCase().includes(q)) continue;
    if (l.kind === "wholesale_preview_status") text = text.replace(/ No fulfilment action was sent\.$/, "");
    if (l.kind === "email_sent") text = text.replace(/^Emailed (.+?): /, "Resend accepted email for $1 — ");
    items.push({ kind: "account", at: l.at, text, where });
  }
  // Errors: only on their own tab (they're for whoever looks after the site, not the day's activity).
  if (kind === "errors") {
    const APP: Record<string, string> = { diary: "Kitchen Diary", rota: "Rota", admin: "Admin", signin: "Staff Login", wholesale: "Strangers Wholesale", worker: "Server" };
    const uk = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format;
    const floor = Math.max(fromAt, Date.now() - 30 * 86400000);
    let codes: string[] = [];
    const reference = /^e-[a-z0-9]{6}$/i.test(q);
    if (reference) {
      const keys = await env.DB.prepare("SELECT key FROM errors WHERE last_at>=? AND last_at<?").bind(floor, until).all<{key:string}>();
      codes = keys.results.filter(row => errorCode(row.key).toLowerCase() === q).map(row => row.key);
    }
    const match = reference ? " AND key IN (SELECT value FROM json_each(?))" : q ? " AND instr(lower(message || ' ' || app || ' ' || page || ' ' || COALESCE(who,'') || ' ' || ua),?)>0" : "";
    const result = await env.DB.prepare(`SELECT key,source,app,page,message,detail,ua,who,first_at,last_at,count FROM errors WHERE last_at>=? AND last_at<?${match} ORDER BY last_at DESC LIMIT 120`)
      .bind(floor, until, ...(reference ? [JSON.stringify(codes)] : q ? [q] : [])).all<ErrorReport & {key:string;first_at:number;last_at:number;count:number}>();
    for (const row of result.results) {
      // Existing reports may predate credential redaction. Preserve their original reference codes.
      const e = { ...row, ...safeErrorReport(row) };
      if (q && !reference && ![e.message, e.app, e.page, e.who, e.ua].join(" ").toLowerCase().includes(q)) continue;
      const code = errorCode(e.key), at = e.detail === FILE_SERVED ? "" : whereOf(e.detail), device = e.ua ? deviceOf(e.ua) : "";
      const browserMessage = e.source === "page" && browserMessagingNoise(e.message, e.detail);
      // Everything needed to find and fix it, laid out to be read from a screenshot or pasted as text.
      const report = [
        `Strangers Coffee error ${code}`,
        `What:   ${e.message}`,
        at ? `Where:  ${at}` : "",
        `App:    ${APP[e.app] || e.app}, ${e.source === "server" ? "request" : "page"} ${e.page}`,
        `When:   last ${uk(e.last_at)} (UK time)${e.count > 1 ? `; first ${uk(e.first_at)}; ${e.count} times` : ""}`,
        `Who:    ${[e.who || (e.source === "page" ? "signed out" : "the server"), device].filter(Boolean).join(" · ")}`,
        e.ua ? `Device: ${e.ua}` : "",
        e.detail === FILE_SERVED ? `Note:   ${FILE_RECHECK_NOTE}` : e.detail ? `${e.source === "server" ? "Detail" : "Stack"}:\n${e.detail.split("\n").map((l) => "  " + l.trim()).join("\n")}` : "",
      ].filter(Boolean).join("\n");
      items.push({ kind: "error", at: e.last_at, text: e.message, code, at_line: at,
        where: [code, APP[e.app] || e.app, e.page, e.count > 1 ? `${e.count} times since ${shortDate(londonToday(new Date(e.first_at)))}` : "", e.who || (e.source === "page" ? "signed out" : ""), device, e.detail === FILE_SERVED ? "file available on recheck" : browserMessage ? "browser extension" : ""].filter(Boolean).join(" · "),
        detail: e.detail === FILE_SERVED ? FILE_RECHECK_NOTE : e.detail, report } as any);
    }
  }
  items.sort((a, b) => b.at - a.at);
  return { items: items.slice(0, 120) };
}

/* ---------- security ---------- */

export async function security(env: Env) {
  const now = Date.now();
  const [users, failed, locks] = await Promise.all([
    allUsers(env),
    env.DB.prepare("SELECT at, text FROM audit_log WHERE kind = 'signin_failed' AND at > ? ORDER BY at DESC").bind(now - 864e5).all<{ at: number; text: string }>(),
    env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE kind = 'locked' AND at > ?").bind(now - 7 * 864e5).first<{ n: number }>(),
  ]);
  const active = users.filter((u) => u.active);
  return {
    locked: active.filter((u) => u.locked_until > now).map((u) => ({ id: u.id, name: u.name, until: u.locked_until, pinOff: u.role !== "admin" && !u.quick_hash })),
    failed24h: failed.results.length,
    recentFailed: failed.results.slice(0, 8),
    locks7d: locks?.n ?? 0,
    quickPins: active.filter((u) => u.quick_hash).length,
    admins: active.filter((u) => u.role === "admin").length,
    switchedOff: users.filter((u) => !u.active).length,
  };
}

/* ---------- exports ---------- */

/** One CSV cell: quoted, and with a leading quote on anything a spreadsheet would run as a formula. */
const cell = (v: unknown) => csvCell(v, true);
const csv = (name: string, rows: unknown[][]) => new Response(rows.map((r) => r.map(cell).join(",")).join("\r\n") + "\r\n", {
  headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "private, no-store" },
});

async function exportPeople(env: Env) {
  const { people: list } = await people(env);
  return csv("people.csv", [
    ["name", "username", "role", "active", "rota_sites", "contract_min", "contract_max", "training_topics", "last_sign_in"],
    ...list.map((p) => [p.name, p.username, p.role, p.active ? "yes" : "no", [...(p.rota.primarySite ? [p.rota.primarySite] : []), ...p.rota.sites].map((s: string) => siteOf(s)?.name || s).join("; ") || "any",
      p.rota.contractMin ?? "", p.rota.contractMax ?? "", p.training.topics.length, p.lastLoginAt ? new Date(p.lastLoginAt).toISOString() : ""]),
  ]);
}

async function exportShifts(env: Env, url: URL) {
  const today = londonToday();
  const from = url.searchParams.get("from") || addDays(today, -30), to = url.searchParams.get("to") || today;
  if (!isDay(from) || !isDay(to) || to < from) throw invalid("Choose real dates.");
  if (new Date(to).getTime() - new Date(from).getTime() > 366 * 864e5) throw invalid("Export up to a year at a time.");
  const rows = await env.DB.prepare(
    `SELECT s.day, s.site, s.start, s.end, s.break_mins, s.job, s.actual_start, s.actual_end, s.actual_break, s.adjust_note, u.name
     FROM rota_shifts s LEFT JOIN users u ON u.id = s.user_id WHERE s.day BETWEEN ? AND ? ORDER BY s.day, s.site, s.start`,
  ).bind(from, to).all<any>();
  const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const paid = (a: string, b: string, brk: number) => Math.max(0, mins(b) - mins(a) - (brk || 0)) / 60;
  return csv(`shifts-${from}-to-${to}.csv`, [
    ["date", "site", "person", "job", "planned_start", "planned_end", "planned_break_mins", "worked_start", "worked_end", "worked_break_mins", "paid_hours", "note"],
    ...rows.results.map((s) => {
      const amended = s.actual_start && s.actual_end;
      const hours = amended ? paid(s.actual_start, s.actual_end, s.actual_break ?? s.break_mins) : paid(s.start, s.end, s.break_mins);
      return [s.day, siteOf(s.site)?.name || s.site, s.name || "Open shift", s.job, s.start, s.end, s.break_mins,
        amended ? s.actual_start : "", amended ? s.actual_end : "", amended ? s.actual_break ?? s.break_mins : "", Math.round(hours * 100) / 100, s.adjust_note || ""];
    }),
  ]);
}

/** The notices on the Overview that can be dismissed: things that happened, not things still to do. Errors and
 *  failed emails come back when there's a new one; a device's clock or a site closed today don't come back. */
const DISMISSIBLE = /^(errors|email_failed|slack_failed|clock:\d{1,12}|profile:\d{1,12}|sickness:[\w-]{1,64}|closed:[a-z]{1,20}:\d{4}-\d{2}-\d{2})$/;
async function dismiss(env: Env, user: User, body: any) {
  const key = body?.key;
  if (typeof key !== "string" || !DISMISSIBLE.test(key)) throw invalid("That notice can't be dismissed.");
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("INSERT OR REPLACE INTO admin_dismissed (key, at, by) VALUES (?, ?, ?)").bind(key, now, user.name),
    env.DB.prepare("DELETE FROM admin_dismissed WHERE at < ?").bind(now - 30 * 864e5),
  ]);
  return { ok: true };
}

/* ---------- routes: /api/admin/<these> ---------- */

/** The admin section's routes. Returns null for routes it doesn't handle (accounts and backups are elsewhere). */
export async function handleAdminView(req: Request, env: Env, route: string, user: User, links: { rota: string; diary: string }): Promise<Response | null> {
  const m = req.method;
  if (route === "reliability") {
    const url = new URL(req.url);
    if (env.ADMIN_HOST && url.hostname !== env.ADMIN_HOST) throw new ApiError(404, "not_found", "Open Reliability on the Admin site.");
    if (m !== "GET") throw new ApiError(405, "method_not_allowed", "Use GET for Reliability.");
    const { reliability } = await import("./reliability");
    return json(await reliability(env, url));
  }
  if (route === "system-health") {
    if (env.ADMIN_HOST && new URL(req.url).hostname !== env.ADMIN_HOST) throw new ApiError(404, "not_found", "Open System health on the Admin site.");
    if (m !== "GET") throw new ApiError(405, "method_not_allowed", "Use GET for System health.");
    const { systemHealth } = await import("./systemHealth");
    return json(await systemHealth(env));
  }
  if (route === "overview" && m === "GET") {
    // Only revalidate after the full identity check and the fresh, viewer-specific merge.
    // The clock is transmitted separately on 304; all actual notices and deadlines are hashed.
    const body = await overview(env, links, user);
    const { asOf, ...daily } = body.daily;
    const bytes = new TextEncoder().encode(JSON.stringify([user.id, { ...body, daily }]));
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    const etag = `W/"ov-${btoa(String.fromCharCode(...new Uint8Array(hash)))}"`;
    const headers = { "cache-control": "private, no-store", ETag: etag, "X-Strangers-As-Of": String(asOf) };
    if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
    return json(body, 200, headers);
  }
  if (route === "sickness/new" && m === "GET") return json({ count: await newSicknessCount(env, user.id, Date.now()) });
  if (route === "extra-hours/pending" && m === "GET") return json({ count: await pendingClaimCount(env) });
  if (route === "overview/dismiss" && m === "POST") return json(await dismiss(env, user, await readJson<any>(req, 1024)));
  if (route === "settings/team" && m === "GET") {
    if (env.ADMIN_HOST && new URL(req.url).hostname !== env.ADMIN_HOST) throw new ApiError(404, "not_found", "Open Settings on the Admin site.");
    return json(await teamSettings(env));
  }
  if (route === "people" && m === "GET") return json(await people(env));
  if (route === "sites" && m === "GET") return json(await sites(env));
  const copy = route.match(/^sites\/([a-z]+)\/copy-setup$/);
  if (copy && m === "POST") return json(await copySetup(env, user, copy[1], await readJson<any>(req, 1024)));
  const slackTest = route.match(/^sites\/([a-z]+)\/slack-test$/);
  if (slackTest && m === "POST") {
    const body = await readJson<any>(req, 1024);
    if (body?.slot !== "morning" && body?.slot !== "evening") throw invalid("Choose the morning or the end-of-day message.");
    return json(await sendDiaryReminderTest(env, slackTest[1], body.slot));
  }
  if (route === "activity" && m === "GET") { const query = new URL(req.url).searchParams; return json(await activity(env, query.get("kind") || "all", query)); }
  if (route === "security" && m === "GET") return json(await security(env));
  if (route === "security/reset-pins" && m === "POST") {
    const r = await env.DB.prepare("UPDATE users SET quick_hash = NULL, quick_salt = NULL WHERE quick_hash IS NOT NULL").run();
    await audit(env, "pins_reset", user.name, `${user.name} reset everyone's quick PIN (${r.meta.changes})`);
    return json({ ok: true, reset: r.meta.changes });
  }
  if (route === "security/sign-out-all" && m === "POST") {
    await env.DB.prepare("UPDATE users SET session_ver = session_ver + 1").run();
    await audit(env, "signed_out_all", user.name, `${user.name} signed everyone out`);
    return json({ ok: true });
  }
  if (route === "export/people.csv" && m === "GET") return exportPeople(env);
  if (route === "export/shifts.csv" && m === "GET") return exportShifts(env, new URL(req.url));
  return null;
}
