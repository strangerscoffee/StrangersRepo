import type { StaffWritePermission } from "../access";
import { newId } from "../auth";
import { ApiError, Env, invalid } from "../http";
import { loadClosures, loadShifts, loadSites, loadTimeOff } from "./load";
import { onTimeOff, openState, overlaps } from "./problems";
import { planningRevision, revisionRead } from "./routineSchema";
import { overlapping, RoutineRow, routineConflict } from "./routines";
import { toShift } from "./shift";
import { Shift, ShiftInput, ShiftRow } from "./types";
import { addDays, conflict, dateOf, dow, isDay, londonToday, mondayOf, nowMs, siteName } from "./util";
import { checkShift } from "./validate";

interface LinkRow extends RoutineRow {
  shift_id: string; origin_week: string; origin_weekday: number; series: string; override_kind: string | null; recorded: number;
}

const hasRecordedHours = "(s.adjusted_at IS NOT NULL OR s.actual_start IS NOT NULL OR s.actual_end IS NOT NULL OR s.actual_break IS NOT NULL)";
const selectLinks = `SELECT rule.*, o.shift_id, o.week AS origin_week, base.weekday AS origin_weekday,
    o.routine_id AS series, o.override_kind, ${hasRecordedHours} AS recorded
  FROM rota_routine_occurrences o JOIN rota_routines base ON base.id = o.routine_id
  JOIN rota_shifts s ON s.id = o.shift_id
  LEFT JOIN rota_routines rule ON coalesce(rule.series_id, rule.id) = o.routine_id AND rule.superseded = 0
    AND date(o.week, '+' || base.weekday || ' days') BETWEEN rule.starts_on AND coalesce(rule.ends_on, '9999-12-31')`;
const linkOrder = "ORDER BY rule.enabled DESC, o.week, o.routine_id";
const originDay = (link: LinkRow) => addDays(link.origin_week, link.origin_weekday);
const scheduledDay = (link: LinkRow) => addDays(originDay(link), link.day_offset ?? 0);
const offset = (from: string, to: string) => (dateOf(to).getTime() - dateOf(from).getTime()) / 86_400_000;

export interface RoutineOccurrence {
  originalDay: string; scheduledDay: string; repeatEvery: number | null; future: boolean; edited: boolean;
  routineId: string | null;
}

function occurrenceDetails(links: LinkRow[], day: string, today: string): RoutineOccurrence {
  const link = links[0];
  return {
    routineId: link.id, originalDay: originDay(link), scheduledDay: scheduledDay(link), repeatEvery: link.repeat_every,
    future: link.enabled === 1 && day >= today && scheduledDay(link) >= today && !links.slice(1).some(row => row.enabled === 1),
    edited: link.override_kind === "edited",
  };
}

export function routineOccurrencesRead(env: Env, week: string) {
  return env.DB.prepare(`${selectLinks} WHERE s.day BETWEEN ? AND ? ${linkOrder}`).bind(week, addDays(week, 6));
}

export function routineLinksOf(rows: unknown[]) {
  const links = new Map<string, LinkRow[]>();
  for (const row of rows as LinkRow[]) {
    const existing = links.get(row.shift_id);
    if (existing) existing.push(row);
    else links.set(row.shift_id, [row]);
  }
  return links;
}

export function describeOccurrence(links: Map<string, LinkRow[]>, shift: Shift, today: string) {
  const rows = links.get(shift.id);
  return rows && occurrenceDetails(rows, shift.day, today);
}

const planFields = ["site", "start", "end", "breakMins", "job", "userId", "note"] as const;
type RoutineAction = "edit" | "skip";
type Scope = "one" | "future";
const reviewAgain = () => conflict("The rota changed. Review the recurring shift again before saving.");

export function shiftInput(cur: Shift, input: Record<string, unknown>): ShiftInput {
  const has = (key: string) => Object.hasOwn(input, key);
  return {
    site: has("site") ? input.site : cur.site, day: has("day") ? input.day : cur.day,
    start: has("start") ? input.start : cur.start, end: has("end") ? input.end : cur.end,
    breakMins: has("breakMins") ? input.breakMins : cur.breakMins, job: has("job") ? input.job : cur.job,
    userId: has("userId") ? input.userId : cur.userId,
    note: has("note") ? input.note : has("userId") && input.userId !== cur.userId ? "" : cur.note,
  } as ShiftInput;
}

function templateFor(link: LinkRow, cur: Shift, change: ShiftInput): ShiftInput {
  const template: ShiftInput = {
    day: change.day !== cur.day ? change.day : scheduledDay(link), site: link.site, start: link.start, end: link.end,
    breakMins: link.break_mins, job: link.job, userId: link.open_shift ? null : link.user_id, note: link.note,
  };
  for (const field of planFields) {
    if (change[field] !== cur[field]) Object.assign(template, { [field]: change[field] });
  }
  return template;
}

const sourceWeek = (alias: string) => `date(${alias}.day, '-6 days', 'weekday 1')`;
const futureDay = (link: LinkRow) => `date(o.week, printf('%+d days', ${link.origin_weekday} + ?))`;

interface FutureRow extends ShiftRow {
  origin_week: string; destination: string | null; override_kind: string | null;
  published: number; destination_published: number; shared: number; recorded: number;
}
interface ShiftChange { id: string; oldDay: string; destination: ShiftInput | null; cancel: boolean }
interface TemplateChange {
  origin: string; link: LinkRow; endsOn: string | null; dayOffset: number; value: ShiftInput | null;
}

function lastEarlierDate(segments: RoutineRow[], origin: string) {
  const earlier = segments.flatMap(segment => {
    if (segment.starts_on >= origin || !segment.enabled) return [];
    const first = addDays(segment.starts_on, (segment.weekday - dow(segment.starts_on) + 7) % 7);
    const before = addDays(origin, -1);
    const end = segment.ends_on && segment.ends_on < before ? segment.ends_on : before;
    const elapsed = offset(first, end);
    if (elapsed < 0) return [];
    return [addDays(first, Math.floor(elapsed / (segment.repeat_every * 7)) * (segment.repeat_every * 7) + segment.day_offset)];
  });
  return earlier.sort().at(-1);
}

async function reviewFuture(env: Env, cur: Shift, link: LinkRow, change: ShiftInput | null, today: string) {
  const origin = originDay(link);
  const value = change ? await checkShift(env, templateFor(link, cur, change)) : null;
  const dayOffset = value ? offset(origin, value.day) : link.day_offset;
  if (value && value.day < today) throw invalid("Choose today or a future date for the new routine.");
  const [segments, materialised] = await Promise.all([
    env.DB.prepare(`SELECT * FROM rota_routines WHERE coalesce(series_id, id) = ? AND superseded = 0 ORDER BY starts_on, id`)
      .bind(link.series).all<RoutineRow>(),
    env.DB.prepare(`SELECT s.*, o.week AS origin_week, ${futureDay(link)} AS destination, o.override_kind, ${hasRecordedHours} AS recorded,
      EXISTS(SELECT 1 FROM rota_weeks w WHERE w.week = ${sourceWeek("s")} AND w.published_at IS NOT NULL) AS published,
      EXISTS(SELECT 1 FROM rota_weeks w WHERE w.week = date(${futureDay(link)}, '-6 days', 'weekday 1')
        AND w.published_at IS NOT NULL) AS destination_published,
      EXISTS(SELECT 1 FROM rota_routine_occurrences other WHERE other.shift_id = s.id AND other.routine_id <> o.routine_id) AS shared
      FROM rota_routine_occurrences o JOIN rota_shifts s ON s.id = o.shift_id
      WHERE o.routine_id = ? AND o.week > ? ORDER BY o.week`)
      .bind(dayOffset, dayOffset, link.series, link.origin_week).all<FutureRow>(),
  ]);
  const lastDate = lastEarlierDate(segments.results, origin);
  if (value && lastDate && value.day <= lastDate) {
    throw invalid("Choose a date after the preceding occurrence, or move this shift only.");
  }
  const endsOn = segments.results.at(-1)?.ends_on ?? null;
  if (value && endsOn && !isDay(addDays(endsOn, dayOffset))) throw invalid("Choose a valid range for the routine.");
  const template = { origin, link, endsOn, dayOffset, value };
  if (value) {
    const candidate = candidateSql(template);
    if (await env.DB.prepare(`${candidate.sql} SELECT 1 FROM candidate WHERE EXISTS (${overlapping})`).bind(...candidate.args).first()) {
      throw routineConflict();
    }
  }
  const eligible = materialised.results.filter(row => row.day > today && !row.published && !row.recorded
    && row.override_kind === null && !row.shared && (!value || !row.destination_published));
  const dates = value ? eligible.flatMap(row => row.destination && row.destination >= today ? [row.destination] : []).sort() : [];
  const [sites, closures] = dates.length
    ? await Promise.all([loadSites(env), loadClosures(env, dates[0], dates.at(-1)!)])
    : [new Map(), new Map()];
  const changes: ShiftChange[] = [];
  for (const row of eligible) {
    if (value && (!row.destination || !isDay(row.destination) || row.destination < today || !openState({ sites, closures }, value.site, row.destination).open)) continue;
    const destination = value ? { ...value, day: row.destination! } : null;
    if (destination?.userId && row.user_id === null && change?.userId === cur.userId) {
      destination.userId = null;
      if (change.note === cur.note) destination.note = row.note;
    }
    changes.push(shiftChange(toShift(row), destination));
  }
  const changed = new Set(changes.map(change => change.id));
  const retained = materialised.results.filter(row => !changed.has(row.id));
  return { template, changes, retained };
}

function shiftChange(cur: Shift, destination: ShiftInput | null): ShiftChange {
  const cancel = !destination || cur.site !== destination.site || cur.day !== destination.day
    || cur.start !== destination.start || cur.end !== destination.end || cur.userId !== destination.userId;
  return { id: cur.id, oldDay: cur.day, destination, cancel };
}

function reviewShift(shift: Pick<Shift, "id" | "site" | "start" | "end">) {
  return { shiftId: shift.id, siteName: siteName(shift.site), start: shift.start, end: shift.end };
}

async function reviewConflicts(env: Env, cur: Shift, changes: ShiftChange[]) {
  const planned = changes.flatMap(({ id, destination, cancel }) => destination?.userId
    ? [{ ...destination, id, userId: destination.userId, changed: cancel }] : []);
  const replacedIds = new Set(changes.map(change => change.id));
  const assignees = new Set(planned.filter(shift => shift.changed).map(shift => shift.userId));
  const groups = await Promise.all([...assignees].map(async userId => {
    const mine = planned.filter(shift => shift.userId === userId);
    const targets = mine.filter(shift => shift.changed).sort((a, b) => a.day.localeCompare(b.day));
    const from = targets[0].day, to = targets.at(-1)!.day;
    const [saved, timeOff] = await Promise.all([
      loadShifts(env, from, to, userId), loadTimeOff(env, from, to, "approved", userId),
    ]);
    const byDay = new Map(targets.map(shift => [shift.day, [] as Pick<Shift, "id" | "site" | "day" | "start" | "end">[]]));
    // Replace every edited shift with its reviewed destination before checking the new schedule.
    for (const shift of saved) if (!replacedIds.has(shift.id)) byDay.get(shift.day)?.push(shift);
    for (const shift of mine) byDay.get(shift.day)?.push(shift);
    const withoutSickness = cur.adjusted ? timeOff.filter(off => off.kind !== "sick") : timeOff;
    return targets.flatMap(shift => {
      const off = Boolean(onTimeOff(shift.id === cur.id ? withoutSickness : timeOff, userId, shift.day, shift.start, shift.end));
      const overlapping = byDay.get(shift.day)!.filter(other => other.id !== shift.id && overlaps(shift, other)).map(reviewShift);
      return off || overlapping.length ? [{ ...reviewShift(shift), day: shift.day, userId, timeOff: off, overlapping }] : [];
    });
  }));
  return groups.flat().sort((a, b) => a.day.localeCompare(b.day) || a.start.localeCompare(b.start));
}

const candidateSql = ({ link, origin, value, dayOffset, endsOn }: TemplateChange) => ({
  sql: `WITH candidate AS (SELECT ? AS id, ? AS source_shift_id, ? AS series_id, ? AS weekday, ? AS site,
    ? AS start, ? AS end, ? AS break_mins, ? AS job, ? AS user_id, ? AS note, ? AS open_shift,
    ? AS day_offset, ? AS starts_on, ? AS ends_on, ? AS repeat_every)`,
  args: [link.id, link.source_shift_id, link.series, link.origin_weekday, value!.site, value!.start, value!.end,
    value!.breakMins, value!.job, value!.userId ?? link.user_id, value!.note, Number(value!.userId === null),
    dayOffset, origin, endsOn, link.repeat_every],
});

export async function planOccurrenceChange(env: Env, actor: string, cur: Shift, action: RoutineAction, input: Record<string, unknown>) {
  const scope = input.routineScope;
  if (scope !== "one" && scope !== "future") throw invalid("Choose this shift only or this and future shifts.");
  if (input.ifUpdatedAt !== cur.updatedAt) throw new ApiError(409, "conflict", "This shift changed. Reopen it before saving.");
  const revision = await planningRevision(env);
  const today = londonToday();
  const links = await env.DB.prepare(`${selectLinks} WHERE o.shift_id = ? ${linkOrder}`).bind(cur.id).all<LinkRow>();
  if (!links.results.length) throw conflict("This shift is no longer linked to a routine. Reopen it before saving.");
  const occurrence = occurrenceDetails(links.results, cur.day, today);
  if (scope === "future" && !occurrence.future) throw conflict("Choose an upcoming shift in an active routine to change future shifts.");
  const destination = action === "edit" ? await checkShift(env, shiftInput(cur, input)) : null;
  if (links.results[0].recorded
    && (!destination || destination.day !== cur.day || destination.site !== cur.site || destination.userId !== cur.userId)) {
    throw invalid("This shift has recorded hours. Keep its day, site and person to preserve those hours.");
  }
  const future = scope === "future" ? await reviewFuture(env, cur, links.results[0], destination, today) : null;
  const changes = [shiftChange(cur, destination), ...(future?.changes ?? [])];
  const conflicts = future && action === "edit" ? await reviewConflicts(env, cur, changes) : [];
  const published = await env.DB.prepare(`SELECT count(*) AS total FROM rota_weeks WHERE published_at IS NOT NULL
    AND week IN (?, ?)`).bind(mondayOf(cur.day), destination ? mondayOf(destination.day) : mondayOf(cur.day)).first<number>("total");
  if (revision !== await planningRevision(env)) throw reviewAgain();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([
    actor, revision, today, cur.id, cur.updatedAt, scope, action, destination,
    ...(future && action === "edit" ? [conflicts] : []),
  ])));
  const token = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
  const next = future?.template.value;
  const review = {
    token, scope: scope as Scope, action, occurrence, published: !!published, conflicts,
    additionalDrafts: future?.changes.length ?? 0, preserved: future?.retained.length ?? 0,
    template: next ? { ...next, siteName: siteName(next.site), repeatEvery: links.results[0].repeat_every } : null,
  };
  const retained = future?.retained.filter(row => row.override_kind === null).map(row => row.id) ?? [];
  return { revision, today, changes, template: future?.template, retained, review };
}

export async function applyOccurrenceChange(env: Env, actor: string, cur: Shift, action: RoutineAction,
  input: Record<string, unknown>, write: StaffWritePermission) {
  if (typeof input.routineToken !== "string" || !/^[a-f0-9]{64}$/.test(input.routineToken)) throw invalid("Review the recurring shift before saving.");
  const plan = await planOccurrenceChange(env, actor, cur, action, input);
  if (plan.review.token !== input.routineToken || londonToday() !== plan.today) throw reviewAgain();
  if (plan.review.conflicts.length && input.confirmConflicts !== true) {
    throw conflict("Review and confirm the recurring shift conflicts before saving.");
  }
  const at = nowMs();
  const nonce = newId();
  const gate = "EXISTS (SELECT 1 FROM rota_routine_write_guard WHERE token = ?)";
  const changes = JSON.stringify(plan.changes);
  const affected = `WITH selected AS (SELECT value->>'id' AS id, value->>'oldDay' AS old_day,
    value->'destination' AS target, value->>'cancel' AS cancel FROM json_each(?))`;
  const updates = [
    env.DB.prepare(`INSERT INTO rota_routine_write_guard (token) SELECT ? WHERE (${revisionRead}) = ?
      AND EXISTS (SELECT 1 FROM rota_shifts WHERE id = ? AND updated_at = ?) ${write.sql}`)
      .bind(nonce, plan.revision, cur.id, cur.updatedAt!, ...write.args),
    env.DB.prepare(`${affected}, weeks AS (
      SELECT date(old_day, '-6 days', 'weekday 1') AS week, count(*) AS tally FROM selected GROUP BY 1
      UNION ALL SELECT date(target->>'day', '-6 days', 'weekday 1'), count(*) FROM selected
      WHERE target->>'day' IS NOT NULL AND date(target->>'day', '-6 days', 'weekday 1') <> date(old_day, '-6 days', 'weekday 1') GROUP BY 1
    ) INSERT INTO rota_weeks (week, changed_at, changes)
      SELECT week, ?, 0 FROM weeks WHERE ${gate} GROUP BY week
      ON CONFLICT (week) DO UPDATE SET changed_at = excluded.changed_at,
        changes = rota_weeks.changes + CASE WHEN rota_weeks.published_at IS NULL THEN 0
          ELSE (SELECT SUM(tally) FROM weeks WHERE week = excluded.week) END`)
      .bind(changes, at, nonce),
    env.DB.prepare(`${affected} UPDATE rota_requests SET status = 'cancelled', decided_by = ?, decided_at = ?
      WHERE status IN ('open','accepted') AND shift_id IN (SELECT id FROM selected WHERE cancel) AND ${gate}`)
      .bind(changes, actor, at, nonce),
  ];
  if (plan.template) {
    const { link, origin, value } = plan.template;
    // Retain historical versions. The original series ID and nominal weeks continue to identify its occurrences.
    updates.push(env.DB.prepare(`UPDATE rota_routines SET ends_on = CASE WHEN starts_on < ? THEN date(?, '-1 day') ELSE ends_on END,
      superseded = CASE WHEN starts_on >= ? THEN 1 ELSE superseded END, version = version + 1
      WHERE coalesce(series_id, id) = ? AND superseded = 0 AND (ends_on IS NULL OR ends_on >= ?) AND ${gate}`)
      .bind(origin, origin, origin, link.series, origin, nonce));
    if (value) {
      const candidate = candidateSql(plan.template);
      updates.push(env.DB.prepare(`${candidate.sql} INSERT INTO rota_routines
        (id, source_shift_id, series_id, weekday, site, start, end, break_mins, job, user_id, note, open_shift, day_offset, starts_on, ends_on, repeat_every)
        SELECT ?, source_shift_id, series_id, weekday, site, start, end, break_mins, job, user_id, note, open_shift, day_offset, starts_on, ends_on, repeat_every
        FROM candidate WHERE ${gate}`).bind(...candidate.args, newId(10), nonce));
    }
    if (plan.retained.length) {
      updates.push(env.DB.prepare(`UPDATE rota_routine_occurrences SET override_kind = 'edited'
        WHERE routine_id = ? AND shift_id IN (SELECT value FROM json_each(?)) AND ${gate}`)
        .bind(link.series, JSON.stringify(plan.retained), nonce));
    }
  }
  if (action === "skip") {
    updates.push(env.DB.prepare(`${affected} DELETE FROM rota_shifts WHERE id IN (SELECT id FROM selected) AND ${gate}`)
      .bind(changes, nonce));
  } else {
    const next = plan.template?.value;
    const selected = plan.changes[0].destination;
    const selectedMatches = next && selected && next.day === selected.day && planFields.every(field => next[field] === selected[field]);
    updates.push(env.DB.prepare(`UPDATE rota_routine_occurrences SET override_kind = 'edited' WHERE shift_id = ?
      AND (? = 0 OR routine_id <> ? OR override_kind IS NOT NULL) AND ${gate}`)
      .bind(cur.id, Number(!!selectedMatches), plan.template?.link.series ?? "", nonce));
    updates.push(env.DB.prepare(`${affected} UPDATE rota_shifts AS s SET
      site = target->>'site', day = target->>'day', start = target->>'start', end = target->>'end',
      break_mins = target->>'breakMins', job = target->>'job', user_id = target->>'userId', note = target->>'note',
      updated_by = ?, updated_at = max(updated_at + 1, ?)
      FROM selected WHERE s.id = selected.id AND ${gate} RETURNING *`).bind(changes, actor, at, nonce));
  }
  updates.push(env.DB.prepare("DELETE FROM rota_routine_write_guard WHERE token = ?").bind(nonce));
  const results = await env.DB.batch<ShiftRow>(updates);
  if (!results[0].meta.changes) {
    await write.check(env);
    throw reviewAgain();
  }
  const row = results.at(-2)?.results?.find(shift => shift.id === cur.id);
  return row ? toShift(row) : null;
}
