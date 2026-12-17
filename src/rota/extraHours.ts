// Extra hours claims (the owner's request, 17 Dec 2026). Staff claim hours they worked beyond the rota, from the rota's
// "Claim extra hours" page (public/rota/extra.js): longer on one of their own shifts (started earlier, finished later or
// a shorter break), or a shift that wasn't on the rota at all. Up to 31 days back, today included. A claim changes
// nothing until an admin approves it (Requests in the rota, and Admin → People → Requests): approving, as claimed or
// with the admin's own times, records the hours on the shift the same version-checked way as amending actual hours (or
// adds the shift, with those hours recorded), so they show on the rota and in Hours and the payroll CSV; declining
// needs a reason. Admins are emailed about each new claim and see it on the Overview, with a count beside People;
// the person is emailed the decision. Only the person and admins see a claim (migration 126, rota_extra_hours).
import { newId } from "../auth";
import { audit } from "../audit";
import { ApiError, type Env, invalid, json } from "../http";
import { touchWeek } from "./load";
import { paidHours } from "./shift";
import { ROTA_SITES, SITE_IDS, type RotaRequest } from "./types";
import { addDays, conflict, denied, isDay, isTime, londonToday, mins, mondayOf, notFound, round2, shortDay, siteName, text } from "./util";

export const BACK_DAYS = 31;
const MAX_REASON = 300;
type Times = { start: string; end: string; breakMins: number };
type ShiftRow = { id: string; user_id: string | null; site: string; day: string; start: string; end: string; break_mins: number; actual_start: string | null; actual_end: string | null; actual_break: number | null; updated_at: number };
type ClaimRow = {
  id: string; user_id: string; kind: "longer" | "extra"; shift_id: string | null; site: string; day: string; start: string; end: string; break_mins: number;
  reason: string; status: "pending" | "approved" | "declined" | "cancelled"; request_key: string; planned: string | null; created_at: number;
  decided_at: number | null; decided_by: string | null; decision_note: string; final_start: string | null; final_end: string | null; final_break: number | null;
  result_shift_id: string | null; version: number; name?: string; decided_name?: string | null;
};

/** What the rota counts for a shift now: its recorded hours if amended, otherwise as planned. */
const counted = (s: ShiftRow): Times => s.actual_start != null && s.actual_end != null
  ? { start: s.actual_start, end: s.actual_end, breakMins: s.actual_break ?? s.break_mins }
  : { start: s.start, end: s.end, breakMins: s.break_mins };

function times(b: any, what = "the hours"): Times {
  if (!isTime(b?.start) || !isTime(b?.end)) throw invalid(`Enter ${what} as times, for example 07:30 and 17:00.`);
  if (mins(b.end) <= mins(b.start)) throw invalid("The finish time must be after the start time, on the same day.");
  const breakMins = Number(b.breakMins ?? 0);
  if (!Number.isInteger(breakMins) || breakMins < 0 || breakMins > 180) throw invalid("The unpaid break is 0 to 180 minutes.");
  if (breakMins >= mins(b.end) - mins(b.start)) throw invalid("The break can't be as long as the time worked.");
  return { start: b.start, end: b.end, breakMins };
}

function view(row: ClaimRow, admin: boolean) {
  const planned = row.planned ? JSON.parse(row.planned) as Times : null;
  const claimed = { start: row.start, end: row.end, breakMins: row.break_mins };
  const final = row.final_start ? { start: row.final_start, end: row.final_end!, breakMins: row.final_break ?? 0 } : null;
  const before = planned ? paidHours(planned) : 0;
  return {
    id: row.id, kind: row.kind, shiftId: row.shift_id, site: row.site, siteName: siteName(row.site), day: row.day,
    claimed, claimedHours: paidHours(claimed), planned, plannedHours: before, extraHours: round2(paidHours(claimed) - before),
    reason: row.reason, status: row.status, createdAt: row.created_at, version: row.version,
    decidedAt: row.decided_at, decisionNote: row.decision_note || "", final, finalHours: final ? paidHours(final) : null,
    approvedExtra: final ? round2(paidHours(final) - before) : null,
    // Who decided is for admins; the person only learns that the office did.
    ...(admin ? { userId: row.user_id, name: row.name || "", decidedBy: row.decided_name || "" } : {}),
  };
}
export type ClaimView = ReturnType<typeof view>;

/** Pending claims for the admins' Requests list (rota and Admin → People → Requests). */
export async function pendingClaims(env: Env) {
  const rows = (await env.DB.prepare(`SELECT c.*, u.name FROM rota_extra_hours c JOIN users u ON u.id = c.user_id
    WHERE c.status = 'pending' ORDER BY c.day, c.created_at`).all<ClaimRow>()).results;
  return rows.map((r) => view(r, true));
}

export async function extraHoursRoutes(r: RotaRequest): Promise<Response | null> {
  const { env, exec, route, m, seg, user, mailLinks } = r;
  if (seg[0] !== "extra-hours") return null;
  const today = londonToday(), earliest = addDays(today, -(BACK_DAYS - 1));

  // The person's own claims, and their own shifts they could claim on (published weeks, the last 31 days).
  if (route === "extra-hours" && m === "GET") {
    const [claims, shifts] = await env.DB.batch([
      env.DB.prepare(`SELECT * FROM rota_extra_hours WHERE user_id = ? AND status <> 'cancelled' AND (status = 'pending' OR day >= ?)
        ORDER BY day DESC, created_at DESC LIMIT 100`).bind(user.id, addDays(today, -92)),
      env.DB.prepare(`SELECT s.id, s.site, s.day, s.start, s.end, s.break_mins, s.actual_start, s.actual_end, s.actual_break, s.user_id, s.updated_at
        FROM rota_shifts s JOIN rota_weeks w ON w.week = date(s.day, '-6 days', 'weekday 1') AND w.published_at IS NOT NULL
        WHERE s.user_id = ? AND s.day BETWEEN ? AND ? ORDER BY s.day DESC, s.start`).bind(user.id, earliest, today),
    ]);
    const pendingOn = new Set((claims.results as ClaimRow[]).filter((c) => c.status === "pending" && c.shift_id).map((c) => c.shift_id));
    return json({
      today, earliest, backDays: BACK_DAYS,
      sites: ROTA_SITES.map((s) => ({ id: s.id, name: s.name })),
      claims: (claims.results as ClaimRow[]).map((c) => view(c, false)),
      shifts: (shifts.results as ShiftRow[]).map((s) => {
        const now = counted(s);
        return { id: s.id, site: s.site, siteName: siteName(s.site), day: s.day, planned: { start: s.start, end: s.end, breakMins: s.break_mins }, counted: now, hours: paidHours(now), amended: s.actual_start != null && s.actual_end != null, claimPending: pendingOn.has(s.id) };
      }),
    });
  }

  // A new claim, always the signed-in person's own. Idempotent on its request key; changes nothing on the rota.
  if (route === "extra-hours" && m === "POST") {
    const b = await r.body();
    const key = b.requestKey;
    if (typeof key !== "string" || !/^[\w-]{8,100}$/.test(key)) throw invalid("Send a valid request key so this claim can't be sent twice.");
    if (b.userId !== undefined && b.userId !== user.id) throw denied("You can only claim your own extra hours.");
    const replay = await env.DB.prepare("SELECT * FROM rota_extra_hours WHERE user_id = ? AND request_key = ?").bind(user.id, key).first<ClaimRow>();
    if (replay) return json({ claim: view(replay, false), replayed: true });
    const t = times(b, "the times you worked");
    const reason = text(b.reason, "The reason", MAX_REASON);
    if (!reason) throw invalid("Say why you worked the extra hours, for example: stayed to cover a late delivery.");
    let kind: "longer" | "extra", shiftId: string | null = null, site: string, day: string, planned: Times | null = null, updatedAt = 0;
    if (b.shiftId != null) {
      const s = await env.DB.prepare(`SELECT s.* FROM rota_shifts s JOIN rota_weeks w ON w.week = date(s.day, '-6 days', 'weekday 1') AND w.published_at IS NOT NULL
        WHERE s.id = ? AND s.user_id = ?`).bind(String(b.shiftId), user.id).first<ShiftRow>();
      if (!s) throw notFound("That shift isn't one of yours on the published rota. Refresh and try again.");
      kind = "longer"; shiftId = s.id; site = s.site; day = s.day; planned = counted(s); updatedAt = s.updated_at;
      if (paidHours(t) <= paidHours(planned)) throw invalid(`That's no more than the ${paidHours(planned)} hours already on the rota for this shift.`);
    } else {
      kind = "extra"; site = String(b.site ?? ""); day = String(b.day ?? "");
      if (!SITE_IDS.has(site)) throw invalid("Choose where you worked.");
      if (!isDay(day)) throw invalid("Choose the day you worked.");
      const mine = (await env.DB.prepare("SELECT * FROM rota_shifts WHERE user_id = ? AND day = ?").bind(user.id, day).all<ShiftRow>()).results;
      const clash = mine.find((s) => { const c = counted(s); return mins(c.start) < mins(t.end) && mins(t.start) < mins(c.end); });
      if (clash) throw conflict(`You already have a shift then (${siteName(clash.site)}, ${clash.start}–${clash.end}). Claim on that shift instead.`);
    }
    if (day < earliest) throw invalid(`Claims can go back ${BACK_DAYS} days, to ${shortDay(earliest)}. For anything older, speak to an admin.`);
    if (day > today) throw invalid("You can claim extra hours on the day or afterwards, not before.");
    if (shiftId && await env.DB.prepare("SELECT 1 FROM rota_extra_hours WHERE shift_id = ? AND status = 'pending'").bind(shiftId).first())
      throw conflict("You've already claimed extra hours on this shift. Cancel that claim first to send a different one.");
    const id = newId(12), now = Date.now();
    try {
      await env.DB.prepare(`INSERT INTO rota_extra_hours (id, user_id, kind, shift_id, site, day, start, end, break_mins, reason, status, request_key, planned, shift_updated_at, created_at, version)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, 1)`)
        .bind(id, user.id, kind, shiftId, site, day, t.start, t.end, t.breakMins, reason, key, planned ? JSON.stringify(planned) : null, updatedAt, now).run();
    } catch (e) {
      const again = await env.DB.prepare("SELECT * FROM rota_extra_hours WHERE user_id = ? AND request_key = ?").bind(user.id, key).first<ClaimRow>();
      if (again) return json({ claim: view(again, false), replayed: true });
      if (/UNIQUE/i.test(String(e))) throw conflict("You've already claimed extra hours on this shift. Cancel that claim first to send a different one.");
      throw e;
    }
    const row = (await env.DB.prepare("SELECT * FROM rota_extra_hours WHERE id = ?").bind(id).first<ClaimRow>())!;
    const claim = view(row, false);
    await audit(env, "extra_hours_claimed", user.name, `${user.name} claimed ${hoursText(claim.extraHours)} extra on ${shortDay(day)} (${siteName(site)}).`);
    const { extraHoursClaimed } = await import("../email/rota");
    await extraHoursClaimed(env, exec, mailLinks, { id: user.id, name: user.name }, claim);
    return json({ claim });
  }

  // The person cancels their own claim while it's waiting.
  if (seg.length === 2 && m === "DELETE") {
    const res = await env.DB.prepare("UPDATE rota_extra_hours SET status = 'cancelled', decided_at = ?, decided_by = ?, version = version + 1 WHERE id = ? AND user_id = ? AND status = 'pending'")
      .bind(Date.now(), user.id, seg[1], user.id).run();
    if (!res.meta.changes) throw conflict("That claim has already been decided, or isn't yours.");
    return json({ cancelled: true });
  }

  // Admins only from here: deciding a claim.
  if (!r.admin) throw denied("Only an admin can approve extra hours.");

  // {ifVersion, action: "approve" | "decline", start?, end?, breakMins? (the admin's own times), note?}
  if (seg.length === 3 && seg[2] === "decide" && m === "POST") {
    const b = await r.body();
    const row = await env.DB.prepare("SELECT c.*, u.name FROM rota_extra_hours c JOIN users u ON u.id = c.user_id WHERE c.id = ?").bind(seg[1]).first<ClaimRow>();
    if (!row) throw notFound("That claim isn't there any more.");
    if (row.status !== "pending") throw conflict(`This claim was already ${row.status}. Refresh to see it.`);
    if (!Number.isSafeInteger(b.ifVersion) || b.ifVersion !== row.version) throw conflict("This claim changed. Refresh and try again.");
    const note = text(b.note, "The note", MAX_REASON);
    const now = Date.now();
    if (b.action === "decline") {
      if (!note) throw invalid("Say why the claim is declined. They'll see this.");
      const res = await env.DB.prepare("UPDATE rota_extra_hours SET status = 'declined', decided_at = ?, decided_by = ?, decision_note = ?, version = version + 1 WHERE id = ? AND status = 'pending' AND version = ?")
        .bind(now, user.id, note, row.id, row.version).run();
      if (!res.meta.changes) throw conflict("This claim changed. Refresh and try again.");
      await audit(env, "extra_hours_declined", user.name, `${user.name} declined ${row.name}'s extra hours claim for ${shortDay(row.day)}.`);
      const decided = view({ ...row, status: "declined", decided_at: now, decision_note: note, version: row.version + 1 }, false);
      const { extraHoursDecided } = await import("../email/rota");
      await extraHoursDecided(env, exec, mailLinks, row.user_id, decided, user.name);
      return json({ claim: decided });
    }
    if (b.action !== "approve") throw invalid("Choose to approve or decline the claim.");
    const final = b.start === undefined && b.end === undefined && b.breakMins === undefined
      ? { start: row.start, end: row.end, breakMins: row.break_mins } : times(b);
    const changed = final.start !== row.start || final.end !== row.end || final.breakMins !== row.break_mins;
    const adjustNote = `Extra hours: ${row.reason}`.slice(0, 200);
    // Only once the shift has been written in the same batch (its updated_at is this save's).
    const claimUpdate = (resultShift: string, at: number) => env.DB.prepare(`UPDATE rota_extra_hours SET status = 'approved', decided_at = ?, decided_by = ?, decision_note = ?,
      final_start = ?, final_end = ?, final_break = ?, result_shift_id = ?, version = version + 1 WHERE id = ? AND status = 'pending' AND version = ?
      AND EXISTS (SELECT 1 FROM rota_shifts WHERE id = ? AND updated_at = ? AND actual_start = ? AND actual_end = ?)`)
      .bind(now, user.id, note, final.start, final.end, final.breakMins, resultShift, row.id, row.version, resultShift, at, final.start, final.end);
    let resultShift: string;
    if (row.kind === "longer") {
      const s = await env.DB.prepare("SELECT * FROM rota_shifts WHERE id = ?").bind(row.shift_id).first<ShiftRow>();
      if (!s || s.user_id !== row.user_id) throw conflict("That shift has been moved or removed since the claim. Decline it, or add the hours on the rota.");
      const at = Math.max(now, s.updated_at + 1);
      // The shift must still be as it was read here (any edit since makes this a conflict to look at again).
      const writes = await env.DB.batch([
        env.DB.prepare(`UPDATE rota_shifts SET actual_start = ?, actual_end = ?, actual_break = ?, adjust_note = ?, adjusted_by = ?, adjusted_at = ?, updated_at = ?, updated_by = ?
          WHERE id = ? AND updated_at = ? AND user_id = ? AND EXISTS (SELECT 1 FROM rota_extra_hours WHERE id = ? AND status = 'pending' AND version = ?)`)
          .bind(final.start, final.end, final.breakMins, adjustNote, user.id, at, at, user.id, s.id, s.updated_at, row.user_id, row.id, row.version),
        claimUpdate(s.id, at),
      ]);
      if (!writes[0].meta.changes || !writes[1].meta.changes) throw conflict("The shift or claim changed while saving. Refresh and try again.");
      resultShift = s.id;
    } else {
      const id = newId(10), at = now;
      const writes = await env.DB.batch([
        env.DB.prepare(`INSERT INTO rota_shifts (id, site, day, start, end, break_mins, job, user_id, note, updated_at, updated_by, actual_start, actual_end, actual_break, adjust_note, adjusted_by, adjusted_at)
          SELECT ?, ?, ?, ?, ?, ?, '', ?, '', ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM rota_extra_hours WHERE id = ? AND status = 'pending' AND version = ?)`)
          .bind(id, row.site, row.day, final.start, final.end, final.breakMins, row.user_id, at, user.id, final.start, final.end, final.breakMins, adjustNote, user.id, at, row.id, row.version),
        claimUpdate(id, at),
        touchWeek(env, mondayOf(row.day)),
      ]);
      if (!writes[0].meta.changes || !writes[1].meta.changes) throw conflict("This claim changed while saving. Refresh and try again.");
      resultShift = id;
    }
    const decided = view({ ...row, status: "approved", decided_at: now, decision_note: note, final_start: final.start, final_end: final.end, final_break: final.breakMins, result_shift_id: resultShift, version: row.version + 1 }, false);
    await audit(env, "extra_hours_approved", user.name, `${user.name} approved ${row.name}'s extra hours for ${shortDay(row.day)}${changed ? " with different times" : ""}.`);
    const { extraHoursDecided } = await import("../email/rota");
    await extraHoursDecided(env, exec, mailLinks, row.user_id, decided, user.name);
    return json({ claim: decided, shiftId: resultShift });
  }
  throw new ApiError(404, "not_found", "Unknown extra hours route.");
}

export const hoursText = (h: number) => {
  const total = Math.round(h * 60), hh = Math.floor(total / 60), mm = total % 60;
  return hh && mm ? `${hh}h ${mm}m` : hh ? `${hh}h` : `${mm}m`;
};

export async function migrateExtraHours(env: Env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS rota_extra_hours (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('longer','extra')),
      shift_id TEXT, site TEXT NOT NULL, day TEXT NOT NULL, start TEXT NOT NULL, end TEXT NOT NULL, break_mins INTEGER NOT NULL, reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','declined','cancelled')), request_key TEXT NOT NULL, planned TEXT,
      shift_updated_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, decided_at INTEGER, decided_by TEXT, decision_note TEXT NOT NULL DEFAULT '',
      final_start TEXT, final_end TEXT, final_break INTEGER, result_shift_id TEXT, version INTEGER NOT NULL DEFAULT 1)`),
    env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS rota_extra_hours_key ON rota_extra_hours(user_id, request_key)"),
    env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS rota_extra_hours_one_pending ON rota_extra_hours(shift_id) WHERE status = 'pending' AND shift_id IS NOT NULL"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS rota_extra_hours_status ON rota_extra_hours(status, day)"),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS rota_extra_hours_user ON rota_extra_hours(user_id, day)"),
  ]);
}

/* ---------- telling admins (Overview notices and the count beside People) ---------- */
export const extraNoticesSql = `SELECT c.id, u.name, c.day, c.site, c.kind, c.start, c.end, c.break_mins, c.planned, COUNT(*) OVER() AS total
    FROM rota_extra_hours c JOIN users u ON u.id = c.user_id WHERE c.status = 'pending' ORDER BY c.created_at DESC LIMIT 5`;
export type ExtraNoticeRow = { id: string; name: string; day: string; site: string; kind: string; start: string; end: string; break_mins: number; planned: string | null; total: number };
export function extraNotices(rows: ExtraNoticeRow[]) {
  return rows.map((r) => {
    const planned = r.planned ? JSON.parse(r.planned) as Times : null;
    const extra = round2(paidHours({ start: r.start, end: r.end, breakMins: r.break_mins }) - (planned ? paidHours(planned) : 0));
    return {
      id: r.id, total: r.total,
      title: `${r.name} claimed ${hoursText(extra)} extra on ${shortDay(r.day)}`,
      detail: r.kind === "extra" ? `A shift not on the rota: ${siteName(r.site)}, ${r.start}–${r.end}. Approve, change or decline it.` : `${siteName(r.site)}: worked ${r.start}–${r.end}${planned ? ` (rota ${planned.start}–${planned.end})` : ""}. Approve, change or decline it.`,
    };
  });
}
export async function pendingClaimCount(env: Env) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM rota_extra_hours WHERE status = 'pending'").first<{ n: number }>().catch(() => null);
  return row?.n ?? 0;
}
