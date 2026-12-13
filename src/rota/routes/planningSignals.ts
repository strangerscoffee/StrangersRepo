import { invalid, json } from "../../http";
import { readSnapshot, type PubShift } from "../changes";
import { loadClosures, loadSites } from "../load";
import { openState } from "../problems";
import { hoursFromMinutes, paidMinutes } from "../../../public/rota/staffing.js";
import { SITE_IDS, type RotaRequest, type ShiftRow, type WeekRow } from "../types";
import { addDays, dow, isDay, isTime, londonToday, mondayOf, round2, siteName } from "../util";

const HISTORY_WEEKS = 8;
const SAMPLE_DAYS = 4;
const REPEAT_DAYS = 3;
const OVERRUN_MINUTES = 30;

type RecordedDay = { site: string; day: string; planned: number; worked: number };

export async function planningSignalsRoutes(r: RotaRequest): Promise<Response | null> {
  if (r.route !== "week/planning-signals" || r.m !== "GET") return null;
  r.needAdmin();
  const today = londonToday();
  const start = r.q("start") ?? today;
  if (!isDay(start)) throw invalid("Choose a real date.");
  if (start < mondayOf(today)) return json({ signals: [] });

  const week = mondayOf(start);
  const lastDay = addDays(today, -1);
  const firstDay = addDays(today, -7 * HISTORY_WEEKS);
  const { DB } = r.env;
  const [amendments, published] = await Promise.all([
    DB.prepare(`SELECT * FROM rota_shifts WHERE day BETWEEN ? AND ? AND user_id IS NOT NULL
      AND actual_start IS NOT NULL AND actual_end IS NOT NULL`).bind(firstDay, lastDay).all<ShiftRow>(),
    DB.prepare(`SELECT week, published_shifts FROM rota_weeks WHERE week BETWEEN ? AND ?
      AND published_at IS NOT NULL AND published_shifts IS NOT NULL`)
      .bind(mondayOf(firstDay), lastDay).all<Pick<WeekRow, "week" | "published_shifts">>(),
  ]);

  // The saved plan is the baseline. A shift added to a previously published week or moved
  // to a different site, day or person since publishing has no comparable published record.
  const plans = new Map<string, Map<string, PubShift>>();
  for (const row of published.results) {
    const shifts = readSnapshot(row.published_shifts, null)?.shifts ?? [];
    plans.set(row.week, new Map(shifts.filter((s) => s?.userId).map((s) => [s.id, s])));
  }
  const byDay = new Map<string, RecordedDay>();
  for (const row of amendments.results) {
    if (!SITE_IDS.has(row.site)) continue;
    const plan = plans.get(mondayOf(row.day))?.get(row.id);
    if (!plan || plan.userId !== row.user_id || plan.site !== row.site || plan.day !== row.day) continue;
    if (!isTime(plan.start) || !isTime(plan.end) || !isTime(row.actual_start) || !isTime(row.actual_end)) continue;
    const planned = paidMinutes({ ...plan, breakMins: plan.breakMins ?? 0 });
    const worked = paidMinutes({ start: row.actual_start, end: row.actual_end, breakMins: row.actual_break ?? row.break_mins });
    if (!Number.isFinite(planned) || !Number.isFinite(worked)) continue;

    const key = `${row.site}|${row.day}`;
    const day = byDay.get(key) ?? { site: row.site, day: row.day, planned: 0, worked: 0 };
    day.planned += planned;
    day.worked += worked;
    byDay.set(key, day);
  }

  const samples = new Map<string, RecordedDay[]>();
  for (const day of [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day))) {
    const key = `${day.site}|${dow(day.day)}`;
    const recent = samples.get(key) ?? [];
    if (recent.length < SAMPLE_DAYS) recent.push(day);
    samples.set(key, recent);
  }
  const signals = [];
  for (const recent of samples.values()) {
    const { site, day: sampleDay } = recent[0];
    const day = addDays(week, dow(sampleDay));
    if (day <= today || !isDay(day)) continue;
    const overruns = recent.map(({ worked, planned }) => worked - planned)
      .filter((extra) => extra >= OVERRUN_MINUTES).sort((a, b) => a - b);
    if (overruns.length < REPEAT_DAYS) continue;
    const lower = overruns[Math.floor((overruns.length - 1) / 2)];
    const upper = overruns[Math.floor(overruns.length / 2)];
    signals.push({
      site, siteName: siteName(site), day, observedCount: recent.length, overrunCount: overruns.length,
      typicalExtraHours: round2((lower + upper) / 120),
      recent: recent.map(({ day, planned, worked }) => ({ day, plannedHours: hoursFromMinutes(planned), workedHours: hoursFromMinutes(worked) })),
    });
  }
  if (!signals.length) return json({ signals });
  const [sites, closures] = await Promise.all([loadSites(r.env), loadClosures(r.env, week, addDays(week, 6))]);
  const openSignals = signals.filter(({ site, day }) => openState({ sites, closures }, site, day).open);
  openSignals.sort((a, b) => a.day.localeCompare(b.day) || a.siteName.localeCompare(b.siteName));
  return json({ signals: openSignals });
}
