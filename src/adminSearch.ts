import { commerceSearchSources } from "./adminSearchCommerce";
import { financeSearchSources } from "./adminSearchFinance";
import { ApiError, invalid, json, readJson, type Env } from "./http";
import { mondayOf } from "./slackDiaryText";

export type SearchScope = "all" | "orders" | "money" | "people" | "customers";
export type SearchHit = {
  kind: "business" | "order" | "shop" | "invoice" | "payment" | "person" | "parcel" | "quickbooks" | "operation";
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

export type SearchSource = {
  name: string;
  scopes: SearchScope[];
  search(env: Env, q: string, hidden: boolean, site?: string): Promise<SearchHit[]>;
};

type AppLinks = { diary: string; rota: string };
const sites = new Map([["roastery", "Roastery"], ["cafe", "Cafe"], ["asg", "ASG"], ["factory", "Factory"]]);
const peopleSites = new Map([...sites, ["office", "Office"]]);
const scopes = new Set<SearchScope>(["all", "orders", "money", "people", "customers"]);
const roles = new Map([["admin", "Admin"], ["manager", "Manager"], ["staff", "Staff"]]);
const hitLimit = 8;
const sourceDeadlineMs = 1200;
const matchName = (value: string, q: string) => value.toLowerCase() === q ? 90 : value.toLowerCase().startsWith(q) ? 70 : 0;

type PersonRow = { id: string; name: string; role: string; primary_site: string | null; sites: string | null };
async function searchPeople(env: Env, q: string, _hidden: boolean, site?: string): Promise<SearchHit[]> {
  const lower = q.toLowerCase();
  const { results } = await env.DB.prepare(`SELECT u.id,u.name,u.role,r.primary_site,r.sites
    FROM users u LEFT JOIN rota_people r ON r.user_id=u.id
    WHERE u.active=1 AND u.role IN ('admin','manager','staff') AND
      (u.name_key>=?1 AND u.name_key<?2 OR
       (?3 IS NOT NULL AND (r.primary_site=?3 OR EXISTS (
         SELECT 1 FROM json_each(CASE WHEN json_valid(r.sites) THEN r.sites ELSE '[]' END) WHERE value=?3))))
    AND (?4 IS NULL OR r.primary_site=?4 OR EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(r.sites) THEN r.sites ELSE '[]' END) WHERE value=?4))
    ORDER BY u.name_key=?1 DESC,u.name_key LIMIT ?5`)
    .bind(lower, lower + "\u{10FFFF}", peopleSites.has(lower) ? lower : null, site ?? null, hitLimit).all<PersonRow>();
  return results.map(row => {
    let otherSites: unknown = [];
    try { otherSites = JSON.parse(row.sites || "[]"); } catch { /* Older records can lack assigned sites. */ }
    const assignments = [...new Set([row.primary_site, ...(Array.isArray(otherSites) ? otherSites : [])])]
      .filter((value): value is string => typeof value === "string" && peopleSites.has(value));
    const role = roles.get(row.role) ?? "Staff";
    const nameScore = matchName(row.name, lower);
    return {
      kind: "person", id: row.id, title: row.name, subtitle: [role, ...assignments.map(id => peopleSites.get(id))].join(" · "),
      route: "#people?" + new URLSearchParams({ person: row.id }), sites: assignments,
      matchReason: nameScore ? "Staff name" : "Assigned site", score: nameScore || 52,
    };
  });
}

const diarySections = new Map([
  ["day", "Today"], ["week", "This week"], ["history", "Last 4 weeks"], ["inspect", "EHO inspection mode"],
  ["extras", "Extra checks"], ["cleaning", "Cleaning"], ["prove", "Prove it"], ["allergens", "Allergens"],
  ["templog", "Temperature log"], ["review", "4-weekly review"], ["deliveries", "Deliveries"],
  ["maintenance", "Maintenance"], ["fire", "Fire safety log"], ["firelog", "Fire safety records"],
  ["eho", "Last EHO inspection report"], ["plans", "HACCP & risk"], ["suppliers", "Suppliers"],
  ["contacts", "Contacts"], ["staff", "Staff training"], ["onboarding", "Onboarding"], ["setup", "Setup"],
]);
function searchOperations(q: string, site: string | undefined, links: AppLinks, origin: string): SearchHit[] {
  const lower = q.toLowerCase();
  const hits: SearchHit[] = [];
  for (const [id, title] of sites) {
    const score = matchName(title, lower);
    if (score && (!site || site === id)) hits.push({
      kind: "operation", id, title, subtitle: "Site settings", site: id,
      route: "#settings/sites?" + new URLSearchParams({ site: id }), matchReason: "Site name", score,
    });
  }
  const date = /^(?:rota\s+)?([2][0-9]{3}-\d\d-\d\d)$/i.exec(q)?.[1];
  if (date) {
    const timestamp = Date.parse(date + "T12:00:00Z");
    if (Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date) {
      hits.push({ kind: "operation", id: "rota:" + date, title: "Rota · " + date, subtitle: "Weekly rota",
        route: new URL("#week/" + mondayOf(date), new URL(links.rota, origin)).href, matchReason: "Rota date", score: 100 });
    }
  }
  if (site && !sites.has(site)) return hits;
  const diaryQuery = lower.replace(/^(?:kitchen )?diary(?:\s+|$)/, "");
  for (const [section, title] of diarySections) {
    const score = diaryQuery ? matchName(title, diaryQuery) : section === "day" ? 90 : 0;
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
  if (hit.kind === "business" || hit.kind === "quickbooks") return null;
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

async function runSource(source: SearchSource, env: Env, q: string, hidden: boolean, site?: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), sourceDeadlineMs); });
    const hits = await Promise.race([source.search(env, q, hidden, site), deadline]);
    return { hits, name: source.name };
  } catch {
    return { hits: null, name: source.name };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function handleAdminSearch(req: Request, env: Env, links: AppLinks): Promise<Response> {
  if (req.method !== "POST") throw new ApiError(405, "method_not_allowed", "Use POST to search Admin.");
  const body = await readJson<{ q?: unknown; scope?: unknown; hidden?: unknown; site?: unknown; source?: unknown }>(req, 1024);
  if (!body || typeof body.q !== "string") throw invalid("Enter text to search.");
  const q = body.q.trim();
  if (q.length > 80 || /[\u0000-\u001f\u007f]/.test(q)) throw invalid("Enter up to 80 characters of search text.");
  const scope = body.scope ?? "all";
  if (typeof scope !== "string" || !scopes.has(scope as SearchScope)) throw invalid("Choose a search scope.");
  const hidden = body.hidden ?? false;
  if (typeof hidden !== "boolean") throw invalid("Choose a valid display setting.");
  const site = body.site || undefined;
  if (site !== undefined && (typeof site !== "string" || !peopleSites.has(site))) throw invalid("Choose a site.");
  const source = body.source;
  const sources: SearchSource[] = [
    ...commerceSearchSources,
    ...financeSearchSources,
    { name: "People", scopes: ["all", "people"], search: searchPeople },
    { name: "Operations", scopes: ["all", "people"], search: async () => searchOperations(q, site, links, new URL(req.url).origin) },
  ];
  const available = sources.filter(value => value.scopes.includes(scope as SearchScope));
  if (source !== undefined && !available.some(value => source === value.name)) throw invalid("Choose a search source.");
  if (q.length < 2) return json({ results: [], unavailable: [] });

  const outcomes = await Promise.all(available
    .filter(value => (source === undefined || source === value.name) &&
      (!hidden || !["Customers", "QuickBooks customers"].includes(value.name)))
    .map(value => runSource(value, env, q, hidden, site)));
  const results = outcomes.flatMap(({ hits }) => (hits ?? [])
    .filter(hit => !site || hit.site === site || hit.sites?.includes(site))
    .slice(0, hitLimit)
    .flatMap(hit => {
      const safe = hidden ? hideFigures(hit) : hit;
      return safe ? [safe] : [];
    }))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.title.localeCompare(b.title, "en-GB"))
    .slice(0, 54);
  return json({ results, unavailable: outcomes.filter(({hits}) => hits === null).map(({name}) => name) });
}
