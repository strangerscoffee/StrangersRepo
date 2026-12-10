// Shift requests (pickups and covers): names and details for the lists.
import { Env } from "../http";
import { User } from "../auth";
import { shiftEndTimestamp } from "../../public/rota/staffing.js";
import { loadClosures, loadCtx, loadPeople, loadShifts, loadSites, loadTimeOff, publishedWeeks } from "./load";
import { assignmentIssue, blocking, effectsFor } from "./problems";
import { planningRevision, revisionRead } from "./routineSchema";
import { visibleShift } from "./privacy";
import { toShift } from "./shift";
import { ReqRow, Shift, ShiftRow } from "./types";
import { addDays, conflict, mondayOf, siteName } from "./util";

export const publishedShifts = `FROM rota_shifts s JOIN rota_weeks w
  ON w.week = date(s.day, '-6 days', 'weekday 1') AND w.published_at IS NOT NULL`;
export const changedRequest = () => conflict("The shift or request changed. Refresh the rota before trying again.");

export async function pickupContext(env: Env, userId: string, from: string, to: string) {
  const [sites, closures, people, shifts, timeOff] = await Promise.all([
    loadSites(env), loadClosures(env, from, to), loadPeople(env, userId),
    loadShifts(env, addDays(from, -1), addDays(to, 1), userId), loadTimeOff(env, from, to, "approved", userId),
  ]);
  return { sites, closures, person: people.get(userId), shifts, timeOff };
}

// The same database revision that protects Prepare covers the pickup inputs. The SQL
// guard checks the revision and the London finish time inside the write transaction.
export const requestEligibilityGuard = (revision: string, deadline: string) =>
  `(${revisionRead}) = ${revision} AND unixepoch('now') < ${deadline}`;

export async function writeEligibleRequest(env: Env, shift: Shift, userId: string, kind: string,
  write: (revision: number, deadline: number) => Promise<D1Result>) {
  const deadline = shiftEndTimestamp(shift);
  for (let attempt = 0; attempt < 3; attempt++) {
    const revision = await planningRevision(env);
    let issue: string | null;
    if (kind === "claim") {
      const ctx = await pickupContext(env, userId, shift.day, shift.day);
      issue = ctx.person ? assignmentIssue(ctx, ctx.person, shift, Date.now()) : "That person's account is switched off.";
    } else {
      // An admin can still settle existing cover requests using the legacy rules.
      const ctx = await loadCtx(env, mondayOf(shift.day));
      issue = !ctx.people.has(userId) ? "That person's account is switched off."
        : blocking(effectsFor(ctx, { ...shift, adjusted: false, actualStart: null, actualEnd: null }, userId).problems)?.message ?? null;
    }
    if (revision !== await planningRevision(env)) continue;
    if (issue) throw conflict(issue);
    if (deadline * 1000 <= Date.now()) throw conflict("That shift has already happened.");
    if ((await write(revision, deadline)).meta.changes) return;
    if (revision === await planningRevision(env)) break;
  }
  throw changedRequest();
}

/* ---------- requests: names and details for the lists ---------- */

/** An employee can follow their own request without receiving somebody else's shift or identity. */
export async function visibleRequests(env: Env, rows: ReqRow[], viewer: User) {
  return describeRequests(env, rows, viewer);
}
export async function describeRequests(env: Env, rows: ReqRow[], viewer: User) {
  const admin = viewer.role === "admin";
  rows = rows.filter((r) => admin || r.from_user === viewer.id || r.to_user === viewer.id || r.taker === viewer.id);
  if (!rows.length) return [];
  const ids = [...new Set(rows.map((r) => r.shift_id))];
  // D1 allows at most 100 bound values a query.
  const shifts = { results: [] as ShiftRow[] };
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    shifts.results.push(...(await env.DB.prepare(`SELECT * FROM rota_shifts WHERE id IN (${part.map(() => "?").join(",")})`).bind(...part).all<ShiftRow>()).results);
  }
  const names = await (admin
    ? env.DB.prepare("SELECT id, name FROM users")
    : env.DB.prepare("SELECT id, name FROM users WHERE id = ?").bind(viewer.id))
    .all<{ id: string; name: string }>();
  const visibleId = (id: string | null) => admin || id === viewer.id ? id : null;
  const nameOf = (id: string | null) => (id ? names.results.find((n) => n.id === id)?.name || "Someone" : null);
  const days = shifts.results.map((s) => s.day).sort();
  const published = !admin && days.length ? await publishedWeeks(env, days[0], days[days.length - 1]) : null;
  return rows.map((r) => {
    const s = shifts.results.find((x) => x.id === r.shift_id);
    // Request state remains the employee's own information after reassignment, deletion or unpublishing;
    // its current shift snapshot is separate and may no longer be visible to them.
    const shift = s && (admin || published?.has(mondayOf(s.day))) ? visibleShift(toShift(s), viewer) : null;
    return {
      id: r.id, kind: r.kind, status: r.status, message: admin || r.from_user === viewer.id ? r.message : "", createdAt: r.created_at, decidedAt: r.decided_at,
      fromUser: visibleId(r.from_user), fromName: nameOf(visibleId(r.from_user)), toUser: visibleId(r.to_user), toName: nameOf(visibleId(r.to_user)),
      taker: visibleId(r.taker), takerName: nameOf(visibleId(r.taker)), decidedByName: nameOf(visibleId(r.decided_by)),
      shift: shift ? { ...shift, siteName: siteName(shift.site) } : null,
    };
  });
}
