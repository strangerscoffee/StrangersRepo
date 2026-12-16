// Read-only operational summary for Admin. Never used by staff/customer endpoints.
import type { Env } from "./http";
import { accountingSummary } from "./quickbooks/observations";
import { hoursOn } from "./rota/problems";
import type { rotaWeekSummary } from "./rota/views";
import { countStaffHandovers } from "./wholesale/collectionHandover";
import { addDays } from "./rota/util";
import { quickbooksCheck, receiptsCheck, type QuickbooksRow, type ReceiptsRow } from "./systemHealth";
import { scheduledChecksFor, type ScheduledJobRow } from "./scheduledJobHealth";
import { shiftPresence } from "../public/rota/staffing.js";

type Week = Awaited<ReturnType<typeof rotaWeekSummary>>;
export interface DiaryStatus { id: string; name: string; setUp: boolean; closed: boolean; pct: number; status: string }
const londonClock = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export const londonMinutes = (now: number) => {
  const parts = londonClock.format(now).split(":");
  return Number(parts[0]) * 60 + Number(parts[1]);
};
const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));

type Alert = {
  tone: string; icon: string; title: string; detail: string; eyebrow?: string;
  priority?: number; at?: number | null; status?: string; id?: string;
  action: { label: string; href?: string; act?: string; id?: string };
};

const unavailable = <T>(read: Promise<T>) => read.catch(() => null);

export function dailyHealth(env: Env, now: number, qb: QuickbooksRow | undefined, sync: ReceiptsRow | undefined, runs: ScheduledJobRow[] | null): Alert[] {
  const invoice = qb ? quickbooksCheck(qb, now) : null;
  const receipt = sync ? receiptsCheck(sync, now) : null;
  const jobs = runs ? scheduledChecksFor(env, now, runs) : null;
  const sources = [
    { id: "invoice-sync", name: "QuickBooks invoice sync", href: "#payment-hub/reconciliation", check: invoice },
    { id: "receipt-sync", name: "QuickBooks receipt sync", href: "#payment-hub/payments?tool=receipt-sync", check: receipt },
  ];
  const alerts: Alert[] = sources.flatMap(({ id, name, href, check }) => {
    if (check?.state === "current" || check?.state === "limited" && !check.needsReview) return [];
    const state = check?.state || "unavailable";
    const status = { attention: "Check sync", stale: "Stale", unknown: "Unverified", unavailable: "Unavailable",
      limited: check?.evidence ? "Review" : "Checking" }[state];
    return [{
      id: "ov-" + id, title: name, detail: check?.detail || "Saved sync evidence could not be loaded.",
      icon: "doc", tone: state === "attention" ? "bad" : "warn", priority: state === "attention" ? 1 : state === "stale" ? 2 : 3,
      at: check?.evidence?.at, status, action: { label: "Review sync", href },
    }];
  });
  const failedJobs = jobs?.filter(job => job.state === "attention") || [];
  const staleJobs = jobs?.filter(job => job.state === "stale") || [];
  const overdue = jobs?.filter(job => job.state === "overdue").length || 0;
  const missing = jobs?.filter(job => job.state === "missing").length || 0;
  if (!jobs || failedJobs.length || staleJobs.length || overdue || missing) {
    const failed = failedJobs.length;
    const detail = !jobs ? "Saved job outcomes could not be loaded."
      : [failed ? `${failed} failed` : "", staleJobs.length ? `${staleJobs.length} late` : "", overdue ? `${overdue} missing` : "",
        missing ? `${missing} awaiting first record` : ""].filter(Boolean).join(" · ");
    alerts.push({
      id: "ov-jobs", title: "Scheduled jobs", detail, icon: "pulse", tone: failed ? "bad" : "warn",
      status: !jobs ? "Unavailable" : failed ? "Failed" : overdue ? "Missing" : staleJobs.length ? "Stale" : "Unverified",
      priority: failed ? 1 : staleJobs.length || overdue ? 2 : 3, at: (failedJobs[0] || staleJobs[0])?.scheduledAt,
      action: { label: "View job outcomes", href: "#system-health" },
    });
  }
  return alerts;
}

/** Uses saved weekday hours only. An unknown deadline is never guessed or called overdue. */
export function dailySiteStatus(today: string, now: number, sites: Week["sites"], diaries: DiaryStatus[]) {
  return siteStatusAt(today, londonMinutes(now), sites, diaries);
}

type OperatingSite = Pick<Week["sites"][number], "id" | "name" | "opensAt" | "closesAt" | "dayHours">;
function siteStatusAt(today: string, localMinutes: number, sites: OperatingSite[], diaries: DiaryStatus[]) {
  return diaries.filter(s => s.setUp).map(s => {
    const site = sites.find(r => r.id === s.id), hours = site ? hoursOn(site, today) : null;
    const done = s.status === "Signed off";
    const opening = /Temperatures|Opening checks/.test(s.status);
    const dueAt = s.closed || done ? null : (opening ? hours?.opensAt : hours?.closesAt) || null;
    const overdue = !!dueAt && localMinutes >= minutes(dueAt);
    return { ...s, dueAt, overdue, done, label: s.closed || done ? s.status : dueAt ? `${overdue ? "Overdue since" : "Due"} ${dueAt}` : s.status };
  });
}

export async function dailyBusiness(env: Env, today: string, nextWeek: string) {
  type OrderTotals = {
    toPrepare: number; grams: number; ready: number; oldestAt: number | null; prepareToday: number; readyToday: number;
    late: number; oldestLateDay: string | null;
  };
  type ApprovalTotals = {
    pendingAccounts: number; standingRequests: number; annual: number; other: number; annualLeaveMonday: number; shiftRequests: number;
    oldestApplication: number | null; oldestStanding: number | null; oldestAbsence: number | null; oldestShiftRequest: number | null;
  };
  type Roast = { day: string; orders: number; grams: number };
  const [orders, approvals, invoices, staffHandovers, roast] = await Promise.all([
    unavailable(env.DB.prepare(`SELECT
      COALESCE(SUM(orders) FILTER (WHERE status IN ('New','Preparing')),0) AS toPrepare,
      COALESCE(SUM(grams) FILTER (WHERE status IN ('New','Preparing')),0) AS grams,
      COALESCE(SUM(orders) FILTER (WHERE status='Ready'),0) AS ready,
      (SELECT MIN(created_at) FROM reporting_open_orders WHERE status IN ('New','Preparing')) AS oldestAt,
      COALESCE(SUM(orders) FILTER (WHERE status IN ('New','Preparing') AND day=?1),0) AS prepareToday,
      COALESCE(SUM(orders) FILTER (WHERE status='Ready' AND day=?1),0) AS readyToday,
      COALESCE(SUM(orders) FILTER (WHERE day>'' AND day<?1),0) AS late,
      MIN(day) FILTER (WHERE day>'' AND day<?1) AS oldestLateDay
      FROM reporting_order_totals`).bind(today).first<OrderTotals>()),
    unavailable(env.DB.prepare(`WITH leave AS (
      SELECT COUNT(*) FILTER (WHERE kind='annual') AS annual,
        COUNT(*) FILTER (WHERE kind<>'annual' OR kind IS NULL) AS other,
        MIN(created_at) AS oldestAbsence
      FROM rota_time_off WHERE status='requested'
    ), applications AS (
      SELECT COUNT(*) AS pendingAccounts, MIN(created_at) AS oldestApplication FROM wholesale_accounts WHERE approval_status='pending'
    ), standing AS (
      SELECT COUNT(*) AS standingRequests, MIN(COALESCE(json_extract(data,'$.standingRequest.at'),created_at)) AS oldestStanding
      FROM (SELECT data,json_extract(data,'$.createdAt') AS created_at FROM wholesale_preview INDEXED BY wholesale_standing_request_queue WHERE kind='order'
        AND json_extract(data,'$.standingRequest.status')='requested'
        AND json_extract(data,'$.preview')=0 AND json_extract(data,'$.deletedAt') IS NULL)
    ), shifts AS (
      SELECT COUNT(*) AS shiftRequests, MIN(created_at) AS oldestShiftRequest FROM rota_requests
      WHERE (kind='claim' AND status='open') OR (kind='cover' AND status='accepted')
    )
    SELECT leave.*, applications.*, standing.*, shifts.*,
      (SELECT COUNT(DISTINCT t.user_id) FROM rota_time_off t JOIN users u ON u.id=t.user_id
        WHERE t.kind='annual' AND t.status='approved' AND u.active=1 AND t.from_day<=?1 AND t.to_day>=?1) AS annualLeaveMonday
    FROM leave CROSS JOIN applications CROSS JOIN standing CROSS JOIN shifts`).bind(nextWeek).first<ApprovalTotals>()),
    unavailable(accountingSummary(env)),
    unavailable(countStaffHandovers(env)),
    // One bounded week of projected totals. Unscheduled orders remain visible in the full roast plan.
    env.DB.prepare(`SELECT day, SUM(orders) AS orders, SUM(grams) AS grams FROM reporting_order_totals
      WHERE status IN ('New','Preparing') AND day BETWEEN ? AND ?
      GROUP BY day ORDER BY day LIMIT 1`).bind(today, addDays(today, 7)).first<Roast>()
      .then(next => ({ available: true, next }), () => ({ available: false, next: null })),
  ]);
  const { pendingAccounts, annual, other, annualLeaveMonday, shiftRequests, ...approvalDates } = approvals ?? {
    pendingAccounts: 0, standingRequests: 0, annual: 0, other: 0, annualLeaveMonday: 0, shiftRequests: 0,
    oldestApplication: null, oldestStanding: null, oldestAbsence: null, oldestShiftRequest: null,
  };
  return {
    orders: { ...(orders ?? { toPrepare: 0, grams: 0, ready: 0, oldestAt: null, prepareToday: 0, readyToday: 0, late: 0, oldestLateDay: null }),
      staffHandovers: staffHandovers ?? 0, standingRequests: approvalDates.standingRequests },
    sources: { orders: !!orders, approvals: !!approvals, invoices: !!invoices, staffHandovers: staffHandovers !== null },
    pendingAccounts, leave: { annual, other }, annualLeaveMonday, shiftRequests, approvalDates, roast,
    invoices: { outstandingPence: invoices?.outstandingPence ?? null, overdueCount: invoices?.overdueCount || 0, overduePence: invoices?.overduePence || 0, reviewCount: invoices?.reviewCount || 0 },
  };
}

type OpenShift = Pick<Week["shifts"][number], "site" | "day" | "userId" | "start" | "end">;

// Cache changes in the day's scheduled headcount, never assignments. A response
// can cross a shift boundary while the anonymous planning snapshot is still warm.
export function dayStaffing(today: string, week: Pick<Week, "shifts" | "published" | "timeOff">) {
  if (!week.published) return [];
  const changes = new Map<string, { person: string; site: string; delta: number }[]>();
  const change = (at: string, person: string, site: string, delta: number) => {
    const rows = changes.get(at) ?? [];
    rows.push({ person, site, delta });
    changes.set(at, rows);
  };
  for (const shift of week.shifts) {
    if (!shift.userId || shift.day !== today) continue;
    for (const { from, until } of shiftPresence(shift, week.timeOff)) {
      change(from, shift.userId, shift.site, 1);
      change(until, shift.userId, shift.site, -1);
    }
  }
  const people = new Map<string, number>(), sites = new Map<string, number>();
  function add(totals: Map<string, number>, id: string, delta: number) {
    const value = (totals.get(id) || 0) + delta;
    if (value) totals.set(id, value);
    else totals.delete(id);
  }
  return [...changes.keys()].sort().map(at => {
    let starts = 0;
    for (const { person, site, delta } of changes.get(at)!) {
      add(people, person, delta);
      add(sites, site, delta);
      if (delta > 0) starts++;
    }
    return { at, people: people.size, sites: sites.size, starts };
  });
}

type OperationalWeek = { sites: OperatingSite[]; published: boolean; shifts: OpenShift[]; staffing?: ReturnType<typeof dayStaffing> };

export function dailyOperations(today: string, now: number, week: OperationalWeek, diaries: DiaryStatus[], rotaLink: string) {
  const localMinutes = londonMinutes(now);
  const sites = siteStatusAt(today, localMinutes, week.sites, diaries);
  const activeSites = new Set(sites.filter(s => !s.closed).map(s => s.id));
  // Only an unassigned shift in a published rota is live operational cover. Drafts stay in planning.
  let firstOpen: OpenShift | undefined, openCount = 0;
  if (week.published) {
    for (const shift of week.shifts) {
      if (shift.day !== today || shift.userId || !activeSites.has(shift.site) || !(minutes(shift.end) > localMinutes)) continue;
      openCount++;
      if (!firstOpen || shift.start.localeCompare(firstOpen.start) < 0) firstOpen = shift;
    }
  }
  const alerts: Alert[] = [];
  if (firstOpen) {
    const shift = firstOpen, delta = minutes(shift.start) - localMinutes;
    alerts.push({ tone: "warn", icon: "clock", title: `Cover needed at ${week.sites.find(s => s.id === shift.site)?.name || shift.site}`,
      priority: delta <= 60 ? 0 : 1, at: Math.floor(now / 60_000) * 60_000 + delta * 60_000, status: delta <= 0 ? "In progress" : "Cover",
      eyebrow: delta > 0 ? `Starts in ${delta < 60 ? `${delta} minutes` : `${Math.floor(delta / 60)} h ${delta % 60} min`}` : "Shift in progress",
      detail: `Today, ${shift.start}–${shift.end} · ${openCount === 1 ? "One unassigned shift" : `${openCount} unassigned shifts today`}`,
      action: { label: "Review shift", href: `${rotaLink}#day/${shift.site}/${today}` } });
  }
  for (const site of sites.filter(s => s.overdue)) alerts.push({ tone: "warn", icon: "cal", title: `${site.name}: ${site.status.toLowerCase()}`, detail: `Overdue since ${site.dueAt} · Today`, priority: 0, at: Math.floor(now / 60_000) * 60_000 + (minutes(site.dueAt!) - localMinutes) * 60_000, action: { label: "View checks", act: "overview-site", id: site.id } });
  const onShift = week.published && week.staffing ? { people: 0, sites: 0 } : null;
  const shiftStarts: { at: string; starts: number }[] = [];
  if (onShift) for (const slot of week.staffing || []) {
    if (minutes(slot.at) <= localMinutes) {
      onShift.people = slot.people;
      onShift.sites = slot.sites;
    } else if (slot.starts) shiftStarts.push({ at: slot.at, starts: slot.starts });
  }
  return { sites, alerts, onShift, shiftStarts };
}
