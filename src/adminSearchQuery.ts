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

export function searchRotaDate(query: string): string | undefined {
  const british = /^(\d{1,2})([/.\-])(\d{1,2})\2(2\d{3})$/.exec(query);
  const day = british
    ? [british[4], british[3].padStart(2, "0"), british[1].padStart(2, "0")].join("-")
    : /^2\d{3}-\d{2}-\d{2}$/.exec(query)?.[0];
  if (!day) return;
  const timestamp = Date.parse(day + "T12:00:00Z");
  if (Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === day) return day;
}
