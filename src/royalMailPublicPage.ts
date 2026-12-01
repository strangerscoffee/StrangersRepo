import "../public/shared/wholesale-preparation.js";
import { readBytes } from "./http";

export interface RoyalMailPageBrowser {
  quickAction(action: "scrape", options: BrowserRunScrapeOptions): Promise<Response>;
}

export type PublicParcelStatus = "awaiting" | "in-transit" | "out-for-delivery" | "delivered" | "exception";
export type PublicTrackingObservation =
  | { kind: "observed"; status: PublicParcelStatus }
  | { kind: "unavailable" }
  | { kind: "blocked" | "rate-limited"; retryAfterMs?: number };

const tracker = "https://www.royalmail.com/track-your-item";
const result = "#rml_track_and_trace .tracking-information";
const reference = result + " .tracking-details .tracking-detail > .tracking-number-label + :is(span, div, p)";
const currentStatus = result + " .status-icon img.status-icon-img";
const postcodeCheck = "#rml_track_and_trace .postcode-verification-form label";
const gateFrame = "iframe[title*='challenge' i], iframe[title*='captcha' i], iframe[title*='consent' i]";
const viewport = { width: 1280, height: 900 };
const categories = new Map<string, PublicParcelStatus>([
  ["We're expecting it", "awaiting"],
  ["We've got it", "in-transit"],
  ["In Transit", "in-transit"],
  ["Left Origin Country", "in-transit"],
  ["Left the UK", "in-transit"],
  ["Ready for Delivery", "out-for-delivery"],
  ["Delivery Attempted", "exception"],
  ["Returned to Sender", "exception"],
  ["Restricted or Prohibited Contents", "exception"],
  ["Delivered", "delivered"],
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
  if (!trackingNumber || preparation.royalMailTrackingNumber(trackingNumber) !== trackingNumber) return { kind: "unavailable" };
  const url = preparation.royalMailTrackingUrl(trackingNumber)!;
  try {
    const response = await browser.quickAction("scrape", {
      url, elements: [reference, currentStatus, postcodeCheck, gateFrame].map(selector => ({ selector })),
      gotoOptions: { waitUntil: "networkidle2", timeout: 15000 },
      // The SPA can still be starting when network activity subsides. Best effort
      // preserves the origin status and error page when a parcel never appears.
      waitForSelector: { selector: reference, visible: true, timeout: 3500 },
      bestAttempt: true, viewport, cacheTTL: 0,
    });
    const serviceRestriction = restricted(response.status, response.headers.get("retry-after"));
    if (serviceRestriction) return serviceRestriction;
    if (!response.ok) return { kind: "unavailable" };

    const bytes = await readBytes(response, 64 * 1024, "Tracking view was too large.");
    const page = JSON.parse(new TextDecoder().decode(bytes)) as BrowserRunScrapeSuccessResponse;
    if (page.success !== true || !page.meta) return { kind: "unavailable" };
    const originRestriction = restricted(page.meta.status, page.meta.headers?.["retry-after"]);
    if (originRestriction) return originRestriction;
    if (page.meta.status !== 200 || !Array.isArray(page.result)) return { kind: "unavailable" };
    if (page.meta.headers?.["cf-mitigated"] === "challenge" || /(access denied|just a moment|pardon our interruption|verify (?:you|your)|are you (?:a )?(?:robot|human)|captcha|security check)/i.test(page.meta.title)) {
      return { kind: "blocked" };
    }
    if (page.meta.finalUrl !== url && page.meta.finalUrl !== tracker) return { kind: "unavailable" };

    const nodes = (selector: string) => visible(page.result.filter(row => row.selector === selector).flatMap(row => row.results));
    // CAPTCHA badges and offscreen verification iframes may be loaded on normal
    // results. Only treat a substantial on-screen frame as an interactive gate.
    if (nodes(postcodeCheck).length || nodes(gateFrame).some(frame =>
      Math.min(viewport.width, frame.left + frame.width) - Math.max(0, frame.left) >= 200 &&
      Math.min(viewport.height, frame.top + frame.height) - Math.max(0, frame.top) >= 70)) return { kind: "blocked" };
    const references = nodes(reference);
    const statuses = nodes(currentStatus);
    if (references.length !== 1 || statuses.length !== 1 ||
        preparation.royalMailTrackingNumber(references[0].text) !== trackingNumber) return { kind: "unavailable" };
    const alt = statuses[0].attributes.filter(attr => attr.name === "alt");
    const status = alt.length === 1 && categories.get(alt[0].value);
    return status ? { kind: "observed", status } : { kind: "unavailable" };
  } catch {
    // Timeouts, a changed DOM and malformed responses never become carrier observations.
    return { kind: "unavailable" };
  }
}
