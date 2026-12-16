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
