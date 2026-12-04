// Rota routes for shift requests (pickups of open shifts and covers) and the open shifts someone could take.
import { newId } from "../../auth";
import { invalid, json } from "../../http";
import { activeUser, getShift, loadCtx, weekRow } from "../load";
import { blocking, effectsFor } from "../problems";
import { visibleShift } from "../privacy";
import { describeRequests, visibleRequests } from "../requests";
import { toShift } from "../shift";
import { ReqRow, RotaRequest, Shift, ShiftRow } from "../types";
import { addDays, conflict, denied, londonToday, mondayOf, notFound, nowMs, siteName, text } from "../util";
import { actor, requestDecided } from "../../email/rota";

const publishedShifts = `FROM rota_shifts s JOIN rota_weeks w
  ON w.week = date(s.day, '-6 days', 'weekday 1') AND w.published_at IS NOT NULL`;
// Use the same clash and part-day leave rules when listing, claiming and assigning a shift.
const availableTo = (person: "?2" | "?3") => `NOT EXISTS (
    SELECT 1 FROM rota_shifts mine WHERE mine.user_id=${person} AND mine.day=s.day
      AND mine.start<s.end AND s.start<mine.end)
  AND NOT EXISTS (
    SELECT 1 FROM rota_time_off t INDEXED BY rota_time_off_user WHERE t.user_id=${person} AND t.status='approved'
      AND t.from_day<=s.day AND t.to_day>=s.day
      AND (COALESCE(t.from_time,'')='' OR COALESCE(t.to_time,'')='' OR s.start='' OR s.end=''
        OR (t.from_time<s.end AND t.to_time>s.start)))`;
const changedRequest = () => conflict("The shift or request changed. Refresh the rota before trying again.");

export async function requestRoutes(r: RotaRequest): Promise<Response | null> {
  const { env, exec, user, route, seg, m, mgr, needMgr, body, mailLinks } = r;

  if (route === "requests" && m === "GET") {
    // Admins: everything waiting for a decision; everyone else: only what involves them.
    const pending = mgr
      ? await env.DB.prepare("SELECT r.* FROM rota_requests r JOIN rota_shifts s ON s.id = r.shift_id WHERE r.status IN ('open', 'accepted') AND s.day >= ? ORDER BY r.created_at LIMIT 300").bind(londonToday()).all<ReqRow>()
      : await env.DB.prepare(`SELECT r.* FROM rota_requests r JOIN rota_shifts s ON s.id = r.shift_id
          WHERE r.status IN ('open', 'accepted') AND s.day >= ? AND (r.from_user = ? OR r.to_user = ? OR r.taker = ?) ORDER BY r.created_at LIMIT 300`)
        .bind(londonToday(), user.id, user.id, user.id).all<ReqRow>();
    const offs = mgr
      ? await env.DB.prepare("SELECT t.*, u.name FROM rota_time_off t JOIN users u ON u.id = t.user_id WHERE t.status = 'requested' ORDER BY t.from_day").all<any>()
      : { results: [] as any[] };
    return json({
      requests: await visibleRequests(env, pending.results, user),
      timeOff: offs.results.map((t) => ({ id: t.id, userId: t.user_id, name: t.name, from: t.from_day, to: t.to_day, reason: t.reason, status: t.status, kind:t.kind, version:t.version, createdAt: t.created_at })),
    });
  }

  if (route === "open" && m === "GET") {
    const from = londonToday(), to = addDays(from, 41);
    // Each unassigned range can seek by (user_id, day), including older empty-string assignments.
    // Look up clashes, approved leave and claim ownership only for candidates in published weeks.
    const rows = await env.DB.prepare(`SELECT s.*,
      (SELECT MAX(CASE WHEN r.from_user = ?3 THEN 1 ELSE 0 END) FROM rota_requests r
       WHERE r.shift_id = s.id AND r.kind = 'claim' AND r.status IN ('open', 'accepted')) AS own_claim
      ${publishedShifts}
      WHERE ((s.user_id IS NULL AND s.day BETWEEN ?1 AND ?2) OR (s.user_id = '' AND s.day BETWEEN ?1 AND ?2))
        AND ${availableTo("?3")}
      ORDER BY s.day, s.start, s.site, s.rowid`).bind(from, to, user.id).all<ShiftRow & { own_claim: number | null }>();
    const list = rows.results.map(row => ({
      ...visibleShift(toShift(row), user)!, siteName: siteName(row.site),
      asked: row.own_claim === 1, takenBySomeone: row.own_claim === 0,
    }));
    return json({ shifts: list });
  }

  if (route === "requests" && m === "POST") {
    const b = await body();
    const shift = await getShift(env, typeof b.shiftId === "string" ? b.shiftId : "");
    // Authorize before date, publication or conflict checks, which otherwise disclose another person's rota.
    if (!mgr && shift.userId && shift.userId !== user.id) throw denied("You can only request changes to your own shifts or claim an open shift.");
    // Asking for cover is switched off for staff and managers (the owner's decision, 18 Nov 2026): an admin changes
    // who works a shift. Cover requests already made can still be settled.
    if (!r.admin && b.kind === "cover") throw denied("Asking for cover is switched off. Ask an admin if you need a shift changed.");
    const today = londonToday();
    if (shift.day < today) throw invalid("That shift has already happened.");
    const row = await weekRow(env, mondayOf(shift.day));
    if (!row?.published_at) throw invalid("That week hasn't been published yet.");
    const message = text(b.message, "The message", 300);
    const pending = await env.DB.prepare("SELECT kind, from_user FROM rota_requests WHERE shift_id = ? AND status IN ('open', 'accepted')").bind(shift.id).all<{ kind: string; from_user: string }>();
    const id = newId(10);
    if (b.kind === "claim") {
      if (shift.userId) throw conflict("Someone already has that shift.");
      if (pending.results.length) throw conflict(pending.results.some((p) => p.from_user === user.id) ? "You've already asked for this shift." : "Someone has already asked for this shift.");
      const ctxW = await loadCtx(env, mondayOf(shift.day));
      const stop = blocking(effectsFor(ctxW, shift, user.id).problems);
      if (stop) throw conflict(stop.message);
      // The request must still refer to the published shift the employee reviewed.
      const ins = await env.DB.prepare(`INSERT INTO rota_requests (id, kind, shift_id, from_user, to_user, taker, message, status, created_at)
          SELECT ?1, 'claim', s.id, ?3, NULL, ?3, ?4, 'open', ?5 ${publishedShifts}
          WHERE s.id=?2 AND s.updated_at=?6 AND COALESCE(s.user_id,'')='' AND ${availableTo("?3")}
          AND NOT EXISTS (SELECT 1 FROM rota_requests WHERE shift_id=s.id AND status IN ('open','accepted'))`)
        .bind(id, shift.id, user.id, message, nowMs(), shift.updatedAt!).run();
      if (!ins.meta.changes) throw changedRequest();
    } else if (b.kind === "cover") {
      if (shift.userId !== user.id) throw denied("You can only ask for cover for your own shifts.");
      if (pending.results.some((p) => p.kind === "cover")) throw conflict("You've already asked for cover for this shift.");
      const to = b.toUserId == null || b.toUserId === "" ? null : await activeUser(env, b.toUserId);
      if (to === user.id) throw invalid("Choose someone else to cover it.");
      const ins = await env.DB.prepare(`INSERT INTO rota_requests (id, kind, shift_id, from_user, to_user, taker, message, status, created_at)
          SELECT ?, 'cover', s.id, ?, ?, NULL, ?, 'open', ? ${publishedShifts}
          WHERE s.id=? AND s.updated_at=? AND NOT EXISTS (
            SELECT 1 FROM rota_requests WHERE shift_id=s.id AND kind='cover' AND status IN ('open','accepted'))`)
        .bind(id, user.id, to, message, nowMs(), shift.id, shift.updatedAt!).run();
      if (!ins.meta.changes) throw changedRequest();
    } else throw invalid("Choose claim or cover.");
    const out = await env.DB.prepare("SELECT * FROM rota_requests WHERE id = ?").bind(id).all<ReqRow>();
    return json({ request: (await describeRequests(env, out.results, user))[0] });
  }

  if (seg[0] === "requests" && seg.length === 2 && m === "PATCH") {
    const r = await env.DB.prepare("SELECT * FROM rota_requests WHERE id = ?").bind(seg[1]).first<ReqRow>();
    if (!r) throw notFound("That request has gone. Refresh and try again.");
    if (!mgr && r.from_user !== user.id && r.to_user !== user.id && r.taker !== user.id) throw denied("That request is private to the employee and admins.");
    const b = await body();
    // Cover acceptance/decisions administer a different employee's assigned shift. Do not reveal its state
    // through settled/conflict errors before checking the administrative permission.
    if (!mgr && b.action !== "cancel") throw denied("An admin arranges cover and decides shift requests.");
    if (!mgr && r.from_user !== user.id) throw denied("Only the person who asked can cancel it.");
    const settled = () => { if (!["open", "accepted"].includes(r.status)) throw conflict("That request is already settled."); };
    // A shift only changes hands while it's still ahead, in a published week.
    const stillTakeable = async (shift: Shift) => {
      if (shift.day < londonToday()) throw conflict("That shift has already happened.");
      if (!(await weekRow(env, mondayOf(shift.day)))?.published_at) throw conflict("That week isn't published any more. Check the rota.");
    };
    const set = (status: string, extra: { taker?: string; decided?: boolean; shift?: Shift }) =>
      env.DB.prepare(`UPDATE rota_requests SET status=?1,taker=?2,decided_by=?3,decided_at=?4
        WHERE id=?5 AND status=?6 AND taker IS ?7 ${extra.shift ? `AND EXISTS (
          SELECT 1 ${publishedShifts} JOIN users u ON u.id=?2 AND u.active=1
          WHERE s.id=rota_requests.shift_id AND s.updated_at=?8 AND ${availableTo("?2")})` : ""}`)
        .bind(status, extra.taker ?? r.taker, extra.decided ? user.id : r.decided_by, extra.decided ? nowMs() : r.decided_at,
          r.id, r.status, r.taker, ...(extra.shift ? [extra.shift.updatedAt!] : []));
    switch (b.action) {
      case "accept": {
        settled();
        if (r.kind !== "cover" || r.status !== "open") throw conflict("Only an open cover request can be accepted.");
        if (r.from_user === user.id) throw invalid("You can't cover your own shift.");
        if (r.to_user && r.to_user !== user.id) throw denied("That request was for someone else.");
        const shift = await getShift(env, r.shift_id);
        await stillTakeable(shift);
        const stop = blocking(effectsFor(await loadCtx(env, mondayOf(shift.day)), shift, user.id).problems);
        if (stop) throw conflict(stop.message);
        if (!(await set("accepted", { taker: user.id, shift }).run()).meta.changes) throw changedRequest();
        break;
      }
      case "decline":
        settled();
        needMgr();
        if (!(await set("declined", { decided: true }).run()).meta.changes) throw changedRequest();
        // An admin's decision is emailed to the employees involved.
        if (mgr && r.to_user !== user.id) await requestDecided(env, exec, mailLinks, r, false, await getShift(env, r.shift_id).catch(() => null) as Shift, await actor(env, user)).catch(() => {});
        break;
      case "cancel":
        settled();
        if (r.from_user !== user.id && !mgr) throw denied("Only the person who asked can cancel it.");
        if (!(await set("cancelled", { decided: true }).run()).meta.changes) throw changedRequest();
        break;
      case "approve": {
        needMgr();
        settled();
        if (r.kind === "cover" && r.status !== "accepted") throw conflict("No one has agreed to cover it yet.");
        if (!r.taker) throw conflict("No one has agreed to take it yet.");
        const shift = await getShift(env, r.shift_id);
        if (r.kind === "claim" && shift.userId) throw conflict("Someone already has that shift.");
        if (r.kind === "cover" && shift.userId !== r.from_user) throw conflict("That shift has changed since the request. Check the rota.");
        await stillTakeable(shift);
        const taker = await env.DB.prepare("SELECT id FROM users WHERE id = ? AND active = 1").bind(r.taker).first();
        if (!taker) throw conflict(`${(await describeRequests(env, [r], user))[0]?.takerName || "That person"}'s account is switched off, so they can't take it.`);
        const stop = blocking(effectsFor(await loadCtx(env, mondayOf(shift.day)), shift, r.taker).problems);
        if (stop) throw conflict(stop.message);
        // Each statement runs only when the preceding write won. Competing approvals
        // for this person see the winning assignment inside the database transaction.
        const [decision] = await env.DB.batch([
          set("approved", { decided: true, shift }),
          // Notes, worked hours and amendment attribution belong to the previous assignee, not the new one.
          env.DB.prepare("UPDATE rota_shifts SET user_id = ?, note = '', actual_start = NULL, actual_end = NULL, actual_break = NULL, adjust_note = '', adjusted_by = NULL, adjusted_at = NULL, updated_at = MAX(updated_at+1,?), updated_by = ? WHERE id = ? AND changes()=1").bind(r.taker, nowMs(), user.id, shift.id),
          env.DB.prepare("UPDATE rota_weeks SET changed_at=?,changes=changes+1 WHERE week=? AND changes()=1").bind(nowMs(), mondayOf(shift.day)),
          env.DB.prepare("UPDATE rota_requests SET status='cancelled',decided_by=?,decided_at=? WHERE shift_id=? AND id<>? AND status IN ('open','accepted') AND changes()=1").bind(user.id, nowMs(), shift.id, r.id),
        ]);
        if (!decision.meta.changes) throw changedRequest();
        await requestDecided(env, exec, mailLinks, r, true, shift, await actor(env, user)).catch(() => {});
        break;
      }
      default:
        throw invalid("Choose accept, decline, cancel or approve.");
    }
    const out = await env.DB.prepare("SELECT * FROM rota_requests WHERE id = ?").bind(r.id).all<ReqRow>();
    return json({ request: (await describeRequests(env, out.results, user))[0] });
  }

  return null;
}
