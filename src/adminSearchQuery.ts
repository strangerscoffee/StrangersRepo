import type { SearchOptions, SearchScope } from "./adminSearch";
import { addDays, londonToday, mondayOf } from "./rota/util";
import { endOfLondonDay } from "./rota/weekReview";

export function searchTokens(query: string): string[] {
  return [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
}

export function searchWords(query: string): string {
  return JSON.stringify(searchTokens(query));
}

export function allSearchWordsSql(field: string, words: string): string {
  return `(json_array_length(${words})>0 AND ${field} IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM json_each(${words}) word WHERE instr(lower(${field}),word.value)=0
  ))`;
}

const rotaMonths = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

export function searchRotaDate(query: string): string | undefined {
  const british = /^(\d{1,2})([/.\-])(\d{1,2})\2(2\d{3})$/.exec(query);
  let day = british
    ? [british[4], british[3].padStart(2, "0"), british[1].padStart(2, "0")].join("-")
    : /^2\d{3}-\d{2}-\d{2}$/.exec(query)?.[0];
  const written = /^(\d{1,2})\s+([a-z]+)\s+(2\d{3})$/.exec(query.toLowerCase());
  if (written) {
    const [, dayOfMonth, name, year] = written;
    const monthName = name === "sept" ? "sep" : name;
    const month = rotaMonths.findIndex(value => monthName === value || monthName === value.slice(0, 3)) + 1;
    if (!month) return;
    day = [year, String(month).padStart(2, "0"), dayOfMonth.padStart(2, "0")].join("-");
  }
  if (!day) return;
  const timestamp = Date.parse(day + "T12:00:00Z");
  if (Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === day) return day;
}

// Translate London calendar dates to half-open timestamp bounds, including both clock changes.
export function londonSearchBounds({ dateFrom, dateTo }: Pick<SearchOptions, "dateFrom" | "dateTo">) {
  return {
    from: dateFrom ? endOfLondonDay(addDays(dateFrom, -1)) : null,
    until: dateTo ? endOfLondonDay(dateTo) : null,
  };
}

const orders = ["Wholesale orders", "Shop orders"];
const money = ["Payments", "Invoices"];
const byStatus = new Map<string, string[]>([
  ...["new","preparing","to-pack","ready","dispatched","cancelled"].map((s): [string,string[]] => [s, orders]),
  ["completed", ["Shop orders"]],
  ["assigned", ["Shifts"]], ["published", ["Shifts"]], ["draft", ["Shifts"]], ["open-shift", ["Shifts"]],
  ...["open","overdue","settled"].map((s): [string,string[]] => [s, ["Invoices"]]),
  ["review", money],
  ...["applied","unapplied","refresh"].map((s): [string,string[]] => [s, ["Payments"]]),
  ...["held","released","empty","available"].map((s): [string,string[]] => [s, ["Roastery"]]),
]);

export function validSearchTotals({ amountPence, minPence, maxPence }: SearchOptions): boolean {
  return [amountPence, minPence, maxPence].every(value => value === undefined || Number.isSafeInteger(value) && value >= 0)
    && (amountPence === undefined || minPence === undefined && maxPence === undefined)
    && (minPence === undefined || maxPence === undefined || minPence <= maxPence);
}

const hasTotals = (options: SearchOptions) =>
  options.amountPence !== undefined || options.minPence !== undefined || options.maxPence !== undefined;

export function supportsFilters(source: string, options: SearchOptions): boolean {
  if (options.status && !byStatus.get(options.status)?.includes(source)) return false;
  if (!validSearchTotals(options) || hasTotals(options) && !money.includes(source) && !orders.includes(source)) return false;
  if ((options.dateFrom || options.dateTo) && !money.includes(source) && !orders.includes(source) && source !== "Roastery" && source !== "Shifts") return false;
  return true;
}

const labels: Record<string, NonNullable<SearchOptions["intent"]>> = {
  invoice:"invoice", invoices:"invoice", inv:"invoice", payment:"payment", payments:"payment",
  receipt:"payment", receipts:"payment", order:"order", orders:"order", parcel:"parcel", tracking:"parcel",
  quickbooks:"quickbooks", qb:"quickbooks", shift:"shift", shifts:"shift", rota:"rota", batch:"batch", batches:"batch", lot:"lot", lots:"lot", coffee:"coffee",
};
const relativeDate = /^(today|yesterday|tomorrow|(?:this|last|next) (?:week|month)|last (?:7|30) days)$/i;
function rangeFor(text: string, today: string): [string,string] {
  const monday = mondayOf(today), first = today.slice(0,8) + "01";
  switch (text.toLowerCase()) {
    case "tomorrow": return [addDays(today,1),addDays(today,1)];
    case "next week": return [addDays(monday,7),addDays(monday,13)];
    case "next month": {
      const next = addDays(first,32).slice(0,8) + "01";
      return [next, addDays(addDays(next,32).slice(0,8)+"01",-1)];
    }
    case "today": return [today, today];
    case "yesterday": return [addDays(today,-1), addDays(today,-1)];
    case "this week": return [monday, addDays(monday,6)];
    case "last week": return [addDays(monday,-7), addDays(monday,-1)];
    case "this month": return [first,addDays(addDays(first,32).slice(0,8)+"01",-1)];
    case "last month": return [addDays(first,-1).slice(0,8)+"01", addDays(first,-1)];
    case "last 7 days": return [addDays(today,-6),today];
    default: return [addDays(today,-29),today];
  }
}

function calendarDay(text: string, today: string) {
  if (/^\d{1,2} [a-z]+$/i.test(text)) {
    const year = Number(today.slice(0,4));
    const date = searchRotaDate(text + " " + year);
    return date && date > today ? searchRotaDate(text + " " + (year - 1)) : date;
  }
  return searchRotaDate(text);
}

// Labels select a source. Every extra clue narrows that source, never silently drops a constraint.
export function parseAdminSearch(raw: string, scope: SearchScope, today = londonToday()):
  { query: string; options: SearchOptions } | null {
  // Recognise the names used on the dashboard without fuzzy matching any records.
  let query = raw.trim().replace(/\s+/g, " ")
    .replace(/^(who .+|who['’]s .+)\?$/i, "$1")
    .replace(/^who(?: is|['’]s) (?:working|on shift)(?= |$)/i, "shifts status:assigned")
    .replace(/^open shifts(?= |$)/i, "shifts status:open-shift")
    .replace(/^(draft|published) shifts(?= |$)/i, "shifts status:$1")
    .replace(/^(overdue|settled|open) invoices(?= |$)/i, "invoices status:$1")
    .replace(/^(applied|unapplied) (payments|receipts)(?= |$)/i, "$2 status:$1")
    .replace(/^(new|ready|dispatched|cancelled) orders(?= |$)/i, "orders status:$1")
    .replace(/^orders to pack(?= |$)/i, "orders status:to-pack")
    .replace(/^batches on hold(?= |$)/i, "batches status:held")
    .replace(/^lots in stock(?= |$)/i, "lots status:available");
  const options: SearchOptions = { intent:null };
  if (/^shifts$/i.test(query)) query += ":";
  const labelled = /^(shifts?|invoices?|inv|payments?|receipts?|orders?|parcel|tracking(?: number)?|quickbooks(?: customer)?|qb|rota|batch(?:es)?|lots?|coffee(?=:))(?:\s+|(?=[:#]))[:#\s]*(.*)$/i.exec(query);
  if (labelled) {
    options.intent = labels[labelled[1].toLowerCase().split(" ")[0]];
    query = labelled[2];
  }
  if (options.intent === "rota") {
    const day = /^(today|yesterday|tomorrow|this week|last week|next week)$/i.test(query) ? rangeFor(query,today)[0] : searchRotaDate(query);
    return day ? { query:day, options } : null;
  }
  // A lone calendar date has always opened the rota from general search.
  if (!options.intent && (scope === "all" || scope === "people") && searchRotaDate(query)) {
    return { query, options:{ intent:"rota" } };
  }
  if (query.includes("£")) {
    // Require a pound sign. Never turn phone, account or invoice digits into amounts.
    let invalid = false;
    const pence = (raw: string) => {
      const [whole, fraction = ""] = raw.replace(/,/g,"").split(".");
      return Number(whole) * 100 + Number(fraction.padEnd(2,"0"));
    };
    const put = (key: "minPence" | "maxPence" | "amountPence", value: number) => {
      if (options[key] !== undefined || !Number.isSafeInteger(value) || value < 0) invalid = true;
      options[key] = value;
    };
    const totals = /(?:^| )(?:(min:|max:|over |under |at least |at most |between ) *)?£ *(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?(?: *([-–]|to |and ) *£? *(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?)?(?= |$)/gi;
    query = query.replace(totals, (match, keyword, a, b, separator, c, d, offset) => {
      const amount = pence(a + (b || "")), prefix = keyword?.trim().toLowerCase();
      if (!Number.isSafeInteger(amount)) invalid = true;
      if (c) {
        // A pair of independent totals is ambiguous. Only "between" accepts "and".
        if (prefix && prefix !== "between" || separator.trim().toLowerCase() === "and" && prefix !== "between") invalid = true;
        put("minPence", amount);
        put("maxPence", pence(c + (d || "")));
      } else if (prefix === "between" || /^ (?:[-–]|to)(?: |$)/i.test(query.slice(offset + match.length))) invalid = true;
      else if (prefix === "min:" || prefix === "at least" || prefix === "over") put("minPence",amount + Number(prefix === "over"));
      else if (prefix === "max:" || prefix === "at most" || prefix === "under") put("maxPence",amount - Number(prefix === "under"));
      else put("amountPence",amount);
      return "";
    }).trim();
    if (invalid || query.includes("£") || !validSearchTotals(options)) return null;
    if (!options.intent) options.intent = scope === "orders" && (query || options.amountPence === undefined) ? "order" : "amount";
  }
  const status = /(?:^| )status: *([a-z-]+)(?= |$)/i.exec(query);
  if (status) {
    options.status = status[1].toLowerCase();
    query = query.replace(status[0],"").trim();
  } else if (["invoice","payment","order","batch","lot"].includes(options.intent ?? "")) {
    const first = query.split(" ")[0].toLowerCase();
    if (byStatus.has(first)) {
      options.status = first;
      query = query.slice(first.length).trim();
    }
  }
  if (options.status && !byStatus.has(options.status)) return null;
  if (!options.intent && options.status && byStatus.get(options.status)?.includes("Shifts")) options.intent = "shift";
  if (options.intent === "amount" && options.status && byStatus.get(options.status)?.some(source => orders.includes(source))) {
    options.intent = "order";
  }

  // Only interpret a bare four-digit number as a year with an explicit
  // period, so invoice numbers and trading names such as "1080" stay intact.
  let invalid = false;
  query = query.replace(/(?:^| )(?:in|during) (?:([a-z]+) )?(2\d{3})(?= |$)/gi, (_,month,year) => {
    if (options.dateFrom || options.dateTo) invalid = true;
    const first = month ? searchRotaDate("1 " + month + " " + year) : year + "-01-01";
    if (!first) invalid = true;
    else {
      options.dateFrom = first;
      options.dateTo = month ? rangeFor("this month", first)[1] : year + "-12-31";
    }
    return "";
  }).trim();
  const dates = /(?:^| )(?:(on|from|to)(?:: *| ))?(2\d{3}-\d\d-\d\d|\d{1,2}[/.-]\d{1,2}[/.-]2\d{3}|\d{1,2} (?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?: 2\d{3})?|today|yesterday|tomorrow|(?:this|last|next) (?:week|month)|last (?:7|30) days)(?= |$)/gi;
  query = query.replace(dates, (_full, prefix: string|undefined, text: string) => {
    const key = prefix?.toLowerCase();
    const day = calendarDay(text,today);
    const [from,to] = relativeDate.test(text) ? rangeFor(text,today) : [day,day];
    if (!from || !to || (key !== "to" && options.dateFrom) || (key !== "from" && options.dateTo)) invalid = true;
    if (key !== "to") options.dateFrom = from;
    if (key !== "from") options.dateTo = to;
    return "";
  }).trim();
  if (invalid || /(?:^| )(?:on|from|to|status|min|max):/i.test(query) || (options.dateFrom && options.dateTo && options.dateFrom > options.dateTo)) return null;
  if (["order","payment","invoice","shift"].includes(options.intent || "") && /^for .+/i.test(query)) {
    query = query.slice(4);
    if (options.intent === "invoice" || options.intent === "payment") options.named = true;
  }
  if (options.intent === "shift" && !options.dateFrom && !options.dateTo) {
    [options.dateFrom, options.dateTo] = rangeFor("this week",today);
  }
  if (!options.status && !options.dateFrom && !options.dateTo && !hasTotals(options) &&
      query.length < (options.intent ? 1 : 2)) return null;
  return { query, options };
}
