// When the bike courier may be sent a WhatsApp message (the owner's request, 2 Dec 2026). No imports, so tests load it
// directly. He collects Monday to Thursday 08:00 to 16:00 and Friday 08:00 to 11:00, UK time, and never at the
// weekend: a bike order marked Ready outside those hours is held until they next start (08:00 the next collection day).
// Since 10 Dec 2026 (the owner's request) admins can change them in Admin → Bike courier; these are the usual hours,
// used until then (`hours` on bike_courier_connection, migration 94; NULL = these).
// Minutes after midnight, UK time, by day of the week (0 = Sunday); null = no collections that day.
export type CourierHours = ({ open: number; close: number } | null)[];
export const BIKE_COURIER_HOURS: CourierHours = [
  null,
  { open: 8 * 60, close: 16 * 60 },
  { open: 8 * 60, close: 16 * 60 },
  { open: 8 * 60, close: 16 * 60 },
  { open: 8 * 60, close: 16 * 60 },
  { open: 8 * 60, close: 11 * 60 },
  null,
];

/** UK date and minutes past midnight of a moment. */
function london(at: number) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}
/** The moment it is `minutes` past midnight, UK time, on a UK date (handles GMT and BST). */
function londonMoment(date: string, minutes: number) {
  const guess = Date.parse(`${date}T00:00:00Z`) + minutes * 60000;
  for (const offset of [0, 60, -60]) {
    const at = guess - offset * 60000, seen = london(at);
    if (seen.date === date && seen.minutes === minutes) return at;
  }
  return guess - 60 * 60000;
}
const nextDay = (date: string) => new Date(Date.parse(`${date}T12:00:00Z`) + 864e5).toISOString().slice(0, 10);
const hoursOn = (date: string, week: CourierHours) => week[new Date(`${date}T12:00:00Z`).getUTCDay()];

/** Hours sent by an admin, checked: seven days from Sunday, each null or a start before a finish, in whole minutes
 *  between midnight and midnight, and at least one day with collections. Null if anything's wrong. */
export function checkHours(value: unknown): CourierHours | null {
  if (!Array.isArray(value) || value.length !== 7) return null;
  const week = value.map(day => {
    if (day === null) return null;
    if (!day || typeof day !== "object" || Array.isArray(day)) return undefined;
    const { open, close } = day as { open?: unknown; close?: unknown };
    return Number.isInteger(open) && Number.isInteger(close) && (open as number) >= 0 && (close as number) <= 1440 && (open as number) < (close as number)
      ? { open: open as number, close: close as number } : undefined;
  });
  return week.includes(undefined) || week.every(day => day === null) ? null : week as CourierHours;
}
/** The saved hours, else the usual ones. */
export function readHours(saved: string | null | undefined): CourierHours {
  try { return (saved && checkHours(JSON.parse(saved))) || BIKE_COURIER_HOURS; } catch { return BIKE_COURIER_HOURS; }
}
const clock = (minutes: number) => {
  const h = Math.floor(minutes / 60) % 24, m = minutes % 60, hour = h % 12 || 12;
  return minutes === 1440 ? "midnight" : hour + (m ? ":" + String(m).padStart(2, "0") : "") + (h < 12 ? "am" : "pm");
};
/** "Mon–Thu 8am–4pm, Fri 8am–11am": days in a row with the same hours run together, from Monday. */
export function hoursSummary(week: CourierHours) {
  const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], order = [1, 2, 3, 4, 5, 6, 0], runs: string[] = [];
  for (let i = 0; i < 7; i++) {
    const day = week[order[i]];
    if (!day) continue;
    let j = i;
    while (j + 1 < 7 && week[order[j + 1]]?.open === day.open && week[order[j + 1]]?.close === day.close) j++;
    runs.push((j > i ? names[order[i]] + "–" + names[order[j]] : names[order[i]]) + " " + clock(day.open) + "–" + clock(day.close));
    i = j;
  }
  return runs.join(", ");
}

/** The earliest moment at or after `at` that's within the courier's hours. */
export function bikeSendTime(at: number, week: CourierHours = BIKE_COURIER_HOURS): number {
  let { date, minutes } = london(at);
  for (let i = 0; i < 8; i++) {
    const hours = hoursOn(date, week);
    if (hours && minutes < hours.close) return minutes >= hours.open ? at : londonMoment(date, hours.open);
    date = nextDay(date); minutes = -1;
  }
  return at;
}

/** "Mon 7 Dec, 08:00": when a held message will go. */
export const bikeSendLabel = (at: number) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" }).format(new Date(at));
