import { invalid, json } from "../../http";
import { loadClosures, loadPeople, loadShifts, loadSites, loadTimeOff, publishedWeeks } from "../load";
import { computeProblems } from "../problems";
import { Problem, RotaRequest } from "../types";
import { addDays, isDay, isTime, londonToday, mondayOf } from "../util";

const londonTime = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function gapTimes(problem: Problem & { from?: string; until?: string }) {
  if (isTime(problem.from) && isTime(problem.until)) return { from: problem.from, until: problem.until };
  const range = problem.message.match(/(\d{2}:\d{2})–(\d{2}:\d{2})$/);
  return range ? { from: range[1], until: range[2] } : null;
}

export async function fortnightRoutes(r: RotaRequest): Promise<Response | null> {
  if (r.route !== "week/fortnight" || r.m !== "GET") return null;
  r.needAdmin();

  const now = new Date();
  const today = londonToday(now);
  const clock = londonTime.format(now);
  const start = r.q("start") ?? today;
  if (!isDay(start)) throw invalid("Choose a real date.");
  const week = mondayOf(start);
  if (!isDay(week)) throw invalid("Choose a real date.");
  const end = addDays(week, 13);
  const before = addDays(week, -1);
  const after = addDays(week, 14);
  if (!isDay(before) || !isDay(after)) throw invalid("Choose a real date.");
  const following = addDays(week, 7);

  const { env } = r;
  const [sites, closures, people, shifts, timeOff, published] = await Promise.all([
    loadSites(env), loadClosures(env, week, end), loadPeople(env), loadShifts(env, before, after),
    loadTimeOff(env, week, end), publishedWeeks(env, week, end),
  ]);
  const weeks = [week, following].map(start => ({
    start, end: addDays(start, 6), published: published.has(start),
  }));
  const gaps = weeks.flatMap(({ start, end }) => {
    if (end < today) return [];
    const days = Array.from({ length: 7 }, (_, index) => addDays(start, index));
    const from = addDays(start, -1), to = addDays(end, 1);
    const problems = computeProblems({
      week: start, days, sites, closures, people, timeOff,
      shifts: shifts.filter(shift => shift.day >= from && shift.day <= to),
    });
    return problems.flatMap(problem => {
      if (problem.kind !== "short_cover" || !problem.site || !problem.day || problem.day < today) return [];
      const times = gapTimes(problem);
      const site = sites.get(problem.site);
      if (!times || !site || (problem.day === today && times.until <= clock)) return [];
      return [{ site: site.id, siteName: site.name, day: problem.day, ...times, minPeople: site.minPeople }];
    });
  }).sort((a, b) => a.day.localeCompare(b.day) || a.from.localeCompare(b.from) || a.siteName.localeCompare(b.siteName));

  const leave = timeOff.flatMap(({ userId, from, to, fromTime, toTime, kind }) => {
    const person = people.get(userId);
    if (!person || kind === "sick" || kind === "unauthorised" || to < today || (to === today && toTime && toTime <= clock)) return [];
    return [{ name: person.name, from, to, fromTime: fromTime ?? null, toTime: toTime ?? null }];
  }).sort((a, b) => a.from.localeCompare(b.from) || (a.fromTime ?? "").localeCompare(b.fromTime ?? "") || a.name.localeCompare(b.name));

  return json({ week, end, weeks, leave, gaps });
}
