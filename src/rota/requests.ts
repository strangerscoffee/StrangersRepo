// Shift requests (pickups and covers): names and details for the lists.
import { Env } from "../http";
import { User } from "../auth";
import { shiftEndTimestamp } from "../../public/rota/staffing.js";
import { loadClosures, loadCtx, loadPeople, loadShifts, loadSites, loadTimeOff } from "./load";
import { assignmentIssue, blocking, effectsFor } from "./problems";
import { planningRevision, revisionRead } from "./routineSchema";
import { visibleShift } from "./privacy";
import { toShift } from "./shift";
import { Shift, ShiftRow } from "./types";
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

type RequestSelection = { since: number } | { pendingFrom: string } | { id: string };

/** Keep the request after reassignment, deletion or unpublishing. Join the
 * current shift only if the viewer can see it, in the same D1 snapshot.
 * No colleague's note, hours, identity or message enters a staff inbox. */
export function requestsRead(env: Env, viewer: User, selection: RequestSelection) {
  const admin = viewer.role === "admin";
  const mine = "(r.from_user=?1 OR r.to_user=?1 OR r.taker=?1)";
  const involved = admin ? "1" : mine;
  const [where, value] = "since" in selection
    ? [`${mine} AND r.created_at>?3 ORDER BY r.created_at DESC LIMIT 100`, selection.since]
    : "pendingFrom" in selection
      ? [`${involved} AND r.status IN ('open','accepted')
          AND EXISTS(SELECT 1 FROM rota_shifts current WHERE current.id=r.shift_id AND current.day>=?3)
          ORDER BY r.created_at LIMIT 300`, selection.pendingFrom]
      : [`${involved} AND r.id=?3`, selection.id];
  const identity = (column: string) => admin ? `r.${column}` : `CASE WHEN r.${column}=?1 THEN ?1 END`;
  const name = (column: string) => admin
    ? `(SELECT name FROM users WHERE id=r.${column})`
    : `CASE WHEN r.${column}=?1 THEN me.name END`;
  const personal = (column: string) => admin ? `s.${column}` : `CASE WHEN s.user_id=?1 THEN s.${column} END`;
  return env.DB.prepare(`SELECT r.id AS request_id, r.kind, r.status, r.created_at, r.decided_at,
      ${admin ? "r.message" : "CASE WHEN r.from_user=?1 THEN r.message ELSE '' END"} AS message,
      ${identity("from_user")} AS from_user, ${name("from_user")} AS from_name,
      ${identity("to_user")} AS to_user, ${name("to_user")} AS to_name,
      ${identity("taker")} AS taker, ${name("taker")} AS taker_name,
      ${identity("decided_by")} AS decided_by, ${name("decided_by")} AS decided_name,
      s.id, s.site, s.day, s.start, s.end, s.break_mins, s.job, s.user_id, s.updated_at,
      coalesce(${personal("note")},'') AS note,
      ${personal("actual_start")} AS actual_start, ${personal("actual_end")} AS actual_end,
      ${personal("actual_break")} AS actual_break, ${personal("adjust_note")} AS adjust_note,
      ${personal("adjusted_by")} AS adjusted_by, ${personal("adjusted_at")} AS adjusted_at
    FROM rota_requests r JOIN users me ON me.id=?1 AND me.active=1 AND me.role=?2
    LEFT JOIN rota_shifts s ON s.id=r.shift_id ${admin ? "" : `
      AND (s.user_id IS NULL OR s.user_id='' OR s.user_id=?1)
      AND EXISTS(SELECT 1 FROM rota_weeks w WHERE w.week=date(s.day,'-6 days','weekday 1') AND w.published_at IS NOT NULL)`}
    WHERE ${where}`).bind(viewer.id, viewer.role, value);
}

type RequestEntry = {
  request_id: string; kind: string; status: string; created_at: number; decided_at: number | null; message: string;
  from_user: string | null; from_name: string | null; to_user: string | null; to_name: string | null;
  taker: string | null; taker_name: string | null; decided_by: string | null; decided_name: string | null;
} & (Omit<ShiftRow, "updated_by"> | { id: null });

export function requestsOf(rows: unknown[], viewer: User) {
  const nameOf = (id: string | null, name: string | null) => id ? name || "Someone" : null;
  return (rows as RequestEntry[]).map(r => {
    const shift = r.id === null ? null : visibleShift(toShift(r), viewer);
    return {
      id: r.request_id, kind: r.kind, status: r.status, message: r.message, createdAt: r.created_at, decidedAt: r.decided_at,
      fromUser: r.from_user, fromName: nameOf(r.from_user, r.from_name), toUser: r.to_user, toName: nameOf(r.to_user, r.to_name),
      taker: r.taker, takerName: nameOf(r.taker, r.taker_name), decidedByName: nameOf(r.decided_by, r.decided_name),
      shift: shift ? { ...shift, siteName: siteName(shift.site) } : null,
    };
  });
}
