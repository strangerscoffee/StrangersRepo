import type { SearchHit, SearchOptions, SearchSource } from "./adminSearch";
import { allSearchWordsSql, searchTokens } from "./adminSearchQuery";
import type { Env } from "./http";
import { SITE_IDS } from "./rota/types";
import { addDays, isDay, isTime, londonToday, mondayOf, shortDay, siteName } from "./rota/util";

type Shift = {
  id: string; site: string; day: string; start: string; end: string;
  name: string | null; published_at: number | null; changes: number | null;
};

// The planner uses the current rows, including edits to a published week. Deleted
// shifts can remain in publication snapshots, so never search a previous snapshot.
async function search(env: Env, q: string, _hidden: boolean, site?: string, options?: SearchOptions): Promise<SearchHit[]> {
  if (options?.intent !== "shift" || options.amountPence !== undefined ||
      options.minPence !== undefined || options.maxPence !== undefined) return [];
  const { status } = options;
  if (status && !["open-shift", "assigned", "draft", "published"].includes(status)) return [];
  let { dateFrom, dateTo } = options;
  if (!dateFrom && !dateTo) {
    dateFrom = mondayOf(londonToday());
    dateTo = addDays(dateFrom, 6);
  }
  if ((dateFrom && !isDay(dateFrom)) || (dateTo && !isDay(dateTo)) ||
      (dateFrom && dateTo && dateFrom > dateTo)) return [];

  // A site typed alongside a name is the shift location, not a person's home site.
  const tokens = searchTokens(q);
  if (q && !tokens.length) return [];
  const name: string[] = [];
  for (const token of tokens) {
    const location = token.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    if (!SITE_IDS.has(location)) name.push(token);
    else if (site && site !== location) return [];
    else {
      if (name.at(-1) === "the") name.pop();
      if (name.at(-1) === "at" || name.at(-1) === "in") name.pop();
      site = location;
    }
  }
  if (name.length && status === "open-shift") return [];

  // Start with staff names for a person lookup. This checks each name once and
  // uses the (user_id,day) index even when a date filter has no upper bound.
  const active = "u.active=1 AND u.role IN ('admin','manager','staff')";
  const assignments = name.length
    ? "users u CROSS JOIN rota_shifts s ON s.user_id=u.id"
    : `rota_shifts s LEFT JOIN users u ON u.id=s.user_id AND ${active}`;
  const clauses = [name.length ? active : "(s.user_id IS NULL OR u.id IS NOT NULL)"];
  const params: (string | number)[] = [];
  if (dateFrom) { clauses.push("s.day>=?"); params.push(dateFrom); }
  if (dateTo) { clauses.push("s.day<=?"); params.push(dateTo); }
  if (site) { clauses.push("s.site=?"); params.push(site); }
  if (status === "open-shift") clauses.push("s.user_id IS NULL");
  if (status === "assigned") clauses.push("s.user_id IS NOT NULL");
  if (status === "published") clauses.push("w.published_at IS NOT NULL");
  if (status === "draft") clauses.push("w.published_at IS NULL");
  if (name.length) clauses.push(allSearchWordsSql("u.name_key", "?" + params.push(JSON.stringify(name))));
  const limit = options.resultLimit === 31 ? 31 : 9;
  const { results } = await env.DB.prepare(`SELECT s.id,s.site,s.day,s.start,s.end,u.name,w.published_at,w.changes
    FROM ${assignments}
    LEFT JOIN rota_weeks w ON w.week=date(s.day,'-6 days','weekday 1')
    WHERE ${clauses.join(" AND ")}
    ORDER BY s.day ${dateFrom ? "ASC" : "DESC"},s.start,s.site,s.id LIMIT ?`)
    .bind(...params, limit).all<Shift>();

  return results.flatMap(row => {
    if (!SITE_IDS.has(row.site) || !isDay(row.day) || !isTime(row.start) || !isTime(row.end) || row.start >= row.end) return [];
    const published = row.published_at != null;
    const label = published ? "Published" : "Draft";
    const week = mondayOf(row.day);
    return [{
      kind: "shift", id: row.id, site: row.site, title: (row.name ?? "Open shift") + " · " + siteName(row.site),
      subtitle: shortDay(row.day) + " " + row.day.slice(0, 4) + " · " + row.start + "–" + row.end,
      route: "#schedule/week/" + week, status: label, score: 70,
      matchReason: name.length ? "Staff name" : status === "open-shift" ? "Unassigned shift" : "Rota",
      details: [
        {label: "Week beginning", value: shortDay(week) + " " + week.slice(0, 4)},
        {label: "Rota", value: published && row.changes ? "Edited since publication" : label},
      ],
    }];
  });
}

export const shiftSearchSources: SearchSource[] = [
  { name: "Shifts", scopes: ["all", "people"], supportsSite: true, search },
];
