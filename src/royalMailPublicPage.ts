import "../public/shared/wholesale-preparation.js";
import { readBytes } from "./http";

export interface RoyalMailPageBrowser {
  quickAction(action: "scrape", options: BrowserRunScrapeOptions): Promise<Response>;
}

export type PublicParcelStatus = "awaiting" | "in-transit" | "out-for-delivery" | "delivered" | "exception";
export type PublicTrackingFailure = "different-page" | "reference-mismatch" | "status-unreadable" | "page-unavailable";
export type PublicTrackingObservation =
  | { kind: "observed"; status: PublicParcelStatus; royalMailHasParcel?: true; laterCustody?: true }
  | { kind: "unavailable"; reason?: PublicTrackingFailure }
  | { kind: "blocked" | "rate-limited"; retryAfterMs?: number };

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
  ["returned to sender", "exception"],
  ["restricted or prohibited contents", "exception"],
  ["delivered", "delivered"],
]);

function restricted(status: number, retryAfter?: string | null): PublicTrackingObservation | null {
  if (![401, 403, 429, 451].includes(status)) return null;
  const kind = status === 429 ? "rate-limited" : "blocked";
  if (!retryAfter) return { kind };
  const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
  return Number.isSafeInteger(delay) && delay > 0 ? { kind, retryAfterMs: delay } : { kind };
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
      bestAttempt: true, viewport, cacheTTL: 0,
    });
    const serviceRestriction = restricted(response.status, response.headers.get("retry-after"));
    if (serviceRestriction) return serviceRestriction;
    if (!response.ok) return { kind: "unavailable", reason: "page-unavailable" };

    const bytes = await readBytes(response, 64 * 1024, "Tracking view was too large.");
    const page = JSON.parse(new TextDecoder().decode(bytes)) as BrowserRunScrapeSuccessResponse;
    if (page.success !== true || !page.meta) return { kind: "unavailable", reason: "page-unavailable" };
    // Read only these two headers. Other origin response headers (notably Set-Cookie)
    // can contain multiple lines and must never invalidate a usable tracking result.
    const header = (name: string) => Object.entries(page.meta.headers ?? {})
      .find(([key]) => key.toLowerCase() === name)?.[1];
    const originRestriction = restricted(page.meta.status, header("retry-after"));
    if (originRestriction) return originRestriction;
    if (header("cf-mitigated") === "challenge" || /(access denied|just a moment|pardon our interruption|verify (?:you|your)|are you (?:a )?(?:robot|human)|captcha|security check)/i.test(page.meta.title)) {
      return { kind: "blocked" };
    }
    if (page.meta.status !== 200 || !Array.isArray(page.result) || !page.meta.finalUrl) return { kind: "unavailable", reason: "page-unavailable" };
    if (page.meta.finalUrl !== url && page.meta.finalUrl !== tracker && page.meta.finalUrl !== tracker + "#/") {
      return { kind: "unavailable", reason: "different-page" };
    }

    const nodes = (selector: string) => page.result.filter(row => row.selector === selector).flatMap(row => row.results);
    // CAPTCHA badges and offscreen verification iframes may be loaded on normal
    // results. Only treat a substantial on-screen frame as an interactive gate.
    if (visible(nodes(postcodeCheck)).length || visible(nodes(gateFrame)).some(frame =>
      Math.min(viewport.width, frame.left + frame.width) - Math.max(0, frame.left) >= 200 &&
      Math.min(viewport.height, frame.top + frame.height) - Math.max(0, frame.top) >= 70)) return { kind: "blocked" };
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
    const status = categories.get(label);
    if (!status) return { kind: "unavailable", reason: "status-unreadable" };
    // These current states can corroborate a missed acceptance when this booking
    // was previously seen in pre-advice. A generic in-transit icon cannot do so.
    if (label === "ready for delivery" || label === "delivered") return { kind: "observed", status, laterCustody: true };
    return { kind: "observed", status };
  } catch {
    // Timeouts, a changed DOM and malformed responses never become carrier observations.
    return { kind: "unavailable", reason: "page-unavailable" };
  }
}
