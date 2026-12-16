// The rota's checks ("problems"): what's wrong with a week, and what giving someone a shift would cause.
import { effEnd, effStart } from "./shift";
import { absenceOverlaps, coverBands, dailyRest, REST_MINS, shiftEndTimestamp, shortCoverBands, sumWorkedMinutes } from "../../public/rota/staffing.js";
import { BREAK_AFTER_MINS, BREAK_MINS, Ctx, DAY_KEYS, Hours, Person, Problem, Shift, SiteInfo, TimeOff } from "./types";
import { addDays, contractText, dateOf, dayName, dow, fmtH, mins, shortDay, siteName } from "./util";

/** A site's opening hours on a day: that weekday's own hours if it has them, otherwise the usual ones. */
export function hoursOn(site: Pick<SiteInfo, "dayHours" | "opensAt" | "closesAt">, day: string): Hours {
  return site.dayHours[DAY_KEYS[dow(day)]] || { opensAt: site.opensAt, closesAt: site.closesAt };
}

/** Whether a site is open on a day: in use (has a Setup), not a usual closed day, not a planned closure. */
export function openState(ctx: Pick<Ctx, "sites" | "closures">, site: string, day: string): { open: boolean; reason?: string } {
  const s = ctx.sites.get(site)!;
  if (s.adHoc) return { open: true };
  if (!s.inUse) return { open: false, reason: `${s.name} isn't set up in the diary yet` };
  if (s.closedDays.includes(dateOf(day).getUTCDay())) return { open: false, reason: `${s.name} is closed on ${dayName(day)}s` };
  const reason = ctx.closures.get(site)?.[day];
  if (reason) return { open: false, reason: `${s.name} is closed on ${shortDay(day)} (${reason})` };
  return { open: true };
}

/* ---------- checks ("problems") ---------- */

/** Short names in messages: first names, unless two people share one. */
export function namer(people: Map<string, Person>, duplicateName = false) {
  const firsts = new Map<string, number>();
  for (const p of people.values()) { const f = p.name.split(" ")[0]; firsts.set(f, (firsts.get(f) || 0) + 1); }
  return (id: string | null | undefined) => {
    const p = id ? people.get(id) : null;
    if (!p) return "Someone";
    const f = p.name.split(" ")[0];
    return duplicateName || (firsts.get(f) || 0) > 1 ? p.name : f;
  };
}
type PlannedInterval = Pick<Shift, "day" | "start" | "end">;
export const overlaps = (a: PlannedInterval, b: PlannedInterval) =>
  a.day === b.day && mins(a.start) < mins(b.end) && mins(b.start) < mins(a.end);
export const onTimeOff = <T extends Pick<TimeOff, "userId" | "from" | "to" | "fromTime" | "toTime">>(t: T[], uid: string, day: string, start?: string, end?: string) =>
  t.find((x) => absenceOverlaps(x, uid, day, start, end));

export function availabilityIssue(p: Person, s: Shift, weekday = DAY_KEYS[dow(s.day)]): string | null {
  const pat = p.pattern?.[weekday];
  if (pat === "off") return `can't usually work on ${dayName(s.day)}s`;
  if (pat && typeof pat === "object") {
    if ((pat.from && mins(s.start) < mins(pat.from)) || (pat.to && mins(s.end) > mins(pat.to))) {
      return `usually works ${dayName(s.day)}s ${pat.from || "any time"}–${pat.to || "late"}`;
    }
  }
  return null;
}
export const siteIssue = (p: Person, s: Shift) => (p.sites?.length && !p.sites.includes(s.site) ? `doesn't usually work at ${siteName(s.site)}` : null);
const contractGap = (hours: number) => hours < 0.005 ? "less than 0.01h" : fmtH(hours);

/** Shared rules for offering or giving someone a shift through Prepare and pickup. */
export function assignmentIssue(ctx: Pick<Ctx, "shifts" | "timeOff" | "sites" | "closures">, person: Person, shift: Shift, now: number): string | null {
  if (shiftEndTimestamp(shift) * 1000 <= now) return "That shift has already happened.";
  const site = openState(ctx, shift.site, shift.day);
  if (!site.open) return site.reason ?? "The site is closed";
  const regular = availabilityIssue(person, shift) || siteIssue(person, shift);
  if (regular) return `${person.name} ${regular}`;
  if (onTimeOff(ctx.timeOff, person.id, shift.day, shift.start, shift.end)) return `${person.name} has approved time off`;
  const previous = addDays(shift.day, -1), next = addDays(shift.day, 1);
  const mine = ctx.shifts.filter(s => s.userId === person.id && s.id !== shift.id);
  if (mine.some(s => overlaps(s, shift))) return `${person.name} has another shift at that time`;
  if (mine.some(s => effStart(s) < effEnd(s) &&
    ((s.day === previous && dailyRest(effEnd(s), shift.day, shift.start) < REST_MINS) ||
     (s.day === next && dailyRest(shift.end, next, effStart(s)) < REST_MINS)))) {
    return `${person.name} would have less than 11 hours between shifts`;
  }
  return null;
}

export function canOfferOpenShift(ctx: Ctx, person: Person, shift: Shift, now = Date.now()): boolean {
  return !shift.userId && !assignmentIssue(ctx, person, shift, now);
}

/** The week's problems, in order of severity. `shifts` may include the days either side of the week. */
export function computeProblems(ctx: Ctx, options: { personal?: boolean; duplicateName?: boolean } = {}): Problem[] {
  const out: Problem[] = [];
  const nm = namer(ctx.people, options.duplicateName);
  const inWeek = ctx.shifts.filter((s) => s.day >= ctx.days[0] && s.day <= ctx.days[6]);
  const weekdays = new Map(ctx.days.map(d => [d, { name: dayName(d), key: DAY_KEYS[dow(d)] }]));
  const day = (d: string) => weekdays.get(d)?.name ?? dayName(d);
  // A team rota repeats the same opening dates and shift times. Scope
  // these calculations to one snapshot so edits and DST dates stay distinct.
  const openings = new Map<string, ReturnType<typeof openState>>();
  const rests = new Map<string, number>();
  const offByUser = new Map<string, TimeOff[]>();
  for (const entry of ctx.timeOff) {
    if (!offByUser.has(entry.userId)) offByUser.set(entry.userId, []);
    offByUser.get(entry.userId)!.push(entry);
  }

  for (const s of inWeek) {
    const key = s.site + "|" + s.day;
    let state = openings.get(key);
    if (!state) { state = openState(ctx, s.site, s.day); openings.set(key, state); }
    if (!state.open) {
      out.push({ kind: "closed", severity: "error", day: s.day, site: s.site, shiftIds: [s.id],
        message: `${state.reason}, but has a shift ${s.start}–${s.end}` });
    }
    if (!s.userId) {
      out.push({ kind: "open_shift", severity: "error", day: s.day, site: s.site, shiftIds: [s.id],
        message: `Open shift at ${siteName(s.site)} on ${day(s.day)}, ${s.start}–${s.end}` });
      continue;
    }
    if (!ctx.people.has(s.userId)) {
      out.push({ kind: "inactive", severity: "error", day: s.day, site: s.site, userId: s.userId, shiftIds: [s.id],
        message: `A shift at ${siteName(s.site)} on ${day(s.day)}, ${s.start}–${s.end}, is with an account that's switched off` });
      continue;
    }
    const leave = offByUser.get(s.userId) ?? [];
    const off = onTimeOff(s.adjusted ? leave.filter(t => t.kind !== "sick") : leave, s.userId, s.day, s.start, s.end);
    // Sickness whose hours are already on the shift (the self-certified form amends them, or an admin did) isn't a
    // clash: the shift shows they were off sick or went home sick. Sickness with the shift still as planned is.
    if (off) {
      out.push({ kind: "time_off", severity: "error", day: s.day, site: s.site, userId: s.userId, shiftIds: [s.id],
        message: off.kind === "sick"
          ? `${nm(s.userId)} is off sick on ${day(s.day)} but still has the planned shift at ${siteName(s.site)}: amend their hours`
          : `${nm(s.userId)} has time off on ${day(s.day)} but is on at ${siteName(s.site)}` });
    }
    if (mins(s.end) - mins(s.start) > BREAK_AFTER_MINS && s.breakMins < BREAK_MINS) {
      out.push({ kind: "break", severity: "info", day: s.day, site: s.site, userId: s.userId, shiftIds: [s.id],
        message: `${nm(s.userId)}'s shift at ${siteName(s.site)} on ${day(s.day)} is over 6 hours with less than a 20-minute break` });
    }
    const p = ctx.people.get(s.userId);
    if (p) {
      const why = availabilityIssue(p, s, weekdays.get(s.day)?.key) || siteIssue(p, s);
      if (why) out.push({ kind: "availability", severity: "info", day: s.day, site: s.site, userId: s.userId, shiftIds: [s.id],
        message: `${nm(s.userId)} ${why} (${siteName(s.site)}, ${day(s.day)} ${s.start}–${s.end})` });
    }
  }

  // Clashes: one person on two overlapping shifts on the same day.
  const byUser = new Map<string, Shift[]>();
  for (const s of ctx.shifts) if (s.userId) { if (!byUser.has(s.userId)) byUser.set(s.userId, []); byUser.get(s.userId)!.push(s); }
  const weekShifts = new Map<string, Shift[]>();
  const previousDay = ctx.days.map(date => [date, addDays(date, -1)] as const);
  for (const [uid, list] of byUser) {
    const mine = list.filter((s) => s.day >= ctx.days[0] && s.day <= ctx.days[6]);
    weekShifts.set(uid, mine);
    for (let i = 0; i < mine.length; i++) for (let j = i + 1; j < mine.length; j++) {
      const a = mine[i], b = mine[j];
      if (!overlaps(a, b)) continue;
      out.push({ kind: "clash", severity: "error", day: a.day, site: a.site, userId: uid, shiftIds: [a.id, b.id],
        message: a.site === b.site
          ? `${nm(uid)} has two overlapping shifts at ${siteName(a.site)} on ${day(a.day)}`
          : `${nm(uid)} is at ${siteName(a.site)} and ${siteName(b.site)} on ${day(a.day)}` });
    }
    // Rest between the last shift of one day and the first of the next.
    const boundaries = new Map<string, { first: Shift; last: Shift }>();
    for (const shift of list) {
      if (effStart(shift) >= effEnd(shift)) continue;
      const day = boundaries.get(shift.day);
      if (!day) {
        boundaries.set(shift.day, { first: shift, last: shift });
        continue;
      }
      if (effStart(shift) < effStart(day.first)) day.first = shift;
      if (effEnd(shift) > effEnd(day.last)) day.last = shift;
    }
    for (const [date, previous] of previousDay) { // counted in the week the second shift is in
      const a = boundaries.get(previous)?.last, b = boundaries.get(date)?.first;
      if (!a || !b) continue;
      const restKey = date + "|" + effEnd(a) + "|" + effStart(b);
      let gap = rests.get(restKey);
      if (gap === undefined) { gap = dailyRest(effEnd(a), date, effStart(b)); rests.set(restKey, gap); }
      if (gap < REST_MINS) {
        out.push({ kind: "rest", severity: "warn", day: b.day, site: b.site, userId: uid, shiftIds: [a.id, b.id],
          message: `${nm(uid)} has ${fmtH(gap / 60)} between shifts (${shortDay(a.day)} ${effEnd(a)} to ${shortDay(b.day)} ${effStart(b)})` });
      }
    }
    // Hours against contract (overtime over the maximum), and all seven days.
    const p = ctx.people.get(uid);
    const hours = sumWorkedMinutes(mine) / 60;
    const overtime = p?.contractMax == null ? 0 : hours - p.contractMax;
    if (p && overtime > 0.001) {
      out.push({ kind: "overtime", severity: "warn", userId: uid, shiftIds: mine.map((s) => s.id),
        message: `${nm(uid)} has ${contractGap(overtime)} overtime (${fmtH(hours)}, contract ${contractText(p)})` });
    }
    if (new Set(mine.map((s) => s.day)).size === 7) {
      out.push({ kind: "seven_days", severity: "info", userId: uid, shiftIds: mine.map((s) => s.id),
        message: `${nm(uid)} works all seven days this week` });
    }
  }

  // Short of contracted hours: anyone with a minimum, including people with no shifts this week.
  for (const p of ctx.people.values()) {
    if (p.contractMin == null || p.contractMin <= 0) continue;
    const mine = weekShifts.get(p.id) ?? [];
    const hours = sumWorkedMinutes(mine) / 60;
    const short = p.contractMin - hours;
    if (short > 0.001) {
      out.push({ kind: "under_contract", severity: "info", userId: p.id, shiftIds: mine.map((s) => s.id),
        message: `${nm(p.id)} has ${fmtH(hours)}, ${contractGap(short)} short of their ${fmtH(p.contractMin)} minimum` });
    }
  }

  // A personal schedule omits colleagues. Running coverage on it would
  // produce fictional gaps, which the privacy filter would then discard.
  if (!options.personal) for (const gap of coverProblems(ctx)) out.push(gap);
  const rank = { error: 0, warn: 1, info: 2 };
  return out.sort((a, b) => rank[a.severity] - rank[b.severity] || (a.day || "").localeCompare(b.day || ""));
}

export function coverProblems(ctx: Ctx): Problem[] {
  const out: Problem[] = [];
  const bySiteDay = new Map<string, Shift[]>();
  for (const shift of ctx.shifts) {
    const key = shift.site + "|" + shift.day;
    if (!bySiteDay.has(key)) bySiteDay.set(key, []);
    bySiteDay.get(key)!.push(shift);
  }
  // Cover, per open site and day. (No check for who opens or closes: everyone is trained on the opening and
  // closing checks, and whoever is on does them. A shift's job, opens or closes, is optional.)
  for (const site of ctx.sites.values()) {
    for (const d of ctx.days) {
      if (!openState(ctx, site.id, d).open) continue;
      const here = bySiteDay.get(site.id + "|" + d) ?? [];
      const { opensAt, closesAt } = hoursOn(site, d);
      const bands = coverBands(here, opensAt, closesAt, { timeOff: ctx.timeOff });
      for (const gap of shortCoverBands(bands, site.minPeople)) {
        out.push({ kind: "short_cover", severity: "warn", day: d, site: site.id, shiftIds: [],
          ...gap, minPeople: site.minPeople,
          message: `${site.name} has fewer than ${site.minPeople} ${site.minPeople === 1 ? "person" : "people"} on ${dayName(d)} ${gap.from}–${gap.until}` });
      }
    }
  }
  return out;
}

/** What giving `shift` to `uid` would cause: their own problems that involve this shift, plus contract hours. */
export function effectsFor(ctx: Ctx, shift: Shift, uid: string): { problems: Problem[]; minutes: number } {
  const moved = shift.userId === uid ? shift : {
    ...shift, userId: uid, adjusted: false, actualStart: null, actualEnd: null, actualBreakMins: null,
  };
  const shifts = ctx.shifts.map((s) => (s.id === shift.id ? moved : s));
  if (!shifts.some((s) => s.id === shift.id)) shifts.push(moved);
  const all = computeProblems({ ...ctx, shifts });
  // Being short of their minimum isn't a reason not to give someone a shift.
  const problems = all.filter((p) => p.userId === uid && p.kind !== "under_contract" && (p.kind === "overtime" || p.shiftIds.includes(shift.id)));
  const minutes = sumWorkedMinutes(shifts.filter((s) => s.userId === uid && s.day >= ctx.days[0] && s.day <= ctx.days[6]));
  return { problems, minutes };
}
export const blocking = (ps: Problem[]) => ps.find((p) => p.kind === "clash" || p.kind === "time_off");
