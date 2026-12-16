// A shift as stored and as the API sends it: paid hours, when someone is actually there, and overtime.
import { Person, Shift, ShiftRow } from "./types";
import { mondayOf } from "./util";
import { hoursFromMinutes, paidHours, workedMinutes } from "../../public/rota/staffing.js";

export { paidHours };
export const toShift = (r: Omit<ShiftRow, "updated_by">): Shift => {
  const adjusted = r.actual_start != null && r.actual_end != null;
  const s: Shift = {
    id: r.id, site: r.site, day: r.day, start: r.start, end: r.end, breakMins: r.break_mins, job: r.job, userId: r.user_id, note: r.note,
    hours: 0, plannedHours: 0, adjusted,
    actualStart: adjusted ? r.actual_start : null, actualEnd: adjusted ? r.actual_end : null,
    actualBreakMins: adjusted ? r.actual_break ?? r.break_mins : null, adjustNote: adjusted ? r.adjust_note || "" : "",
    adjustedBy: adjusted ? r.adjusted_by : null, adjustedAt: adjusted ? r.adjusted_at : null, updatedAt: r.updated_at,
  };
  s.plannedHours = paidHours(s);
  s.hours = hoursFromMinutes(workedMinutes(s));
  return s;
};
/** When someone is actually there: as amended on the day, otherwise as planned. */
export const effStart = (s: Shift) => s.actualStart ?? s.start;
export const effEnd = (s: Shift) => s.actualEnd ?? s.end;

/** Marks each shift's displayed overtime and returns its unrounded minutes for period totals. */
export function markOvertime(shifts: Shift[], people: ReadonlyMap<string, Pick<Person, "contractMax">>,
  weeklyMax?: (id: string, week: string) => number | null): Map<Shift, number> {
  const total = new Map<string, number>();
  const overtime = new Map<Shift, number>();
  // A dated payroll rule can supply a past limit even when today's is null.
  // Otherwise only people with a limit need sorting and calendar arithmetic.
  const eligible = shifts.filter((s): s is Shift & { userId: string } => {
    s.overtime = 0;
    return !!s.userId && (weeklyMax !== undefined || people.get(s.userId)?.contractMax != null);
  });
  const weeks = new Map<string, string>();
  for (const s of eligible.sort((a, b) => a.day.localeCompare(b.day) || effStart(a).localeCompare(effStart(b)))) {
    let week = weeks.get(s.day);
    if (!week) { week = mondayOf(s.day); weeks.set(s.day, week); }
    const max = weeklyMax ? weeklyMax(s.userId, week) : people.get(s.userId)?.contractMax;
    if (max == null) continue;
    const key = s.userId + "|" + week;
    const minutes = workedMinutes(s);
    const after = (total.get(key) || 0) + minutes;
    total.set(key, after);
    const overtimeMinutes = Math.max(0, Math.min(minutes, after - max * 60));
    overtime.set(s, overtimeMinutes);
    s.overtime = hoursFromMinutes(overtimeMinutes);
  }
  return overtime;
}
