import { coverBands, paidHours } from "./staffing.js";

const dateLabel = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const label = day => dateLabel.format(new Date(day + "T12:00:00Z"));
const round = hours => Math.round(hours * 100) / 100;

// Compare only changes to cover below the minimum, including an existing gap getting worse.
function coverChanges(week, removed, added, warnings, gains) {
  const { site: siteId, day } = removed || added;
  const site = week.sites.find(s => s.id === siteId);
  const index = week.days.indexOf(day);
  if (!site?.open[index] || !site.minPeople) return;
  const { opensAt, closesAt } = site.hours?.[index] || site;
  if (!opensAt || !closesAt) return;
  const here = week.shifts.filter(s => s.site === siteId && s.day === day);
  const next = removed ? here.filter(s => s.id !== removed.id) : [...here];
  if (added) next.push(added);
  const options = { timeOff: week.timeOff };
  const before = coverBands(here, opensAt, closesAt, options);
  const after = coverBands(next, opensAt, closesAt, options);
  const times = [...new Set([...before.map(b => b.from), ...after.map(b => b.from), closesAt])].sort();
  const changes = [];
  for (let i = 1; i < times.length; i++) {
    const from = times[i - 1], until = times[i];
    const was = before.find(b => b.from <= from && b.until >= until).people;
    const people = after.find(b => b.from <= from && b.until >= until).people;
    if (was === people || Math.min(was, people) >= site.minPeople) continue;
    const leaving = people < was;
    const last = changes.at(-1);
    if (last?.until === from && last.people === people && last.leaving === leaving) last.until = until;
    else changes.push({ from, until, people, leaving });
  }
  for (const { from, until, people, leaving } of changes) {
    const when = `${label(day)}, ${from}–${until}`;
    if (leaving && !people) {
      const what = from === opensAt ? "have no one to open" : until === closesAt ? "have no one to close" : "be unstaffed";
      warnings.push(`${site.name} would ${what} (${when}).`);
    } else if (!leaving && people === site.minPeople) {
      gains.push(`${site.name} would meet its minimum cover (${when}).`);
    } else {
      (leaving ? warnings : gains).push(`${site.name} cover would ${leaving ? "fall" : "rise"} to ${people} of ${site.minPeople} needed (${when}).`);
    }
  }
}

export function moveImpact(source, destination, shift, edits) {
  const next = { ...shift, ...edits };
  const index = destination.days.indexOf(next.day);
  const site = destination.sites.find(s => s.id === next.site);
  if (!site?.open[index]) return { blocked: `${site?.name || "This site"} is closed on ${label(next.day)}.` };
  if (!next.start || !next.end || next.end <= next.start || !Number.isInteger(next.breakMins) ||
      next.breakMins < 0 || next.breakMins > 180 || !paidHours(next)) {
    return { blocked: "Check the start, finish and unpaid break for this shift." };
  }
  if (next.userId !== shift.userId) {
    next.actualStart = next.actualEnd = next.actualBreakMins = null;
  }
  const warnings = [], gains = [];
  if (source.week === destination.week && shift.site === next.site && shift.day === next.day) {
    coverChanges(source, shift, next, warnings, gains);
  } else {
    coverChanges(source, shift, null, warnings, gains);
    coverChanges(destination, null, next, warnings, gains);
  }
  const paid = next.actualStart != null && next.actualEnd != null
    ? paidHours({ start: next.actualStart, end: next.actualEnd, breakMins: next.actualBreakMins ?? next.breakMins })
    : paidHours(next);
  const weeks = source.week === destination.week ? [source] : [source, destination];
  for (const week of weeks) {
    for (const id of new Set([shift.userId, next.userId])) {
      const person = week.people.find(p => p.id === id);
      if (person?.contractMax == null) continue;
      const before = week.shifts.reduce((h, s) => h + (s.userId === id ? s.hours : 0), 0);
      const removed = week.week === source.week && shift.userId === id ? shift.hours : 0;
      const added = week.week === destination.week && next.userId === id ? paid : 0;
      const was = round(Math.max(0, before - person.contractMax));
      const now = round(Math.max(0, before - removed + added - person.contractMax));
      if (was === now) continue;
      const changes = now > was ? warnings : gains;
      changes.push(`${person.name}’s overtime would ${now > was ? "rise" : "fall"} from ${was}h to ${now}h for the week of ${label(week.week)}.`);
    }
  }
  return { warnings, gains };
}
