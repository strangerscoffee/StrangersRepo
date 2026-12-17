import type { SearchHit, SearchOptions, SearchSource } from "./adminSearch";
import { allSearchWordsSql, searchTokens } from "./adminSearchQuery";
import type { Env } from "./http";
import { products } from "./wholesale/catalogue.js";
import { CATALOGUE_READ_LIMIT } from "./wholesale/photoLookup";

const bundled = JSON.stringify(products.map(({ id, title, name, origin, process, notes }) => ({ id, title, name, origin, process, notes })));
const batchCode = /^RH-\d{6}-[A-F0-9]{8}$/;
type Result = {
  kind: "lot" | "batch" | "coffee";
  id: string;
  title: string;
  code: string;
  supplier: string;
  lotCode: string;
  origin: string;
  process: string;
  tasting: string;
  day: string | null;
  status: string;
  score: number;
};

function hit(row: Result): SearchHit[] {
  const { kind, id, code, title, origin, process, score } = row;
  const common = { id, site: "roastery", score };
  if (kind === "coffee") {
    if (!/^[a-z][a-z0-9-]{0,79}$/.test(id)) return [];
    return [{ ...common, kind, title, subtitle: [origin, process].filter(Boolean).join(" · ") || "Roasting plan",
      route: "#roasting?coffee=" + id, matchReason: "Coffee catalogue",
      details: row.tasting ? [{ label: "Tasting notes", value: row.tasting }] : [] }];
  }
  if (!/^[\w-]{16,64}$/.test(id)) return [];
  if (kind === "lot") return [{ ...common, kind, title: "Lot " + code, subtitle: title + " · " + row.supplier,
    route: "#roasting?lot=" + id, status: row.status, matchReason: "Green lot" }];
  if (!batchCode.test(code)) return [];
  return [{ ...common, kind, title: "Batch " + code, subtitle: title + " · " + row.day,
    route: "#roasting?batch=" + code, status: row.status, matchReason: "Roast batch",
    details: [{ label: "Green lot", value: row.lotCode }, { label: "Supplier", value: row.supplier }] }];
}

// One read for the three views. Match text across the operational fields without
// bringing private production notes, prices or a complete register into Search.
async function search(env: Env, q: string, hidden: boolean, site?: string, options?: SearchOptions): Promise<SearchHit[]> {
  if (hidden || site && site !== "roastery" || options?.amountPence != null || options?.minPence != null || options?.maxPence != null) return [];
  const { intent, status, dateFrom, dateTo } = options ?? {};
  const tokens = searchTokens(q);
  if (!tokens.length && (q || !status && !dateFrom && !dateTo)) return [];
  const params: string[] = [];
  function bind(value: string) {
    params.push(value);
    return "?" + params.length;
  }
  const clauses: string[] = [];
  const matches = (fields: string) => !tokens.length ? "1" : allSearchWordsSql(fields, bind(JSON.stringify(tokens)));
  const rank = (field: string, score: number) => !q ? "60" :
    `CASE WHEN lower(${field})=${bind(q.toLowerCase())} THEN 95
      WHEN instr(lower(${field}),${bind(q.toLowerCase())})=1 THEN 74 ELSE ${score} END`;
  const exact = batchCode.test(q.toUpperCase());
  if ((!intent || intent === "batch") && (!status || status === "held" || status === "released")) {
    const filters = [exact ? "b.code=" + bind(q.toUpperCase()) :
      matches("b.code||' '||l.code||' '||l.title||' '||l.supplier||' '||b.operator")];
    if (dateFrom) filters.push("b.day>=" + bind(dateFrom));
    if (dateTo) filters.push("b.day<=" + bind(dateTo));
    if (status) filters.push(status === "held" ? "b.released_at IS NULL" : "b.released_at IS NOT NULL");
    clauses.push(`SELECT 'batch' kind,b.id AS id,l.title,b.code,l.supplier,l.code lotCode,'' origin,'' process,'' tasting,b.day,
      CASE WHEN b.released_at IS NULL THEN 'On hold' ELSE 'Released' END status,
      ${exact ? "100" : rank("b.code", 52)} score, b.at
      FROM roasting_batches b JOIN roasting_lots l ON l.id=b.lot_id WHERE ${filters.join(" AND ")}`);
  }
  if (!dateFrom && !dateTo && (intent === "lot" || !intent && !exact) &&
      (!status || status === "available" || status === "empty")) {
    clauses.push(`SELECT 'lot' kind,l.id,l.title,l.code,l.supplier,'' lotCode,'' origin,'' process,'' tasting,NULL day,
      CASE WHEN l.grams>0 THEN 'Available' ELSE 'Empty' END status,${rank("l.code", 59)} score,0 at
      FROM roasting_lots l WHERE ${matches("l.code||' '||l.title||' '||l.supplier")}
      ${status === "available" ? "AND l.grams>0" : status === "empty" ? "AND l.grams=0" : ""}`);
  }
  if (!dateFrom && !dateTo && !status && (intent === "coffee" || !intent && !exact)) {
    // Respect admin edits and deactivations, including a price-only override
    // with no product object. Read the same limited catalogue as the roast plan.
    clauses.push(`SELECT 'coffee' kind,id,title,'' code,'' supplier,'' lotCode,origin,process,tasting,NULL day,'' status,${rank("title", 65)} score,0 at FROM (
      WITH saved AS (
        SELECT id,data FROM wholesale_preview WHERE kind='catalogue' AND json_valid(data)
        ORDER BY updated_at DESC,id LIMIT ${CATALOGUE_READ_LIMIT}
      ), defaults AS (
        SELECT value->>'$.id' id,value product FROM json_each(${bind(bundled)})
      ), active AS (
        SELECT defaults.id,coalesce(saved.data->'$.product',defaults.product) product
          FROM defaults LEFT JOIN saved USING(id) WHERE coalesce(saved.data->>'$.active',1)
        UNION ALL
        SELECT id,data->'$.product' FROM saved
          WHERE coalesce(data->>'$.active',1) AND id NOT IN (SELECT id FROM defaults)
      )
      SELECT id,product->>'$.title' title,coalesce(product->>'$.origin','') origin,
        coalesce(product->>'$.process','') process,coalesce(product->>'$.name','') name,
        coalesce(product->>'$.notes','') tasting FROM active
    ) WHERE title<>'' AND ${matches("id||' '||title||' '||name||' '||origin||' '||process||' '||tasting")}`);
  }
  if (!clauses.length) return [];
  const statement = env.DB.prepare(clauses.join(" UNION ALL ") + " ORDER BY score DESC,at DESC,title,kind,id LIMIT " + (options?.resultLimit === 31 ? 31 : options?.resultLimit === 9 ? 9 : 8));
  const { results } = await (params.length ? statement.bind(...params) : statement).all<Result>();
  return results.flatMap(hit);
}

export const roasterySearchSources: SearchSource[] = [
  { name: "Roastery", scopes: ["all", "roastery"], supportsSite: true, search },
];
