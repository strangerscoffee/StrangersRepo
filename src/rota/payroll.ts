// Hours for a calendar month, for payroll (Rota → Hours → Month; admins only, like the week's hours). Everyone who
// worked or was off in the month: paid hours on the rota (amended on-the-day hours where there are any) by site,
// basic and overtime hours, holiday, sickness, unpaid and unauthorised absence, and two CSVs: one row a person for
// payroll, and every shift for checking it.
//
// Overtime is worked out a week at a time and allocated to the shifts where it was worked. For completed weeks with
// dated coverage, use the maximum in effect for that week. Whole-week context crosses month boundaries,
// but each shift's basic and overtime hours belong to its own calendar month.
import type { Env } from "../http";
import { invalid, json } from "../http";
import { loadPeople, loadShifts } from "./load";
import { ROTA_SITES, Shift } from "./types";
import { addDays, dateOf, isoOf, londonToday, mondayOf, round2 } from "./util";
import { markOvertime } from "./shift";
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
  const out: string[] = [];
  for (let w = mondayOf(from); w <= to; w = addDays(w, 7)) out.push(w);
  return out;
}

// "other": older time off not yet classified in Holiday management (kind legacy), shown for payroll to check.
const DAY_KINDS = ["annual", "sick", "unpaid", "unauthorised", "other"] as const;
type Kind = (typeof DAY_KINDS)[number];

/** "3 Nov", "3–5 Nov", "28 Nov (half)": a run of days for the CSV. */
function runsText(days: Map<string, number>): string {
  const sorted = [...days.keys()].sort();
  const out: string[] = [];
  const label = (d: string) => `${Number(d.slice(8, 10))} ${dateOf(d).toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" })}`;
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && addDays(sorted[j], 1) === sorted[j + 1] && days.get(sorted[j + 1]) === 1 && days.get(sorted[i]) === 1) j++;
    const half = days.get(sorted[i])! < 1 ? " (half)" : "";
    out.push(i === j ? label(sorted[i]) + half : `${Number(sorted[i].slice(8, 10))}–${label(sorted[j])}`);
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

export async function monthHours(env: Env, month: string, format: string | null): Promise<Response> {
  if (!isMonth(month)) throw invalid("Choose a real month.");
  const { from, to } = monthRange(month);
  const weeks = payWeeks(from, to);
  const loadFrom = mondayOf(from);
  const today = londonToday(), currentWeek = mondayOf(today);
  const lastPastWeek = weeks.filter((week) => week < currentWeek).at(-1);
  const [people, shifts, users, offs, charges, published, revisions] = await Promise.all([
    loadPeople(env),
    loadShifts(env, loadFrom, to),
    env.DB.prepare("SELECT id, name, role FROM users").all<{ id: string; name: string; role: string }>(),
    env.DB.prepare("SELECT id, user_id, from_day, to_day, kind, from_time, covered_opening, EXISTS(SELECT 1 FROM rota_leave_days d WHERE d.time_off_id=t.id) AS has_saved_charges FROM rota_time_off t WHERE status = 'approved' AND from_day <= ? AND to_day >= ?")
      .bind(to, from).all<{ id: string; user_id: string; from_day: string; to_day: string; kind: string; from_time: string | null; covered_opening: number; has_saved_charges: number }>(),
    env.DB.prepare("SELECT time_off_id, day, units, unit FROM rota_leave_days WHERE day BETWEEN ? AND ?")
      .bind(from, to).all<{ time_off_id: string; day: string; units: number; unit: string }>(),
    env.DB.prepare("SELECT week FROM rota_weeks WHERE published_at IS NOT NULL AND week BETWEEN ? AND ?").bind(mondayOf(from), to).all<{ week: string }>(),
    lastPastWeek ? env.DB.prepare(`SELECT user_id, from_day, contract_max FROM rota_contract_history
      WHERE from_day <> '2000-01-01' AND from_day <= ? ORDER BY user_id, from_day`)
      .bind(addDays(lastPastWeek, 6)).all<ContractRevision>().then((r) => r.results) : [],
  ]);
  const inMonth = (s: Shift) => s.day >= from && s.day <= to;
  const worked = shifts.filter((s) => s.userId && inMonth(s));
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
  markOvertime(shifts, people, (id, week) => {
    const key = id + "|" + week;
    return decisions.has(key) ? decisions.get(key)! : people.get(id)?.contractMax ?? null;
  });

  // Absence by person and kind: the days (1, or ½ for part of a day) and, for holiday, the charge taken.
  type Absence = { days: Map<string, number>; charge: { days: number; hours: number } };
  const absence = new Map<string, Record<Kind, Absence>>();
  const chargesOf = new Map<string, typeof charges.results>();
  for (const c of charges.results) (chargesOf.get(c.time_off_id) || chargesOf.set(c.time_off_id, []).get(c.time_off_id)!).push(c);
  for (const t of offs.results) {
    const kind: Kind | null = t.kind === "legacy" ? "other" : (DAY_KINDS as readonly string[]).includes(t.kind) ? (t.kind as Kind) : null;
    if (!kind) continue;
    const saved = chargesOf.get(t.id);
    if (!saved?.length && (t.has_saved_charges || t.covered_opening)) continue;
    const mine = absence.get(t.user_id) || absence.set(t.user_id, Object.fromEntries(DAY_KINDS.map((k) => [k, { days: new Map(), charge: { days: 0, hours: 0 } }])) as Record<Kind, Absence>).get(t.user_id)!;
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
        a.charge.days += addPortion(d); // no saved charge (older records): a calendar day each, half for part of a day
      }
    }
  }

  const ids = new Set<string>([...worked.map((s) => s.userId!), ...absence.keys()]);
  const rows = [...ids].map((id) => {
    const p = people.get(id);
    const u = users.results.find((x) => x.id === id);
    const contractMax = p?.contractMax ?? null;
    const mine = worked.filter((s) => s.userId === id);
    const hours = round2(mine.reduce((h, s) => h + s.hours, 0));
    const overtime = round2(mine.reduce((n, s) => n + (s.overtime || 0), 0));
    const a = absence.get(id);
    const days = (k: Kind) => round2(a ? [...a[k].days.values()].reduce((t, n) => t + n, 0) : 0);
    const dates = (k: Kind) => (a ? runsText(a[k].days) : "");
    return {
      userId: id, name: p?.name || u?.name || "Someone", role: p?.role || u?.role || "", active: !!p,
      contractMin: p?.contractMin ?? null, contractMax,
      overtimeReview: review.get(id) || [],
      hours, basicHours: round2(Math.max(0, hours - overtime)), overtime,
      plannedHours: round2(mine.reduce((h, s) => h + s.plannedHours, 0)), shifts: mine.length, amended: mine.filter((s) => s.adjusted).length,
      sites: Object.fromEntries(ROTA_SITES.map((s) => [s.id, round2(mine.filter((x) => x.site === s.id).reduce((h, x) => h + x.hours, 0))])),
      holidayDays: round2(a?.annual.charge.days || 0),
      holidayHours: round2(a?.annual.charge.hours || 0), holidayDates: dates("annual"),
      // Sick days one by one (payroll software takes each date): the page lists them, the CSV has them too.
      sickDays: days("sick"), sickDates: a ? eachDayText(a.sick.days) : "",
      sickDayList: a ? [...a.sick.days.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([date, n]) => ({ date, half: n < 1 })) : [],
      unpaidDays: days("unpaid"), unpaidDates: dates("unpaid"),
      unauthorisedDays: days("unauthorised"), unauthorisedDates: dates("unauthorised"),
      otherDays: days("other"), otherDates: dates("other"),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));

  const weeksInMonth: string[] = [];
  for (let w = mondayOf(from); w <= to; w = addDays(w, 7)) weeksInMonth.push(w);
  const pub = new Set(published.results.map((r) => r.week));
  const shiftStatus = (s: Shift) => s.adjusted ? "Actual hours recorded" : s.day >= today ? "Scheduled, not confirmed" : !pub.has(mondayOf(s.day)) ? "Unpublished schedule, not confirmed" : "Published schedule, not independently confirmed";
  const draftWeeks = weeksInMonth.filter((w) => !pub.has(w) && shifts.some((s) => s.day >= w && s.day <= addDays(w, 6) && inMonth(s)));

  if (format === "csv" || format === "shifts") {
    const cell = (value: unknown) => csvCell(value);
    const lines: string[] = [];
    if (format === "csv") {
      lines.push(["Name", "Hours (actual if amended, otherwise scheduled)", "Basic hours", "Overtime hours", "Holiday days", "Holiday hours", "Holiday dates", "Sick days", "Sick dates",
        "Unpaid days", "Unpaid dates", "Unauthorised days", "Unauthorised dates", "Other time off days", "Other time off dates", "Shifts", "Shifts amended", ...ROTA_SITES.map((s) => s.name + " hours"),
        "Contract hours a week", "Still employed", "Hours source"].map(cell).join(","));
      for (const r of rows) {
        lines.push([r.name, r.hours, r.basicHours, r.overtime, r.holidayDays, r.holidayHours, r.holidayDates, r.sickDays, r.sickDates,
          r.unpaidDays, r.unpaidDates, r.unauthorisedDays, r.unauthorisedDates, r.otherDays, r.otherDates, r.shifts, r.amended, ...ROTA_SITES.map((s) => r.sites[s.id]),
          r.contractMax == null ? "" : r.contractMin != null && r.contractMin !== r.contractMax ? `${r.contractMin}–${r.contractMax}` : r.contractMax,
          r.active ? "Yes" : "No", [
            ...new Set(worked.filter(s => s.userId === r.userId).map(shiftStatus)),
            ...(r.overtimeReview.length ? ["Basic and overtime provisional: " + r.overtimeReview.map(reviewText).join("; ")] : []),
          ].join("; ")].map(cell).join(","));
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
    const name = format === "csv" ? `payroll-hours-${month}.csv` : `shifts-${month}.csv`;
    return new Response(lines.join("\r\n") + "\r\n", {
      headers: { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store", "content-disposition": `attachment; filename="${name}"` },
    });
  }

  const siteTotals = Object.fromEntries(ROTA_SITES.map((s) => [s.id, round2(worked.filter((x) => x.site === s.id).reduce((h, x) => h + x.hours, 0))]));
  const sum = (k: "hours" | "overtime" | "basicHours" | "holidayDays" | "sickDays" | "unpaidDays" | "unauthorisedDays" | "otherDays") => round2(rows.reduce((t, r) => t + r[k], 0));
  return json({
    month, from, to, people: rows, siteTotals,
    total: sum("hours"), basic: sum("basicHours"), overtime: sum("overtime"),
    holidayDays: sum("holidayDays"), sickDays: sum("sickDays"), unpaidDays: sum("unpaidDays"), unauthorisedDays: sum("unauthorisedDays"), otherDays: sum("otherDays"),
    openHours: round2(shifts.filter((s) => !s.userId && inMonth(s)).reduce((h, s) => h + s.hours, 0)),
    draftWeeks, toCome: to >= today ? (from > today ? from : today) : null,
    overtimeWeeks: weeks,
  });
}
