// When the bike courier may be sent a WhatsApp message (the owner's request, 2 Dec 2026). No imports, so tests load it
// directly. He collects Monday to Thursday 08:00 to 16:00 and Friday 08:00 to 11:00, UK time, and never at the
// weekend: a bike order marked Ready outside those hours is held until they next start (08:00 the next collection day).
// Minutes after midnight, UK time, by day of the week (0 = Sunday); null = no collections that day.
export const BIKE_COURIER_HOURS: ({ open: number; close: number } | null)[] = [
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
const hoursOn = (date: string) => BIKE_COURIER_HOURS[new Date(`${date}T12:00:00Z`).getUTCDay()];

/** The earliest moment at or after `at` that's within the courier's hours. */
export function bikeSendTime(at: number): number {
  let { date, minutes } = london(at);
  for (let i = 0; i < 8; i++) {
    const hours = hoursOn(date);
    if (hours && minutes < hours.close) return minutes >= hours.open ? at : londonMoment(date, hours.open);
    date = nextDay(date); minutes = -1;
  }
  return at;
}

/** "Mon 7 Dec, 08:00": when a held message will go. */
export const bikeSendLabel = (at: number) => new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" }).format(new Date(at));
