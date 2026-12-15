import type { CrmOrder } from "./crmTypes";

const DAY = 86_400_000;
const DUE_WINDOW = DAY;
const bagDays = { 250: 18, 500: 26, 1000: 44 };
const validRef = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const qualifyingStates = new Set(["placed", "confirmed", "paid", "preparing", "ready", "packed", "dispatched", "delivered", "collected", "completed"]);

export const scheduledOccasions = ["dispatch", "brew-guide", "second-order", "refill", "vip", "winback"] as const;
export type ScheduledOccasion = typeof scheduledOccasions[number];

export type TriggerProfile = { order_count: number; last_order_at: number | null; orders_json: string };
type EventContext = { orderReference?: string; dispatchConfirmed?: boolean };
type Event = {
  occasion: ScheduledOccasion; eventKey: string; occurredAt: number; evidenceAt: number; context: EventContext;
  reviewThrough?: number;
};

function paidOrder(order: CrmOrder, now: number) {
  return order.test === false && order.payment === "paid" && Number.isSafeInteger(order.netPaidPence) &&
    order.netPaidPence! > 0 && order.netPaidPence === order.totalPence && Number.isSafeInteger(order.at) &&
    order.at > 0 && order.at <= now && qualifyingStates.has(order.status.toLowerCase());
}

function refillDays(latest: CrmOrder, paidCoffee: CrmOrder[]) {
  const baseline = bagDays[latest.coffee!.grams];
  const history = paidCoffee.slice(0, 4);
  const gaps = history.slice(1).map((order, i) => (history[i].at - order.at) / DAY)
    .filter(days => days >= 7 && days <= 70).sort((a, b) => a - b);
  if (!gaps.length) return baseline;
  const half = Math.floor(gaps.length / 2);
  const median = gaps.length % 2 ? gaps[half] : (gaps[half - 1] + gaps[half]) / 2;
  return Math.round(.4 * baseline + .6 * median);
}

export function crmOrderEvents(profile: TriggerProfile, now: number, purpose: "schedule" | "refill-review" | "refill-index" = "schedule"): Event[] {
  const history: CrmOrder[] = JSON.parse(profile.orders_json);
  if (!history.length || history.length > 10 || profile.order_count < history.length ||
      history.some(order => !validRef.test(order.reference)) || new Set(history.map(order => order.reference)).size !== history.length) return [];
  history.sort((a, b) => b.at - a.at || a.reference.localeCompare(b.reference));
  const events: Event[] = [];
  function add(occasion: ScheduledOccasion, order: CrmOrder, occurredAt: number, evidenceAt = order.at,
               context: EventContext = {}, eventKey = "order:" + order.reference, reviewThrough?: number) {
    const inWindow = purpose === "schedule" ? occurredAt <= now && now - occurredAt < DUE_WINDOW
      : reviewThrough !== undefined && (purpose === "refill-index" || occurredAt >= now - 45 * DAY && occurredAt <= now + 7 * DAY);
    if (Number.isSafeInteger(occurredAt) && evidenceAt > 0 && evidenceAt <= occurredAt && inWindow) {
      const event = { occasion, eventKey, occurredAt, evidenceAt, context };
      events.push(purpose === "refill-index" ? { ...event, reviewThrough } : event);
    }
  }

  const paid = history.filter(order => paidOrder(order, now));
  for (const order of paid) {
    const accepted = order.carrierAcceptedAt;
    if (accepted && accepted >= order.at && order.status.toLowerCase() === "dispatched" && !order.deliveredAt) {
      add("dispatch", order, accepted, accepted, { orderReference: order.reference, dispatchConfirmed: true });
    }
  }

  // A more recent pending, cancelled, refunded or same-time order makes a
  // recommendation about the customer's latest purchase ambiguous.
  const latest = paid[0];
  if (!latest || history[0] !== latest || profile.last_order_at !== latest.at || history[1]?.at === latest.at) return events;
  add("winback", latest, latest.at + 46 * DAY);
  const allOrdersKnown = profile.order_count === history.length;
  const paidCoffee = paid.filter(order => order.coffee);
  const bag = latest.coffee;
  const delivered = latest.deliveredAt;
  if (bag && delivered && delivered >= latest.at && delivered <= now && latest.status.toLowerCase() === "delivered") {
    // Bag facts determine timing. Keep queued copy valid if the shop corrects
    // the grind or product name between the queue and the final delivery check.
    const context = { orderReference: latest.reference };
    // Do not treat a truncated feed or unverified transaction as proof of a first purchase.
    if (allOrdersKnown && history.length === 1 && now - latest.at <= 60 * DAY) {
      add("brew-guide", latest, delivered + DAY, delivered, context);
      if (bag.availableForReorder) {
        add("second-order", latest, Math.max(latest.at + bagDays[bag.grams] * DAY, delivered + DAY), latest.at,
          context, undefined, latest.at + 60 * DAY);
      }
    } else if (paidCoffee.length >= 2 && bag.availableForReorder) {
      const interval = refillDays(latest, paidCoffee);
      const reviewThrough = latest.at + Math.max(60, interval + 28) * DAY;
      if (now <= reviewThrough) {
        add("refill", latest, Math.max(latest.at + interval * DAY, delivered), latest.at, context, undefined, reviewThrough);
      }
    }
  }

  // Net coffee value excludes postage. Complete itemised history proves the
  // first threshold crossing; refunds and missing values need individual review.
  if (allOrdersKnown && paid.length === history.length && paid.length >= 2 &&
      paid.every(order => Number.isSafeInteger(order.netCoffeePence) && order.netCoffeePence! >= 0 &&
        order.netCoffeePence! <= order.netPaidPence!)) {
    const prior = paid.slice(1).reduce((sum, order) => sum + order.netCoffeePence!, 0);
    if (prior < 10000 && prior + latest.netCoffeePence! >= 10000) {
      add("vip", latest, latest.at, latest.at, {}, "coffee-spend:100-gbp");
    }
  }
  return events;
}

export function crmReorderReviewIndex(profile: TriggerProfile, now: number) {
  const event = crmOrderEvents(profile, now, "refill-index")[0];
  if (!event) return null;
  return { occasion: event.occasion, eventKey: event.eventKey, dueAt: event.occurredAt, expiresAt: event.reviewThrough };
}
