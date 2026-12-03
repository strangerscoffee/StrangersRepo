// The planner and the Worker's weekly checks use the same paid hours and cover intervals.
export function paidHours({ start, end, breakMins }) {
  const minutes = time => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
  return Math.round(Math.max(0, minutes(end) - minutes(start) - breakMins) / 60 * 100) / 100;
}

export function coverBands(shifts, from, until, employee = null) {
  if (!from || !until || from >= until) return [];
  const times = new Set([from, until]);
  const present = [];
  for (const shift of shifts) {
    if (!shift.userId) continue;
    const start = shift.actualStart ?? shift.start;
    const end = shift.actualEnd ?? shift.end;
    const first = start < from ? from : start;
    const last = end > until ? until : end;
    if (last <= first) continue;
    times.add(first);
    times.add(last);
    present.push({ first, last, id: shift.userId });
  }
  const bands = [];
  const sorted = [...times].sort();
  for (let i = 1; i < sorted.length; i++) {
    const start = sorted[i - 1], end = sorted[i];
    const people = new Set(present.filter(s => s.first <= start && s.last >= end).map(s => s.id));
    const alreadyHere = people.has(employee);
    const previous = bands.at(-1);
    if (previous && previous.people === people.size && previous.alreadyHere === alreadyHere) previous.until = end;
    else bands.push({ from: start, until: end, people: people.size, alreadyHere });
  }
  return bands;
}
