// Read-only operational summary for Admin. Never used by staff/customer endpoints.
import type { Env } from "./http";
import { accountingSummary } from "./quickbooks/observations";
import { hoursOn } from "./rota/problems";
import type { rotaWeekSummary } from "./rota/views";
import { countStaffHandovers } from "./wholesale/collectionHandover";

type Week = Awaited<ReturnType<typeof rotaWeekSummary>>;
export interface DiaryStatus { id: string; name: string; setUp: boolean; closed: boolean; pct: number; status: string }
const londonClock = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export const londonMinutes = (now: number) => {
  const parts = londonClock.format(now).split(":");
  return Number(parts[0]) * 60 + Number(parts[1]);
};
const minutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));

/** Uses saved weekday hours only. An unknown deadline is never guessed or called overdue. */
export function dailySiteStatus(today: string, now: number, sites: Week["sites"], diaries: DiaryStatus[]) {
  return siteStatusAt(today, londonMinutes(now), sites, diaries);
}

function siteStatusAt(today: string, localMinutes: number, sites: Week["sites"], diaries: DiaryStatus[]) {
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
  type BusinessTotals = {
    toPrepare: number; grams: number; ready: number; oldestAt: number | null; prepareToday: number; readyToday: number;
    pendingAccounts: number; standingRequests: number; annual: number; other: number; annualLeaveMonday: number; shiftRequests: number;
  };
  const [totals, invoices, staffHandovers] = await Promise.all([
    env.DB.prepare(`WITH orders AS (SELECT
      COALESCE(SUM(CASE WHEN status IN ('New','Preparing') THEN orders END),0) AS toPrepare,
      COALESCE(SUM(CASE WHEN status IN ('New','Preparing') THEN grams END),0) AS grams,
      COALESCE(SUM(CASE WHEN status='Ready' THEN orders END),0) AS ready,
      (SELECT MIN(created_at) FROM reporting_open_orders WHERE status IN ('New','Preparing')) AS oldestAt,
      COALESCE(SUM(CASE WHEN status IN ('New','Preparing') AND day=? THEN orders END),0) AS prepareToday,
      COALESCE(SUM(CASE WHEN status='Ready' AND day=? THEN orders END),0) AS readyToday
      FROM reporting_order_totals
    ), leave AS (
      SELECT COUNT(*) FILTER (WHERE kind='annual') AS annual,
        COUNT(*) FILTER (WHERE kind<>'annual' OR kind IS NULL) AS other
      FROM rota_time_off WHERE status='requested'
    )
    SELECT orders.*, leave.*,
      (SELECT COUNT(*) FROM wholesale_accounts WHERE approval_status='pending') AS pendingAccounts,
      (SELECT COUNT(*) FROM wholesale_preview WHERE kind='order' AND json_extract(data,'$.standingRequest.status')='requested'
        AND json_extract(data,'$.preview')=0 AND json_extract(data,'$.deletedAt') IS NULL) AS standingRequests,
      (SELECT COUNT(DISTINCT t.user_id) FROM rota_time_off t JOIN users u ON u.id=t.user_id
        WHERE t.kind='annual' AND t.status='approved' AND u.active=1 AND t.from_day<=? AND t.to_day>=?) AS annualLeaveMonday,
      (SELECT COUNT(*) FROM rota_requests WHERE (kind='claim' AND status='open') OR (kind='cover' AND status='accepted')) AS shiftRequests
    FROM orders CROSS JOIN leave`).bind(today, today, nextWeek, nextWeek).first<BusinessTotals>(),
    accountingSummary(env),
    countStaffHandovers(env),
  ]);
  const { pendingAccounts, annual, other, annualLeaveMonday, shiftRequests, ...orders } = totals ?? {
    toPrepare: 0, grams: 0, ready: 0, oldestAt: null, prepareToday: 0, readyToday: 0,
    pendingAccounts: 0, standingRequests: 0, annual: 0, other: 0, annualLeaveMonday: 0, shiftRequests: 0,
  };
  return { orders: { ...orders, staffHandovers }, pendingAccounts, leave: { annual, other }, annualLeaveMonday, shiftRequests,
    invoices: { overdueCount: invoices?.overdueCount || 0, overduePence: invoices?.overduePence || 0, reviewCount: invoices?.reviewCount || 0 } };
}

export function dailyOperations(today: string, now: number, week: Week, diaries: DiaryStatus[], rotaLink: string) {
  const localMinutes = londonMinutes(now);
  const sites = siteStatusAt(today, localMinutes, week.sites, diaries);
  const activeSites = new Set(sites.filter(s => !s.closed).map(s => s.id));
  // Only an unassigned shift in a published rota is live operational cover. Drafts stay in planning.
  let firstOpen: Week["shifts"][number] | undefined, openCount = 0;
  if (week.published) {
    for (const shift of week.shifts) {
      if (shift.day !== today || shift.userId || !activeSites.has(shift.site) || !(minutes(shift.end) > localMinutes)) continue;
      openCount++;
      if (!firstOpen || shift.start.localeCompare(firstOpen.start) < 0) firstOpen = shift;
    }
  }
  const alerts: { tone: string; icon: string; title: string; detail: string; eyebrow?: string; action: { label: string; href?: string; act?: string; id?: string } }[] = [];
  if (firstOpen) {
    const shift = firstOpen, delta = minutes(shift.start) - localMinutes;
    alerts.push({ tone: "warn", icon: "clock", title: `Cover needed at ${week.sites.find(s => s.id === shift.site)?.name || shift.site}`,
      eyebrow: delta > 0 ? `Starts in ${delta < 60 ? `${delta} minutes` : `${Math.floor(delta / 60)} h ${delta % 60} min`}` : "Shift in progress",
      detail: `Today, ${shift.start}–${shift.end} · ${openCount === 1 ? "One unassigned shift" : `${openCount} unassigned shifts today`}`,
      action: { label: "Review shift", href: `${rotaLink}#day/${shift.site}/${today}` } });
  }
  for (const site of sites.filter(s => s.overdue)) alerts.push({ tone: "warn", icon: "cal", title: `${site.name}: ${site.status.toLowerCase()}`, detail: `Overdue since ${site.dueAt} · Today`, action: { label: "View checks", act: "overview-site", id: site.id } });
  return { sites, alerts };
}
