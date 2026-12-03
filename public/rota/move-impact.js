import { coverBands, paidHours } from "./staffing.js";

const dateLabel = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const label = day => dateLabel.format(new Date(day + "T12:00:00Z"));
const round = hours => Math.round(hours * 100) / 100;

// The shift is leaving one site/day and arriving on another. Only intervals where it
// changes cover below the site's minimum are relevant, including an existing gap getting worse.
function coverChanges(week, shift, leaving) {
  const site = week.sites.find(s => s.id === shift.site);
  const index = week.days.indexOf(shift.day);
  if (!shift.userId || !site?.open[index] || !site.minPeople) return [];
  const { opensAt, closesAt } = site.hours?.[index] || site;
  if (!opensAt || !closesAt) return [];
  const start = shift.actualStart ?? shift.start;
  const end = shift.actualEnd ?? shift.end;
  const others = week.shifts.filter(s => s.id !== shift.id && s.site === site.id && s.day === shift.day);
  const bands = coverBands(others, start > opensAt ? start : opensAt, end < closesAt ? end : closesAt, shift.userId);
  return bands.filter(band => !band.alreadyHere && band.people < site.minPeople).map(({ from, until, people }) => {
    const when = `${label(shift.day)}, ${from}–${until}`;
    if (leaving && !people) {
      if (from === opensAt) return `${site.name} would have no one to open (${when}).`;
      if (until === closesAt) return `${site.name} would have no one to close (${when}).`;
      return `${site.name} would be unstaffed (${when}).`;
    }
    if (!leaving && people + 1 === site.minPeople) return `${site.name} would meet its minimum cover (${when}).`;
    const after = leaving ? people : people + 1;
    return `${site.name} cover would ${leaving ? "fall" : "rise"} to ${after} of ${site.minPeople} needed (${when}).`;
  });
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
  const warnings = coverChanges(source, shift, true);
  const gains = coverChanges(destination, next, false);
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
