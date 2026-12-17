import { shiftSearchSources } from "./adminSearchShifts";
import { allSearchWordsSql, parseAdminSearch, searchRotaDate, searchTokens, searchWords, supportsFilters } from "./adminSearchQuery";
import { roasterySearchSources } from "./adminSearchRoastery";
import { commerceSearchSources } from "./adminSearchCommerce";
import { financeSearchSources } from "./adminSearchFinance";
import { ApiError, invalid, json, readJson, type Env } from "./http";
import { mondayOf } from "./slackDiaryText";

export type SearchScope = "all" | "orders" | "money" | "people" | "customers" | "roastery";
export type SearchHit = {
  kind: "business" | "order" | "shop" | "invoice" | "payment" | "person" | "parcel" | "quickbooks" | "operation" | "shift" | "lot" | "batch" | "coffee";
  id: string;
  title: string;
  subtitle: string;
  status?: string;
  amountPence?: number;
  route: string;
  details?: { label: string; value: string }[];
  score?: number;
  site?: string;
  sites?: string[];
  matchReason?: string;
  refreshedAt?: number;
};

export type SearchOptions = {
  intent: "invoice" | "payment" | "order" | "amount" | "parcel" | "quickbooks" | "rota" | "shift" | "batch" | "lot" | "coffee" | null;
  named?: boolean;
  minPence?: number;
  maxPence?: number;
  resultLimit?: number;
  dateFrom?: string;
  dateTo?: string;
  status?: string;
  amountPence?: number;
};

export type SearchSource = {
  name: string;
  scopes: SearchScope[];
  supportsSite?: boolean;
  search(env: Env, q: string, hidden: boolean, site?: string, options?: SearchOptions): Promise<SearchHit[]>;
};

type AppLinks = { diary: string; rota: string };
const sites = new Map([["roastery", "Roastery"], ["cafe", "Cafe"], ["asg", "ASG"], ["factory", "Factory"]]);
const peopleSites = new Map([...sites, ["office", "Office"]]);
const scopes = new Set<SearchScope>(["all", "orders", "money", "people", "customers", "roastery"]);
const roles = new Map([["admin", "Admin"], ["manager", "Manager"], ["staff", "Staff"]]);
const hitLimit = 8;
const sourceDeadlineMs = 1200;
const siteQuery = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const matchName = (value: string, q: string) => value.toLowerCase() === q ? 90 : value.toLowerCase().startsWith(q) ? 70 : 0;

type PersonRow = { id: string; name: string; role: string; primary_site: string | null; sites: string | null; score: number };
async function searchPeople(env: Env, q: string, _hidden: boolean, site?: string, options?: SearchOptions): Promise<SearchHit[]> {
  const lower = q.toLowerCase();
  const assignment = siteQuery(q);
  const assignedTo = (parameter: string) => `(r.primary_site=${parameter} OR EXISTS (
    SELECT 1 FROM json_each(CASE WHEN json_valid(r.sites) THEN r.sites ELSE '[]' END) WHERE value=${parameter}
  ))`;
  const { results } = await env.DB.prepare(`SELECT u.id,u.name,u.role,r.primary_site,r.sites,
    CASE WHEN u.name_key=?1 THEN 90
      WHEN u.name_key>=?1 AND u.name_key<?2 THEN 70
      WHEN ${allSearchWordsSql("u.name_key", "?3")} THEN 62
      WHEN ?4 IS NOT NULL AND ${assignedTo("?4")} THEN 52 ELSE 0 END AS score
    FROM users u LEFT JOIN rota_people r ON r.user_id=u.id
    WHERE u.active=1 AND u.role IN ('admin','manager','staff') AND score>0
    AND (?5 IS NULL OR ${assignedTo("?5")})
    ORDER BY score DESC,u.name_key LIMIT ?6`)
    .bind(lower, lower + "\u{10FFFF}", searchWords(q), peopleSites.has(assignment) ? assignment : null, site ?? null, options?.resultLimit ?? hitLimit)
    .all<PersonRow>();
  return results.map(row => {
    let otherSites: unknown = [];
    try { otherSites = JSON.parse(row.sites || "[]"); } catch { /* Older records can lack assigned sites. */ }
    const assignments = [...new Set([row.primary_site, ...(Array.isArray(otherSites) ? otherSites : [])])]
      .filter((value): value is string => typeof value === "string" && peopleSites.has(value));
    const role = roles.get(row.role) ?? "Staff";
    return {
      kind: "person", id: row.id, title: row.name, subtitle: [role, ...assignments.map(id => peopleSites.get(id))].join(" · "),
      route: "#people?" + new URLSearchParams({ person: row.id }), sites: assignments,
      matchReason: row.score === 52 ? "Assigned site" : "Staff name", score: row.score,
    };
  });
}

const diarySections = new Map([
  ["day", "Today"], ["week", "This week"], ["history", "Last 4 weeks"], ["inspect", "EHO inspection mode"],
  ["extras", "Extra checks"], ["cleaning", "Cleaning"], ["prove", "Prove it"], ["allergens", "Allergens"],
  ["templog", "Temperature log"], ["review", "4-weekly review"], ["deliveries", "Deliveries"],
  ["maintenance", "Maintenance"], ["fire", "Fire safety log"], ["firelog", "Fire safety records"],
  ["accidents", "Accident book"], ["eho", "Last EHO inspection report"], ["plans", "HACCP & risk"], ["suppliers", "Suppliers"],
  ["contacts", "Contacts"], ["staff", "Staff training"], ["onboarding", "Onboarding"], ["setup", "Setup"],
]);
function searchOperations(q: string, site: string | undefined, links: AppLinks, origin: string, options?: SearchOptions): SearchHit[] {
  const lower = q.toLowerCase();
  const hits: SearchHit[] = [];
  const date = searchRotaDate(q);
  if (date) {
    hits.push({ kind: "operation", id: "rota:" + date, title: "Rota · " + date, subtitle: "Weekly rota",
      route: new URL("#week/" + mondayOf(date), new URL(links.rota, origin)).href,
      sites: [...peopleSites.keys()], matchReason: "Rota date", score: 100 });
  }
  if (options?.intent === "rota" || site && !sites.has(site)) return hits;
  const location = siteQuery(q);
  for (const [id, title] of sites) {
    const score = matchName(title, location);
    if (score && (!site || site === id)) hits.push({
      kind: "operation", id, title, subtitle: "Site settings", site: id,
      route: "#settings/sites?" + new URLSearchParams({ site: id }), matchReason: "Site name", score,
    });
  }
  const diaryQuery = lower.replace(/^(?:kitchen )?diary(?:\s+|$)/, "");
  const words = searchTokens(diaryQuery);
  for (const [section, title] of diarySections) {
    const sectionName = title.toLowerCase();
    const wordMatch = words.length > 0 && words.every(word => sectionName.includes(word));
    const score = diaryQuery ? matchName(title, diaryQuery) || (wordMatch ? 62 : 0) : section === "day" ? 90 : 0;
    if (!score) continue;
    const target = new URL(links.diary, origin);
    if (site) target.searchParams.set("site", site);
    target.hash = section;
    hits.push({
      kind: "operation", id: "diary:" + section, title, subtitle: site ? "Kitchen Diary · " + sites.get(site) : "Kitchen Diary",
      route: target.href, site, matchReason: "Diary section", score,
    });
  }
  return hits;
}

const hiddenLabels: Partial<Record<SearchHit["kind"], string>> = {
  order: "Wholesale order", shop: "Shop order", parcel: "Royal Mail parcel", invoice: "Wholesale invoice", payment: "QuickBooks Live payment",
};

function hideFigures(hit: SearchHit): SearchHit | null {
  if (["business", "quickbooks", "lot", "batch", "coffee"].includes(hit.kind)) return null;
  const { amountPence: _amount, details, ...safe } = hit;
  const label = hiddenLabels[hit.kind];
  if (!label) return { ...safe, details };
  // Free-form references, company names and location labels may contain figures.
  return {
    kind: safe.kind, id: safe.id, title: hit.kind === "order" ? "Order " + hit.id : safe.title, subtitle: label,
    route: safe.route, score: safe.score, site: safe.site, status: hit.kind === "order" || hit.kind === "shop" ? undefined : safe.status,
    refreshedAt: safe.refreshedAt,
  };
}

const sourcesForIntent: Record<NonNullable<SearchOptions["intent"]>, readonly string[]> = {
  invoice: ["Invoices"],
  payment: ["Payments"],
  order: ["Wholesale orders", "Shop orders", "Parcels"],
  amount: ["Invoices", "Payments"],
  parcel: ["Parcels"],
  quickbooks: ["QuickBooks customers"],
  rota: ["Operations"], shift: ["Shifts"],
  batch: ["Roastery"], lot: ["Roastery"], coffee: ["Roastery"],
};

async function runSource(source: SearchSource, env: Env, q: string, hidden: boolean, site: string | undefined, options: SearchOptions) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), sourceDeadlineMs); });
    const hits = await Promise.race([source.search(env, q, hidden, site, options), deadline]);
    return { hits, name: source.name };
  } catch {
    return { hits: null, name: source.name };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function handleAdminSearch(req: Request, env: Env, links: AppLinks): Promise<Response> {
  if (req.method !== "POST") throw new ApiError(405, "method_not_allowed", "Use POST to search Admin.");
  const body = await readJson<{ q?: unknown; scope?: unknown; hidden?: unknown; site?: unknown; source?: unknown; expand?: unknown; explain?: unknown }>(req, 1024);
  if (!body || typeof body.q !== "string") throw invalid("Enter text to search.");
  const q = body.q.trim();
  if (q.length > 80 || /[\u0000-\u001f\u007f]/.test(q)) throw invalid("Enter up to 80 characters of search text.");
  const scope = body.scope ?? "all";
  if (typeof scope !== "string" || !scopes.has(scope as SearchScope)) throw invalid("Choose a search scope.");
  const hidden = body.hidden ?? false;
  if (typeof hidden !== "boolean") throw invalid("Choose a valid display setting.");
  const site = body.site === "" ? undefined : body.site ?? undefined;
  if (site !== undefined && (typeof site !== "string" || !peopleSites.has(site))) throw invalid("Choose a site.");
  const source = body.source;
  if (body.expand !== undefined && typeof body.expand !== "boolean" || body.expand && !source) {
    throw invalid("Choose a single source to show more results.");
  }
  const sources: SearchSource[] = [
    ...commerceSearchSources,
    ...financeSearchSources,
    ...roasterySearchSources,
    ...shiftSearchSources,
    { name: "People", scopes: ["all", "people"], supportsSite: true, search: searchPeople },
    { name: "Operations", scopes: ["all", "people"], supportsSite: true,
      search: async (_env, query, _hidden, site, options) => searchOperations(query, site, links, new URL(req.url).origin, options) },
  ];
  const available = sources.filter(value => value.scopes.includes(scope as SearchScope));
  if (source !== undefined && !available.some(value => source === value.name)) throw invalid("Choose a search source.");
  const privateAmount = hidden && (q.includes("£") || /(?:^|\s)(?:min|max):/i.test(q));
  const parsed = privateAmount ? null : parseAdminSearch(q, scope as SearchScope);
  if (!parsed) return json({ results: [], unavailable: [], ...(body.explain === true && !privateAmount && q.length >= 2
    ? { invalidFilters:true } : {}) });
  const { query, options } = parsed;
  const visibleLimit = body.expand ? 30 : hitLimit;
  // One extra row tells the UI when a larger window would be useful.
  options.resultLimit = visibleLimit + 1;
  const intended = options.intent && sourcesForIntent[options.intent];

  const outcomes = await Promise.all(available
    .filter(value => (source === undefined || source === value.name) &&
      (value.name !== "Shifts" || options.intent === "shift") &&
      (!intended || intended.includes(value.name)) && supportsFilters(value.name, options) &&
      // Never scan whole registers whose records lack a known staff site.
      (!site || value.supportsSite && (value.name !== "Roastery" || site === "roastery")) &&
      (!hidden || !["Customers", "QuickBooks customers", "Roastery"].includes(value.name)))
    .map(value => runSource(value, env, query, hidden, site, options)));
  // A stable sort preserves the date and relevance order from each source on ties.
  const more: string[] = [], capped: string[] = [];
  const results = outcomes.flatMap(({ name,hits }) => {
    const visible = (hits ?? []).filter(hit => !site || hit.site === site || hit.sites?.includes(site))
      .flatMap(hit => {
        const safe = hidden ? hideFigures(hit) : hit;
        return safe ? [safe] : [];
      });
    if (visible.length > visibleLimit) (body.expand ? capped : more).push(name);
    return visible.slice(0,visibleLimit);
  }).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const unavailable = outcomes.filter(({hits}) => hits === null).map(({name}) => name);
  // Always show the interpreted dates, including any year inferred from a short date.
  return json({ results, unavailable, ...(more.length ? { more } : {}), ...(capped.length ? { capped } : {}),
    ...(body.explain === true ? { criteria: { text: query, intent:options.intent, named:options.named, status:options.status,
      minPence:options.minPence, maxPence:options.maxPence, amountPence:options.amountPence },
      ...(!outcomes.length && !source ? { incompatible:true } : {}) } : {}),
    ...(options.dateFrom || options.dateTo
    ? { dates: { from: options.dateFrom, to: options.dateTo } } : {}) });
}
