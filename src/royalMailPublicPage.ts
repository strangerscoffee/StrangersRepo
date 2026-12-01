import "../public/shared/wholesale-preparation.js";
import { readBytes } from "./http";
import { royalMailScanState } from "./royalMailScanState";

export interface RoyalMailPageBrowser {
  quickAction(action: "scrape", options: BrowserRunScrapeOptions): Promise<Response>;
}

export type PublicParcelStatus = "awaiting" | "in-transit" | "out-for-delivery" | "delivered" | "exception";
export type PublicTrackingFailure = "different-page" | "reference-mismatch" | "status-unreadable" | "page-unavailable";
export type PublicTrackingSource = "browser" | "carrier" | "parcel";
export type PublicTrackingObservation = (
  | { kind: "observed"; status: PublicParcelStatus; royalMailHasParcel?: true; laterCustody?: true; returnedToSender?: true }
  | { kind: "unavailable"; reason?: PublicTrackingFailure; source?: PublicTrackingSource }
  | { kind: "blocked" | "rate-limited"; retryAfterMs?: number; source?: "browser" | "carrier" }
) & { browserMs?: number };

const tracker = "https://www.royalmail.com/track-your-item";
const result = "#rml_track_and_trace .tracking-information";
const referenceField = ".tracking-details .tracking-detail > .tracking-number-label + :is(span, div, p)";
const reference = result + " " + referenceField;
const currentStatus = result + ":has(" + referenceField + ") .status-icon img.status-icon-img";
// The reference card and icon load asynchronously. Wait for both fields in the
// same card, then check the actual reference and current status in the response.
const readyStatus = result + ":has(" + referenceField + ":not(:empty)) .status-icon img.status-icon-img[alt]:not([alt=''])";
const postcodeCheck = "#rml_track_and_trace .postcode-verification-form label";
const gateFrame = "iframe[title*='challenge' i], iframe[title*='captcha' i], iframe[title*='consent' i]";
const viewport = { width: 1280, height: 900 };
const categories = new Map<string, PublicParcelStatus>([
  ["we're expecting it", "awaiting"],
  ["in transit", "in-transit"],
  ["left origin country", "in-transit"],
  ["left the uk", "in-transit"],
  ["ready for delivery", "out-for-delivery"],
  ["delivery attempted", "exception"],

  ["restricted or prohibited contents", "exception"],
  ["delivered", "delivered"],
]);

function retryDelay(value?: string | null): number | undefined {
  if (!value) return;
  const trimmed = value.trim();
  const delay = /^\d+$/.test(trimmed) ? Number(trimmed) * 1000 : Date.parse(trimmed) - Date.now();
  if (delay > 0) return Math.min(delay, Number.MAX_SAFE_INTEGER);
}

function restricted(status: number, source: "browser" | "carrier", retryAfter?: string | null): PublicTrackingObservation | null {
  const delay = retryDelay(retryAfter);
  if (![401, 403, 429, 451].includes(status) && !(status === 503 && delay)) return null;
  const kind = status === 429 || status === 503 ? "rate-limited" : "blocked";
  return delay ? { kind, source, retryAfterMs: delay } : { kind, source };
}

type Element = BrowserRunScrapeSuccessResponse["result"][number]["results"][number];

function visible(nodes: Element[]) {
  return nodes.filter(node => node.width > 0 && node.height > 0);
}

// Read the reference rendered beside "Tracking number" and the accessible name of the
// current status icon. History, progress illustrations and general page copy are unrelated.
export async function observeRoyalMailPublicPage(browser: RoyalMailPageBrowser, trackingNumber: string): Promise<PublicTrackingObservation> {
  const preparation = globalThis.SCWholesalePreparation;
  if (!trackingNumber || preparation.royalMailTrackingNumber(trackingNumber) !== trackingNumber) {
    return { kind: "unavailable", reason: "reference-mismatch" };
  }
  const url = preparation.royalMailTrackingUrl(trackingNumber)!;
  try {
    const response = await browser.quickAction("scrape", {
      url, elements: [reference, currentStatus, postcodeCheck, gateFrame].map(selector => ({ selector })),
      gotoOptions: { waitUntil: "domcontentloaded", timeout: 20000 },
      waitForSelector: { selector: readyStatus, visible: true, timeout: 10000 },
      actionTimeout: 10000, bestAttempt: true, viewport, cacheTTL: 0,
    });
    let reading: PublicTrackingObservation;
    try {
      reading = await parsePublicPage(response, trackingNumber, url);
    } catch {
      reading = { kind: "unavailable", source: "browser", reason: "page-unavailable" };
    }
    const duration = response.headers.get("x-browser-ms-used");
    if (duration && /^\d+$/.test(duration) && Number.isSafeInteger(Number(duration))) reading.browserMs = Number(duration);
    return reading;
  } catch {
    return { kind: "unavailable", source: "browser", reason: "page-unavailable" };
  }
}

async function parsePublicPage(response: Response, trackingNumber: string, url: string): Promise<PublicTrackingObservation> {
  const serviceRestriction = restricted(response.status, "browser", response.headers.get("retry-after"));
  if (serviceRestriction) return serviceRestriction;
  if (!response.ok) return { kind: "unavailable", source: "browser", reason: "page-unavailable" };
  const preparation = globalThis.SCWholesalePreparation;
  const bytes = await readBytes(response, 64 * 1024, "Tracking view was too large.");
  const page = JSON.parse(new TextDecoder().decode(bytes)) as BrowserRunScrapeSuccessResponse;
  if (page.success !== true || !page.meta) return { kind: "unavailable", source: "browser", reason: "page-unavailable" };
  // Read only these two headers. Other origin response headers (notably Set-Cookie)
  // can contain multiple lines and must never invalidate a usable tracking result.
  const header = (name: string) => Object.entries(page.meta.headers ?? {})
    .find(([key]) => key.toLowerCase() === name)?.[1];
  const denied = header("cf-mitigated") === "challenge" || /(access denied|just a moment|pardon our interruption|verify (?:you|your)|are you (?:a )?(?:robot|human)|captcha|security check)/i.test(page.meta.title);
  const originRestriction = restricted(denied ? 403 : page.meta.status, "carrier", header("retry-after"));
  if (originRestriction) return originRestriction;
  if (page.meta.status !== 200 || !Array.isArray(page.result) || !page.meta.finalUrl) return { kind: "unavailable", reason: "page-unavailable" };
  if (page.meta.finalUrl !== url && page.meta.finalUrl !== tracker && page.meta.finalUrl !== tracker + "#/") {
    return { kind: "unavailable", reason: "different-page" };
  }

  const nodes = (selector: string) => page.result.filter(row => row.selector === selector).flatMap(row => row.results);
  // CAPTCHA badges and offscreen verification iframes may be loaded on normal
  // results. Only treat a substantial on-screen frame as an interactive gate.
  if (visible(nodes(gateFrame)).some(frame =>
    Math.min(viewport.width, frame.left + frame.width) - Math.max(0, frame.left) >= 200 &&
    Math.min(viewport.height, frame.top + frame.height) - Math.max(0, frame.top) >= 70)) return { kind: "blocked", source: "carrier" };
  if (visible(nodes(postcodeCheck)).length) return { kind: "unavailable", source: "parcel", reason: "status-unreadable" };
  const references = nodes(reference);
  const statuses = visible(nodes(currentStatus));
  // Count hidden reference fields too. Otherwise a status in a second card could
  // be attributed to the only visible reference on the page.
  if (!references.length || !visible(references).length) {
    return { kind: "unavailable", reason: page.meta.finalUrl === tracker + "#/" ? "different-page" : "status-unreadable" };
  }
  if (references.length !== 1 || preparation.royalMailTrackingNumber(references[0].text) !== trackingNumber) {
    return { kind: "unavailable", reason: "reference-mismatch" };
  }
  if (statuses.length !== 1) return { kind: "unavailable", reason: "status-unreadable" };
  const alt = statuses[0].attributes.filter(attr => attr.name === "alt");
  if (alt.length !== 1) return { kind: "unavailable", reason: "status-unreadable" };
  const label = alt[0].value.trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ");
  if (label === "we've got it") {
    return { kind: "observed", status: "in-transit", royalMailHasParcel: true };
  }
  if (royalMailScanState(label) === "returned") {
    return { kind: "observed", status: "exception", returnedToSender: true };
  }
  const status = categories.get(label);
  if (!status) return label ? { kind: "unavailable", source: "parcel", reason: "status-unreadable" } :
    { kind: "unavailable", reason: "status-unreadable" };
  // These current states can corroborate a missed acceptance when this booking
  // was previously seen in pre-advice. A generic in-transit icon cannot do so.
  if (label === "ready for delivery" || label === "delivered") return { kind: "observed", status, laterCustody: true };
  return { kind: "observed", status };
}
