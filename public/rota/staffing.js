// The planner and the Worker use the same rules for paid hours, cover and daily rest.
const minutes = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
export const REST_MINS = 11 * 60; // UK Working Time Regulations: 11 hours' daily rest

export const hoursFromMinutes = mins => Math.round(mins / 60 * 100) / 100;

export function paidMinutes({ start, end, breakMins }) {
  return Math.max(0, minutes(end) - minutes(start) - breakMins);
}

export const paidHours = shift => hoursFromMinutes(paidMinutes(shift));

export function workedMinutes(shift) {
  if (shift.actualStart == null || shift.actualEnd == null) return paidMinutes(shift);
  return paidMinutes({ start: shift.actualStart, end: shift.actualEnd, breakMins: shift.actualBreakMins ?? shift.breakMins });
}

export const sumWorkedMinutes = shifts => shifts.reduce((total, shift) => total + workedMinutes(shift), 0);

function londonOffset(day, time, beginning) {
  const month = day.slice(5, 7);
  if (month !== "03" && month !== "10") return month > "03" && month < "10" ? 60 : 0;
  const last = new Date(day.slice(0, 8) + "31T00:00:00Z");
  last.setUTCDate(last.getUTCDate() - last.getUTCDay());
  const sunday = last.toISOString().slice(0, 10);
  const before = month === "03" ? 0 : 60;
  if (day < sunday || (day === sunday && time < "01:00")) return before;
  if (day > sunday || (day === sunday && time >= "02:00")) return 60 - before;
  // Use the shortest interval when a clock change makes a local shift time ambiguous.
  return beginning ? 60 : 0;
}

/** Minutes of rest from the previous date's finish to the given date's start, in London. */
export function dailyRest(end, day, start) {
  const previous = new Date(day + "T00:00:00Z");
  previous.setUTCDate(previous.getUTCDate() - 1);
  const endOffset = londonOffset(previous.toISOString().slice(0, 10), end, false);
  const startOffset = londonOffset(day, start, true);
  return 24 * 60 - minutes(end) + minutes(start) + endOffset - startOffset;
}

/** The latest Unix second at which a shift could end at this London wall time. */
export function shiftEndTimestamp({ day, end }) {
  return Date.parse(day + "T" + end + ":00Z") / 1000 - londonOffset(day, end, false) * 60;
}

/** Approved absence dates are inclusive. Part-day times are half-open. */
export function absenceOverlaps(off, userId, day, from, until) {
  return off.userId === userId && off.from <= day && off.to >= day &&
    (!off.fromTime || !off.toTime || !from || !until || (off.fromTime < until && off.toTime > from));
}

/** The intervals someone was, or is expected to be, present for this shift. */
export function shiftPresence(shift, timeOff = []) {
  if (!shift.userId) return [];
  const amended = shift.actualStart != null && shift.actualEnd != null;
  const from = amended ? shift.actualStart : shift.start;
  const until = amended ? shift.actualEnd : shift.end;
  if (from >= until) return [];

  // A break duration changes paid hours. Without its start time it gives no boundary for cover.
  let present = [{ from, until }];
  for (const off of timeOff) {
    // Worked times on an amended shift are authoritative when someone goes home sick.
    if (off.status !== "approved" || (amended && off.kind === "sick") ||
        !absenceOverlaps(off, shift.userId, shift.day, from, until)) continue;
    if (!off.fromTime || !off.toTime) return [];
    const { fromTime, toTime } = off;
    present = present.flatMap(span => {
      if (fromTime >= span.until || toTime <= span.from) return [span];
      const remaining = [];
      if (span.from < fromTime) remaining.push({ from: span.from, until: fromTime });
      if (toTime < span.until) remaining.push({ from: toTime, until: span.until });
      return remaining;
    });
  }
  return present;
}

/** Simultaneous cover for shifts at a single site and date, including empty intervals. */
export function coverBands(shifts, from, until, { timeOff = [], employee = null, boundaries = [] } = {}) {
  if (!from || !until || from >= until) return [];
  const cuts = new Set(boundaries.filter(time => from < time && time < until));
  const times = new Set([from, until, ...cuts]);
  const present = [];
  for (const shift of shifts) {
    for (const span of shiftPresence(shift, timeOff)) {
      const first = span.from < from ? from : span.from;
      const last = span.until > until ? until : span.until;
      if (last <= first) continue;
      times.add(first);
      times.add(last);
      present.push({ first, last, id: shift.userId });
    }
  }
  const bands = [];
  const sorted = [...times].sort();
  for (let i = 1; i < sorted.length; i++) {
    const start = sorted[i - 1], end = sorted[i];
    const people = new Set(present.filter(s => s.first <= start && s.last >= end).map(s => s.id));
    const alreadyHere = people.has(employee);
    const previous = bands.at(-1);
    if (previous && !cuts.has(start) && previous.people === people.size && previous.alreadyHere === alreadyHere) previous.until = end;
    else bands.push({ from: start, until: end, people: people.size, alreadyHere });
  }
  return bands;
}

/** Contiguous spans below the minimum, with their lowest simultaneous headcount. */
export function shortCoverBands(bands, minimum) {
  const gaps = [];
  for (const band of bands) {
    if (band.people >= minimum) continue;
    const last = gaps.at(-1);
    if (last?.until === band.from) {
      last.until = band.until;
      last.people = Math.min(last.people, band.people);
    } else {
      gaps.push({ from: band.from, until: band.until, people: band.people });
    }
  }
  return gaps;
}
