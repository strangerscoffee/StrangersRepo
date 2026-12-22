// Payroll review for a calendar month or a Monday–Sunday week (admins only). Everyone who
// worked or was off in the period: paid hours on the rota (recorded hours where there are any) by site,
// basic and overtime hours, holiday, sickness, unpaid and unauthorised absence, and two CSVs: one row a person for
// payroll, and every shift for checking it.
//
// Overtime is worked out a week at a time and allocated to the shifts where it was worked. For completed weeks with
// dated coverage, use the maximum in effect for that week. Whole-week context crosses month boundaries,
// but each shift's basic and overtime hours belong to its own calendar month.
import type { Env } from "../http";
import { invalid, json, SQL_NOW_MS } from "../http";
import type { StaffWritePermission } from "../access";
import type { User } from "../auth";
import { ROTA_SITES, Shift, ShiftRow } from "./types";
import { addDays, conflict, dateOf, isDay, isoOf, londonToday, mondayOf, round2 } from "./util";
import { markOvertime, toShift } from "./shift";
import { payrollRevisionRead } from "./payrollSchema";
import { hoursFromMinutes, paidMinutes, sumWorkedMinutes, workedMinutes } from "../../public/rota/staffing.js";
import { csvCell } from "../../public/shared/csv.js";

export const isMonth = (s: unknown): s is string => typeof s === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);

/** The first and last day of a month "YYYY-MM". */
export function monthRange(month: string): { from: string; to: string } {
  const d = dateOf(month + "-01");
  d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(0);
  return { from: month + "-01", to: isoOf(d) };
}

/** All working weeks intersecting the month; preceding days establish the overtime threshold. */
export function payWeeks(from: string, to: string): string[] {
  const monday = mondayOf(from);
  const weeks = Math.floor((dateOf(to).getTime() - dateOf(monday).getTime()) / (7 * 864e5));
  return Array.from({ length: weeks + 1 }, (_, i) => addDays(monday, 7 * i));
}

// "other": older time off not yet classified in Holiday management (kind legacy), shown for payroll to check.
const DAY_KINDS = ["annual", "sick", "unpaid", "unauthorised", "other"] as const;
type Kind = (typeof DAY_KINDS)[number];

/** "3 Nov", "3–5 Nov", "30 Nov–2 Dec", "28 Nov (half)": a run of days for the CSV. */
function runsText(days: Map<string, number>): string {
  const sorted = [...days.keys()].sort();
  const out: string[] = [];
  const label = (d: string) => `${Number(d.slice(8, 10))} ${dateOf(d).toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" })}`;
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && addDays(sorted[j], 1) === sorted[j + 1] && days.get(sorted[j + 1]) === 1 && days.get(sorted[i]) === 1) j++;
    const half = days.get(sorted[i])! < 1 ? " (half)" : "";
    const sameMonth = sorted[i].slice(0, 7) === sorted[j].slice(0, 7);
    const start = sameMonth ? Number(sorted[i].slice(8, 10)) : label(sorted[i]);
    out.push(i === j ? label(sorted[i]) + half : `${start}–${label(sorted[j])}`);
    i = j + 1;
  }
  return out.join(", ");
}

/** Every day on its own, for keying into payroll: "Wed 7 Oct, Thu 8 Oct, Fri 9 Oct (half day)". */
function eachDayText(days: Map<string, number>): string {
  return [...days.keys()].sort().map((d) => dateOf(d).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).replace(",", "") + (days.get(d)! < 1 ? " (half day)" : "")).join(", ");
}

type ContractRevision = { user_id: string; from_day: string; contract_max: number | null };
type OvertimeReview = { week: string; reason: "missing_contract" | "changed_midweek" };

function weeklyContracts(revisions: ContractRevision[]) {
  const byPerson = new Map<string, ContractRevision[]>();
  for (const rev of revisions) (byPerson.get(rev.user_id) || byPerson.set(rev.user_id, []).get(rev.user_id)!).push(rev);
  return byPerson;
}

function historicalMaximum(revisions: ContractRevision[] | undefined, week: string): number | null | OvertimeReview["reason"] {
  // The migration snapshot is deliberately excluded: it is not a dated contract change.
  let firstDay: ContractRevision | undefined;
  const end = addDays(week, 6);
  for (const revision of revisions ?? []) {
    if (revision.from_day <= week) firstDay = revision;
    else if (revision.from_day > end || !firstDay) break;
    else if (revision.contract_max !== firstDay.contract_max) return "changed_midweek";
  }
  if (!firstDay) return "missing_contract";
  return firstDay.contract_max; // null here is a recorded absence of a threshold, not missing history
}

const reviewText = (item: OvertimeReview) => item.reason === "changed_midweek"
  ? `maximum changed midweek (week of ${item.week})` : `no dated maximum (week of ${item.week})`;

type PayrollPerson = { id: string; name: string; role: string; active: number; contractMin: number | null; contractMax: number | null };
type PayrollLeave = {
  id: string; user_id: string; from_day: string; to_day: string; kind: string; from_time: string | null;
  to_time: string | null; covered_opening: number; has_saved_charges: number; version: number;
};
type LeaveCharge = { time_off_id: string; day: string; units: number; unit: string };
type Receipt = { id: number; version: string; dataVersion: string; at: number; by: string; acknowledgedWarnings: number };
type PayrollEvidence = { people: { userId: string; name: string; version: string }[]; unassigned: string };
type SavedPayroll = { snapshot: string; csv: string };
type SignedFigures = { userId: string; plannedHours: number; recordedHours: number; holidayDays: number; holidayHours: number };

async function fingerprint(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function workEvidence(s: Shift) {
  return [s.id, s.site, s.day, s.start, s.end, s.breakMins, s.actualStart, s.actualEnd, s.actualBreakMins, s.updatedAt];
}

function summarizeWork(shifts: Shift[], overtimeMinutes: ReadonlyMap<Shift, number>) {
  let planned = 0, recorded = 0, estimated = 0, overtime = 0;
  const bySite = new Map<string, number>();
  for (const shift of shifts) {
    const minutes = workedMinutes(shift);
    planned += paidMinutes(shift);
    if (shift.adjusted) recorded += minutes;
    else estimated += minutes;
    overtime += overtimeMinutes.get(shift) ?? 0;
    bySite.set(shift.site, (bySite.get(shift.site) ?? 0) + minutes);
  }
  const total = recorded + estimated;
  return {
    hours: hoursFromMinutes(total), basicHours: hoursFromMinutes(Math.max(0, total - overtime)),
    overtime: hoursFromMinutes(overtime), plannedHours: hoursFromMinutes(planned),
    recordedHours: hoursFromMinutes(recorded), estimatedHours: hoursFromMinutes(estimated),
    sites: Object.fromEntries(ROTA_SITES.map(s => [s.id, hoursFromMinutes(bySite.get(s.id) ?? 0)])),
  };
}

async function readPayroll(env: Env, period: string, carry = true) {
  const monthly = isMonth(period);
  if (!monthly && (!isDay(period) || mondayOf(period) !== period)) throw invalid("Choose a calendar month or the Monday of a week.");
  const { from, to } = monthly ? monthRange(period) : { from: period, to: addDays(period, 6) };
  const loadFrom = mondayOf(from);
  if (!isDay(loadFrom) || !isDay(to)) throw invalid("Choose a period with a valid start and end date.");
  const weeks = payWeeks(from, to);
  const today = londonToday(), currentWeek = mondayOf(today);
  const lastPastWeek = weeks.filter((week) => week < currentWeek).at(-1);
  // A D1 batch gives the review, receipt and revision the same database snapshot.
  const reads = await env.DB.batch([
    env.DB.prepare(payrollRevisionRead),
    env.DB.prepare(`SELECT u.id, u.name, u.role, u.active, p.contract_min AS contractMin, p.contract_max AS contractMax
      FROM users u LEFT JOIN rota_people p ON p.user_id = u.id AND u.active = 1`),
    env.DB.prepare("SELECT * FROM rota_shifts WHERE day BETWEEN ? AND ? ORDER BY day, start, site, id").bind(loadFrom, to),
    env.DB.prepare(`SELECT id, user_id, from_day, to_day, kind, from_time, to_time, covered_opening, version,
      EXISTS(SELECT 1 FROM rota_leave_days d WHERE d.time_off_id=t.id) AS has_saved_charges
      FROM rota_time_off t WHERE status = 'approved' AND from_day <= ? AND to_day >= ? ORDER BY id`).bind(to, from),
    env.DB.prepare("SELECT time_off_id, day, units, unit FROM rota_leave_days WHERE day BETWEEN ? AND ? ORDER BY day").bind(from, to),
    env.DB.prepare("SELECT week FROM rota_weeks WHERE published_at IS NOT NULL AND week BETWEEN ? AND ?").bind(loadFrom, to),
    env.DB.prepare(`SELECT user_id, from_day, contract_max FROM rota_contract_history
      WHERE from_day <> '2000-01-01' AND from_day <= ? ORDER BY user_id, from_day`).bind(lastPastWeek ? addDays(lastPastWeek, 6) : ""),
    env.DB.prepare(`SELECT id, review_version AS version, data_version AS dataVersion, signed_at AS at, signed_name AS by,
      acknowledged_warnings AS acknowledgedWarnings FROM rota_payroll_signoffs WHERE period = ? ORDER BY id DESC`).bind(period),
    env.DB.prepare("SELECT snapshot, csv FROM rota_payroll_signoffs WHERE period = ? ORDER BY id DESC LIMIT 1").bind(period),
    // Extra hours claims still waiting for an admin on days in this period (src/rota/extraHours.ts).
    env.DB.prepare("SELECT COUNT(*) AS n FROM rota_extra_hours WHERE status = 'pending' AND day BETWEEN ? AND ?").bind(from, to),
  ]);
  const [revision, accounts, shiftRows, offs, charges, published, revisions, receipts, saved, claims] = reads.map(r => r.results) as [
    { v: number }[], PayrollPerson[], ShiftRow[], PayrollLeave[], LeaveCharge[], { week: string }[], ContractRevision[], Receipt[], SavedPayroll[], { n: number }[],
  ];
  if (!revision.length) throw new Error("The payroll revision is missing.");
  const people = new Map(accounts.map(p => [p.id, p]));
  const shifts = shiftRows.map(toShift);
  const inPeriod = (s: Shift) => s.day >= from && s.day <= to;
  const worked = shifts.filter((s) => s.userId && inPeriod(s));
  const workByPerson = new Map<string, Shift[]>();
  const contextByPerson = new Map<string, Shift[]>();
  for (const shift of shifts) {
    if (!shift.userId) continue;
    const index = shift.day < from ? contextByPerson : workByPerson;
    const list = index.get(shift.userId);
    if (list) list.push(shift);
    else index.set(shift.userId, [shift]);
  }
  const histories = weeklyContracts(revisions);
  const decisions = new Map<string, number | null>();
  const review = new Map<string, OvertimeReview[]>();
  for (const shift of worked) {
    const id = shift.userId!, week = mondayOf(shift.day), key = id + "|" + week;
    if (week >= currentWeek || decisions.has(key)) continue;
    const maximum = historicalMaximum(histories.get(id), week);
    if (typeof maximum === "string") {
      const rows = review.get(id) || review.set(id, []).get(id)!;
      rows.push({ week, reason: maximum });
      decisions.set(key, people.get(id)?.contractMax ?? null);
    } else {
      decisions.set(key, maximum);
    }
  }
  const overtimeMinutes = markOvertime(shifts, people, (id, week) => {
    const key = id + "|" + week;
    return decisions.has(key) ? decisions.get(key)! : people.get(id)?.contractMax ?? null;
  });

  // Absence by person and kind: the days (1, or ½ for part of a day) and, for holiday, the charge taken.
  type Absence = { days: Map<string, number>; charge: { days: number; hours: number }; estimatedDays: number };
  const absence = new Map<string, Record<Kind, Absence>>();
  const chargesOf = new Map<string, LeaveCharge[]>();
  for (const c of charges) (chargesOf.get(c.time_off_id) || chargesOf.set(c.time_off_id, []).get(c.time_off_id)!).push(c);
  const leaveEvidence = new Map<string, unknown[]>();
  for (const t of offs) {
    const kind: Kind | null = t.kind === "legacy" ? "other" : (DAY_KINDS as readonly string[]).includes(t.kind) ? (t.kind as Kind) : null;
    if (!kind) continue;
    const saved = chargesOf.get(t.id);
    if (!saved?.length && (t.has_saved_charges || t.covered_opening)) continue;
    (leaveEvidence.get(t.user_id) || leaveEvidence.set(t.user_id, []).get(t.user_id)!).push([t, saved || []]);
    const mine = absence.get(t.user_id) || absence.set(t.user_id, Object.fromEntries(DAY_KINDS.map((k) => [k, { days: new Map(), charge: { days: 0, hours: 0 }, estimatedDays: 0 }])) as Record<Kind, Absence>).get(t.user_id)!;
    const a = mine[kind];
    const portion = t.from_time ? 0.5 : 1;
    // Two non-overlapping approved half-days count as one date, never more than a full day.
    const addPortion = (day: string) => {
      const before = a.days.get(day) ?? 0;
      const after = Math.min(1, before + portion);
      a.days.set(day, after);
      return after - before;
    };
    if (saved?.length) {
      // Saved charges (Holiday management) say which days counted and how much each took.
      for (const c of saved) {
        addPortion(c.day);
        if (c.unit === "hours") a.charge.hours += c.units / 100; else a.charge.days += c.units / 100;
      }
    } else {
      for (let d = t.from_day < from ? from : t.from_day; d <= (t.to_day > to ? to : t.to_day); d = addDays(d, 1)) {
        const units = addPortion(d); // older records use calendar days when there is no saved charge
        a.charge.days += units;
        a.estimatedDays += units;
      }
    }
  }

  const ids = new Set<string>([...workByPerson.keys(), ...absence.keys()]);
  const pub = new Set(published.map((r) => r.week));
  const rows = [...ids].map((id) => {
    const p = people.get(id);
    const contractMax = p?.contractMax ?? null;
    const mine = workByPerson.get(id) ?? [];
    const { sites, ...work } = summarizeWork(mine, overtimeMinutes);
    const a = absence.get(id);
    const days = (k: Kind) => round2(a ? [...a[k].days.values()].reduce((t, n) => t + n, 0) : 0);
    const dates = (k: Kind) => (a ? runsText(a[k].days) : "");
    return {
      userId: id, name: p?.name || "Someone", role: p?.role || "", active: p?.active === 1,
      contractMin: p?.contractMin ?? null, contractMax,
      overtimeReview: review.get(id) || [],
      ...work,
      shifts: mine.length, amended: mine.filter((s) => s.adjusted).length,
      missingRecords: mine.filter(s => !s.adjusted && s.day < today).length,
      sites,
      holidayDays: round2(a?.annual.charge.days || 0),
      holidayHours: round2(a?.annual.charge.hours || 0), holidayDates: dates("annual"),
      estimatedHolidayDays: round2(a?.annual.estimatedDays || 0),
      // Sick days one by one (payroll software takes each date): the page lists them, the CSV has them too.
      sickDays: days("sick"), sickDates: a ? eachDayText(a.sick.days) : "",
      sickDayList: a ? [...a.sick.days.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([date, n]) => ({ date, half: n < 1 })) : [],
      unpaidDays: days("unpaid"), unpaidDates: dates("unpaid"),
      unauthorisedDays: days("unauthorised"), unauthorisedDates: dates("unauthorised"),
      otherDays: days("other"), otherDates: dates("other"),
      adjustments: [] as Adjustment[],
    };
  }).sort((a, b) => a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId));

  // Changes to earlier signed-off months, carried into this one (the owner's decision, 22 Dec 2026).
  const carried = monthly && carry ? await carriedAdjustments(env, period) : { adjustments: [] as Adjustment[], figures: {} as Record<string, Figures[]> };
  for (const adj of carried.adjustments) {
    let row = rows.find(r => r.userId === adj.userId);
    if (!row) {
      const p = people.get(adj.userId);
      row = { userId: adj.userId, name: p?.name || adj.name, role: p?.role || "", active: p?.active === 1, contractMin: p?.contractMin ?? null, contractMax: p?.contractMax ?? null,
        overtimeReview: [], hours: 0, basicHours: 0, overtime: 0, plannedHours: 0, recordedHours: 0, estimatedHours: 0, shifts: 0, amended: 0, missingRecords: 0,
        sites: Object.fromEntries(ROTA_SITES.map(x => [x.id, 0])), holidayDays: 0, holidayHours: 0, holidayDates: "", estimatedHolidayDays: 0,
        sickDays: 0, sickDates: "", sickDayList: [], unpaidDays: 0, unpaidDates: "", unauthorisedDays: 0, unauthorisedDates: "", otherDays: 0, otherDates: "", adjustments: [] };
      rows.push(row);
    }
    row.adjustments.push(adj);
  }
  rows.sort((a, b) => a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId));

  const shiftStatus = (s: Shift) => s.adjusted ? "Actual hours recorded" : s.day >= today ? "Scheduled, not confirmed" : !pub.has(mondayOf(s.day)) ? "Unpublished schedule, not confirmed" : "Published schedule, not independently confirmed";
  const draftWeeks = weeks.filter((w) => !pub.has(w) && shifts.some((s) => s.day >= w && s.day <= addDays(w, 6) && inPeriod(s)));
  const open = shifts.filter(s => !s.userId && inPeriod(s));
  const names = new Map(rows.map(r => [r.userId, r.name]));
  const missing = worked.filter(s => !s.adjusted && s.day < today).map(s => ({
    id: s.id, userId: s.userId, day: s.day, name: names.get(s.userId!)!, site: s.site, start: s.start, end: s.end,
  }));
  const totals = summarizeWork(worked, overtimeMinutes);
  const sum = (k: "hours" | "plannedHours" | "recordedHours" | "estimatedHours" | "overtime" | "basicHours" | "holidayDays" | "holidayHours" | "estimatedHolidayDays" | "sickDays" | "unpaidDays" | "unauthorisedDays" | "otherDays") =>
    round2(rows.reduce((t, r) => t + r[k], 0));
  const report = {
    period, month: monthly ? period : null, from, to, people: rows, siteTotals: totals.sites,
    total: totals.hours, planned: totals.plannedHours, recorded: totals.recordedHours, estimated: totals.estimatedHours,
    basic: totals.basicHours, overtime: totals.overtime,
    holidayDays: sum("holidayDays"), holidayHours: sum("holidayHours"), estimatedHolidayDays: sum("estimatedHolidayDays"),
    sickDays: sum("sickDays"), unpaidDays: sum("unpaidDays"), unauthorisedDays: sum("unauthorisedDays"), otherDays: sum("otherDays"),
    openHours: hoursFromMinutes(sumWorkedMinutes(open)), openShifts: open.length,
    draftWeeks, toCome: to >= today ? (from > today ? from : today) : null, overtimeWeeks: weeks, missing,
    upcoming: worked.filter(s => !s.adjusted && s.day >= today).length,
    unconfirmed: worked.filter(s => !s.adjusted).length,
    pendingClaims: claims[0]?.n ?? 0,
    adjustments: carried.adjustments,
    // A signed-off month that changed later: its changes go into the next month's payroll, not a new sign-off.
    carriedInto: monthly ? nextMonth(period) : null,
  };

  const peopleEvidence = await Promise.all(rows.map(async (row) => {
    const mine = workByPerson.get(row.userId) ?? [];
    const firstWeekMatters = mine.some(s => mondayOf(s.day) === loadFrom);
    const context = firstWeekMatters ? contextByPerson.get(row.userId) ?? [] : [];
    const work = mine.map(s => {
      const week = mondayOf(s.day);
      const key = row.userId + "|" + week;
      return [workEvidence(s), pub.has(week), decisions.has(key) ? decisions.get(key) : people.get(row.userId)?.contractMax ?? null];
    });
    // An unconfirmed shift aging from scheduled to missing doesn't change what was approved.
    const { missingRecords: _, ...values } = row;
    return { userId: row.userId, name: row.name, version: await fingerprint([values, work, context.map(workEvidence), leaveEvidence.get(row.userId)]) };
  }));
  const evidence: PayrollEvidence = { people: peopleEvidence, unassigned: await fingerprint(open.map(workEvidence)) };
  // Person fingerprints cover their figures. Include the work totals when rounding changes a
  // summary even though the person rows have the same values. Earlier unaffected receipts stay valid.
  const aggregateChanged = (["hours", "plannedHours", "recordedHours", "estimatedHours", "overtime", "basicHours"] as const)
    .some(key => totals[key] !== sum(key))
    || ROTA_SITES.some(site => totals.sites[site.id] !== round2(worked.reduce((hours, s) => hours + (s.site === site.id ? s.hours : 0), 0)))
    || report.openHours !== round2(open.reduce((hours, s) => hours + s.hours, 0));
  const dataVersion = await fingerprint(aggregateChanged
    ? [period, evidence, draftWeeks, totals, report.openHours]
    : [period, evidence, draftWeeks]);
  const latest = receipts[0];
  const version = `${dataVersion}.${latest?.id ?? 0}`;
  const previous = saved[0] ? JSON.parse(saved[0].snapshot) as { report: { people: SignedFigures[] }; evidence: PayrollEvidence } : null;
  const personVersions = new Map(evidence.people.map(p => [p.userId, p.version]));
  const previousVersions = new Map(previous?.evidence.people.map(p => [p.userId, p.version]));
  const signed = latest?.dataVersion === dataVersion;
  const changed = new Set(previous ? evidence.people.filter(p => previousVersions.get(p.userId) !== p.version).map(p => p.userId) : []);
  const signoff = {
    version, status: signed ? "signed" : latest ? "changed" : "review",
    warnings: report.unconfirmed > 0 || open.length > 0 || draftWeeks.length > 0 || report.otherDays > 0 || report.pendingClaims > 0
      || report.estimatedHolidayDays > 0 || rows.some(r => r.overtimeReview.length),
    history: receipts.map(({ id, at, by, acknowledgedWarnings }) => ({ id, at, by, acknowledgedWarnings: !!acknowledgedWarnings })),
    changed: [...changed],
    previousFigures: previous?.report.people.filter(p => changed.has(p.userId))
      .map(({ userId, plannedHours, recordedHours, holidayDays, holidayHours }) => ({ userId, plannedHours, recordedHours, holidayDays, holidayHours })) || [],
    removed: previous?.evidence.people.filter(p => !personVersions.has(p.userId)).map(p => p.name) || [],
    unassignedChanged: !!previous && previous.evidence.unassigned !== evidence.unassigned,
  };
  return { revision: revision[0].v, report, evidence, dataVersion, signoff, latest, saved: saved[0], worked, shiftStatus, carried: carried.figures };
}

// ---- Changes after sign-off, carried into a later month ----
// A month's signed-off figures are what was paid. When they change afterwards (sickness reported late, amended
// hours, extra hours approved late, holiday booked or cancelled), each person's difference is carried into the next
// month that isn't signed off yet: shown on its review and in its payroll CSV, and recorded as included when that
// month is signed off, so it's never carried twice. Up to three months back.
const FIGURES = ["hours", "basicHours", "overtime", "holidayDays", "holidayHours", "sickDays", "unpaidDays", "unauthorisedDays", "otherDays"] as const;
type Figures = { userId: string; name: string; sickDayList?: { date: string; half: boolean }[]; holidayDates?: string; unpaidDates?: string; unauthorisedDates?: string; otherDates?: string }
  & Partial<Record<(typeof FIGURES)[number], number>>;
export type Adjustment = { period: string; userId: string; name: string; note: string; sickAdded: string[]; sickRemoved: string[] } & Record<(typeof FIGURES)[number], number>;

export function nextMonth(month: string, n = 1): string {
  const d = dateOf(month + "-01");
  d.setUTCMonth(d.getUTCMonth() + n);
  return isoOf(d).slice(0, 7);
}
const monthName = (month: string) => dateOf(month + "-01").toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" });
const dayText = (day: string) => dateOf(day).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }).replace(",", "");
const figuresOf = (rows: Figures[]): Figures[] => rows.map(r => ({
  userId: r.userId, name: r.name, ...Object.fromEntries(FIGURES.map(k => [k, r[k] ?? 0])),
  sickDayList: r.sickDayList ?? [], holidayDates: r.holidayDates ?? "", unpaidDates: r.unpaidDates ?? "", unauthorisedDates: r.unauthorisedDates ?? "", otherDates: r.otherDates ?? "",
}));

/** Each person's difference between what was signed off (or last carried) for a month and its figures now. */
export function differences(period: string, before: Figures[], now: Figures[]): Adjustment[] {
  const was = new Map(before.map(p => [p.userId, p])), is = new Map(now.map(p => [p.userId, p]));
  const out: Adjustment[] = [];
  for (const userId of new Set([...was.keys(), ...is.keys()])) {
    const a = was.get(userId), b = is.get(userId);
    const delta = Object.fromEntries(FIGURES.map(k => [k, round2((b?.[k] ?? 0) - (a?.[k] ?? 0))])) as Record<(typeof FIGURES)[number], number>;
    const key = (d: { date: string; half: boolean }) => d.date + (d.half ? "½" : "");
    const sickWas = new Set((a?.sickDayList ?? []).map(key)), sickIs = new Set((b?.sickDayList ?? []).map(key));
    const sickAdded = (b?.sickDayList ?? []).filter(d => !sickWas.has(key(d))).map(d => d.date + (d.half ? " (half day)" : ""));
    const sickRemoved = (a?.sickDayList ?? []).filter(d => !sickIs.has(key(d))).map(d => d.date + (d.half ? " (half day)" : ""));
    if (FIGURES.every(k => !delta[k]) && !sickAdded.length && !sickRemoved.length) continue;
    const sign = (n: number) => (n > 0 ? "+" : "−") + Math.abs(n);
    const days = (n: number, what: string) => `${sign(n)} ${Math.abs(n) === 1 ? "day" : "days"} ${what}`;
    const dated = (list: string[]) => list.map(d => d.replace(/^(\d{4}-\d{2}-\d{2})/, (m) => dayText(m))).join(", ");
    const parts = [
      sickAdded.length ? `off sick ${dated(sickAdded)}` : "", sickRemoved.length ? `no longer off sick ${dated(sickRemoved)}` : "",
      delta.hours ? `${sign(delta.hours)}h worked` + (delta.overtime ? ` (${sign(delta.basicHours)}h basic, ${sign(delta.overtime)}h overtime)` : "") : "",
      delta.holidayDays ? days(delta.holidayDays, "holiday") : "", delta.holidayHours ? `${sign(delta.holidayHours)}h holiday` : "",
      delta.unpaidDays ? days(delta.unpaidDays, "unpaid") : "", delta.unauthorisedDays ? days(delta.unauthorisedDays, "unauthorised") : "",
      delta.otherDays ? days(delta.otherDays, "other time off") : "",
    ].filter(Boolean);
    out.push({ period, userId, name: b?.name || a?.name || "Someone", ...delta, sickAdded, sickRemoved, note: `${monthName(period)}: ${parts.join("; ")}` });
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

async function carriedAdjustments(env: Env, month: string) {
  const earlier = [3, 2, 1].map(n => nextMonth(month, -n));
  const { results } = await env.DB.prepare(`SELECT period, signed_at AS at, snapshot FROM rota_payroll_signoffs
    WHERE id IN (SELECT MAX(id) FROM rota_payroll_signoffs WHERE period IN (?, ?, ?) GROUP BY period)`).bind(...earlier).all<{ period: string; at: number; snapshot: string }>();
  const signed = new Map(results.map(r => [r.period, { at: r.at, data: JSON.parse(r.snapshot) as { report: { people: Figures[] }; carried?: Record<string, Figures[]> } }]));
  const adjustments: Adjustment[] = [], figures: Record<string, Figures[]> = {};
  for (const period of earlier) {
    const own = signed.get(period);
    if (!own) continue;
    // The newest of its own sign-off and a later month's sign-off that carried its changes.
    let base = { at: own.at, people: own.data.report.people };
    for (const later of earlier.filter(p => p > period)) {
      const s = signed.get(later), carriedHere = s?.data.carried?.[period];
      if (s && carriedHere && s.at > base.at) base = { at: s.at, people: carriedHere };
    }
    const now = figuresOf((await readPayroll(env, period, false)).report.people);
    figures[period] = now;
    adjustments.push(...differences(period, figuresOf(base.people), now));
  }
  return { adjustments, figures };
}

type Payroll = Awaited<ReturnType<typeof readPayroll>>;

function payrollCsv(data: Payroll, format: "csv" | "shifts"): string {
    const { report: { people: rows }, worked, shiftStatus } = data;
    const cell = (value: unknown) => csvCell(value);
    const lines: string[] = [];
    if (format === "csv") {
      lines.push(["Name", "Hours (actual if amended, otherwise scheduled)", "Basic hours", "Overtime hours", "Holiday days", "Holiday hours", "Holiday dates", "Sick days", "Sick dates",
        "Unpaid days", "Unpaid dates", "Unauthorised days", "Unauthorised dates", "Other time off days", "Other time off dates", "Shifts", "Shifts amended", ...ROTA_SITES.map((s) => s.name + " hours"),
        "Contract hours a week", "Still employed", "Hours source", "Planned work hours", "Recorded work hours", "Unconfirmed shifts", "Estimated holiday days",
        ...(data.report.month ? ["Adjustment from earlier months: hours", "Adjustment: basic hours", "Adjustment: overtime hours", "Adjustment: sick days", "Adjustment: sick dates",
          "Adjustment: holiday days", "Adjustment: holiday hours", "Adjustment: unpaid days", "Adjustment: unauthorised days", "Adjustment notes"] : [])].map(cell).join(","));
      for (const r of rows) {
        lines.push([r.name, r.hours, r.basicHours, r.overtime, r.holidayDays, r.holidayHours, r.holidayDates, r.sickDays, r.sickDates,
          r.unpaidDays, r.unpaidDates, r.unauthorisedDays, r.unauthorisedDates, r.otherDays, r.otherDates, r.shifts, r.amended, ...ROTA_SITES.map((s) => r.sites[s.id]),
          r.contractMax == null ? "" : r.contractMin != null && r.contractMin !== r.contractMax ? `${r.contractMin}–${r.contractMax}` : r.contractMax,
          r.active ? "Yes" : "No", [
            ...new Set(worked.filter(s => s.userId === r.userId).map(shiftStatus)),
            ...(r.overtimeReview.length ? ["Basic and overtime provisional: " + r.overtimeReview.map(reviewText).join("; ")] : []),
          ].join("; "), r.plannedHours, r.recordedHours, r.shifts - r.amended, r.estimatedHolidayDays,
          ...(data.report.month ? adjustmentCells(r.adjustments) : [])].map(cell).join(","));
      }
    } else {
      const names = new Map(rows.map((r) => [r.userId, r.name]));
      lines.push(["Date", "Name", "Site", "Planned start", "Planned finish", "Planned break (min)", "Actual start", "Actual finish", "Actual break (min)", "Paid hours (actual or scheduled)", "Amended because", "Hours source"].map(cell).join(","));
      for (const s of worked) {
        lines.push([s.day, names.get(s.userId!) || "", ROTA_SITES.find((x) => x.id === s.site)?.name || s.site, s.start, s.end, s.breakMins,
          s.adjusted ? s.actualStart : "", s.adjusted ? s.actualEnd : "", s.adjusted ? s.actualBreakMins ?? s.breakMins : "", s.hours,
          s.adjusted ? s.adjustNote : "", shiftStatus(s)].map(cell).join(","));
      }
    }
    return lines.join("\r\n") + "\r\n";
}

function adjustmentCells(list: Adjustment[]) {
  const total = (k: (typeof FIGURES)[number]) => list.length ? round2(list.reduce((t, a) => t + a[k], 0)) : "";
  const sick = list.flatMap(a => a.sickAdded.map(d => dayText(d.slice(0, 10)) + d.slice(10)).concat(a.sickRemoved.map(d => "not " + dayText(d.slice(0, 10)) + d.slice(10))));
  return [total("hours"), total("basicHours"), total("overtime"), total("sickDays"), sick.join(", "), total("holidayDays"), total("holidayHours"),
    total("unpaidDays"), total("unauthorisedDays"), list.map(a => a.note).join(" | ")];
}

function download(csv: string, name: string): Response {
  return new Response(csv, {
    headers: { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store", "content-disposition": `attachment; filename="${name}"` },
  });
}

export async function payrollHours(env: Env, period: string, format: string | null, signoffId: string | null): Promise<Response> {
  const data = await readPayroll(env, period);
  const suffix = data.report.month ? period : `week-of-${period}`;
  if (format === "shifts") return download(payrollCsv(data, format), `shifts-${suffix}.csv`);
  if (format === "csv") {
    const submitted = data.signoff.status === "signed" || (data.report.month && data.signoff.status === "changed");
    if (!submitted || (signoffId !== null && signoffId !== String(data.latest?.id))) {
      throw conflict("Review and sign off the latest payroll figures before downloading the CSV.");
    }
    return download(data.saved.csv, `payroll-hours-${suffix}.csv`);
  }
  return json({ ...data.report, signoff: data.signoff });
}

export async function signPayroll(env: Env, user: User, period: string, version: unknown, acknowledgeWarnings: unknown, write: StaffWritePermission) {
  if (typeof version !== "string" || !/^[a-f0-9]{64}\.\d+$/.test(version)) throw invalid("Open the payroll review before signing off.");
  for (let attempt = 0; attempt < 3; attempt++) {
    const data = await readPayroll(env, period);
    const { latest, signoff } = data;
    if (signoff.status === "signed" && (version === signoff.version || version === latest.version)) {
      await write.check(env);
      return { ...data.report, signoff };
    }
    if (version !== signoff.version) throw conflict("Payroll changed after you opened it. Review the latest figures and sign off again.");
    if (signoff.warnings && acknowledgeWarnings !== true) throw invalid("Confirm you reviewed the payroll warnings before signing off.");
    const saved = await env.DB.prepare(`INSERT INTO rota_payroll_signoffs
      (period, review_version, data_version, signed_at, signed_by, signed_name, acknowledged_warnings, snapshot, csv)
      SELECT ?, ?, ?, ${SQL_NOW_MS}, ?, (SELECT name FROM users WHERE id = ?), ?, ?, ?
      WHERE (${payrollRevisionRead}) = ? AND COALESCE((SELECT MAX(id) FROM rota_payroll_signoffs WHERE period = ?), 0) = ?${write.sql}`)
      .bind(period, version, data.dataVersion, user.id, user.id, signoff.warnings ? 1 : 0,
        JSON.stringify({ report: data.report, evidence: data.evidence, carried: data.carried }), payrollCsv(data, "csv"),
        data.revision, period, latest?.id ?? 0, ...write.args).run();
    if (saved.meta.changes) {
      const signed = await readPayroll(env, period);
      return { ...signed.report, signoff: signed.signoff };
    }
    await write.check(env);
  }
  throw conflict("Payroll changed while you were signing off. Review the latest figures and try again.");
}
