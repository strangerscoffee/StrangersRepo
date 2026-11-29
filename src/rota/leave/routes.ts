// Staff receive their own balances/absence records. A separate allowlist exposes only approved holiday names/dates.
import { newId } from "../../auth";
import { ApiError, Env, invalid, json } from "../../http";
import { activeUser, touchWeek } from "../load";
import { RotaRequest, SITE_IDS } from "../types";
import { actor, leaveDatesChanged, timeOffDecided } from "../../email/rota";
import { addDays, conflict, denied, isDay, isTime, londonToday, mondayOf, notFound, text } from "../util";
import { AllowanceRow, LEAVE_TYPES, LeaveDay, LeaveKind, LeaveRow, allowanceData, allowanceInput, allowances, amount, balance, chargeDays, chargedDays, commitLeave, dates, enoughBalance, event, leaveView, leaveViews, ownLeave, policy, policyInput, range, requireVersion, revision, units } from "./model";
import { calendarRules, checkCalendar, employeeSites } from "./rules";
import { accrualRoutes } from "./accrual";
import { nextYearRoutes } from "./nextYear";
import { holidayStatus, ownHolidayStatus } from "./notify";
import { addMonths } from "./accrualMath";
const canRequest = (kind: string) => kind === "annual" || kind === "unpaid";
const writeWeeks = (r: RotaRequest, from: string, to: string) => [...new Set(dates(from, to).map(mondayOf))].map(w => touchWeek(r.env, w));
async function person(r: RotaRequest, id: unknown) {
    if (id !== undefined && id !== r.user.id)
        r.needAdmin();
    return id === undefined || id === r.user.id ? r.user.id : activeUser(r.env, id);
}
/** An admin's exception to a blackout or full day: only admins, only with a reason (kept in the leave events). */
function override(r: RotaRequest, b: any) {
    if (b.overrideBlocked !== true)
        return false;
    if (!r.admin)
        throw denied("Only an admin can book holiday on a blocked day.");
    if (!text(b.overrideReason, "Reason for the exception", 300))
        throw invalid("Say why you're making an exception to the blocked day.");
    return true;
}
async function prepare(r: RotaRequest, b: any, uid: string, exclude?: string, allowOpeningCoverage = false) {
    const { from, to } = range(b.from, b.to), kind = b.kind ?? "annual";
    if (!Object.hasOwn(LEAVE_TYPES, kind) || kind === "legacy")
        throw invalid("Choose an absence type.");
    if (!r.admin && !canRequest(kind))
        throw denied("Only an admin can record this type of absence.");
    if (!r.admin && from < londonToday())
        throw invalid("Ask an admin to record absence that has already started.");
    const { settings } = await policy(r.env);
    if (!settings.enabled)
        throw conflict("Holiday management is awaiting admin setup.");
    const portion = b.portion ?? 1;
    if (portion !== 1 && portion !== 0.5)
        throw invalid("Choose a full or half day.");
    const fromTime = portion === 0.5 ? b.fromTime : null, toTime = portion === 0.5 ? b.toTime : null;
    if (portion === 0.5 && (from !== to || !isTime(fromTime) || !isTime(toTime) || toTime <= fromTime))
        throw invalid("A half day needs one date and the actual start and finish of the absence.");
    const overlap = await r.env.DB.prepare("SELECT id FROM rota_time_off WHERE user_id=? AND id<>? AND status IN ('requested','approved') AND from_day<=? AND to_day>=? AND (? IS NULL OR from_time IS NULL OR (from_time<? AND to_time>?)) LIMIT 1").bind(uid, exclude ?? "", to, from, fromTime, toTime, fromTime).first();
    if (overlap)
        throw conflict("There is already an absence request or booking for these dates.");
    let days: LeaveDay[] = [], overridden: { day: string; reasons: string[] }[] = [];
    if (kind === "annual") {
        const rows = await allowances(r.env, uid);
        days = chargeDays(rows, from, to, portion, allowOpeningCoverage);
        enoughBalance(rows, await chargedDays(r.env, uid, exclude), days);
        overridden = await checkCalendar(r.env, from, to, settings, uid, days, exclude, override(r, b));
    }
    const shifts = (await r.env.DB.prepare("SELECT id,day,site,start,end FROM rota_shifts WHERE user_id=? AND day BETWEEN ? AND ? ORDER BY day,start").bind(uid, from, to).all()).results;
    return { uid, from, to, fromTime, toTime, kind: kind as LeaveKind, reason: text(b.reason, "Private note", 200), days, overridden, shifts: shifts.filter((s: any) => !fromTime || (s.start < toTime && s.end > fromTime)) };
}
export async function createLeave(r: RotaRequest, b: any) {
    const uid = await person(r, b.userId), ver = await revision(r.env);
    const key = b.requestKey;
    if (typeof key !== "string" || !/^[\w-]{8,100}$/.test(key))
        throw invalid("Send a valid request key so this absence cannot be saved twice.");
    const payload = JSON.stringify({ from: b.from, to: b.to, kind: b.kind ?? "annual", portion: b.portion ?? 1, fromTime: b.fromTime ?? null, toTime: b.toTime ?? null, reason: typeof b.reason === "string" ? b.reason.trim() : "", approved: r.admin && b.approved === true, expectedCharges: b.expectedCharges ?? null });
    const previous = await r.env.DB.prepare("SELECT * FROM rota_time_off WHERE user_id=? AND request_key=?").bind(uid, key).first<LeaveRow>();
    if (previous) {
        if (previous.request_payload !== payload)
            throw conflict("This request key was already used for different dates or details.");
        return json({ absence: await leaveView(r.env, previous), replayed: true });
    }
    const p = await prepare(r, b, uid);
    if (p.kind === "annual" && JSON.stringify(b.expectedCharges) !== JSON.stringify(p.days.map(d => ({ day: d.day, amount: amount(d.units), unit: d.unit, year: d.year_start }))))
        throw conflict("The holiday charge changed or has not been reviewed. Review these dates again before submitting.");
    const id = newId(10), now = Date.now();
    const status = r.admin && b.approved === true ? "approved" : "requested";
    await commitLeave(r.env, ver, [
        r.env.DB.prepare("INSERT INTO rota_time_off(id,user_id,from_day,to_day,reason,status,decided_by,decided_at,created_at,kind,version,request_key,request_payload,from_time,to_time) VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?,?,?)").bind(id, uid, p.from, p.to, p.reason, status, status === "approved" ? r.user.id : null, status === "approved" ? now : null, now, p.kind, key, payload, p.fromTime, p.toTime),
        ...p.days.map(d => r.env.DB.prepare("INSERT INTO rota_leave_days(time_off_id,day,units,unit,year_start) VALUES(?,?,?,?,?)").bind(id, d.day, d.units, d.unit, d.year_start)),
        event(r.env, uid, id, "created", r.user.id, { kind: p.kind, status, from: p.from, to: p.to, ...(p.overridden.length ? { overrideBlocked: { reason: text(b.overrideReason, "Reason for the exception", 300), days: p.overridden } } : {}) }),
        ...writeWeeks(r, p.from, p.to),
    ]);
    return json({ absence: await leaveView(r.env, (await ownLeave(r.env, id, r.user.id, r.admin))!), shiftConflicts: p.shifts });
}
export async function decideLeave(r: RotaRequest, id: string, b: any) {
    const ver = await revision(r.env), t = await ownLeave(r.env, id, r.user.id, r.admin);
    if (!t)
        throw notFound("That absence is not available.");
    requireVersion(t.version, b.ifVersion);
    const status = b.status;
    if (status === "cancelled") {
        if (t.covered_opening && !r.admin)
            throw denied("Ask an admin to reconcile this absence with the opening holiday balance.");
        if (!["requested", "approved"].includes(t.status))
            throw conflict("That absence is already settled.");
        if (!r.admin && t.status === "approved" && t.from_day < londonToday())
            throw denied("Ask an admin to change absence that has started.");
        if (!r.admin && t.kind !== "annual" && t.kind !== "unpaid")
            throw denied("An admin manages this absence record.");
    }
    else if (status === "approved" || status === "declined") {
        r.needAdmin();
        if (t.status !== "requested")
            throw conflict("That absence is already settled.");
    }
    else
        throw invalid("Choose approve, decline or cancel.");
    let days = (await r.env.DB.prepare("SELECT * FROM rota_leave_days WHERE time_off_id=?").bind(id).all<LeaveDay>()).results, overridden: { day: string; reasons: string[] }[] = [];
    let kind = t.kind;
    // Existing unclassified leave remains private and consumes no invented allowance. Admins explicitly classify it.
    if (status === "approved" && kind === "legacy") {
        const { settings } = await policy(r.env);
        if (settings.enabled) {
            if (!b.kind || b.kind === "legacy")
                throw invalid("Classify this existing time off as annual, sick, unpaid or unauthorised before approving it.");
            const p = await prepare(r, { from: t.from_day, to: t.to_day, kind: b.kind, reason: t.reason }, t.user_id, id, b.coveredByOpening === true);
            kind = p.kind;
            days = p.days;
            overridden = p.overridden;
        }
    }
    if (status === "approved" && kind === "annual") {
        const { settings } = await policy(r.env);
        enoughBalance(await allowances(r.env, t.user_id), await chargedDays(r.env, t.user_id, id), days);
        overridden = await checkCalendar(r.env, t.from_day, t.to_day, settings, t.user_id, days, id, override(r, b));
    }
    const stmts = [r.env.DB.prepare("UPDATE rota_time_off SET status=?,kind=?,covered_opening=?,version=version+1,decided_by=?,decided_at=? WHERE id=?").bind(status, kind, t.covered_opening || (t.kind === "legacy" && kind === "annual" && b.coveredByOpening === true ? 1 : 0), r.user.id, Date.now(), id)];
    if (t.kind === "legacy" && kind !== "legacy")
        stmts.push(...days.map(d => r.env.DB.prepare("INSERT INTO rota_leave_days(time_off_id,day,units,unit,year_start) VALUES(?,?,?,?,?)").bind(id, d.day, d.units, d.unit, d.year_start)));
    await commitLeave(r.env, ver, [...stmts, event(r.env, t.user_id, id, status, r.user.id, { from: t.from_day, to: t.to_day, kind, ...(overridden.length ? { overrideBlocked: { reason: text(b.overrideReason, "Reason for the exception", 300), days: overridden } } : {}) }), ...writeWeeks(r, t.from_day, t.to_day)]);
    if (status === "approved" || status === "declined")
        await timeOffDecided(r.env, r.exec, r.mailLinks, t, status === "approved", await actor(r.env, r.user)).catch(() => { });
    return json({ absence: await leaveView(r.env, (await ownLeave(r.env, id, r.user.id, r.admin))!) });
}
export async function leaveRoutes(r: RotaRequest): Promise<Response | null> {
    const { env, route, m, q, seg, user } = r;
    if (!route.startsWith("leave/"))
        return null;
    const accrual = await accrualRoutes(r);
    if (accrual)
        return accrual;
    const nextYear = await nextYearRoutes(r);
    if (nextYear)
        return nextYear;
    if (route === "leave/dashboard" && m === "GET") {
        const uid = await person(r, q("userId") ?? undefined);
        const [p, rows, days, absences, legacy] = await Promise.all([
            policy(env), allowances(env, uid), chargedDays(env, uid),
            env.DB.prepare("SELECT * FROM rota_time_off WHERE user_id=? ORDER BY from_day DESC LIMIT 300").bind(uid).all<LeaveRow>(),
            env.DB.prepare("SELECT COUNT(*) AS n FROM rota_time_off WHERE user_id=? AND kind='legacy' AND status IN ('requested','approved')").bind(uid).first<{
                n: number;
            }>(),
        ]);
        const today = londonToday();
        const balances = rows.map(row => balance(row, days, today));
        const [takeBy, history] = await Promise.all([
            ownHolidayStatus(env, uid, balances.find(b => b.from <= today && today <= b.to), today),
            leaveViews(env, absences.results),
        ]);
        return json({ today, userId: uid, takeBy, enabled: p.settings.enabled, yearStart: p.settings.yearStart, bankHolidayPolicy: p.settings.bankHolidayPolicy, balances, absences: history, legacyCount: legacy?.n ?? 0, types: Object.entries(LEAVE_TYPES).filter(([k]) => k !== "legacy" && (r.admin || canRequest(k))).map(([id, label]) => ({ id, label })) });
    }
    // Recording an absence for someone (the owner's request, 25 Nov 2026): who else is off on or around the dates being
    // chosen, the same as Review absence shows. Admins only; the person's own bookings are left out.
    if (route === "leave/team-off" && m === "GET") {
        r.needAdmin();
        const uid = await activeUser(env, q("userId")), from = q("from"), to = q("to");
        if (!isDay(from) || !isDay(to) || to < from || dates(from, to).length > 62)
            throw invalid("Choose a first and last day up to two months apart.");
        return json({ teamOff: await teamOff(env, { user_id: uid, from_day: from, to_day: to }) });
    }
    if (route === "leave/calendar" && m === "GET") {
        const { from, to } = range(q("from"), q("to"), 93);
        const [{ settings }, sites, bookings] = await Promise.all([
            policy(env), employeeSites(env, user.id),
            env.DB.prepare("SELECT u.name,t.user_id,t.from_day,t.to_day,t.kind FROM rota_time_off t JOIN users u ON u.id=t.user_id WHERE t.kind IN ('annual','unpaid') AND t.status='approved' AND u.active=1 AND t.from_day<=? AND t.to_day>=? ORDER BY t.from_day,u.name_key").bind(to, from).all<{
                name: string;
                user_id: string;
                from_day: string;
                to_day: string;
                kind: "annual" | "unpaid";
            }>(),
        ]);
        const rows = bookings.results;
        // Explicit, narrow exception to employee privacy (the owner's decision, 17 Nov 2026): names, dates and whether it's
        // holiday or unpaid leave, for approved annual and unpaid leave only. Never reasons, times, sickness or other absence.
        return json({ from, to, enabled: settings.enabled, holidays: rows.flatMap(t => dates(t.from_day < from ? from : t.from_day, t.to_day > to ? to : t.to_day).map(day => ({ name: t.name, day, mine: t.user_id === user.id, kind: t.kind }))),
            // Each approved booking once, with its own first and last day (the Days and People views show whole stretches).
            runs: rows.map(t => ({ name: t.name, mine: t.user_id === user.id, kind: t.kind, from: t.from_day, to: t.to_day })), days: await calendarRules(env, from, to, settings, sites) });
    }
    if (seg[1] === "requests" && seg.length === 3 && m === "GET") {
        const t = await ownLeave(env, seg[2], user.id, r.admin);
        if (!t)
            throw notFound("That absence is not available.");
        const [rows, days, shifts] = await Promise.all([allowances(env, t.user_id), chargedDays(env, t.user_id), env.DB.prepare("SELECT id,day,site,start,end FROM rota_shifts WHERE user_id=? AND day BETWEEN ? AND ? ORDER BY day,start").bind(t.user_id, t.from_day, t.to_day).all<{
                id: string;
                day: string;
                site: string;
                start: string;
                end: string;
            }>()]);
        return json({ absence: await leaveView(env, t), balances: rows.filter(a => a.from_day <= t.to_day && a.to_day >= t.from_day).map(a => balance(a, days)), shiftConflicts: shifts.results.filter(s => !t.from_time || !t.to_time || (s.start < t.to_time && s.end > t.from_time)),
            ...(r.admin ? { teamOff: await teamOff(env, t) } : {}) });
    }
    if (route === "leave/preview" && m === "POST") {
        const b = await r.body(), uid = await person(r, b.userId), p = await prepare(r, b, uid);
        return json({ from: p.from, to: p.to, kind: p.kind, days: p.days.map(d => ({ day: d.day, amount: amount(d.units), unit: d.unit, year: d.year_start })), shiftConflicts: p.shifts });
    }
    if (route === "leave/requests" && m === "POST")
        return createLeave(r, await r.body());
    if (seg[1] === "requests" && seg.length === 3 && m === "PATCH")
        return decideLeave(r, seg[2], await r.body());
    // Every remaining route is private employee administration; check before parsing IDs or returning data.
    r.needAdmin();
    if (seg[1] === "requests" && seg[3] === "dates" && seg.length === 4 && m === "POST")
        return changeDates(r, seg[2], await r.body());
    if (seg[1] === "requests" && seg[3] === "classify" && seg.length === 4 && m === "PATCH") {
        const ver = await revision(env), b = await r.body(), t = await ownLeave(env, seg[2], user.id, true);
        if (!t)
            throw notFound("That absence is not available.");
        requireVersion(t.version, b.ifVersion);
        if (t.kind !== "legacy" || t.status !== "approved")
            throw conflict("Only an existing approved, unclassified absence needs this reconciliation.");
        if (!b.kind || b.kind === "legacy" || !Object.hasOwn(LEAVE_TYPES, b.kind))
            throw invalid("Choose the original absence type explicitly.");
        const why = text(b.changeReason, "Reconciliation reason", 300);
        if (!why)
            throw invalid("Record why this historical absence is being classified.");
        let days: LeaveDay[] = [];
        if (b.kind === "annual") {
            const rows = await allowances(env, t.user_id);
            days = chargeDays(rows, t.from_day, t.to_day, 1, b.coveredByOpening === true);
            enoughBalance(rows, await chargedDays(env, t.user_id, t.id), days);
        }
        await commitLeave(env, ver, [env.DB.prepare("UPDATE rota_time_off SET kind=?,covered_opening=?,version=version+1 WHERE id=?").bind(b.kind, b.kind === "annual" && b.coveredByOpening === true ? 1 : 0, t.id), ...days.map(d => env.DB.prepare("INSERT INTO rota_leave_days(time_off_id,day,units,unit,year_start) VALUES(?,?,?,?,?)").bind(t.id, d.day, d.units, d.unit, d.year_start)), event(env, t.user_id, t.id, "legacy_classified", user.id, { kind: b.kind, reason: why, coveredByOpening: b.coveredByOpening === true })]);
        return json({ absence: await leaveView(env, (await ownLeave(env, t.id, user.id, true))!) });
    }
    if (route === "leave/bank-holidays" && m === "GET") {
        const { from, to } = range(q("from"), q("to"), 366);
        try {
            // The fixed public feed receives no employee identifiers, account data or request dates.
            const response = await fetch("https://www.gov.uk/bank-holidays.json", { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000), cf: { cacheTtl: 3600, cacheEverything: true } });
            if (!response.ok)
                throw new Error("feed unavailable");
            const source = await response.text();
            if (source.length > 131072)
                throw new Error("feed too large");
            const feed = JSON.parse(source), events = feed?.["england-and-wales"]?.events;
            if (!Array.isArray(events))
                throw new Error("invalid feed");
            const holidays = events.filter((e: any) => isDay(e?.date) && e.date >= from && e.date <= to && typeof e.title === "string").map((e: any) => ({ day: e.date, title: e.title.slice(0, 120) }));
            return json({ region: "England and Wales", source: "https://www.gov.uk/bank-holidays", holidays });
        }
        catch {
            throw new ApiError(503, "unavailable", "The government bank-holiday calendar is unavailable. Your form is unchanged; enter dates manually or try again later.");
        }
    }
    if (route === "leave/admin" && m === "GET") {
        const p = await policy(env), today = londonToday();
        const people = (await env.DB.prepare("SELECT id,name FROM users WHERE active=1 ORDER BY name_key").all<{
            id: string;
            name: string;
        }>()).results;
        const rows = (await env.DB.prepare("SELECT * FROM rota_time_off WHERE status='requested' ORDER BY from_day").all<LeaveRow>()).results;
        const blocks = (await env.DB.prepare("SELECT id,from_day AS 'from',to_day AS 'to',site,title,version FROM rota_leave_blocks ORDER BY from_day DESC LIMIT 300").all()).results;
        const configured = new Set((await env.DB.prepare("SELECT DISTINCT user_id FROM rota_leave_allowances WHERE from_day<=? AND to_day>=?").bind(today, today).all<{
            user_id: string;
        }>()).results.map(a => a.user_id));
        const requestViews = await leaveViews(env, rows);
        return json({ settings: p.settings, version: p.version, people, requests: requestViews.map(t => ({ ...t, name: people.find(p => p.id === t.userId)?.name ?? "Inactive employee" })), blocks, setup: people.map(p => ({ userId: p.id, name: p.name, configured: configured.has(p.id) })) });
    }
    if (route === "leave/settings" && m === "PUT") {
        const ver = await revision(env), b = await r.body(), old = await policy(env);
        requireVersion(old.version, b.ifVersion);
        const settings = policyInput(b);
        await commitLeave(env, ver, [env.DB.prepare("INSERT INTO rota_leave_settings(id,data,version,updated_at,updated_by) VALUES(1,?,1,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,version=rota_leave_settings.version+1,updated_at=excluded.updated_at,updated_by=excluded.updated_by").bind(JSON.stringify(settings), Date.now(), user.id), event(env, null, null, "policy_updated", user.id, { before: old.settings, after: settings })]);
        return json(await policy(env));
    }
    if (route === "leave/allowances" && m === "PUT") {
        const ver = await revision(env), b = await r.body(), uid = await activeUser(env, b.userId), { from, to } = range(b.from, b.to, 366);
        const rows = await allowances(env, uid), old = rows.find(a => a.from_day === from);
        requireVersion(old?.version ?? 0, b.ifVersion);
        if (rows.some(a => a.from_day !== from && a.from_day <= to && a.to_day >= from))
            throw conflict("Leave years for this employee cannot overlap.");
        const value = allowanceInput(b, from, to);
        value.credits = old ? (allowanceData(old).credits ?? []) : [];
        // Holiday added for extra hours stays with the year (it's reversed through its own route, with a reason).
        value.accruals = old ? (allowanceData(old).accruals ?? []) : [];
        const reason = text(b.changeReason, "Reason for this allowance change", 300);
        if (!reason)
            throw invalid("Record why this allowance is being set or changed.");
        const allDays = (await env.DB.prepare("SELECT d.*,t.status FROM rota_leave_days d JOIN rota_time_off t ON t.id=d.time_off_id WHERE t.user_id=? AND d.year_start=?").bind(uid, from).all<LeaveDay>()).results;
        if (old && (allDays.length || (allowanceData(old).credits ?? []).length) && (allowanceData(old).unit !== value.unit || old.to_day !== to))
            throw conflict("A leave year with booking history cannot change its unit or dates. Create the next year separately.");
        if (value.credits.some(c => !value.bankHolidays.includes(c.day)))
            throw conflict("Keep bank holidays with a worked-day credit in this year\'s audit history.");
        if (allDays.some(d => value.openingAsOf && d.day <= value.openingAsOf && ["requested", "approved"].includes(d.status ?? "")))
            throw conflict("The opening used balance overlaps recorded leave. Reconcile the records first.");
        const row: AllowanceRow = { user_id: uid, from_day: from, to_day: to, data: JSON.stringify(value), version: (old?.version ?? 0) + 1, updated_at: Date.now(), updated_by: user.id };
        if (balance(row, allDays).available < 0)
            throw conflict("This allowance would be less than the holiday already used, booked or reserved by pending requests.");
        await commitLeave(env, ver, [env.DB.prepare("INSERT INTO rota_leave_allowances(user_id,from_day,to_day,data,version,updated_at,updated_by) VALUES(?,?,?,?,1,?,?) ON CONFLICT(user_id,from_day) DO UPDATE SET to_day=excluded.to_day,data=excluded.data,version=rota_leave_allowances.version+1,updated_at=excluded.updated_at,updated_by=excluded.updated_by").bind(uid, from, to, row.data, Date.now(), user.id), event(env, uid, null, "allowance_updated", user.id, { from, to, reason, before: old ? allowanceData(old) : null, after: value })]);
        return json({ balance: balance(row, allDays) });
    }
    if (route === "leave/credits" && m === "POST") {
        const ver = await revision(env), b = await r.body(), uid = await activeUser(env, b.userId), rows = await allowances(env, uid), row = rows.find(a => a.from_day === b.year);
        if (!row)
            throw notFound("Set this employee's leave year first.");
        const a = allowanceData(row), { settings } = await policy(env);
        if (settings.bankHolidayPolicy !== "credit-worked")
            throw conflict("Confirm that worked bank holidays earn an extra day before adding credits. Inclusive allowances must not be credited twice.");
        if (!a.bankHolidayEligible)
            throw conflict("This employee's contract has not been marked eligible for worked-bank-holiday credits.");
        if (!isDay(b.day) || b.day < row.from_day || b.day > row.to_day || b.day > londonToday())
            throw invalid("Choose the bank holiday already worked, within this leave year.");
        const key = "bank-holiday:" + b.day, previous = (a.credits ?? []).find(c => c.key === key && !c.reversedAt);
        if (previous)
            return json({ balance: balance(row, await chargedDays(env, uid)), replayed: true });
        requireVersion(row.version, b.ifVersion);
        const reason = text(b.reason, "Confirmation that the bank holiday was worked", 300);
        if (!reason || b.confirmWorked !== true)
            throw invalid("Confirm the employee worked this bank holiday and record the reason for the credit.");
        if (a.unit !== "days")
            throw invalid("Bank-holiday day credits require an allowance tracked in days.");
        if (!(a.bankHolidays ?? []).includes(b.day))
            throw conflict("This bank holiday is not reserved in this employee\'s inclusive allowance. Review the allowance first to avoid crediting an extra day twice.");
        const booked = await env.DB.prepare("SELECT t.id FROM rota_time_off t WHERE t.user_id=? AND t.status IN (\'requested\',\'approved\') AND t.from_day<=? AND t.to_day>=? LIMIT 1").bind(uid, b.day, b.day).first();
        if (booked)
            throw conflict("An absence is still booked or requested on this date. Resolve it before confirming the bank holiday was worked.");
        a.credits = [...(a.credits ?? []), { key, day: b.day, units: 100, reason, at: Date.now() }];
        await commitLeave(env, ver, [env.DB.prepare("UPDATE rota_leave_allowances SET data=?,version=version+1,updated_at=?,updated_by=? WHERE user_id=? AND from_day=?").bind(JSON.stringify(a), Date.now(), user.id, uid, row.from_day), event(env, uid, null, "bank_holiday_credited", user.id, { year: row.from_day, day: b.day, days: 1, reason })]);
        return json({ balance: balance({ ...row, data: JSON.stringify(a), version: row.version + 1 }, await chargedDays(env, uid)) });
    }
    if (route === "leave/credits/reverse" && m === "POST") {
        const ver = await revision(env), b = await r.body(), uid = await activeUser(env, b.userId), rows = await allowances(env, uid), row = rows.find(a => a.from_day === b.year);
        if (!row)
            throw notFound("That leave year is not available.");
        requireVersion(row.version, b.ifVersion);
        const a = allowanceData(row), credit = (a.credits ?? []).find(c => c.day === b.day && !c.reversedAt), reason = text(b.reason, "Reason for the correction", 300);
        if (!credit)
            throw conflict("There is no active bank-holiday credit for that date.");
        if (!reason)
            throw invalid("Record why this worked-bank-holiday credit is being reversed.");
        credit.reversedAt = Date.now();
        credit.reversalReason = reason;
        const days = await chargedDays(env, uid), updated = { ...row, data: JSON.stringify(a), version: row.version + 1 };
        if (balance(updated, days).available < 0)
            throw conflict("Reversing this credit would use holiday already booked or pending. Reconcile those requests or the allowance first.");
        await commitLeave(env, ver, [env.DB.prepare("UPDATE rota_leave_allowances SET data=?,version=version+1,updated_at=?,updated_by=? WHERE user_id=? AND from_day=?").bind(updated.data, Date.now(), user.id, uid, row.from_day), event(env, uid, null, "bank_holiday_credit_reversed", user.id, { year: row.from_day, day: b.day, reason })]);
        return json({ balance: balance(updated, days) });
    }
    if (route === "leave/blocks" && m === "POST") {
        const ver = await revision(env), b = await r.body(), { from, to } = range(b.from, b.to, 366), site = b.site || null, title = text(b.title, "Staff-visible blackout label", 120);
        if (site && !SITE_IDS.has(site))
            throw invalid("Choose a site or all sites.");
        if (!title)
            throw invalid("Add a short label staff can see.");
        const id = newId(10);
        await commitLeave(env, ver, [env.DB.prepare("INSERT INTO rota_leave_blocks(id,from_day,to_day,site,title,version,updated_at,updated_by) VALUES(?,?,?,?,?,1,?,?)").bind(id, from, to, site, title, Date.now(), user.id), event(env, null, null, "blackout_created", user.id, { id, from, to, site, title })]);
        return json({ id, version: 1 });
    }
    if (seg[1] === "blocks" && seg.length === 3 && m === "PUT") {
        // Edit a blackout's dates, site or reason (version-checked). Like adding one, it never cancels approved leave.
        const ver = await revision(env), b = await r.body(), { from, to } = range(b.from, b.to, 366), site = b.site || null, title = text(b.title, "Staff-visible blackout label", 120);
        if (site && !SITE_IDS.has(site))
            throw invalid("Choose a site or all sites.");
        if (!title)
            throw invalid("Add a short label staff can see.");
        const old = await env.DB.prepare("SELECT * FROM rota_leave_blocks WHERE id=?").bind(seg[2]).first<{
            id: string;
            from_day: string;
            to_day: string;
            site: string | null;
            title: string;
            version: number;
        }>();
        if (!old)
            throw notFound("That blackout has been removed.");
        requireVersion(old.version, b.ifVersion);
        await commitLeave(env, ver, [env.DB.prepare("UPDATE rota_leave_blocks SET from_day=?,to_day=?,site=?,title=?,version=version+1,updated_at=?,updated_by=? WHERE id=? AND version=?").bind(from, to, site, title, Date.now(), user.id, old.id, old.version), event(env, null, null, "blackout_updated", user.id, { id: old.id, before: { from: old.from_day, to: old.to_day, site: old.site, title: old.title }, after: { from, to, site, title } })]);
        return json({ id: old.id, version: old.version + 1 });
    }
    if (seg[1] === "blocks" && seg.length === 3 && m === "DELETE") {
        const ver = await revision(env), b = await r.body(), old = await env.DB.prepare("SELECT * FROM rota_leave_blocks WHERE id=?").bind(seg[2]).first<{
            version: number;
        }>();
        if (!old)
            throw notFound("That blackout has already been removed.");
        requireVersion(old.version, b.ifVersion);
        await commitLeave(env, ver, [env.DB.prepare("DELETE FROM rota_leave_blocks WHERE id=?").bind(seg[2]), event(env, null, null, "blackout_removed", user.id, old)]);
        return json({ ok: true });
    }
    if (route === "leave/take-by" && m === "GET") {
        // Everyone's holiday left to take this leave year, the deadline, and the reminders they've had (admins only).
        const people = (await holidayStatus(env)).map(({ sentStages, ...p }) => p);
        return json({ today: londonToday(), people });
    }
    if (route === "leave/year-end" && m === "GET") {
        // Leave years that ended in the last four months: holiday not taken, which reminders were accepted, and
        // sickness (both bear on whether the law carries holiday over). Nothing carries over unless an admin says so.
        const today = londonToday(), since = addMonths(today, -4);
        const rows = (await env.DB.prepare("SELECT a.*, u.name FROM rota_leave_allowances a JOIN users u ON u.id = a.user_id WHERE u.active = 1 AND a.to_day < ? AND a.to_day >= ? ORDER BY u.name_key").bind(today, since).all<AllowanceRow & { name: string }>()).results;
        const people = [];
        for (const row of rows) {
            const days = await chargedDays(env, row.user_id), b = balance(row, days, row.to_day);
            if (b.available <= 0)
                continue;
            const [notices, sick, next] = await Promise.all([
                env.DB.prepare("SELECT stage, data FROM rota_leave_notices WHERE user_id = ? AND year_from = ?").bind(row.user_id, row.from_day).all<{ stage: string; data: string }>(),
                env.DB.prepare("SELECT from_day, to_day FROM rota_time_off WHERE user_id = ? AND kind = 'sick' AND status = 'approved' AND from_day <= ? AND to_day >= ?").bind(row.user_id, row.to_day, row.from_day).all<{ from_day: string; to_day: string }>(),
                env.DB.prepare("SELECT * FROM rota_leave_allowances WHERE user_id = ? AND from_day = ?").bind(row.user_id, addDays(row.to_day, 1)).first<AllowanceRow>(),
            ]);
            const told = notices.results.filter(n => { try { return JSON.parse(n.data).emailed === "accepted"; } catch { return false; } }).map(n => n.stage);
            const missing = ["three", "two", "final"].filter(s => !told.includes(s));
            const sickDays = sick.results.reduce((n, t) => n + dates(t.from_day < row.from_day ? row.from_day : t.from_day, t.to_day > row.to_day ? row.to_day : t.to_day).length, 0);
            people.push({ userId: row.user_id, name: row.name, year: { from: row.from_day, to: row.to_day }, left: b.available, reminded: told, missing, sickDays, next: next ? { from: next.from_day, carry: amount(allowanceData(next).carry), version: next.version } : null });
        }
        return json({ today, people });
    }
    if (route === "leave/carry" && m === "POST") {
        // An admin agrees to carry holiday into the next leave year (or the law requires it): sets that year's carry-over.
        const ver = await revision(env), b = await r.body(), uid = await activeUser(env, b.userId);
        const ended = await env.DB.prepare("SELECT * FROM rota_leave_allowances WHERE user_id = ? AND from_day = ?").bind(uid, String(b.year ?? "")).first<AllowanceRow>();
        if (!ended || ended.to_day >= londonToday())
            throw notFound("Choose a leave year that has ended.");
        const next = await env.DB.prepare("SELECT * FROM rota_leave_allowances WHERE user_id = ? AND from_day = ?").bind(uid, addDays(ended.to_day, 1)).first<AllowanceRow>();
        if (!next)
            throw conflict("Set up the next leave year first: the carried-over holiday goes into it.");
        requireVersion(next.version, b.ifVersion);
        const left = Math.round(balance(ended, await chargedDays(env, uid), ended.to_day).available * 100), n = units(b.days, "Days to carry over");
        if (n > left)
            throw invalid("You can carry over at most the holiday that wasn't taken.");
        const reason = text(b.reason, "Reason for carrying holiday over", 300);
        if (!reason)
            throw invalid("Say why this holiday carries over (for example, off sick, or agreed with the employee).");
        const a = allowanceData(next), before = a.carry;
        a.carry = n;
        const updated = { ...next, data: JSON.stringify(a), version: next.version + 1 };
        if (balance(updated, await chargedDays(env, uid)).available < 0)
            throw conflict("That would leave less holiday than is already booked or requested next year.");
        await commitLeave(env, ver, [env.DB.prepare("UPDATE rota_leave_allowances SET data = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE user_id = ? AND from_day = ? AND version = ?").bind(updated.data, Date.now(), user.id, uid, next.from_day, next.version), event(env, uid, null, "carry_over_agreed", user.id, { from: ended.from_day, into: next.from_day, before: before / 100, days: n / 100, reason })]);
        return json({ ok: true, carry: n / 100 });
    }
    if (route === "leave/events" && m === "GET") {
        const uid = await activeUser(env, q("userId"));
        return json({ events: (await env.DB.prepare("SELECT action,at,by_user,data FROM rota_leave_events WHERE user_id=? ORDER BY at DESC LIMIT 200").bind(uid).all()).results });
    }
    return null;
}

/** Admins reviewing an absence (the owner's request, 18 Nov 2026): everyone else's approved holiday and unpaid leave that
 *  overlaps it, or falls within NEARBY_DAYS either side, so team availability can be judged before deciding. Overlapping
 *  bookings carry the days they share; nearby ones how many days before or after. Admin-only: never sent to staff. */
export const NEARBY_DAYS = 7;
export async function teamOff(env: Env, t: { user_id: string; from_day: string; to_day: string }) {
    const from = addDays(t.from_day, -NEARBY_DAYS), to = addDays(t.to_day, NEARBY_DAYS);
    const rows = (await env.DB.prepare("SELECT t.id,u.name,t.kind,t.from_day,t.to_day,t.from_time,t.to_time FROM rota_time_off t JOIN users u ON u.id=t.user_id WHERE t.kind IN ('annual','unpaid') AND t.status='approved' AND u.active=1 AND t.user_id<>? AND t.from_day<=? AND t.to_day>=? ORDER BY t.from_day,u.name_key").bind(t.user_id, to, from).all<{
        id: string; name: string; kind: "annual" | "unpaid"; from_day: string; to_day: string; from_time: string | null; to_time: string | null;
    }>()).results;
    const gap = (a: string, b: string) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 864e5);
    return rows.map(o => {
        const overlaps = o.from_day <= t.to_day && o.to_day >= t.from_day;
        return { name: o.name, kind: o.kind, from: o.from_day, to: o.to_day, partDay: !!(o.from_time && o.to_time), overlaps,
            ...(overlaps ? { shared: { from: o.from_day > t.from_day ? o.from_day : t.from_day, to: o.to_day < t.to_day ? o.to_day : t.to_day } }
                : o.to_day < t.from_day ? { daysBefore: gap(o.to_day, t.from_day) } : { daysAfter: gap(t.to_day, o.from_day) }) };
    });
}

/** Admins change the dates of a booked or requested absence (the owner's request, 18 Nov 2026): the same booking, its
 *  holiday charge worked out again for the new dates (checked against the balance, blackouts and limits like a new
 *  booking, without counting its own old days), the old dates kept in the leave events, and the person emailed.
 *  `{preview:true}` only works out the new charge. Sickness forms and unclassified or reconciled time off are changed
 *  elsewhere. */
export async function changeDates(r: RotaRequest, id: string, b: any) {
    const ver = await revision(r.env), t = await ownLeave(r.env, id, r.user.id, true);
    if (!t)
        throw notFound("That absence is not available.");
    if (!["requested", "approved"].includes(t.status))
        throw conflict("Only a pending or booked absence can have its dates changed.");
    if (t.kind === "legacy")
        throw conflict("Classify this existing time off before changing its dates.");
    if (t.covered_opening)
        throw conflict("This absence is part of the opening holiday balance; change it there instead.");
    if (t.kind === "sick" && await r.env.DB.prepare("SELECT 1 FROM rota_sickness WHERE time_off_id=? LIMIT 1").bind(id).first().catch(() => null))
        throw conflict("This came from a sickness form. Change it in Sickness instead.");
    const p = await prepare(r, { ...b, kind: t.kind, reason: t.reason }, t.user_id, id);
    const charges = p.days.map(d => ({ day: d.day, amount: amount(d.units), unit: d.unit, year: d.year_start }));
    const same = p.from === t.from_day && p.to === t.to_day && (p.fromTime ?? null) === (t.from_time ?? null) && (p.toTime ?? null) === (t.to_time ?? null);
    if (b.preview === true)
        return json({ from: p.from, to: p.to, kind: p.kind, days: charges, shiftConflicts: p.shifts, unchanged: same });
    requireVersion(t.version, b.ifVersion);
    if (same)
        throw invalid("Those are the dates it already has.");
    if (p.kind === "annual" && JSON.stringify(b.expectedCharges) !== JSON.stringify(charges))
        throw conflict("The holiday charge changed or has not been reviewed. Review these dates again before saving.");
    const before = { from: t.from_day, to: t.to_day, fromTime: t.from_time ?? null, toTime: t.to_time ?? null };
    const after = { from: p.from, to: p.to, fromTime: p.fromTime ?? null, toTime: p.toTime ?? null };
    const weeks = [...new Set([...dates(t.from_day, t.to_day), ...dates(p.from, p.to)].map(mondayOf))];
    await commitLeave(r.env, ver, [
        r.env.DB.prepare("UPDATE rota_time_off SET from_day=?,to_day=?,from_time=?,to_time=?,version=version+1 WHERE id=? AND version=?").bind(p.from, p.to, p.fromTime, p.toTime, id, t.version),
        r.env.DB.prepare("DELETE FROM rota_leave_days WHERE time_off_id=?").bind(id),
        ...p.days.map(d => r.env.DB.prepare("INSERT INTO rota_leave_days(time_off_id,day,units,unit,year_start) VALUES(?,?,?,?,?)").bind(id, d.day, d.units, d.unit, d.year_start)),
        event(r.env, t.user_id, id, "dates_changed", r.user.id, { kind: t.kind, status: t.status, before, after, ...(p.overridden.length ? { overrideBlocked: { reason: text(b.overrideReason, "Reason for the exception", 300), days: p.overridden } } : {}) }),
        ...weeks.map(w => touchWeek(r.env, w)),
    ]);
    await leaveDatesChanged(r.env, r.exec, r.mailLinks, t, before, after, await actor(r.env, r.user)).catch(() => { });
    return json({ absence: await leaveView(r.env, (await ownLeave(r.env, id, r.user.id, true))!), shiftConflicts: p.shifts });
}
