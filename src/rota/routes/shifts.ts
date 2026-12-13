// Rota routes for shifts: adding, amending on the day, changing, removing, and who could take one.
import { newId } from "../../auth";
import { ApiError, invalid, json } from "../../http";
import { getShift, loadCtx, touchWeek } from "../load";
import { applyOccurrenceChange, planOccurrenceChange, shiftInput } from "../occurrenceEdits";
import { effectsFor } from "../problems";
import { visibleShift } from "../privacy";
import { toShift } from "../shift";
import { RotaRequest, ShiftInput, ShiftRow } from "../types";
import { checkShift } from "../validate";
import { afterWrite, weekProblems } from "../views";
import { isTime, londonToday, mins, mondayOf, nowMs, text } from "../util";
import { hoursFromMinutes } from "../../../public/rota/staffing.js";

async function replayShift(r: RotaRequest, key: string, input: ShiftInput) {
  const { env, user, withProblems } = r;
  const previous = await env.DB.prepare(
    `SELECT s.*, c.created_at AS created_version FROM rota_shift_creations c
     LEFT JOIN rota_shifts s ON s.id=c.shift_id WHERE c.user_id=? AND c.request_key=?`,
  ).bind(user.id, key).first<({ id: null } | ShiftRow) & { created_version: number }>();
  if (!previous) return null;
  if (previous.id === null) {
    throw new ApiError(409, "shift_create_removed", "This shift was saved and has since been removed.");
  }
  const shift = toShift(previous);
  if (shift.updatedAt !== previous.created_version || shift.site !== input.site || shift.day !== input.day ||
      shift.start !== input.start || shift.end !== input.end || shift.breakMins !== input.breakMins ||
      shift.job !== input.job || shift.userId !== input.userId || shift.note !== input.note) {
    throw new ApiError(409, "shift_already_created", "The first submission saved a shift. Review the saved shift before making changes.", { shift: visibleShift(shift, user) });
  }
  return json({ shift: visibleShift(shift, user), ...(await afterWrite(env, shift.day, withProblems, user)) });
}

export async function shiftRoutes(r: RotaRequest): Promise<Response | null> {
  const { env, user, route, seg, m, q, needMgr, adminWrite, body, withProblems } = r;

  if (route === "shifts" && m === "POST") {
    needMgr();
    const b = await body();
    const input: ShiftInput = {
      site: b.site, day: b.day, start: b.start, end: b.end, breakMins: b.breakMins ?? 0, job: b.job ?? "",
      userId: b.userId ?? null, note: b.note ?? "",
    };
    const key = b.requestKey;
    if (key !== undefined) {
      if (typeof key !== "string" || !/^[\w-]{8,100}$/.test(key)) throw invalid("Send a valid request key so this shift cannot be saved twice.");
      input.note = text(input.note, "The note");
      const replay = await replayShift(r, key, input);
      if (replay) return replay;
    }
    const v = await checkShift(env, input);
    const id = newId(10), at = nowMs();
    const reserve = key === undefined ? [] : [env.DB.prepare(
      `INSERT INTO rota_shift_creations (user_id, request_key, shift_id, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, request_key) DO NOTHING`,
    ).bind(user.id, key, id, at)];
    // Only the request that reserved this key can insert a shift and count the week change.
    const gate = key === undefined ? "" : " WHERE EXISTS (SELECT 1 FROM rota_shift_creations WHERE user_id=? AND request_key=? AND shift_id=?)";
    const writes = await env.DB.batch<ShiftRow>([
      ...reserve,
      env.DB.prepare(
        `INSERT INTO rota_shifts (id, site, day, start, end, break_mins, job, user_id, note, updated_at, updated_by)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${gate} RETURNING *`,
      ).bind(id, v.site, v.day, v.start, v.end, v.breakMins, v.job, v.userId, v.note, at, user.id, ...(key === undefined ? [] : [user.id, key, id])),
      touchWeek(env, mondayOf(v.day), key === undefined ? undefined : { id, updatedAt: at }),
    ]);
    const saved = writes[writes.length - 2].results[0];
    if (saved) return json({ shift: visibleShift(toShift(saved), user), ...(await afterWrite(env, v.day, withProblems, user)) });
    const replay = await replayShift(r, key, input);
    if (replay) return replay;
    throw new Error("Could not confirm shift creation.");
  }

  // Amending a shift on the day: when someone actually started and finished (going home sick, staying late).
  // {start, end, breakMins?, note?}, or {clear: true} to put it back as planned. The plan itself is kept.
  if (seg[0] === "shifts" && seg[2] === "actual" && seg.length === 3 && m === "PUT") {
    needMgr();
    const cur = await getShift(env, seg[1]);
    if (!cur.userId) throw invalid("Give the shift to someone before amending their hours.");
    if (cur.day > londonToday()) throw invalid("Shifts can be amended from the day they're on.");
    const b = await body();
    if (!Number.isSafeInteger(b.ifUpdatedAt) || cur.updatedAt === undefined || b.ifUpdatedAt !== cur.updatedAt) {
      throw new ApiError(409, "conflict", "These hours changed. Reload the shift before saving.", { shift: visibleShift(cur, user) });
    }
    const at = Math.max(nowMs(), cur.updatedAt + 1);
    let changed: D1Result;
    if (b.clear === true) {
      changed = await env.DB.prepare("UPDATE rota_shifts SET actual_start=NULL,actual_end=NULL,actual_break=NULL,adjust_note='',adjusted_by=?,adjusted_at=?,updated_at=?,updated_by=? WHERE id=? AND updated_at=? AND user_id=?")
        .bind(user.id, at, at, user.id, cur.id, cur.updatedAt, cur.userId).run();
    } else {
      if (!isTime(b.start) || !isTime(b.end)) throw invalid("Times are HH:MM, for example 07:30.");
      if (mins(b.end) < mins(b.start)) throw invalid("They can't finish before they start.");
      const brk = b.breakMins == null ? Math.min(cur.breakMins, mins(b.end) - mins(b.start)) : Number(b.breakMins);
      if (!Number.isInteger(brk) || brk < 0 || brk > 180) throw invalid("The unpaid break is 0 to 180 minutes.");
      if (brk > mins(b.end) - mins(b.start)) throw invalid("The break can't be longer than the time they were there.");
      const note = text(b.note, "The reason", 200);
      changed = await env.DB.prepare("UPDATE rota_shifts SET actual_start=?,actual_end=?,actual_break=?,adjust_note=?,adjusted_by=?,adjusted_at=?,updated_at=?,updated_by=? WHERE id=? AND updated_at=? AND user_id=?")
        .bind(b.start, b.end, brk, note, user.id, at, at, user.id, cur.id, cur.updatedAt, cur.userId).run();
    }
    if (!changed.meta.changes) throw new ApiError(409, "conflict", "These hours changed. Reload the shift before saving.");
    return json({ shift: visibleShift(await getShift(env, cur.id), user), ...(await afterWrite(env, cur.day, withProblems, user)) });
  }

  if (seg[0] === "shifts" && seg[2] === "routine-review" && seg.length === 3 && m === "POST") {
    needMgr();
    const input = await body();
    if (input.action !== "edit" && input.action !== "skip") throw invalid("Choose whether to edit or skip the recurring shift.");
    const cur = await getShift(env, seg[1]);
    return json((await planOccurrenceChange(env, user.id, cur, input.action, input)).review);
  }

  if (seg[0] === "shifts" && seg.length === 2 && (m === "PATCH" || m === "DELETE")) {
    needMgr();
    const cur = await getShift(env, seg[1]);
    const version = { id: cur.id, updatedAt: cur.updatedAt! };
    const cancelRequests = () => env.DB.prepare(`UPDATE rota_requests SET status='cancelled', decided_by=?, decided_at=?
      WHERE shift_id=? AND status IN ('open','accepted') AND EXISTS (SELECT 1 FROM rota_shifts WHERE id=? AND updated_at=?)`)
      .bind(user.id, nowMs(), cur.id, cur.id, version.updatedAt);
    if (m === "DELETE") {
      const reviewed = q("ifUpdatedAt");
      if (q("routineScope") !== null) {
        await applyOccurrenceChange(env, user.id, cur, "skip", {
          ifUpdatedAt: reviewed === null ? null : Number(reviewed), routineScope: q("routineScope"), routineToken: q("routineToken"),
        }, await adminWrite());
        return json({ ok: true, ...(await afterWrite(env, cur.day, withProblems, user)) });
      }
      const message = "This shift changed. Reopen it before deleting it.";
      if (reviewed !== null && reviewed !== String(version.updatedAt)) {
        throw new ApiError(409, "conflict", message, { shift: visibleShift(cur, user) });
      }
      const [, , deleted] = await env.DB.batch([
        touchWeek(env, mondayOf(cur.day), version),
        cancelRequests(),
        env.DB.prepare("DELETE FROM rota_shifts WHERE id=? AND updated_at=?").bind(cur.id, version.updatedAt),
      ]);
      if (!deleted.meta.changes) throw new ApiError(409, "conflict", message);
      return json({ ok: true, ...(await afterWrite(env, cur.day, withProblems, user)) });
    }
    const b = await body();
    if (b.routineScope !== undefined) {
      const saved = await applyOccurrenceChange(env, user.id, cur, "edit", b, await adminWrite());
      if (!saved) throw new Error("The routine update did not return the saved shift.");
      const out = await afterWrite(env, saved.day, withProblems, user);
      if (withProblems && out.week !== mondayOf(cur.day)) (out as any).fromWeek = await weekProblems(env, cur.day, user);
      return json({ shift: visibleShift(saved, user), ...out });
    }
    // Several managers can plan at once: a change made from an older copy of the shift is refused, not applied.
    if (b.ifUpdatedAt != null && b.ifUpdatedAt !== cur.updatedAt) {
      throw new ApiError(409, "conflict", "Someone else changed this shift just now. Check how it is now and try again.", { shift: visibleShift(cur, user) });
    }
    const v = await checkShift(env, shiftInput(cur, b));
    // Guard every statement in the transaction against the version that passed validation.
    // A racing edit must not cancel cover requests or increment a published week's change count.
    const stmts = [touchWeek(env, mondayOf(cur.day), version)];
    if (mondayOf(v.day) !== mondayOf(cur.day)) stmts.push(touchWeek(env, mondayOf(v.day), version));
    const reassigned = v.userId !== cur.userId;
    if (reassigned || v.site !== cur.site || v.day !== cur.day || v.start !== cur.start || v.end !== cur.end) {
      stmts.push(cancelRequests());
    }
    // Actual hours belong to the original person. Moving a shift without reassigning it keeps them.
    const clearActual = reassigned ? ", actual_start=NULL, actual_end=NULL, actual_break=NULL, adjust_note='', adjusted_by=NULL, adjusted_at=NULL" : "";
    stmts.push(env.DB.prepare(`UPDATE rota_shifts SET site=?, day=?, start=?, end=?, break_mins=?, job=?, user_id=?, note=?,
      updated_at=MAX(updated_at+1,?), updated_by=?${clearActual} WHERE id=? AND updated_at=? RETURNING *`)
      .bind(v.site, v.day, v.start, v.end, v.breakMins, v.job, v.userId, v.note, nowMs(), user.id, cur.id, version.updatedAt));
    const writes = await env.DB.batch<ShiftRow>(stmts);
    const saved = writes[writes.length - 1].results[0];
    if (!saved) throw new ApiError(409, "conflict", "Someone else changed this shift just now. Check how it is now and try again.", { shift: visibleShift(await getShift(env, cur.id), user) });
    const out = await afterWrite(env, v.day, withProblems, user);
    if (withProblems && out.week !== mondayOf(cur.day)) (out as any).fromWeek = await weekProblems(env, cur.day, user);
    return json({ shift: visibleShift(toShift(saved), user), ...out });
  }

  if (route === "suggest" && m === "GET") {
    needMgr();
    const shift = await getShift(env, q("shift") || "");
    const week = mondayOf(shift.day);
    const ctxW = await loadCtx(env, week);
    const site = ctxW.sites.get(shift.site)!;
    const list = [...ctxW.people.values()].filter((p) => p.id !== shift.userId).map((p) => {
      const { problems, minutes } = effectsFor(ctxW, shift, p.id);
      const flags = problems.map((x) => ({ kind: x.kind, severity: x.severity, message: x.message }));
      const error = flags.find((f) => f.severity === "error");
      const tier = error ? 2 : flags.length ? 1 : 0;
      // Fairest first: whoever is furthest below their minimum (or maximum) gets offered it first.
      const ratio = minutes / ((p.contractMin || p.contractMax || 40) * 60);
      const overtime = p.contractMax != null ? hoursFromMinutes(Math.max(0, minutes - p.contractMax * 60)) : 0;
      // People based at this site come first (the owner's request, 28 Nov 2026), then fairest first.
      const home = p.primarySite === shift.site;
      return { userId: p.id, name: p.name, role: p.role, hoursIfGiven: hoursFromMinutes(minutes), contractMin: p.contractMin, contractMax: p.contractMax,
        contractHours: p.contractMax, overtimeIfGiven: overtime, flags, selectable: !error, primarySite: home, tier, ratio };
    });
    list.sort((a, b) => a.tier - b.tier || Number(b.primarySite) - Number(a.primarySite) || a.ratio - b.ratio || a.name.localeCompare(b.name));
    const best = list.find((c) => c.selectable)?.userId;
    return json({
      shift: { ...shift, siteName: site.name },
      candidates: list.map(({ tier, ratio, ...c }) => ({ ...c, best: c.userId === best })),
    });
  }

  return null;
}
