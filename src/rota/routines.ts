import type { StaffWritePermission } from "../access";
import { newId } from "../auth";
import { Env, invalid } from "../http";
import { PubShift, readSnapshot } from "./changes";
import { loadClosures, loadPeople, loadTimeOff } from "./load";
import { onTimeOff } from "./problems";
import { JOBS, SITE_IDS, ShiftRow } from "./types";
import { addDays, conflict, dateOf, dow, isDay, isTime, londonToday, mins, mondayOf, notFound, siteName } from "./util";

export interface RoutineRow {
  id: string; site: string; weekday: number; start: string; end: string; break_mins: number; job: string;
  user_id: string; name: string | null; source_shift_id: string;
  starts_on: string; repeat_every: 1 | 2; ends_on: string | null; enabled: number; version: number;
  series_id: string | null; day_offset: number; superseded: number; note: string; open_shift: number;
}

function toRoutine(r: RoutineRow) {
  return {
    id: r.id, seriesId: r.series_id ?? r.id, dayOffset: r.day_offset,
    site: r.site, siteName: siteName(r.site), day: (r.weekday + r.day_offset % 7 + 7) % 7, start: r.start, end: r.end,
    breakMins: r.break_mins, job: r.job, userId: r.open_shift ? null : r.user_id, name: r.open_shift ? null : r.name,
    sourceShiftId: r.source_shift_id, note: r.note,
    startsOn: addDays(r.starts_on, r.day_offset), repeatEvery: r.repeat_every,
    endsOn: r.ends_on && addDays(r.ends_on, r.day_offset), enabled: !!r.enabled, version: r.version,
  };
}

export type Routine = ReturnType<typeof toRoutine>;
const routinesWithPerson = "rota_routines r LEFT JOIN users u ON u.id = r.user_id";
const selectRoutines = `SELECT r.*, u.name FROM ${routinesWithPerson}`;

export const dayForRoutine = (routine: Routine, week: string) => addDays(week, routine.day);

export function isRoutineDay(routine: Routine, day: string) {
  if (day < routine.startsOn || (routine.endsOn && day > routine.endsOn)) return false;
  const first = addDays(routine.startsOn, (routine.day - dow(routine.startsOn) + 7) % 7);
  const daysSince = (dateOf(day).getTime() - dateOf(first).getTime()) / 86400000;
  return daysSince >= 0 && daysSince % (routine.repeatEvery * 7) === 0;
}

export const occurrenceWeek = (routine: Routine, week: string) => mondayOf(addDays(dayForRoutine(routine, week), -routine.dayOffset));
const mappedDay = (row: string, column: string) => `date(${row}.${column}, printf('%+d days', ${row}.day_offset))`;

export async function routineGroupsForWeek(env: Env, week: string) {
  const rows = await env.DB.prepare(`${selectRoutines}
    WHERE r.superseded = 0 AND r.enabled = 1 AND ${mappedDay("r", "starts_on")} <= ?
      AND (r.ends_on IS NULL OR ${mappedDay("r", "ends_on")} >= ?)
    ORDER BY r.weekday, r.start, r.site, r.id`).bind(addDays(week, 6), week).all<RoutineRow>();
  const groups = new Map<string, Routine[]>();
  for (const row of rows.results) {
    const routine = toRoutine(row);
    if (!isRoutineDay(routine, dayForRoutine(routine, week))) continue;
    const key = JSON.stringify([routine.site, routine.day, routine.start, routine.end, routine.userId]);
    const group = groups.get(key);
    if (group) group.push(routine);
    else groups.set(key, [routine]);
  }
  if (groups.size > 120) throw conflict("This week has more than 120 repeating shifts. Pause routines before preparing this week.");
  return [...groups.values()];
}

function routineShape(s: { site: string; day: number; start: string; end: string; breakMins?: number; job: string; userId: string | null }) {
  return JSON.stringify([s.site, s.day, s.start, s.end, s.breakMins ?? 0, s.job, s.userId]);
}

function validTemplate(s: { site: string; start: string; end: string; breakMins?: number; job: string }) {
  const unpaid = s.breakMins ?? 0;
  return SITE_IDS.has(s.site) && isTime(s.start) && isTime(s.end) && mins(s.end) > mins(s.start)
    && Number.isInteger(unpaid) && unpaid >= 0 && unpaid <= 180 && unpaid < mins(s.end) - mins(s.start) && JOBS.has(s.job);
}

interface HistoricalWeek { week: string; published_shifts: string }

async function routineSuggestions(env: Env, week: string, stored: Set<string>) {
  const today = londonToday();
  const before = week < mondayOf(today) ? week : mondayOf(today);
  const earliest = addDays(before, -12 * 7);
  const [history, people, closures, absences] = await Promise.all([
    env.DB.prepare(`SELECT week, published_shifts FROM rota_weeks
      WHERE week >= ? AND week < ? AND published_at IS NOT NULL AND published_shifts IS NOT NULL
      ORDER BY week DESC`).bind(earliest, before).all<HistoricalWeek>(),
    loadPeople(env), loadClosures(env, earliest, addDays(before, -1)), loadTimeOff(env, earliest, addDays(before, -1)),
  ]);
  const baselines = history.results.flatMap(row => {
    const snapshot = readSnapshot(row.published_shifts, null);
    // A comparable date needs a complete published snapshot, including its record of absences.
    if (!snapshot?.timeOff) return [];
    const last = addDays(row.week, 6);
    const shifts = snapshot.shifts.filter(s => s && isDay(s.day) && s.day >= row.week && s.day <= last && validTemplate(s));
    const off = snapshot.timeOff.filter(t => t && typeof t.userId === "string");
    return [{ week: row.week, shifts, off }];
  });
  const templates = new Map<string, PubShift>();
  for (const { shifts } of baselines) {
    for (const shift of shifts) {
      if (!shift.userId || !people.has(shift.userId)) continue;
      const key = routineShape({ ...shift, day: dow(shift.day) });
      if (!stored.has(key) && !templates.has(key)) templates.set(key, shift);
    }
  }
  const evidenced = [...templates].flatMap(([key, shift]) => {
    const day = dow(shift.day);
    const userId = shift.userId!;
    const matches: PubShift[] = [];
    let comparableCount = 0;
    for (const base of baselines) {
      const date = addDays(base.week, day);
      const here = base.shifts.filter(s => s.site === shift.site && s.day === date);
      if (!here.length || closures.get(shift.site)?.[date] ||
          onTimeOff(base.off, userId, date, shift.start, shift.end) ||
          onTimeOff(absences, userId, date, shift.start, shift.end)) continue;
      comparableCount++;
      const match = here.find(s => routineShape({ ...s, day }) === key);
      if (match) matches.push(match);
      if (comparableCount === 6) break;
    }
    if (matches.length < 5) return [];
    return [{ key, shift, matches, day, comparableCount }];
  });
  if (!evidenced.length) return [];
  const ids = [...new Set(evidenced.flatMap(e => e.matches.map(s => s.id)))];
  const sourceRows = await env.DB.prepare(`SELECT id, day, site, start, end, break_mins, job, user_id, updated_at
    FROM rota_shifts WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all<ShiftRow>();
  const sources = new Map(sourceRows.results.map(s => [s.id, s]));
  return evidenced.flatMap(({ key, shift, matches, day, comparableCount }) => {
    const source = matches.find(match => {
      const row = sources.get(match.id);
      return row?.day === match.day && routineShape({ ...row, day, breakMins: row.break_mins, userId: row.user_id }) === key;
    });
    if (!source) return [];
    return [{
      site: shift.site, siteName: siteName(shift.site), day, start: shift.start, end: shift.end, breakMins: shift.breakMins ?? 0,
      job: shift.job, userId: shift.userId!, name: people.get(shift.userId!)!.name, sourceShiftId: source.id,
      sourceUpdatedAt: sources.get(source.id)!.updated_at,
      evidenceCount: matches.length, evidenceDates: matches.map(s => s.day).reverse(), comparableCount,
    }];
  }).sort((a, b) => b.evidenceCount - a.evidenceCount || a.day - b.day || a.start.localeCompare(b.start)
    || a.site.localeCompare(b.site) || a.name.localeCompare(b.name)).slice(0, 40);
}

export async function listRoutines(env: Env, week: string) {
  const rows = await env.DB.prepare(`${selectRoutines}
    WHERE r.superseded = 0
    ORDER BY r.ends_on IS NOT NULL AND ${mappedDay("r", "ends_on")} < ?, r.enabled DESC, r.weekday, r.start, r.site, r.id LIMIT 201`)
    .bind(week).all<RoutineRow>();
  const routines = rows.results.slice(0, 200).map(toRoutine);
  const suggestions = await routineSuggestions(env, week, new Set(routines.map(routineShape)));
  return { routines, suggestions, routinesTruncated: rows.results.length > routines.length };
}

const sameShift = `r.site = candidate.site AND (r.weekday + r.day_offset % 7 + 7) % 7 = (candidate.weekday + candidate.day_offset % 7 + 7) % 7
  AND r.start = candidate.start AND r.end = candidate.end AND r.open_shift = candidate.open_shift
  AND (r.open_shift = 1 OR r.user_id = candidate.user_id) AND r.superseded = 0`;
const firstOccurrence = (row: string) => `date(${row}.starts_on, 'weekday ' || ((${row}.weekday + 1) % 7), printf('%+d days', ${row}.day_offset))`;
const lastOccurrence = (row: string) => `date(${mappedDay(row, "ends_on")}, printf('-%d days',
  (julianday(${mappedDay(row, "ends_on")}) - julianday(${firstOccurrence(row)})) % (${row}.repeat_every * 7)))`;
const equivalent = `${sameShift} AND r.break_mins = candidate.break_mins AND r.job = candidate.job AND r.note = candidate.note
  AND ${firstOccurrence("r")} = ${firstOccurrence("candidate")}
  AND ${lastOccurrence("r")} IS ${lastOccurrence("candidate")}
  AND (r.repeat_every = candidate.repeat_every OR ${lastOccurrence("r")} = ${firstOccurrence("r")})`;

// With only weekly and fortnightly rules, a shared date must occur within the first two eligible weeks.
export const overlapping = `SELECT 1 FROM rota_routines r WHERE ${sameShift} AND r.id <> candidate.id AND r.enabled = 1
  AND coalesce(r.series_id, r.id) <> coalesce(candidate.series_id, candidate.id)
  AND EXISTS (
    WITH starts AS (
      SELECT ${firstOccurrence("r")} AS saved_first, ${firstOccurrence("candidate")} AS proposed_first
    ), later AS (
      SELECT max(saved_first, proposed_first) AS day FROM starts
    ), possible AS (
      SELECT day FROM later UNION ALL SELECT date(day, '+7 days') FROM later
    )
    SELECT 1 FROM possible CROSS JOIN starts
    WHERE (r.ends_on IS NULL OR day <= ${mappedDay("r", "ends_on")})
      AND (candidate.ends_on IS NULL OR day <= ${mappedDay("candidate", "ends_on")})
      AND (julianday(day) - julianday(saved_first)) % (r.repeat_every * 7) = 0
      AND (julianday(day) - julianday(proposed_first)) % (candidate.repeat_every * 7) = 0
  )`;
export const routineConflict = () => conflict("An active routine already covers this shift on one or more of those dates. Review the existing routine.");

export async function createRoutine(env: Env, input: {
  sourceShiftId?: unknown; ifSourceUpdatedAt?: unknown; startsOn?: unknown; repeatEvery?: unknown; endsOn?: unknown;
}, write: StaffWritePermission) {
  const { sourceShiftId, startsOn, repeatEvery } = input;
  const endsOn = input.endsOn ?? null;
  if (typeof sourceShiftId !== "string" || !sourceShiftId || sourceShiftId.length > 100) throw invalid("Choose an assigned shift to repeat.");
  if (!isDay(startsOn) || startsOn < londonToday()) throw invalid("Choose today or a future date for the routine to start.");
  if (repeatEvery !== 1 && repeatEvery !== 2) throw invalid("Choose every week or every two weeks.");
  if (endsOn !== null && (!isDay(endsOn) || endsOn < startsOn)) throw invalid("Choose an end date on or after the start date.");
  const source = await env.DB.prepare("SELECT * FROM rota_shifts WHERE id = ?").bind(sourceShiftId).first<ShiftRow>();
  if (!source) throw notFound("That shift has gone. Choose another shift to repeat.");
  if (input.ifSourceUpdatedAt !== undefined && input.ifSourceUpdatedAt !== source.updated_at) {
    throw conflict("The source shift changed. Review the current shift before making it repeat.");
  }
  if (!source.user_id || !isDay(source.day) || !validTemplate({ ...source, breakMins: source.break_mins })) {
    throw invalid("Choose a valid shift assigned to a person.");
  }
  const weekday = dow(source.day);
  const first = addDays(startsOn, (weekday - dow(startsOn) + 7) % 7);
  if (!isDay(first) || (endsOn && endsOn < first)) throw invalid("Choose a date range that includes at least one occurrence.");
  const candidate = `WITH candidate AS (
    SELECT ? AS id, s.id AS source_shift_id, s.site, ? AS weekday, s.start, s.end, s.break_mins, s.job, s.user_id,
      ? AS starts_on, ? AS repeat_every, ? AS ends_on, NULL AS series_id, 0 AS day_offset, 0 AS open_shift, '' AS note
    FROM rota_shifts s JOIN users u ON u.id = s.user_id AND u.active = 1
    WHERE s.id = ? AND s.updated_at = ?
  )`;
  const args = [newId(10), weekday, startsOn, repeatEvery, endsOn, source.id, source.updated_at];
  const inserted = await env.DB.prepare(`${candidate}
    INSERT INTO rota_routines
      (id, source_shift_id, site, weekday, start, end, break_mins, job, user_id, starts_on, repeat_every, ends_on)
    SELECT id, source_shift_id, site, weekday, start, end, break_mins, job, user_id, starts_on, repeat_every, ends_on
    FROM candidate WHERE NOT EXISTS (SELECT 1 FROM rota_routines r WHERE ${equivalent})
      AND NOT EXISTS (${overlapping}) ${write.sql}
    RETURNING *, (SELECT name FROM users WHERE id = rota_routines.user_id) AS name`)
    .bind(...args, ...write.args).first<RoutineRow>();
  if (inserted) return toRoutine(inserted);

  await write.check(env);
  const saved = await env.DB.prepare(`${candidate}
    SELECT r.*, u.name FROM candidate LEFT JOIN rota_routines r ON ${equivalent}
    LEFT JOIN users u ON u.id = r.user_id ORDER BY r.enabled DESC, r.id LIMIT 1`)
    .bind(...args).first<RoutineRow | { id: null }>();
  if (!saved) throw conflict("That shift changed or the person is no longer active. Choose a current shift to repeat.");
  if (saved.id === null) throw routineConflict();
  return toRoutine(saved);
}

export async function setRoutineEnabled(env: Env, id: string, input: { enabled?: unknown; ifVersion?: unknown }, write: StaffWritePermission) {
  if (typeof input.enabled !== "boolean" || typeof input.ifVersion !== "number" || !Number.isSafeInteger(input.ifVersion) || input.ifVersion < 1) {
    throw invalid("Send whether the routine is enabled and the version you reviewed.");
  }
  const enabled = Number(input.enabled);
  const changed = await env.DB.prepare(`UPDATE rota_routines AS candidate SET enabled = ?, version = version + 1
    WHERE id = ? AND version = ? AND superseded = 0 AND (? = 0 OR enabled = 1 OR NOT EXISTS (${overlapping})) ${write.sql}
    RETURNING *, (SELECT name FROM users WHERE id = rota_routines.user_id) AS name`)
    .bind(enabled, id, input.ifVersion, enabled, ...write.args).first<RoutineRow>();
  if (changed) return toRoutine(changed);

  await write.check(env);
  const current = await env.DB.prepare("SELECT version FROM rota_routines WHERE id = ?").bind(id).first<{ version: number }>();
  if (!current) throw notFound("That routine has gone.");
  if (enabled && current.version === input.ifVersion) throw routineConflict();
  throw conflict("This routine changed. Reload the routines and try again.");
}
