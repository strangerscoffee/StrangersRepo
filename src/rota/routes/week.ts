// Rota routes for whole weeks: the week view, copying, publishing, and hours (with the CSV).
import { invalid, json } from "../../http";
import { loadPeople, loadShifts, weekRow } from "../load";
import { ROTA_SITES, RotaRequest } from "../types";
import { weekView } from "../views";
import { addDays, isDay, londonToday, mondayOf } from "../util";
import { applyCopyOrClear, applyPublish, reviewCopyOrClear, reviewPublish } from "../weekReview";
import { planWeek } from "../../email/rota";
import { emailReady } from "../../email/send";
import { isMonth, payrollHours, signPayroll } from "../payroll";
import { hoursFromMinutes, paidMinutes, sumWorkedMinutes } from "../../../public/rota/staffing.js";
import { csvCell } from "../../../public/shared/csv.js";

export async function weekRoutes(r: RotaRequest): Promise<Response | null> {
  const { env, exec, user, route, m, q, needMgr, adminWrite, body, mailLinks } = r;

  if (route === "week" && m === "GET") {
    const start = q("start") || londonToday();
    if (!isDay(start)) throw invalid("Choose a real date.");
    return json(await weekView(env, mondayOf(start), user));
  }

  if ((route === "week/copy" || route === "week/clear") && (m === "GET" || m === "POST")) {
    needMgr();
    const copy = route === "week/copy";
    const b = m === "POST" ? await body() : { from: q("from"), to: q("to"), week: q("week") };
    const start = copy ? b.to : b.week;
    if (!isDay(start) || (copy && !isDay(b.from))) throw invalid("Choose real weeks.");
    const week = mondayOf(start), from = copy ? mondayOf(b.from) : null;
    if (from === week) throw invalid("Choose a different week to copy into.");
    if (addDays(week, 6) <= londonToday()) throw invalid("Choose a week with at least one day after today.");
    return json(m === "GET" ? await reviewCopyOrClear(env, user, week, from)
      : await applyCopyOrClear(env, user, week, from, b.token, b.replace === true, await adminWrite()));
  }

  if (route === "week/publish" && (m === "GET" || m === "POST")) {
    needMgr();
    const b = m === "POST" ? await body() : { week: q("week") };
    if (!isDay(b.week)) throw invalid("Choose a real week.");
    const week = mondayOf(b.week);
    return json(m === "GET" ? await reviewPublish(env, user, week)
      : await applyPublish(env, exec, user, week, b.token, b.email === true, mailLinks, await adminWrite()));
  }

  // Email plan for callers inspecting notification readiness.
  if (route === "week/emails" && m === "GET") {
    needMgr();
    const start = q("week") || "";
    if (!isDay(start)) throw invalid("Choose a real week.");
    const plan = await planWeek(env, mondayOf(start));
    return json({ ready: emailReady(env), first: plan.first, people: plan.people.length, noAddress: plan.noAddress, open: plan.open.length });
  }

  if (route === "hours" && m === "GET") {
    needMgr();
    const month = q("month"), payWeek = q("payWeek");
    if (month !== null || payWeek !== null) {
      if (month !== null && (!isMonth(month) || payWeek !== null)) throw invalid("Choose a real month.");
      if (payWeek !== null && (!isDay(payWeek) || mondayOf(payWeek) !== payWeek)) throw invalid("Choose the Monday of a week.");
      return payrollHours(env, (month ?? payWeek)!, q("format"), q("signoff"));
    }
    const start = q("start") || londonToday();
    if (!isDay(start)) throw invalid("Choose a real date.");
    const week = mondayOf(start);
    const [people, shifts, row] = await Promise.all([loadPeople(env), loadShifts(env, week, addDays(week, 6)), weekRow(env, week)]);
    const ids = new Set([...people.keys(), ...shifts.map((s) => s.userId).filter((x): x is string => !!x)]);
    const extra = await env.DB.prepare("SELECT id, name, role FROM users").all<{ id: string; name: string; role: string }>();
    let total = 0, overtime = 0;
    const rows = [...ids].map((id) => {
      const p = people.get(id) || { ...(extra.results.find((u) => u.id === id) || { id, name: "Someone", role: "" }), contractMin: null, contractMax: null };
      const mine = shifts.filter((s) => s.userId === id);
      const bySite = Object.fromEntries(ROTA_SITES.map((s) => [s.id, hoursFromMinutes(sumWorkedMinutes(mine.filter(x => x.site === s.id)))]));
      const worked = sumWorkedMinutes(mine);
      const over = p.contractMax == null ? 0 : Math.max(0, worked - p.contractMax * 60);
      const short = p.contractMin == null ? 0 : Math.max(0, p.contractMin * 60 - worked);
      total += worked;
      overtime += over;
      return { userId: id, name: p.name, role: p.role, contractMin: p.contractMin, contractMax: p.contractMax, contractHours: p.contractMax,
        plannedHours: hoursFromMinutes(mine.reduce((minutes, s) => minutes + paidMinutes(s), 0)),
        rotaHours: hoursFromMinutes(worked), amended: mine.filter((s) => s.adjusted).length,
        overtime: hoursFromMinutes(over), shortOfMin: hoursFromMinutes(short),
        sites: bySite, shifts: mine.length };
    }).sort((a, b) => a.name.localeCompare(b.name));
    const siteTotals = Object.fromEntries(ROTA_SITES.map(s => [s.id, hoursFromMinutes(sumWorkedMinutes(shifts.filter(x => x.site === s.id && x.userId)))]));
    const openHours = hoursFromMinutes(sumWorkedMinutes(shifts.filter(s => !s.userId)));
    if (q("format") === "csv") {
      const cell = (value: unknown) => csvCell(value);
      const lines = [["name", "role", "contract_min", "contract_max", "planned_hours", "rota_hours", "overtime", "short_of_min", ...ROTA_SITES.map((s) => s.id)].join(",")];
      for (const r of rows) lines.push([r.name, r.role, r.contractMin, r.contractMax, r.plannedHours, r.rotaHours, r.overtime, r.shortOfMin, ...ROTA_SITES.map((s) => r.sites[s.id])].map(cell).join(","));
      return new Response(lines.join("\r\n") + "\r\n", {
        headers: { "content-type": "text/csv; charset=utf-8", "cache-control": "no-store", "content-disposition": `attachment; filename="rota-hours-${week}.csv"` },
      });
    }
    return json({ week, published: !!row?.published_at, people: rows, siteTotals, openHours,
      total: hoursFromMinutes(total), overtime: hoursFromMinutes(overtime) });
  }

  if (route === "hours/sign-off" && m === "POST") {
    r.needAdmin();
    const b = await body();
    return json(await signPayroll(env, user, b.period, b.version, b.acknowledgeWarnings, await adminWrite()));
  }

  return null;
}
