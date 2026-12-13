import type { StaffWritePermission } from "../access";
import { newId, readToken, signToken } from "../auth";
import { Env, invalid, SQL_NOW_MS } from "../http";
import { readSnapshot, type PubShift } from "./changes";
import { loadCtx, weekRow } from "./load";
import { assignmentIssue, computeProblems, openState, overlaps } from "./problems";
import { planningRevision, revisionRead } from "./routineSchema";
import { dayForRoutine, occurrenceWeek, Routine, routineGroupsForWeek } from "./routines";
import { paidHours, toShift } from "./shift";
import { Ctx, Person, ReqRow, Shift, ShiftRow } from "./types";
import { addDays, conflict, dow, isDay, isTime, londonToday, mins, nowMs, siteName } from "./util";
import { endOfLondonDay } from "./weekReview";
import { hoursFromMinutes, workedMinutes } from "../../public/rota/staffing.js";

interface Candidate {
  userId: string; name: string; hoursBefore: number; hoursIfGiven: number; contractMax: number | null;
  overtimeIfGiven: number; primarySite: boolean;
}
interface Slot {
  key: string; routineId: string | null; site: string; siteName: string; day: string; start: string; end: string;
  breakMins: number | null; job: string | null; userId: string | null; name: string | null; kind: "ready" | "open" | "kept" | "skipped";
  reason: string | null; candidates: Candidate[]; note: string; skippedOccurrence?: true;
  replacement?: { before: SlotShift; after: SlotShift; pendingRequests: number; selected: boolean };
}
interface SlotShift {
  siteName: string; day: string; start: string; end: string; breakMins: number; job: string; name: string | null; note: string;
}
interface Publication { week: string; published_at: number; published_shifts: string | null }
type Source = "routines" | "published";
interface Choices { source: Source; replacements: Set<string> }
const slotKey = /^(?:[a-f0-9]{20}|publication-[0-9]+):\d{4}-\d{2}-\d{2}$/;

export function prepareChoices(source: unknown, input: unknown): Choices {
  if (source != null && source !== "routines" && source !== "published") throw invalid("Choose a source for this week.");
  const slots = input === undefined ? [] : input;
  if (!Array.isArray(slots) || slots.length > 120 || slots.some(key => typeof key !== "string" || !slotKey.test(key))
    || new Set(slots).size !== slots.length) throw invalid("Choose replacements from the preview.");
  return { source: source ?? "routines", replacements: new Set((slots as string[]).sort()) };
}
interface OccurrenceRow extends ShiftRow {
  routine_id: string; week: string; linked_shift: string; exists_shift: string | null; override_kind: string | null;
}
interface ArchivedOverride extends OccurrenceRow {
  source_shift_id: string; planned_site: string; planned_day: string; planned_start: string; planned_end: string;
  planned_user: string | null; planned_break: number; planned_job: string;
}
interface Binding { routineId: string; shiftId: string; week: string; override: "edited" | null }
const occurrenceKey = (series: string, originWeek: string) => `${series}:${originWeek}`;
const scheduledSlot = (shift: Pick<Shift, "site" | "day" | "start" | "end" | "userId" | "breakMins" | "job">) =>
  JSON.stringify([shift.site, shift.day, shift.start, shift.end, shift.userId, shift.breakMins, shift.job]);

async function archivedOverrides(env: Env, week: string, last: string) {
  const original = "date(o.week, '+' || base.weekday || ' days')";
  const scheduled = `date(${original}, printf('%+d days', rule.day_offset))`;
  return (await env.DB.prepare(`SELECT o.routine_id, o.week, o.shift_id AS linked_shift, o.override_kind, s.id AS exists_shift, s.*,
      rule.source_shift_id, rule.site AS planned_site, ${scheduled} AS planned_day,
      rule.start AS planned_start, rule.end AS planned_end,
      CASE WHEN rule.open_shift = 1 THEN NULL ELSE rule.user_id END AS planned_user,
      rule.break_mins AS planned_break, rule.job AS planned_job
    FROM rota_routine_occurrences o JOIN rota_routines base ON base.id = o.routine_id
    JOIN rota_routines rule ON rule.id = (
      SELECT r.id FROM rota_routines r WHERE coalesce(r.series_id, r.id) = o.routine_id AND r.starts_on <= ${original}
      ORDER BY (r.superseded = 0 AND (r.ends_on IS NULL OR r.ends_on >= ${original})) DESC, r.starts_on DESC, r.rowid DESC
      LIMIT 1
    ) LEFT JOIN rota_shifts s ON s.id = o.shift_id
    WHERE o.override_kind IS NOT NULL AND ${scheduled} BETWEEN ? AND ?
    ORDER BY o.week, o.routine_id`).bind(week, last).all<ArchivedOverride>()).results;
}

function publishedExceptions(templates: Shift[], archives: PubShift[], overrides: ArchivedOverride[], occurrences: OccurrenceRow[]) {
  const result = new Map<string, OccurrenceRow>();
  const byShape = new Map<string, OccurrenceRow>();
  const seriesExceptions = new Map<string, OccurrenceRow[]>();
  const seriesForShift = new Map<string, Set<string>>();
  const rememberSeries = (shift: string, seriesId: string) => {
    const series = seriesForShift.get(shift) ?? new Set<string>();
    series.add(seriesId);
    seriesForShift.set(shift, series);
  };
  for (const occurrence of occurrences) rememberSeries(occurrence.linked_shift, occurrence.routine_id);
  for (const occurrence of overrides) {
    rememberSeries(occurrence.source_shift_id, occurrence.routine_id);
    const key = scheduledSlot({
      site: occurrence.planned_site, day: occurrence.planned_day, start: occurrence.planned_start, end: occurrence.planned_end,
      userId: occurrence.planned_user, breakMins: occurrence.planned_break, job: occurrence.planned_job,
    });
    if (!byShape.get(key)?.exists_shift) byShape.set(key, occurrence);
    const exceptions = seriesExceptions.get(occurrence.routine_id) ?? [];
    exceptions.push(occurrence);
    seriesExceptions.set(occurrence.routine_id, exceptions);
  }
  for (const [index, planned] of templates.entries()) {
    const series = seriesForShift.get(archives[index].id) ?? new Set<string>();
    const exceptions = [...series].flatMap(id => seriesExceptions.get(id) ?? []);
    if (exceptions.length === 1) result.set(planned.id, exceptions[0]);
  }
  const paired = new Set(result.values());
  for (const planned of templates) {
    if (result.has(planned.id)) continue;
    const exception = byShape.get(scheduledSlot(planned));
    if (!exception || paired.has(exception)) continue;
    result.set(planned.id, exception);
    paired.add(exception);
  }
  return result;
}

const tokenPrefix = "rota.prepare-week.";
const previewChanged = () => conflict("The rota changed while you were preparing this week. Review a fresh preview and try again.");

function asShift(template: PubShift | Routine, day: string, id = template.id): Shift {
  const breakMins = template.breakMins ?? 0;
  const hours = paidHours({ ...template, breakMins });
  return {
    id, site: template.site, day, start: template.start, end: template.end, breakMins, job: template.job || "",
    userId: template.userId, note: "note" in template ? template.note || "" : "", hours, plannedHours: hours, adjusted: false, actualStart: null, actualEnd: null,
    actualBreakMins: null, adjustedBy: null, adjustedAt: null, adjustNote: "",
  };
}

function candidatesFor(ctx: Ctx, shift: Shift, minutes: Map<string, number>, now: number): Candidate[] {
  return [...ctx.people.values()].flatMap(person => {
    if (assignmentIssue(ctx, person, shift, now)) return [];
    const before = minutes.get(person.id) || 0;
    const after = before + workedMinutes(shift);
    const overtimeIfGiven = person.contractMax === null ? 0 : hoursFromMinutes(Math.max(0, after - person.contractMax * 60));
    const primarySite = person.primarySite === shift.site;
    const ratio = after / ((person.contractMin || person.contractMax || 40) * 60);
    return [{ userId: person.id, name: person.name, hoursBefore: hoursFromMinutes(before),
      hoursIfGiven: hoursFromMinutes(after), contractMax: person.contractMax, overtimeIfGiven, primarySite, ratio }];
  }).sort((a, b) => Number(b.primarySite) - Number(a.primarySite) || a.ratio - b.ratio || a.name.localeCompare(b.name))
    .slice(0, 12).map(({ ratio, ...candidate }) => candidate);
}

function matchesExisting(templates: Shift[], existing: Shift[], linked: Map<string, OccurrenceRow>, reserved: Set<string | null>, conflicts: Set<string>) {
  const matches = new Map([...linked].map(([id, row]) => [id, row.exists_shift ? toShift(row) : null]));
  const bound = new Set([...reserved, ...[...linked.values()].map(row => row.exists_shift)]);
  const sameDayAndSite = (a: Shift, b: Shift) => a.site === b.site && a.day === b.day;
  const sameTime = (a: Shift, b: Shift) => sameDayAndSite(a, b) && a.start === b.start && a.end === b.end;
  const pairs = existing.filter(s => !bound.has(s.id));
  for (const accepts of [
    (a: Shift, b: Shift) => sameTime(a, b) && a.userId === b.userId,
    (a: Shift, b: Shift) => !conflicts.has(a.id) && sameTime(a, b) && a.job === b.job,
  ]) {
    for (const template of templates) {
      if (matches.has(template.id)) continue;
      const match = pairs.find(s => !bound.has(s.id) && accepts(template, s));
      if (!match) continue;
      matches.set(template.id, match);
      bound.add(match.id);
    }
  }
  // Without a saved occurrence, keep a manually retimed shift when the match is one-to-one.
  const unmatched = templates.filter(s => !matches.has(s.id) && !conflicts.has(s.id));
  const similar = (a: Shift, b: Shift) => {
    if (!sameDayAndSite(a, b) || a.job !== b.job || !overlaps(a, b)) return false;
    if (a.userId && a.userId === b.userId) return true;
    // A change of person needs stronger evidence. Retain a shared start or end with most of the shift unchanged.
    if (a.start !== b.start && a.end !== b.end) return false;
    const aDuration = mins(a.end) - mins(a.start), bDuration = mins(b.end) - mins(b.start);
    return Math.min(aDuration, bDuration) * 2 > Math.max(aDuration, bDuration);
  };
  for (const template of unmatched) {
    const nearby = pairs.filter(s => !bound.has(s.id) && similar(template, s));
    if (nearby.length !== 1 || unmatched.filter(s => similar(s, nearby[0])).length !== 1) continue;
    matches.set(template.id, nearby[0]);
    bound.add(nearby[0].id);
  }
  return matches;
}

async function readWeek(env: Env, week: string, source: Source) {
  // D1 serves each read separately. Check the revision again before planning from the reads.
  for (let attempt = 0; attempt < 3; attempt++) {
    const revision = await planningRevision(env);
    const end = addDays(week, 6);
    const publication = source === "published" ? env.DB.prepare(`SELECT week, published_at, published_shifts FROM rota_weeks
      WHERE week < ? AND published_at IS NOT NULL ORDER BY week DESC LIMIT 1`).bind(week).first<Publication>() : null;
    const [ctx, row, routineGroups, published, overrides, requests, recorded] = await Promise.all([
      loadCtx(env, week), weekRow(env, week), source === "routines" ? routineGroupsForWeek(env, week) : [],
      publication, source === "published" ? archivedOverrides(env, week, end) : [],
      env.DB.prepare(`SELECT r.* FROM rota_requests r JOIN rota_shifts s ON s.id = r.shift_id
        WHERE s.day BETWEEN ? AND ? AND r.status IN ('open', 'accepted') ORDER BY r.id`).bind(week, end).all<ReqRow>(),
      env.DB.prepare(`SELECT id FROM rota_shifts WHERE day BETWEEN ? AND ?
        AND (adjusted_at IS NOT NULL OR actual_start IS NOT NULL OR actual_end IS NOT NULL OR actual_break IS NOT NULL)`)
        .bind(week, end).all<{ id: string }>(),
    ]);
    const weeks = new Set(routineGroups.flatMap(group => group.map(routine => occurrenceWeek(routine, week))));
    const snapshot = readSnapshot(published?.published_shifts, null);
    const sourceIds = snapshot?.shifts.flatMap(shift => typeof shift?.id === "string" ? [shift.id] : []) ?? [];
    const occurrences = await env.DB.prepare(`SELECT o.routine_id, o.week, o.shift_id AS linked_shift, o.override_kind, s.id AS exists_shift, s.*
      FROM rota_routine_occurrences o LEFT JOIN rota_shifts s ON s.id = o.shift_id
      WHERE o.week IN (SELECT value FROM json_each(?))
        OR (o.override_kind = 'edited' AND o.shift_id IN (SELECT value FROM json_each(?)))
        OR o.shift_id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify([...weeks]), JSON.stringify(source === "routines" ? ctx.shifts.map(s => s.id) : []), JSON.stringify(sourceIds))
      .all<OccurrenceRow>();
    if (revision === await planningRevision(env)) return {
      revision, ctx, row, routineGroups, occurrences: occurrences.results,
      publication: published, snapshot, overrides, requests: requests.results, recorded: new Set(recorded.results.map(s => s.id)),
    };
  }
  throw previewChanged();
}

async function makePlan(env: Env, week: string, choices: Choices) {
  const { source, replacements } = choices;
  const { revision, ctx, row, routineGroups, occurrences, publication, snapshot, overrides, requests, recorded } = await readWeek(env, week, source);
  const now = new Date(), today = londonToday(now);
  const published = row?.published_at != null;
  const existing = ctx.shifts.filter(s => s.day >= ctx.days[0] && s.day <= ctx.days[6])
    .sort((a, b) => a.id.localeCompare(b.id));
  const byOccurrence = new Map(occurrences.map(row => [occurrenceKey(row.routine_id, row.week), row]));
  const keyForRoutine = (rule: Routine) => occurrenceKey(rule.seriesId, occurrenceWeek(rule, week));
  const routineLinks = new Map<string, OccurrenceRow>();
  // An explicitly edited shift can land in another routine's slot. It still belongs to its original occurrence.
  const reserved = new Set(source === "routines" ? occurrences.filter(row => row.override_kind === "edited").map(row => row.exists_shift) : []);
  const conflicts = new Set<string>();
  const routines = routineGroups.map(group => {
    const routine = group.find(rule => byOccurrence.get(keyForRoutine(rule))?.exists_shift)
      ?? group.find(rule => byOccurrence.has(keyForRoutine(rule))) ?? group[0];
    const occurrence = byOccurrence.get(keyForRoutine(routine));
    if (source === "routines" && occurrence) routineLinks.set(routine.id, occurrence);
    if (group.some(rule => rule.job !== routine.job || rule.breakMins !== routine.breakMins || rule.note !== routine.note)) conflicts.add(routine.id);
    return routine;
  });
  const routineById = new Map(routines.map(routine => [routine.id, routine]));
  const sourceShifts = snapshot?.shifts.every(s => s && isDay(s.day) && s.day >= publication!.week
    && s.day <= addDays(publication!.week, 6) && typeof s.site === "string" && isTime(s.start) && isTime(s.end)
    && s.start < s.end && Number.isInteger(s.breakMins) && (typeof s.userId === "string" || s.userId === null))
    ? snapshot.shifts : null;
  const templates = source === "routines"
    ? routines.map(routine => asShift(routine, dayForRoutine(routine, week)))
    : (sourceShifts ?? []).map((shift, index) => asShift(shift, addDays(week, dow(shift.day)), `publication-${index}`));
  const linked = source === "published" && sourceShifts
    ? publishedExceptions(templates, sourceShifts, overrides, occurrences) : routineLinks;
  const matches = matchesExisting(templates, existing, linked, reserved, conflicts);
  const bindings: Binding[] = [];
  const ready: Shift[] = [];
  const replaced = new Map<string, Shift>();
  const replacedIds = new Set<string>();
  const selectedRequests: ReqRow[] = [];
  const keyFor = (shift: Shift) => {
    const routine = routineById.get(shift.id);
    return routine ? keyForRoutine(routine) : `${shift.id}:${week}`;
  };
  const canAdd = (shift: Shift) => {
    if (published) return "This week is already published";
    if (shift.day <= today) return "Only dates after today can be prepared";
    const site = openState(ctx, shift.site, shift.day);
    return site.open ? null : site.reason ?? "The site is closed";
  };
  const samePlan = (a: Shift, b: Shift) => a.site === b.site && a.day === b.day && a.start === b.start && a.end === b.end
    && a.breakMins === b.breakMins && a.job === b.job && a.userId === b.userId && a.note === b.note;
  const canReplace = (old: Shift, draft: Shift) => !samePlan(old, draft) && !canAdd(draft) && !conflicts.has(draft.id)
    && old.day > today && ctx.days.includes(old.day) && !recorded.has(old.id)
    && !(source === "published" && linked.has(draft.id));
  for (const planned of templates) {
    if (!replacements.has(keyFor(planned))) continue;
    const old = matches.get(planned.id);
    if (old && !replacedIds.has(old.id) && canReplace(old, planned)) {
      replaced.set(planned.id, old);
      replacedIds.add(old.id);
      selectedRequests.push(...requests.filter(r => r.shift_id === old.id));
    }
  }
  const invalidReplacements = replaced.size !== replacements.size;
  const working = { ...ctx, shifts: ctx.shifts.filter(s => !replacedIds.has(s.id)) };
  const details = (shift: Shift): SlotShift => ({
    siteName: siteName(shift.site), day: shift.day, start: shift.start, end: shift.end, breakMins: shift.breakMins, job: shift.job,
    name: shift.userId ? ctx.people.get(shift.userId)?.name ?? "Someone" : null, note: shift.note,
  });
  const slots = templates.map((planned): Slot => {
    const routine = routineById.get(planned.id);
    const existingShift = matches.get(planned.id);
    const replacing = replaced.has(planned.id);
    const shift = !replacing && existingShift ? existingShift : planned;
    const described = details(shift);
    const slot: Slot = {
      key: keyFor(planned), routineId: routine?.id ?? null, site: shift.site, ...described, userId: shift.userId,
      name: shift.userId && shift.userId === routine?.userId ? ctx.people.get(shift.userId)?.name ?? routine.name : described.name,
      kind: "skipped", reason: null, candidates: [],
    };
    if (existingShift && canReplace(existingShift, planned)) slot.replacement = {
      before: details(existingShift), after: details(planned), selected: replacing,
      pendingRequests: requests.filter(r => r.shift_id === existingShift.id).length,
    };
    if (routine && existingShift && !linked.has(routine.id) && !replacing) {
      bindings.push({ routineId: routine.seriesId, shiftId: existingShift.id, week: occurrenceWeek(routine, week), override: "edited" });
    }
    if (matches.has(planned.id) && !replacing) {
      if (!existingShift) return { ...slot, kind: "kept", skippedOccurrence: true, reason: "This occurrence was skipped and will stay off the rota" };
      const reason = samePlan(existingShift, planned) ? "This shift is already on the rota"
        : linked.get(planned.id)?.override_kind === "edited" ? "This occurrence was edited and its saved details will be kept"
          : "The existing shift has different details and will be kept";
      return { ...slot, kind: "kept", reason };
    }
    if (conflicts.has(planned.id)) return {
      ...slot, job: null, breakMins: null, reason: "Routines disagree on the job or break. Review them in Routines.",
    };
    const unavailable = canAdd(planned);
    if (unavailable) return { ...slot, reason: unavailable };
    const person = planned.userId ? ctx.people.get(planned.userId) : null;
    const issue = person ? assignmentIssue(working, person, planned, now.getTime())
      : planned.userId ? "The usual person is no longer active" : routine ? "This routine is planned as an open shift" : "Open in the published rota";
    if (issue) return { ...slot, kind: "open", reason: issue, userId: null, name: null, note: "" };
    ready.push(planned);
    working.shifts.push(planned);
    return { ...slot, kind: "ready" };
  });

  const minutes = new Map<string, number>();
  for (const shift of working.shifts) {
    if (shift.userId && shift.day >= ctx.days[0] && shift.day <= ctx.days[6]) {
      minutes.set(shift.userId, (minutes.get(shift.userId) || 0) + workedMinutes(shift));
    }
  }
  for (const [i, slot] of slots.entries()) {
    if (slot.kind === "open") slot.candidates = candidatesFor(working, templates[i], minutes, now.getTime());
  }
  const gaps = computeProblems(working).filter(problem => problem.kind === "short_cover" && problem.day! > today);
  const coverage = gaps.slice(0, 28)
    .map(({ day, site, message }) => ({ day, site, siteName: siteName(site!), message }));
  const publishedSource = publication ? { week: publication.week, publishedAt: publication.published_at, available: sourceShifts !== null } : null;
  const preview = { week, source, publishedSource, published, existingCount: existing.length, slots, coverage, coverageCount: gaps.length };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([
    today, row?.draft_generation ?? 0, row?.changed_at ?? null, preview, existing, publication, selectedRequests,
  ])));
  const version = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
  return { revision, today, preview, version, ready, working, templates, bindings, replaced, routineById, invalidReplacements };
}

export async function prepareWeek(env: Env, user: string, week: string, choices: Choices) {
  const plan = await makePlan(env, week, choices);
  if (plan.invalidReplacements) throw previewChanged();
  return { ...plan.preview, token: await signToken(env, tokenPrefix, [user, plan.version]) };
}

function parseAssignments(input: unknown) {
  if (input === undefined) return new Map<string, string>();
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid("Send the chosen people by preview slot.");
  const entries = Object.entries(input);
  if (entries.length > 120 || entries.some(([key, id]) => !slotKey.test(key)
    || typeof id !== "string" || !id.length || id.length > 100)) {
    throw invalid("Choose a person from the preview for each open shift you want to fill.");
  }
  return new Map((entries as [string, string][]).sort(([a], [b]) => a.localeCompare(b)));
}

interface Receipt { week: string; user_id: string; assignments: string; added: number; open: number; published_at: number | null }

async function replay(env: Env, token: string, week: string, actor: string, assignments: string, replaced: number, write: StaffWritePermission) {
  const row = await env.DB.prepare(`SELECT r.*, w.published_at FROM rota_prepare_receipts r
    LEFT JOIN rota_weeks w ON w.week = r.week WHERE r.token = ?${write.sql}`).bind(token, ...write.args).first<Receipt>();
  if (!row) return null;
  if (row.week !== week || row.user_id !== actor || row.assignments !== assignments) throw previewChanged();
  if (row.published_at !== null) throw conflict("This week is already published.");
  return { week, added: row.added, open: row.open, ...(replaced ? { replaced } : {}) };
}

export async function applyPreparedWeek(env: Env, actor: string, week: string, token: unknown, input: unknown, choices: Choices, write: StaffWritePermission) {
  const approval = typeof token === "string" && token.length <= 250 ? await readToken(env, tokenPrefix, token) : null;
  if (typeof token !== "string" || !Array.isArray(approval) || approval[0] !== actor) throw previewChanged();
  const assignments = parseAssignments(input);
  const serialized = JSON.stringify([choices.source, [...choices.replacements], [...assignments]]);
  const previous = await replay(env, token, week, actor, serialized, choices.replacements.size, write);
  if (previous) return previous;

  for (let attempt = 0; attempt < 3; attempt++) {
    const plan = await makePlan(env, week, choices);
    if (plan.preview.published) {
      await write.check(env);
      throw conflict("This week is already published.");
    }
    if (!plan.invalidReplacements && plan.version === approval[1]) {
      const result = await commitPlan(env, actor, week, token, plan, assignments, serialized, write);
      if (result) return result;
    }
    const won = await replay(env, token, week, actor, serialized, choices.replacements.size, write);
    if (won) return won;
    await write.check(env);
    if (plan.invalidReplacements || plan.version !== approval[1]) break;
  }
  throw previewChanged();
}

async function commitPlan(env: Env, actor: string, week: string, token: string, plan: Awaited<ReturnType<typeof makePlan>>,
  assignments: Map<string, string>, serialized: string, write: StaffWritePermission) {
  const additions = [...plan.ready];
  let chosenCount = 0;
  for (const [i, slot] of plan.preview.slots.entries()) {
    const chosen = assignments.get(slot.key);
    if (chosen && (slot.kind !== "open" || !slot.candidates.some(candidate => candidate.userId === chosen))) {
      throw invalid("Choose an eligible person from the preview for each open shift.");
    }
    if (slot.kind !== "open") continue;
    if (chosen) {
      chosenCount++;
      const person = plan.working.people.get(chosen)!;
      const issue = assignmentIssue(plan.working, person, plan.templates[i], Date.now());
      if (issue) throw invalid(`${issue}. Review your choices before adding these shifts.`);
    }
    const shift = { ...plan.templates[i], userId: chosen ?? null, note: chosen ? "" : slot.note };
    additions.push(shift);
    plan.working.shifts.push(shift);
  }
  if (assignments.size !== chosenCount) throw invalid("Only slots in this preview can be assigned.");
  const bindings = [...plan.bindings];
  const incoming: Shift[] = [], replacements: Shift[] = [];
  for (const shift of additions) {
    const old = plan.replaced.get(shift.id);
    const id = old?.id ?? newId(10);
    const routine = plan.routineById.get(shift.id);
    if (routine) bindings.push({ routineId: routine.seriesId, shiftId: id, week: occurrenceWeek(routine, week),
      override: shift.userId && shift.userId !== routine.userId ? "edited" : null });
    (old ? replacements : incoming).push({ ...shift, id });
  }
  const added = incoming.length;
  const replaced = replacements.length;
  const open = additions.filter(shift => !shift.userId).length;
  const result = { week, added, open, ...(replaced ? { replaced } : {}) };
  if (!bindings.length && !added && !replaced) {
    await write.check(env);
    return result;
  }
  const nonce = newId(), at = nowMs();
  const gate = "EXISTS (SELECT 1 FROM rota_prepare_receipts WHERE token = ? AND nonce = ?)";
  if (londonToday() !== plan.today) throw previewChanged();
  const replacementData = JSON.stringify(replacements);
  const [receipt] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO rota_prepare_receipts (token, nonce, week, user_id, assignments, added, open)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE (${revisionRead}) = ? AND ${SQL_NOW_MS} < ?
        AND NOT EXISTS (SELECT 1 FROM rota_weeks WHERE week = ? AND published_at IS NOT NULL)${write.sql}
      ON CONFLICT (token) DO NOTHING`).bind(token, nonce, week, actor, serialized, added, open, plan.revision, endOfLondonDay(plan.today), week, ...write.args),
    env.DB.prepare(`INSERT INTO rota_shifts (id, site, day, start, end, break_mins, job, user_id, note, updated_at, updated_by)
      SELECT value->>'id', value->>'site', value->>'day', value->>'start', value->>'end', value->>'breakMins', value->>'job', value->>'userId',
        value->>'note', ?, ? FROM json_each(?) WHERE ${gate}`).bind(at, actor, JSON.stringify(incoming), token, nonce),
    env.DB.prepare(`UPDATE rota_shifts AS s SET site = r.value->>'site', day = r.value->>'day', start = r.value->>'start',
        end = r.value->>'end', break_mins = r.value->>'breakMins', job = r.value->>'job', user_id = r.value->>'userId',
        note = r.value->>'note', updated_at = MAX(?, s.updated_at + 1), updated_by = ?
      FROM json_each(?) r WHERE s.id = r.value->>'id' AND ${gate}`).bind(at, actor, replacementData, token, nonce),
    env.DB.prepare(`UPDATE rota_requests SET status = 'cancelled', decided_by = ?, decided_at = ?
      WHERE shift_id IN (SELECT value->>'id' FROM json_each(?)) AND status IN ('open', 'accepted') AND ${gate}`)
      .bind(actor, at, replacementData, token, nonce),
    env.DB.prepare(`INSERT INTO rota_routine_occurrences (week, routine_id, shift_id, override_kind)
      SELECT value->>'week', value->>'routineId', value->>'shiftId', value->>'override' FROM json_each(?) WHERE ${gate}
      ON CONFLICT (week, routine_id) DO UPDATE SET override_kind = excluded.override_kind
      WHERE rota_routine_occurrences.shift_id = excluded.shift_id`)
      .bind(JSON.stringify(bindings), token, nonce),
    env.DB.prepare(`INSERT INTO rota_weeks (week, changed_at, changes) SELECT ?, ?, 0 WHERE ? > 0 AND ${gate}
      ON CONFLICT (week) DO UPDATE SET changed_at = excluded.changed_at`).bind(week, at, added + replaced, token, nonce),
  ]);
  return receipt.meta.changes ? result : null;
}
