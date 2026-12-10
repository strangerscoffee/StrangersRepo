import type { StaffWritePermission } from "../access";
import { newId } from "../auth";
import { Env, invalid } from "../http";
import { dailyRest, REST_MINS } from "../../public/rota/staffing.js";
import { loadCtx, weekRow } from "./load";
import { availabilityIssue, computeProblems, onTimeOff, openState, overlaps, siteIssue } from "./problems";
import { planningRevision, revisionRead } from "./routineSchema";
import { dayForRoutine, Routine, routineGroupsForWeek } from "./routines";
import { effEnd, effStart, paidHours, toShift } from "./shift";
import { Ctx, Person, Shift, ShiftRow } from "./types";
import { addDays, conflict, londonToday, nowMs, round2, siteName } from "./util";

interface Candidate {
  userId: string; name: string; hoursBefore: number; hoursIfGiven: number; contractMax: number | null;
  overtimeIfGiven: number; primarySite: boolean;
}
interface Slot {
  key: string; routineId: string; site: string; siteName: string; day: string; start: string; end: string;
  breakMins: number | null; job: string | null; userId: string | null; name: string | null; kind: "ready" | "open" | "kept" | "skipped";
  reason: string | null; candidates: Candidate[];
}
interface OccurrenceRow extends ShiftRow { routine_id: string; exists_shift: string | null }
interface Binding { routineId: string; shiftId: string }

const previewChanged = () => conflict("The rota changed while you were preparing this week. Review a fresh preview and try again.");

function asShift(routine: Routine, day: string): Shift {
  const hours = paidHours(routine);
  return {
    id: routine.id, site: routine.site, day, start: routine.start, end: routine.end, breakMins: routine.breakMins, job: routine.job,
    userId: routine.userId, note: "", hours, plannedHours: hours, adjusted: false, actualStart: null, actualEnd: null,
    actualBreakMins: null, adjustedBy: null, adjustedAt: null, adjustNote: "",
  };
}

function assignmentIssue(ctx: Ctx, person: Person, shift: Shift): string | null {
  const regular = availabilityIssue(person, shift) || siteIssue(person, shift);
  if (regular) return `${person.name} ${regular}`;
  if (onTimeOff(ctx.timeOff, person.id, shift.day, shift.start, shift.end)) return `${person.name} has approved time off`;
  const previous = addDays(shift.day, -1), next = addDays(shift.day, 1);
  const mine = ctx.shifts.filter(s => s.userId === person.id);
  if (mine.some(s => overlaps(s, shift))) return `${person.name} has another shift at that time`;
  if (mine.some(s => (s.day === previous && dailyRest(effEnd(s), shift.day, shift.start) < REST_MINS) ||
    (s.day === next && dailyRest(shift.end, next, effStart(s)) < REST_MINS))) {
    return `${person.name} would have less than 11 hours between shifts`;
  }
  return null;
}

function candidatesFor(ctx: Ctx, shift: Shift, hours: Map<string, number>): Candidate[] {
  return [...ctx.people.values()].flatMap(person => {
    if (assignmentIssue(ctx, person, shift)) return [];
    const hoursBefore = round2(hours.get(person.id) || 0);
    const hoursIfGiven = round2(hoursBefore + shift.hours);
    const overtimeIfGiven = person.contractMax === null ? 0 : round2(Math.max(0, hoursIfGiven - person.contractMax));
    const primarySite = person.primarySite === shift.site;
    const ratio = hoursIfGiven / (person.contractMin || person.contractMax || 40);
    return [{ userId: person.id, name: person.name, hoursBefore, hoursIfGiven, contractMax: person.contractMax, overtimeIfGiven, primarySite, ratio }];
  }).sort((a, b) => Number(b.primarySite) - Number(a.primarySite) || a.ratio - b.ratio || a.name.localeCompare(b.name))
    .slice(0, 12).map(({ ratio, ...candidate }) => candidate);
}

function matchesExisting(templates: Shift[], existing: Shift[], dueOccurrences: OccurrenceRow[], conflicts: Set<string>) {
  const matches = new Map(dueOccurrences.map(row => [row.routine_id, row.exists_shift ? toShift(row) : null]));
  const bound = new Set(dueOccurrences.map(row => row.exists_shift));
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
  // Without a saved occurrence, keep a manually moved shift when the match is one-to-one.
  const unmatched = templates.filter(s => !matches.has(s.id) && !conflicts.has(s.id));
  const similar = (a: Shift, b: Shift) => sameDayAndSite(a, b) && a.job === b.job && overlaps(a, b);
  for (const template of unmatched) {
    const nearby = pairs.filter(s => !bound.has(s.id) && similar(template, s));
    if (nearby.length !== 1 || unmatched.filter(s => similar(s, nearby[0])).length !== 1) continue;
    matches.set(template.id, nearby[0]);
    bound.add(nearby[0].id);
  }
  return matches;
}

async function readWeek(env: Env, week: string) {
  // D1 serves each read separately. Check the revision again before planning from the reads.
  for (let attempt = 0; attempt < 3; attempt++) {
    const revision = await planningRevision(env);
    const [ctx, row, routineGroups, occurrences] = await Promise.all([
      loadCtx(env, week), weekRow(env, week), routineGroupsForWeek(env, week),
      env.DB.prepare(`SELECT o.routine_id, s.id AS exists_shift, s.* FROM rota_routine_occurrences o
        LEFT JOIN rota_shifts s ON s.id = o.shift_id WHERE o.week = ?`).bind(week).all<OccurrenceRow>(),
    ]);
    if (revision === await planningRevision(env)) return { revision, ctx, row, routineGroups, occurrences: occurrences.results };
  }
  throw previewChanged();
}

async function makePlan(env: Env, week: string) {
  const { revision, ctx, row, routineGroups, occurrences } = await readWeek(env, week);
  const today = londonToday();
  const published = row?.published_at != null;
  const existing = ctx.shifts.filter(s => s.day >= ctx.days[0] && s.day <= ctx.days[6])
    .sort((a, b) => a.id.localeCompare(b.id));
  const due = new Set(routineGroups.flatMap(group => group.map(routine => routine.id)));
  // Preserve earlier occurrence records, but let a due routine match a shift from a retired routine.
  const dueOccurrences = occurrences.filter(row => due.has(row.routine_id));
  const linked = new Set(dueOccurrences.map(row => row.routine_id));
  const linkedShifts = new Set(dueOccurrences.filter(row => row.exists_shift).map(row => row.routine_id));
  const conflicts = new Set<string>();
  const routines = routineGroups.map(group => {
    const routine = group.find(rule => linkedShifts.has(rule.id)) ?? group.find(rule => linked.has(rule.id)) ?? group[0];
    if (group.some(rule => rule.job !== routine.job || rule.breakMins !== routine.breakMins)) conflicts.add(routine.id);
    return routine;
  });
  const templates = routines.map(routine => asShift(routine, dayForRoutine(routine, week)));
  const matches = matchesExisting(templates, existing, dueOccurrences, conflicts);
  const bindings: Binding[] = [];
  const ready: Shift[] = [];
  const working = { ...ctx, shifts: [...ctx.shifts] };
  const slots = routines.map((routine, i): Slot => {
    const planned = templates[i];
    const existingShift = matches.get(routine.id);
    const shift = existingShift ?? planned;
    const slot: Slot = {
      key: `${routine.id}:${week}`, routineId: routine.id, site: shift.site, siteName: siteName(shift.site), day: shift.day,
      start: shift.start, end: shift.end, breakMins: shift.breakMins, job: shift.job, userId: shift.userId,
      name: shift.userId ? ctx.people.get(shift.userId)?.name ?? (shift.userId === routine.userId ? routine.name : null) : null,
      kind: "skipped", reason: null, candidates: [],
    };
    if (matches.has(routine.id)) {
      if (existingShift && !linked.has(routine.id)) bindings.push({ routineId: routine.id, shiftId: existingShift.id });
      const same = existingShift?.site === planned.site && existingShift.day === planned.day && existingShift.start === planned.start
        && existingShift.end === planned.end && existingShift.breakMins === planned.breakMins && existingShift.job === planned.job
        && existingShift.userId === planned.userId;
      return { ...slot, kind: "kept", reason: !existingShift ? "A shift was already made for this routine and was removed"
        : same ? "This shift is already on the rota" : "The existing shift has different details and will be kept" };
    }
    if (conflicts.has(routine.id)) return {
      ...slot, job: null, breakMins: null, reason: "Routines disagree on the job or break. Review them in Routines.",
    };
    if (published) return { ...slot, reason: "This week is already published" };
    if (planned.day <= today) return { ...slot, reason: "Only dates after today can be prepared" };
    const site = openState(ctx, planned.site, planned.day);
    if (!site.open) return { ...slot, reason: site.reason ?? "The site is closed" };
    const person = ctx.people.get(routine.userId);
    const issue = person ? assignmentIssue(working, person, planned) : "The usual person is no longer active";
    if (issue) return { ...slot, kind: "open", reason: issue };
    ready.push(planned);
    working.shifts.push(planned);
    return { ...slot, kind: "ready" };
  });

  const hours = new Map<string, number>();
  for (const shift of working.shifts) {
    if (shift.userId && shift.day >= ctx.days[0] && shift.day <= ctx.days[6]) {
      hours.set(shift.userId, (hours.get(shift.userId) || 0) + shift.hours);
    }
  }
  for (const [i, slot] of slots.entries()) {
    if (slot.kind === "open") slot.candidates = candidatesFor(working, templates[i], hours);
  }
  const gaps = computeProblems(working).filter(problem => problem.kind === "short_cover" && problem.day! > today);
  const coverage = gaps.slice(0, 28)
    .map(({ day, site, message }) => ({ day, site, siteName: siteName(site!), message }));
  const preview = { week, published, existingCount: existing.length, slots, coverage, coverageCount: gaps.length };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([today, preview])));
  const token = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
  return { revision, today, preview: { ...preview, token }, ready, working, templates, bindings };
}

export async function prepareWeek(env: Env, week: string) {
  return (await makePlan(env, week)).preview;
}

function parseAssignments(input: unknown) {
  if (input === undefined) return new Map<string, string>();
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid("Send the chosen people by preview slot.");
  const entries = Object.entries(input);
  if (entries.length > 120 || entries.some(([key, id]) => !/^[a-f0-9]{20}:\d{4}-\d{2}-\d{2}$/.test(key)
    || typeof id !== "string" || !id.length || id.length > 100)) {
    throw invalid("Choose a person from the preview for each open shift you want to fill.");
  }
  return new Map((entries as [string, string][]).sort(([a], [b]) => a.localeCompare(b)));
}

interface Receipt { week: string; user_id: string; assignments: string; added: number; open: number; published_at: number | null }

async function replay(env: Env, token: string, week: string, actor: string, assignments: string, write: StaffWritePermission) {
  const row = await env.DB.prepare(`SELECT r.*, w.published_at FROM rota_prepare_receipts r
    LEFT JOIN rota_weeks w ON w.week = r.week WHERE r.token = ?${write.sql}`).bind(token, ...write.args).first<Receipt>();
  if (!row) return null;
  if (row.week !== week || row.user_id !== actor || row.assignments !== assignments) throw previewChanged();
  if (row.published_at !== null) throw conflict("This week is already published.");
  return { week, added: row.added, open: row.open };
}

export async function applyPreparedWeek(env: Env, actor: string, week: string, token: unknown, input: unknown, write: StaffWritePermission) {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) throw invalid("Open a preview before preparing this week.");
  const assignments = parseAssignments(input);
  const serialized = JSON.stringify([...assignments]);
  const previous = await replay(env, token, week, actor, serialized, write);
  if (previous) return previous;

  for (let attempt = 0; attempt < 3; attempt++) {
    const plan = await makePlan(env, week);
    if (plan.preview.published) {
      await write.check(env);
      throw conflict("This week is already published.");
    }
    if (plan.preview.token === token) {
      const result = await commitPlan(env, actor, week, token, plan, assignments, serialized, write);
      if (result) return result;
    }
    const won = await replay(env, token, week, actor, serialized, write);
    if (won) return won;
    await write.check(env);
    if (plan.preview.token !== token) break;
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
      const issue = assignmentIssue(plan.working, person, plan.templates[i]);
      if (issue) throw invalid(`${issue}. Review your choices before adding these shifts.`);
    }
    const shift = { ...plan.templates[i], userId: chosen ?? null };
    additions.push(shift);
    plan.working.shifts.push(shift);
  }
  if (assignments.size !== chosenCount) throw invalid("Only slots in this preview can be assigned.");
  const incoming = additions.map(shift => ({ ...shift, routineId: shift.id, id: newId(10) }));
  const bindings = [...plan.bindings, ...incoming.map(shift => ({ routineId: shift.routineId, shiftId: shift.id }))];
  const added = incoming.length;
  const open = incoming.filter(shift => !shift.userId).length;
  if (!bindings.length) {
    await write.check(env);
    return { week, added, open };
  }
  const nonce = newId(), at = nowMs();
  const gate = "EXISTS (SELECT 1 FROM rota_prepare_receipts WHERE token = ? AND nonce = ?)";
  if (londonToday() !== plan.today) throw previewChanged();
  const [receipt] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO rota_prepare_receipts (token, nonce, week, user_id, assignments, added, open)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE (${revisionRead}) = ?
        AND NOT EXISTS (SELECT 1 FROM rota_weeks WHERE week = ? AND published_at IS NOT NULL)${write.sql}
      ON CONFLICT (token) DO NOTHING`).bind(token, nonce, week, actor, serialized, added, open, plan.revision, week, ...write.args),
    env.DB.prepare(`INSERT INTO rota_shifts (id, site, day, start, end, break_mins, job, user_id, updated_at, updated_by)
      SELECT value->>'id', value->>'site', value->>'day', value->>'start', value->>'end', value->>'breakMins', value->>'job', value->>'userId', ?, ?
      FROM json_each(?) WHERE ${gate}`).bind(at, actor, JSON.stringify(incoming), token, nonce),
    env.DB.prepare(`INSERT INTO rota_routine_occurrences (week, routine_id, shift_id)
      SELECT ?, value->>'routineId', value->>'shiftId' FROM json_each(?) WHERE ${gate}`)
      .bind(week, JSON.stringify(bindings), token, nonce),
    env.DB.prepare(`INSERT INTO rota_weeks (week, changed_at, changes) SELECT ?, ?, 0 WHERE ? > 0 AND ${gate}
      ON CONFLICT (week) DO UPDATE SET changed_at = excluded.changed_at`).bind(week, at, added, token, nonce),
  ]);
  return receipt.meta.changes ? { week, added, open } : null;
}
