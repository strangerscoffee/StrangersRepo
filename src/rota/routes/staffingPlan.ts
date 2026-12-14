import { coverBands, hoursFromMinutes, paidMinutes, shiftEndTimestamp, shiftPresence, shortCoverBands } from "../../../public/rota/staffing.js";
import { invalid, json, SQL_NOW_MS, type Env } from "../../http";
import { readSnapshot, type PubShift } from "../changes";
import { coverCandidates, loadCoverTraining, weekMinutes } from "../cover";
import { loadClosures, loadCtx } from "../load";
import { hoursOn, openState } from "../problems";
import { SITE_IDS, type RotaRequest, type Shift, type WeekRow } from "../types";
import { endOfLondonDay } from "../weekReview";
import { addDays, conflict, dow, isDay, isTime, londonToday, mins, mondayOf } from "../util";

const HISTORY_DAYS = 56;
const MIN_SALES_DAYS = 3;
const MAX_PENCE = 100_000_000;
const PLAN_ROUTE = "week/staffing";
interface Input {
  day: string; sales_pence: number | null; expected_pence: number | null;
  target_per_hour_pence: number | null; version: number;
}

const columns = "day, sales_pence, expected_pence, target_per_hour_pence, version";
const recentStart = (today: string) => addDays(today, -HISTORY_DAYS);
const median = (numbers: number[]) => {
  const sorted = [...numbers].sort((a, b) => a - b);
  return Math.round((sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2);
};
const inputView = (row?: Input | null) => ({
  salesPence: row?.sales_pence ?? null, expectedPence: row?.expected_pence ?? null,
  targetPerHourPence: row?.target_per_hour_pence ?? null, version: row?.version ?? 0,
});

function pence(value: unknown, min: number) {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > MAX_PENCE)
    throw invalid("Enter a valid pound amount with up to two decimal places.");
  return value;
}

async function saveInput(r: RotaRequest, site: string, day: string, today: string) {
  const body = await r.body();
  const historical = day < today;
  const dateChanged = () => conflict("The London date changed. Load the saved figures before editing again.");
  if (historical !== Object.hasOwn(body, "salesPence")) throw dateChanged();
  if (historical && day < recentStart(today)) throw invalid("Choose a date within the last eight weeks.");
  const version = body.ifVersion;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) throw invalid("Review the current sales figures before saving.");
  const sales = historical ? pence(body.salesPence, 0) : null;
  const expected = historical ? null : pence(body.expectedPence, 0);
  const target = historical ? null : pence(body.targetPerHourPence, 1);
  const write = await r.adminWrite();
  // A historic sales entry preserves any forecast made when that day was still ahead.
  const sets = historical ? "sales_pence = excluded.sales_pence"
    : "expected_pence = excluded.expected_pence, target_per_hour_pence = excluded.target_per_hour_pence";
  const result = await r.env.DB.prepare(`INSERT INTO rota_staffing_inputs (site, day, sales_pence, expected_pence, target_per_hour_pence, version, updated_by, updated_at)
    SELECT ?, ?, ?, ?, ?, 1, ?, ${SQL_NOW_MS} WHERE (? = 0 OR EXISTS
      (SELECT 1 FROM rota_staffing_inputs WHERE site = ? AND day = ?)) AND ${SQL_NOW_MS} < ?${write.sql}
    ON CONFLICT (site, day) DO UPDATE SET ${sets}, version = rota_staffing_inputs.version + 1,
      updated_by = excluded.updated_by, updated_at = excluded.updated_at
    WHERE rota_staffing_inputs.version = ? RETURNING ${columns}`)
    .bind(site, day, sales, expected, target, r.user.id, version, site, day, endOfLondonDay(today), ...write.args, version).first<Input>();
  if (result) return inputView(result);
  await write.check(r.env);
  if (londonToday() !== today) throw dateChanged();
  const current = await readInput(r.env, site, day);
  if (current && (historical ? current.sales_pence === sales
    : current.expected_pence === expected && current.target_per_hour_pence === target)) return inputView(current);
  throw conflict("Someone changed these figures. Load the saved figures before editing again.");
}

function readInput(env: Env, site: string, day: string) {
  return env.DB.prepare(`SELECT ${columns} FROM rota_staffing_inputs WHERE site = ? AND day = ?`).bind(site, day).first<Input>();
}

function validPlanShift(shift: PubShift, site: string, day: string) {
  return shift?.site === site && shift.day === day && isTime(shift.start) && isTime(shift.end) && shift.start < shift.end;
}

function attendance(shift: Shift, ctx: Awaited<ReturnType<typeof loadCtx>>) {
  const planned = { ...shift, actualStart: null, actualEnd: null };
  const presence = shiftPresence(planned, ctx.timeOff);
  const missing = [];
  let start = shift.start;
  for (const span of presence) {
    if (start < span.from) missing.push({ start, end: span.from });
    start = span.until;
  }
  if (start < shift.end) missing.push({ start, end: shift.end });
  const presentMinutes = presence.reduce((sum, span) => sum + mins(span.until) - mins(span.from), 0);
  // An unpaid break has a duration but no recorded start. Bound the paid hours using the available time.
  return {
    missing,
    lower: Math.max(0, presentMinutes - shift.breakMins),
    upper: Math.min(presentMinutes, paidMinutes(shift)),
  };
}

async function readPlan(r: RotaRequest, site: string, week: string, today: string) {
  const { env } = r;
  const from = recentStart(today), last = addDays(week, 6), yesterday = addDays(today, -1);
  const [ctx, inputs, published, historyClosures, training] = await Promise.all([
    loadCtx(env, week),
    env.DB.prepare(`SELECT ${columns} FROM rota_staffing_inputs WHERE site = ?
      AND (day BETWEEN ? AND ? OR day BETWEEN ? AND ?) ORDER BY day DESC`).bind(site, from, yesterday, week, last).all<Input>(),
    env.DB.prepare(`SELECT week, published_shifts FROM rota_weeks WHERE week BETWEEN ? AND ?
      AND published_at IS NOT NULL AND published_shifts IS NOT NULL ORDER BY week DESC`)
      .bind(mondayOf(from), yesterday).all<Pick<WeekRow, "week" | "published_shifts">>(),
    loadClosures(env, from, yesterday),
    loadCoverTraining(env),
  ]);
  const history = published.results.flatMap(row => {
    const snapshot = readSnapshot(row.published_shifts, null);
    return snapshot?.timeOff ? [{ week: row.week, shifts: snapshot.shifts, timeOff: snapshot.timeOff.filter(Boolean) }] : [];
  });
  const settings = ctx.sites.get(site)!;
  const prior = { sites: ctx.sites, closures: historyClosures };
  const byDate = new Map(inputs.results.map(input => [input.day, input]));
  const historicalSales = inputs.results.filter(row => row.day >= from && row.day < today
    && row.sales_pence !== null && openState(prior, site, row.day).open);
  const shifts = ctx.shifts.filter(shift => shift.site === site && ctx.days.includes(shift.day));
  const presence = new Map(shifts.filter(shift => shift.userId).map(shift => [shift.id, attendance(shift, ctx)]));
  const rows = ctx.days.filter(day => day >= today && openState(ctx, site, day).open).map(day => {
    const input = inputView(byDate.get(day));
    const recent = historicalSales.filter(row => dow(row.day) === dow(day)).slice(0, 4)
      .map(row => ({ day: row.day, salesPence: row.sales_pence! }));
    const forecast = recent.length >= MIN_SALES_DAYS ? median(recent.map(row => row.salesPence)) : null;
    const expected = input.expectedPence ?? forecast;
    const assigned = shifts.filter(shift => shift.day === day && shift.userId);
    const assignedMinutes = assigned.reduce((sum, shift) => sum + paidMinutes(shift), 0);
    const available = assigned.reduce((totals, shift) => {
      const { lower, upper } = presence.get(shift.id)!;
      return { lower: totals.lower + lower, upper: totals.upper + upper };
    }, { lower: 0, upper: 0 });
    const staffingMinutes = expected !== null && input.targetPerHourPence !== null ? Math.round(expected * 60 / input.targetPerHourPence) : null;
    const { opensAt, closesAt } = hoursOn(settings, day);
    const coverage = !settings.minPeople || !opensAt || !closesAt ? [] : history.flatMap(base => {
      const date = addDays(base.week, dow(day));
      if (date < from || date > yesterday || !openState(prior, site, date).open) return [];
      const here = base.shifts.filter(shift => validPlanShift(shift, site, date));
      if (!here.length) return [];
      const gaps = shortCoverBands(coverBands(here, opensAt, closesAt, {
        timeOff: base.timeOff.map(off => ({ ...off, status: "approved" })),
      }), settings.minPeople);
      return [{ day: date, gaps }];
    }).slice(0, 4);
    const withGaps = coverage.filter(sample => sample.gaps.length);
    return {
      day, expectedSalesPence: expected, source: input.expectedPence !== null ? "manual" : forecast !== null ? "history" : null,
      historicalSales: recent, assignedHours: hoursFromMinutes(assignedMinutes),
      availableHours: { min: hoursFromMinutes(available.lower), max: hoursFromMinutes(available.upper) },
      salesPerHourPence: expected !== null && available.lower > 0 && available.lower === available.upper
        ? Math.round(expected * 60 / available.lower) : null,
      targetPerHourPence: input.targetPerHourPence,
      staffingHours: staffingMinutes === null ? null : hoursFromMinutes(staffingMinutes),
      hoursDifference: staffingMinutes === null ? null : {
        min: hoursFromMinutes(available.lower - staffingMinutes), max: hoursFromMinutes(available.upper - staffingMinutes),
      },
      recurringGaps: withGaps.length >= 3 ? { observed: coverage.length, samples: withGaps } : null,
    };
  });

  const now = Date.now();
  const minutes = weekMinutes(ctx);
  const absences = shifts.flatMap(shift => {
    if (!shift.userId || shift.day < today || !openState(ctx, site, shift.day).open) return [];
    return presence.get(shift.id)!.missing.flatMap(({ start, end }) => {
      if (shiftEndTimestamp({ day: shift.day, end }) * 1000 <= now) return [];
      const wholeShift = start === shift.start && end === shift.end;
      const job = (shift.job === "opens" && start === shift.start) || (shift.job === "closes" && end === shift.end) ? shift.job : "";
      const breakMins = wholeShift ? shift.breakMins : mins(end) - mins(start) > 360 ? 20 : 0;
      const draft = { ...shift, start, end, job, breakMins, actualStart: null, actualEnd: null, actualBreakMins: null };
      const candidates = coverCandidates(ctx, draft, minutes, now, training);
      return [{ id: shift.id, day: shift.day, start, end, wholeShift,
        assigned: ctx.people.get(shift.userId!)?.name ?? "Someone", candidates }];
    });
  });
  return { site, week, today, firstSalesDay: from, rows, absences };
}

export async function staffingPlanRoutes(r: RotaRequest): Promise<Response | null> {
  const input = r.route === PLAN_ROUTE + "/input";
  if (!(input ? r.m === "GET" || r.m === "PUT" : r.route === PLAN_ROUTE && r.m === "GET")) return null;
  r.needAdmin();
  const site = r.q("site") ?? "";
  if (!SITE_IDS.has(site)) throw invalid("Choose a site from the list.");
  const today = londonToday();
  const day = r.q(input ? "day" : "start") ?? (input ? "" : today);
  if (!isDay(day)) throw invalid("Choose a real date.");
  if (!input) return json(await readPlan(r, site, mondayOf(day), today));
  if (r.m === "PUT") return json(await saveInput(r, site, day, today));
  return json(inputView(await readInput(r.env, site, day)));
}
