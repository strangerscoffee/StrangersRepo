// Reviews bind an admin's approval to the plan on screen. The planning revision guards the write itself.
import type { StaffWritePermission } from "../access";
import { newId, readToken, signToken, type User } from "../auth";
import { actor, planWeek, sendWeek } from "../email/rota";
import { emailReady } from "../email/send";
import { ApiError, Env, invalid, SQL_NOW_MS } from "../http";
import { snapshotOf } from "./changes";
import { loadClosures, loadCtx, loadPeople, loadShifts, loadSites, weekRow } from "./load";
import { openState } from "./problems";
import { planningRevision, revisionRead } from "./routineSchema";
import { toShift } from "./shift";
import type { ReqRow, ShiftInput, ShiftRow } from "./types";
import { addDays, conflict, dateOf, dow, londonToday, nowMs, siteName } from "./util";
import { weekView, weekViewOf } from "./views";

const prefix = "rota.week-review.";
const reviewRequired = () => new ApiError(409, "review_required", "Open a fresh review before confirming. If you have an older rota page open, reload it.");
const reviewChanged = () => new ApiError(409, "review_changed", "The rota changed after you opened this review. Review the latest shifts before confirming.");
const draftOnly = () => invalid("Only an unpublished rota can be cleared.");
const nothingToClear = () => invalid("There are no future draft shifts to clear.");
const londonOffset = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", timeZoneName: "longOffset" });

export function endOfLondonDay(today: string) {
  const tomorrow = addDays(today, 1);
  const offset = londonOffset.formatToParts(dateOf(tomorrow)).find(part => part.type === "timeZoneName")!.value.slice(3);
  return Date.parse(tomorrow + "T00:00:00" + (offset || "Z"));
}

async function fingerprint(parts: readonly unknown[]) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts)));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

async function readPlan<T extends object>(env: Env, read: (today: string) => Promise<T>) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const revision = await planningRevision(env);
    const today = londonToday();
    const plan = await read(today);
    if (revision === await planningRevision(env) && today === londonToday()) return { ...plan, revision, today };
  }
  throw reviewChanged();
}

async function approval<T>(env: Env, user: User, plan: { digest: string; review: T }) {
  return { ...plan.review, token: await signToken(env, prefix, [user.id, plan.digest]) };
}

async function applyReviewed<T extends { digest: string; today: string }, R>(
  env: Env, user: User, token: unknown, write: StaffWritePermission,
  read: () => Promise<T>, commit: (plan: T) => Promise<R | null>,
) {
  const reviewed = typeof token === "string" && token.length <= 250 ? await readToken(env, prefix, token) : null;
  if (!Array.isArray(reviewed) || reviewed[0] !== user.id) throw reviewRequired();
  for (let attempt = 0; attempt < 3; attempt++) {
    const plan = await read();
    if (reviewed[1] !== plan.digest) break;
    if (londonToday() !== plan.today) break;
    const saved = await commit(plan);
    if (saved !== null) return saved;
    await write.check(env);
  }
  await write.check(env);
  throw reviewChanged();
}

function uniqueShiftsByPlan(shifts: (ShiftInput & { id: string })[]) {
  const byPlan = new Map<string, string | null>();
  for (const { id, site, day, start, end, breakMins, job, userId, note } of shifts) {
    const plan = JSON.stringify([site, day, start, end, breakMins, job, userId, note]);
    byPlan.set(plan, byPlan.has(plan) ? null : id);
  }
  return byPlan;
}

async function copyOrClearPlan(env: Env, week: string, from: string | null) {
  return readPlan(env, async today => {
    const last = addDays(week, 6);
    const eligible = "day BETWEEN ? AND ? AND day > ? AND adjusted_at IS NULL AND actual_start IS NULL AND actual_end IS NULL AND actual_break IS NULL";
    const sources = from ? Promise.all([
      loadShifts(env, from, addDays(from, 6)), loadSites(env), loadClosures(env, week, last),
    ]) : null;
    const [row, targets, requests, people, source, occurrences] = await Promise.all([
      weekRow(env, week),
      env.DB.prepare(`SELECT * FROM rota_shifts WHERE ${eligible} ORDER BY day, start, site, id`).bind(week, last, today).all<ShiftRow>(),
      env.DB.prepare(`SELECT r.* FROM rota_requests r WHERE r.status IN ('open', 'accepted')
        AND r.shift_id IN (SELECT id FROM rota_shifts WHERE ${eligible}) ORDER BY r.id`).bind(week, last, today).all<ReqRow>(),
      loadPeople(env), sources,
      env.DB.prepare(`SELECT week, routine_id, shift_id, override_kind FROM rota_routine_occurrences
        WHERE shift_id IN (SELECT id FROM rota_shifts WHERE ${eligible}) ORDER BY week, routine_id`)
        .bind(week, last, today).all<{ shift_id: string }>(),
    ]);
    const existing = targets.results.map(toShift);
    const reviewedShift = <T extends ShiftInput>(s: T) => ({
      ...s, siteName: siteName(s.site), name: s.userId ? people.get(s.userId)?.name ?? "Someone" : null,
    });
    const skipped: { site: string; day: string; start: string; end: string; reason: string }[] = [];
    const incoming: ReturnType<typeof reviewedShift>[] = [];
    const sourceInputs: unknown[] = [];
    if (source) {
      const [shifts, sites, closures] = source;
      for (const s of shifts) {
        const day = addDays(week, dow(s.day));
        if (day <= today) continue;
        sourceInputs.push(s);
        const st = openState({ sites, closures }, s.site, day);
        if (!st.open) {
          skipped.push({ site: s.site, day, start: s.start, end: s.end, reason: st.reason! });
          continue;
        }
        incoming.push(reviewedShift({ day, site: s.site, start: s.start, end: s.end, breakMins: s.breakMins, job: s.job,
          userId: s.userId && people.has(s.userId) ? s.userId : null, note: s.note }));
      }
    }
    const published = row?.published_at != null;
    const review = {
      week, from, published, removing: existing.map(reviewedShift), incoming, skipped,
      pendingRequests: requests.results.length,
    };
    const digest = await fingerprint([from ? "copy" : "clear", today, row?.published_at, row?.draft_generation, review, sourceInputs, requests.results, occurrences.results]);
    return { review, digest, ids: existing.map(s => s.id), linked: new Set(occurrences.results.map(o => o.shift_id)) };
  });
}

export async function reviewCopyOrClear(env: Env, user: User, week: string, from: string | null) {
  const plan = await copyOrClearPlan(env, week, from);
  if (!from && plan.review.published) throw draftOnly();
  if (!from && !plan.ids.length) throw nothingToClear();
  return approval(env, user, plan);
}

export async function applyCopyOrClear(env: Env, user: User, week: string, from: string | null, token: unknown,
  replace: boolean, write: StaffWritePermission) {
  return applyReviewed(env, user, token, write, () => copyOrClearPlan(env, week, from), async plan => {
    if (!from && plan.review.published) throw draftOnly();
    if (!from && !plan.ids.length) throw nothingToClear();
    if (from && plan.ids.length && !replace) throw conflict("Confirm the reviewed replacements before copying.");
    const key = `rotaWeekReview:${newId()}`, at = nowMs();
    const gate = "EXISTS (SELECT 1 FROM meta WHERE k = ?)";
    const ids = JSON.stringify(plan.ids);
    const incoming = plan.review.incoming.map(s => ({ ...s, id: newId(10) }));
    // D1 batches are atomic. The temporary row keeps the same gate active as changes advance the revision.
    const stmts = [
      env.DB.prepare(`INSERT INTO meta (k, v) SELECT ?, 1 WHERE (${revisionRead}) = ? AND ${SQL_NOW_MS} < ?${write.sql}`)
        .bind(key, plan.revision, endOfLondonDay(plan.today), ...write.args),
    ];
    if (plan.ids.length) {
      stmts.push(env.DB.prepare(`UPDATE rota_requests SET status = 'cancelled', decided_by = ?, decided_at = ?
        WHERE status IN ('open', 'accepted') AND shift_id IN (SELECT value FROM json_each(?)) AND ${gate}`).bind(user.id, at, ids, key));
      if (!from) stmts.push(
        // Ordinary shifts can be prepared again. Deleting an edited shift leaves its original occurrence skipped.
        env.DB.prepare(`DELETE FROM rota_routine_occurrences
          WHERE override_kind IS NULL AND shift_id IN (SELECT value FROM json_each(?)) AND ${gate}`).bind(ids, key),
        env.DB.prepare(`DELETE FROM rota_prepare_receipts WHERE week = ? AND ${gate}`).bind(week, key),
      );
      if (incoming.length && plan.linked.size) {
        const oldByPlan = uniqueShiftsByPlan(plan.review.removing);
        const newByPlan = uniqueShiftsByPlan(incoming);
        const continued = [...oldByPlan].flatMap(([details, oldId]) => {
          const copyId = newByPlan.get(details);
          return oldId && copyId && plan.linked.has(oldId) ? [{ oldId, copyId }] : [];
        });
        // Move unambiguous identical links before the delete trigger records removed occurrences as skips.
        if (continued.length) stmts.push(env.DB.prepare(`UPDATE rota_routine_occurrences AS o SET shift_id = copy.value->>'copyId'
          FROM json_each(?) copy WHERE o.shift_id = copy.value->>'oldId' AND ${gate}`).bind(JSON.stringify(continued), key));
      }
      stmts.push(env.DB.prepare(`DELETE FROM rota_shifts WHERE id IN (SELECT value FROM json_each(?)) AND ${gate}`).bind(ids, key));
    }
    if (incoming.length) {
      stmts.push(env.DB.prepare(`INSERT INTO rota_shifts (id, site, day, start, end, break_mins, job, user_id, note, updated_at, updated_by)
        SELECT value->>'id', value->>'site', value->>'day', value->>'start', value->>'end', value->>'breakMins', value->>'job', value->>'userId', value->>'note', ?, ?
        FROM json_each(?) WHERE ${gate}`).bind(at, user.id, JSON.stringify(incoming), key));
    }
    const generation = from ? 0 : 1;
    stmts.push(env.DB.prepare(`INSERT INTO rota_weeks (week, changed_at, changes, draft_generation) SELECT ?, ?, 0, ? WHERE ${gate}
      ON CONFLICT (week) DO UPDATE SET changed_at = excluded.changed_at,
        changes = rota_weeks.changes + CASE WHEN rota_weeks.published_at IS NULL THEN 0 ELSE 1 END,
        draft_generation = rota_weeks.draft_generation + excluded.draft_generation`).bind(week, at, generation, key));
    stmts.push(env.DB.prepare("DELETE FROM meta WHERE k = ?").bind(key));
    const [accepted] = await env.DB.batch(stmts);
    if (!accepted.meta.changes) return null;
    const result = from ? { copied: plan.review.incoming.length, skipped: plan.review.skipped, replaced: plan.ids.length } : { cleared: plan.ids.length };
    return { ...result, ...(await weekView(env, week, user)) };
  });
}

async function publishPlan(env: Env, user: User, week: string) {
  return readPlan(env, async today => {
    const [ctx, row] = await Promise.all([loadCtx(env, week), weekRow(env, week)]);
    const data = weekViewOf(ctx, row, user);
    const mail = await planWeek(env, week, ctx);
    const email = { ready: emailReady(env), first: mail.first, people: mail.people.length, noAddress: mail.noAddress, open: mail.open.length };
    const review = { data, email };
    const snapshot = snapshotOf(data.shifts, ctx.timeOff, 0);
    const shownPeople = new Set([...data.shifts.map(s => s.userId), ...data.problems.map(p => p.userId), ...data.timeOff.map(t => t.userId)]);
    const people = data.people.filter(p => shownPeople.has(p.id)).map(p => [p.id, p.name, p.contractMin, p.contractMax]);
    const digest = await fingerprint(["publish", week, today, row?.published_at, row?.draft_generation, snapshot, data.shifts,
      data.changes, data.changesSincePublish, data.problems, people, email, mail.previous, mail.people, mail.open]);
    return { digest, review, snapshot, mail };
  });
}

export async function reviewPublish(env: Env, user: User, week: string) {
  return approval(env, user, await publishPlan(env, user, week));
}

export async function applyPublish(env: Env, exec: ExecutionContext, user: User, week: string, token: unknown, email: boolean,
  mailLinks: { rota: string; diary: string }, write: StaffWritePermission) {
  return applyReviewed(env, user, token, write, () => publishPlan(env, user, week), async plan => {
    const at = nowMs();
    const snapshot = JSON.stringify({ ...plan.snapshot, at });
    const saved = await env.DB.prepare(
      `INSERT INTO rota_weeks (week, published_at, published_by, changed_at, changes, published_shifts)
       SELECT ?, ?, ?, ?, 0, ? WHERE (${revisionRead}) = ? AND ${SQL_NOW_MS} < ?${write.sql}
       ON CONFLICT (week) DO UPDATE SET published_at = excluded.published_at, published_by = excluded.published_by,
         changes = 0, published_shifts = excluded.published_shifts`,
    ).bind(week, at, user.id, at, snapshot, plan.revision, endOfLondonDay(plan.today), ...write.args).run();
    if (!saved.meta.changes) return null;
    const emailed = email && plan.review.email.ready
      ? await sendWeek(env, exec, plan.mail, week, mailLinks, await actor(env, user), { at, snapshot })
      : 0;
    return { ...(await weekView(env, week, user)), emailed };
  });
}
