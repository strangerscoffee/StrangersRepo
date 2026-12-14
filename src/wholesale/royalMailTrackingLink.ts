import "../../public/shared/wholesale-preparation.js";

function trackingPrefixes(domain: string, paths: string[]) {
  return ["https://", "http://"].flatMap(scheme => [domain, "www." + domain].flatMap(host =>
    paths.map(path => scheme + host + path)));
}

// Saved URLs have a normalized scheme and host. Match the entire saved path,
// query and fragment so a reference in an unrelated URL cannot identify a booking.
const currentPrefixes = trackingPrefixes("royalmail.com", [
  "/track-your-item#/tracking-results/", "/track-your-item/#/tracking-results/",
]);
const legacyPrefixes = [
  ...trackingPrefixes("royalmail.com", ["/portal/rm/track?trackNumber="]),
  ...trackingPrefixes("parcelforce.com", ["/portal/pw/track?trackNumber=", "/track-trace?trackNumber=", "/track-trace/?trackNumber="]),
];
const formats = [
  { prefixes: [...currentPrefixes, ...legacyPrefixes], suffix: "" },
  { prefixes: legacyPrefixes, suffix: "&track=1" },
];

export function savedRoyalMailTrackingLinkMatches(link: string | undefined, number: string | null | undefined) {
  if (!link || !number || globalThis.SCWholesalePreparation.numberFromRoyalMailLink(link) !== number) return false;
  return formats.some(({ prefixes, suffix }) => link.endsWith(suffix) &&
    prefixes.includes(link.slice(0, link.length - number.length - suffix.length)));
}

export function royalMailTrackingNumberSql(number: string) {
  return `length(${number}) IN (9,11,13,14,16,21) AND ${number} NOT GLOB '*[^0-9A-Z]*'
    AND (${number} GLOB '*[0-9]*' OR (length(${number})=21 AND ${number} NOT GLOB '*[^A-F]*'))`;
}

export function savedRoyalMailTrackingLinkMatchesSql(link: string, number: string) {
  const alternatives = formats.map(({ prefixes, suffix }) => {
    const prefixLength = `length(${link})-length(${number})-${suffix.length}`;
    const prefix = `substr(${link},1,${prefixLength})`;
    const reference = `substr(${link},${prefixLength}+1,length(${number}))`;
    return `(${prefix} IN (${prefixes.map(value => `'${value}'`).join(",")})
      AND upper(${reference})=${number} AND ${link}=${prefix}||${reference}||'${suffix}')`;
  });
  return `(${royalMailTrackingNumberSql(number)} AND (${alternatives.join(" OR ")}))`;
}
