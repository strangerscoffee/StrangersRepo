// Rota routes for the person signed in: their shifts, who's on today, their details, and their availability.
import { profileRow, profileView, saveOwnProfile, tellAdmins } from "../../profile";
import { policy } from "../leave/model";
import { saveRotaPerson } from "../people";
import { invalid, json } from "../../http";
import { approvers, loadClosures, loadPeople, loadShifts, loadSites, loadTimeOff, weekRow } from "../load";
import { openState } from "../problems";
import { visibleRequests } from "../requests";
import { visibleShift } from "../privacy";
import { markOvertime, toShift } from "../shift";
import { ReqRow, RotaRequest, Shift, ShiftRow, ROTA_SITES, SITE_IDS } from "../types";
import { checkPattern, checkSites, checkPrimarySite } from "../validate";
import { addDays, dateOf, denied, isDay, londonToday, mondayOf, nowMs, parseJson, siteName } from "../util";
import { hoursFromMinutes, shiftEndTimestamp, shiftPresence, sumWorkedMinutes } from "../../../public/rota/staffing.js";

import { emailReady, prefsOf, savePrefs, weeklySitesOf } from "../../email/send";

async function carriedHandovers(env: RotaRequest["env"], site: string, day: string, shifts: Shift[]) {
  const prefix = ROTA_SITES.find(row => row.id === site)?.prefix;
  if (prefix == null || !shifts.some(shift => shift.userId && shift.site === site)) return [];
  const now = Date.now();
  const [sites, closures, timeOff] = await Promise.all([
    loadSites(env), loadClosures(env, day, day), loadTimeOff(env, day, day),
  ]);
  if (!openState({ sites, closures }, site, day).open) return [];
  const commenced = shifts.filter(shift => shift.site === site).flatMap(shift => {
    const [first] = shiftPresence(shift, timeOff);
    return first ? [shiftEndTimestamp({ day, end: first.from }) * 1000] : [];
  }).filter(at => at <= now);
  if (!commenced.length) return [];
  // Only return handover IDs. Staff access to the published schedule stays filtered to their own shifts.
  const rows = await env.DB.prepare(`SELECT doc_id FROM docs WHERE collection = ? AND deleted = 0
    AND json_type(data, '$.cleared.at') IS NULL
    AND typeof(data->>'at') IN ('integer', 'real') AND data->>'at' < ?`)
    .bind(prefix + "handover", Math.max(...commenced)).all<{ doc_id: string }>();
  return rows.results.map(row => row.doc_id);
}

export async function meRoutes(r: RotaRequest): Promise<Response | null> {
  const { env, user, route, m, q, mgr, admin, needAdmin, body, links } = r;
  const siteManager = user.role === "manager" || admin;

  if (route === "mine" && m === "GET") {
    const from = q("from") || londonToday();
    if (!isDay(from)) throw invalid("Choose real dates.");
    const to = q("to") || addDays(from, 27);
    if (!isDay(to) || to < from) throw invalid("Choose real dates.");
    if (dateOf(to).getTime() - dateOf(from).getTime() > 92 * 864e5) throw invalid("Ask for up to three months at a time.");
    // Include a published week even when the person has no shifts. Whole weeks are needed
    // for overtime when the chosen dates start or end in the middle of a week.
    const dates = [mondayOf(from), mondayOf(to)];
    const shiftsQuery = env.DB.prepare(
      `SELECT w.week, s.*, ${admin ? "u.name" : "NULL"} AS colleague_name
       FROM rota_weeks w LEFT JOIN rota_shifts s
         ON s.day BETWEEN w.week AND date(w.week, '+6 days') ${admin ? "" : "AND s.user_id = ?3"}
       ${admin ? "LEFT JOIN users u ON u.id = s.user_id AND u.active = 1" : ""}
       WHERE w.week BETWEEN ?1 AND ?2 AND w.published_at IS NOT NULL
       ORDER BY w.week, s.day, s.start, s.site`,
    ).bind(...dates, ...(admin ? [] : [user.id]));
    const [records, contract] = await Promise.all([
      shiftsQuery.all<{ week: string; colleague_name: string | null } & (ShiftRow | { id: null })>(),
      env.DB.prepare(`SELECT p.contract_min, p.contract_max FROM rota_people p
        JOIN users u ON u.id = p.user_id WHERE p.user_id = ? AND u.active = 1`)
        .bind(user.id).first<{ contract_min: number | null; contract_max: number | null }>(),
    ]);

    const weeks = new Set<string>(), mine: Shift[] = [];
    const colleagues = new Map<string, { shift: Shift; name: string | null }[]>();
    for (const row of records.results) {
      weeks.add(row.week);
      if (row.id === null) continue;
      const shift = toShift(row);
      if (shift.userId === user.id) mine.push(shift);
      if (admin) {
        const key = shift.day + "|" + shift.site;
        const list = colleagues.get(key) ?? [];
        list.push({ shift, name: row.colleague_name });
        colleagues.set(key, list);
      }
    }
    const contractMax = contract?.contract_max ?? null;
    const overtimeMinutes = markOvertime(mine, new Map([[user.id, { contractMax }]]));
    const visible = mine.filter(s => s.day >= from && s.day <= to);
    const weekTotals = [...new Set(visible.map(s => mondayOf(s.day)))].map(week => {
      const shifts = mine.filter(s => mondayOf(s.day) === week);
      return { week, hours: hoursFromMinutes(sumWorkedMinutes(shifts)),
        overtime: hoursFromMinutes(shifts.reduce((minutes, s) => minutes + (overtimeMinutes.get(s) ?? 0), 0)) };
    });
    return json({
      from, to, today: londonToday(), published: [...weeks],
      contractMin: contract?.contract_min ?? null, contractMax, weeks: weekTotals,
      shifts: visible.map(s => ({
        ...s, siteName: siteName(s.site),
        others: (colleagues.get(s.day + "|" + s.site) || []).filter(o => o.shift.id !== s.id)
          .map(({ shift: o, name }) => ({ name: o.userId ? name || "Someone" : "Open shift", start: o.start, end: o.end, job: o.job, open: !o.userId, actualStart: o.actualStart, actualEnd: o.actualEnd })),
      })),
    });
  }

  if (route === "today" && m === "GET") {
    const site = q("site") || "";
    if (!SITE_IDS.has(site)) throw invalid("Choose a site from the list.");
    const day = q("day") && isDay(q("day")) ? q("day")! : londonToday();
    const row = await weekRow(env, mondayOf(day));
    if (!row?.published_at) return json({ site, day, published: false, shifts: [], rotaUrl: links.rota });
    const [shifts, people] = await Promise.all([loadShifts(env, day, day), loadPeople(env)]);
    const handover = q("handover") === "1" && day === londonToday() ? await carriedHandovers(env, site, day, shifts) : null;
    return json({
      site, day, published: true, rotaUrl: links.rota, ...(handover ? { carriedHandovers: handover } : {}),
      shifts: shifts.filter((s) => s.site === site).map((s) => visibleShift(s, user)).filter((s): s is NonNullable<typeof s> => s !== null).map((s) => ({
        name: s.userId ? people.get(s.userId)?.name || "Someone" : null, me: s.userId === user.id, open: !s.userId,
        start: s.start, end: s.end, job: s.job, actualStart: s.actualStart, actualEnd: s.actualEnd,
      })),
    });
  }

  if (route === "me" && m === "GET") {
    const [p, offs, reqs, appr, mail, leavePolicy] = await Promise.all([
      env.DB.prepare("SELECT * FROM rota_people WHERE user_id = ?").bind(user.id).first<{ contract_min: number | null; contract_max: number | null; sites: string; pattern: string; primary_site: string | null }>(),
      env.DB.prepare("SELECT id, user_id, from_day, to_day, reason, status, decided_at, kind, version, from_time, to_time FROM rota_time_off WHERE user_id = ? AND to_day >= ? ORDER BY from_day")
        .bind(user.id, addDays(londonToday(), -30)).all<any>(),
      env.DB.prepare("SELECT * FROM rota_requests WHERE (from_user = ? OR to_user = ? OR taker = ?) AND created_at > ? ORDER BY created_at DESC LIMIT 100")
        .bind(user.id, user.id, user.id, nowMs() - 60 * 864e5).all<ReqRow>(),
      approvers(env),
      env.DB.prepare("SELECT email, email_prefs FROM users WHERE id = ?").bind(user.id).first<{ email: string | null; email_prefs: string }>(),
      policy(env),
    ]);
    return json({
      holidayManagement: leavePolicy.settings.enabled,
      user: { id: user.id, name: user.name, role: user.role, manager: mgr, admin, siteManager }, links, today: londonToday(), approvers: appr,
      contractMin: p?.contract_min ?? null, contractMax: p?.contract_max ?? null, contractHours: p?.contract_max ?? null, sites: parseJson(p?.sites, []), primarySite: p?.primary_site || null, pattern: parseJson(p?.pattern, {}),
      timeOff: offs.results.map((t) => ({ id: t.id, from: t.from_day, to: t.to_day, reason: t.reason, status: t.status, decidedAt: t.decided_at, kind:t.kind, version:t.version,fromTime:t.from_time,toTime:t.to_time })),
      requests: await visibleRequests(env, reqs.results, user),
      // Rota emails: their address (set by an admin) and which emails they get, which they choose themselves.
      email: { address: mail?.email || null, prefs: prefsOf(mail?.email_prefs), ready: emailReady(env), ...(siteManager ? { weeklySites: weeklySitesOf(mail?.email_prefs) } : {}) },
    });
  }

  // {prefs?: {published?, changed?, requests?, open?, weekly?}, weeklySites?: [siteIds]}. Managers may choose
  // their own business-summary preferences; the sender separately restricts employee-private content.
  if (route === "me/emails" && m === "PUT") {
    const b = await body();
    if (!siteManager && (b.weeklySites !== undefined || (b.prefs && Object.hasOwn(b.prefs, "weekly")))) throw denied("The Monday summary is for managers and admins.");
    return json(await savePrefs(env, user.id, { prefs: b.prefs ?? {}, weeklySites: b.weeklySites }));
  }

  // The private staff profile (src/profile.ts): only ever the signed-in person's own.
  if (route === "me/profile" && m === "GET") {
    const row = await profileRow(env, user.id);
    return json({ profile: row ? profileView(row) : null });
  }
  if (route === "me/profile" && m === "PUT") {
    const b = await body();
    const { changed, profile } = await saveOwnProfile(env, user, b);
    if (changed.length) {
      const work = tellAdmins(env, r.exec, r.mailLinks, user, changed).catch(() => {});
      if (r.exec) r.exec.waitUntil(work); else await work;
    }
    return json({ profile, changed });
  }

  if (route === "me/availability" && m === "PUT") {
    needAdmin();
    const b = await body();
    const { pattern, sites, primarySite } = await saveRotaPerson(env, user.id, {
      primarySite: "primarySite" in b ? checkPrimarySite(b.primarySite) : undefined,
      pattern: checkPattern(b.pattern),
      sites: checkSites(b.sites),
    });
    return json({ pattern, sites, primarySite });
  }

  return null;
}
