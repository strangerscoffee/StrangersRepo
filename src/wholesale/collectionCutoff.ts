import { addDays, ukDay } from "../insightsMath";

const clock = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function cutoffOnDay(day: string, cutoff: string) {
  const winter = Date.parse(day + "T" + cutoff + ":00Z");
  if (clock.format(winter) === cutoff) return winter; // Also the later occurrence when clocks repeat.
  const summer = winter - 3600_000;
  if (clock.format(summer) === cutoff) return summer;
  return Date.parse(day + "T01:00:00Z"); // First available minute after the skipped spring hour.
}

export function elapsedCutoff(cutoff: string, now: number) {
  const today = ukDay(now);
  const at = cutoffOnDay(today, cutoff);
  if (at <= now) return { day: today, at };
  const previous = addDays(today, -1);
  return { day: previous, at: cutoffOnDay(previous, cutoff) };
}
