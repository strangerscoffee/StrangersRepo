import "../public/shared/wholesale-preparation.js";
import { readBytes } from "./http";
import { royalMailPublicFormScript } from "./royalMailPublicForm";
import { royalMailScanState } from "./royalMailScanState";

export interface RoyalMailPageBrowser {
  quickAction(action: "scrape", options: BrowserRunScrapeOptions): Promise<Response>;
  script?(code: string, options: { library: "playwright"; timeout: number; keepAlive: number; recording: false }): Promise<Response>;
  closeSession?(sessionId: string): Promise<unknown>;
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
const statusIcon = ".status-icon img.status-icon-img";
const statusHeading = ":is(h2.status-description, .status-description > h2)";
const matchingCard = result + ":has(" + referenceField + ")";
const currentStatus = matchingCard + " " + statusIcon;
const currentHeading = matchingCard + " " + statusHeading;
// The public result may render the current status heading without a matching icon.
// Keep both selectors inside the card that renders the tracking reference.
const readyStatus = result + ":has(" + referenceField + ":not(:empty)) :is(" +
  statusIcon + "[alt]:not([alt='']), " + statusHeading + ":not(:empty))";
const postcodeCheck = "#rml_track_and_trace .postcode-verification-form label";
const gateFrame = "iframe[title*='challenge' i], iframe[title*='captcha' i], iframe[title*='consent' i]";
const viewport = { width: 1280, height: 900 };
const formScriptTimeout = 40000;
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

type MatchedStatus = Extract<PublicTrackingObservation, { kind: "observed" }>;

function statusLabel(text: string) {
  return text.trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, " ");
}

function observedStatus(label: string): MatchedStatus | undefined {
  if (label === "we've got it") return { kind: "observed", status: "in-transit", royalMailHasParcel: true };
  if (royalMailScanState(label) === "returned") return { kind: "observed", status: "exception", returnedToSender: true };
  const status = categories.get(label);
  if (!status) return;
  // A later status can corroborate custody after pre-advice. A generic in-transit icon cannot.
  if (label === "ready for delivery" || label === "delivered") return { kind: "observed", status, laterCustody: true };
  return { kind: "observed", status };
}

const browserUnavailable = (): PublicTrackingObservation => ({ kind: "unavailable", source: "browser", reason: "page-unavailable" });

function metered(reading: PublicTrackingObservation, response: Response): PublicTrackingObservation {
  const duration = response.headers.get("x-browser-ms-used");
  if (duration && /^\d+$/.test(duration) && Number.isSafeInteger(Number(duration))) reading.browserMs = Number(duration);
  return reading;
}

function serviceRestriction(response: Response) {
  return restricted(response.status, "browser", response.headers.get("retry-after"));
}

// Read the current status and reference from the result card. History, progress
// illustrations and general page copy are unrelated.
export async function observeRoyalMailPublicPage(browser: RoyalMailPageBrowser, trackingNumber: string,
  { useFormScript = false } = {}): Promise<PublicTrackingObservation> {
  const preparation = globalThis.SCWholesalePreparation;
  if (!trackingNumber || preparation.royalMailTrackingNumber(trackingNumber) !== trackingNumber) {
    return { kind: "unavailable", reason: "reference-mismatch" };
  }
  const url = preparation.royalMailTrackingUrl(trackingNumber)!;
  if (useFormScript && typeof browser.script === "function" && typeof browser.closeSession === "function") {
    return observeInteractive(browser, trackingNumber, url);
  }
  try {
    const response = await browser.quickAction("scrape", {
      url, elements: [reference, currentStatus, postcodeCheck, gateFrame, currentHeading].map(selector => ({ selector })),
      gotoOptions: { waitUntil: "domcontentloaded", timeout: 20000 },
      waitForSelector: { selector: readyStatus, visible: true, timeout: 10000 },
      actionTimeout: 10000, bestAttempt: true, viewport, cacheTTL: 0,
    });
    let reading = serviceRestriction(response) ?? browserUnavailable();
    try {
      if (response.ok) reading = parsePublicPage(await readBrowserResult(response), trackingNumber, url);
    } catch { /* malformed browser response */ }
    return metered(reading, response);
  } catch {
    return browserUnavailable();
  }
}

async function observeInteractive(browser: RoyalMailPageBrowser, trackingNumber: string, url: string): Promise<PublicTrackingObservation> {
  let response: Response | undefined;
  try {
    response = await browser.script!(royalMailPublicFormScript({
      url, tracker, trackingNumber, viewport,
      selectors: { reference, statusIcon: currentStatus, statusHeading: currentHeading, postcode: postcodeCheck, gate: gateFrame },
      timeoutMs: formScriptTimeout - 2000,
    }), { library: "playwright", timeout: formScriptTimeout, keepAlive: 10000, recording: false });
    const limited = serviceRestriction(response);
    if (limited || !response.ok) {
      await response.body?.cancel().catch(() => {});
      return metered(limited ?? browserUnavailable(), response);
    }
    const envelope = await readBrowserResult(response) as { success?: boolean; result?: unknown } | null;
    const reading = envelope?.success === true ? parsePublicPage(envelope.result, trackingNumber, url) : browserUnavailable();
    return metered(reading, response);
  } catch {
    const reading = browserUnavailable();
    return response ? metered(reading, response) : reading;
  } finally {
    const sessionId = response?.headers.get("cf-browser-session-id");
    if (sessionId) {
      try { await browser.closeSession!(sessionId); } catch { /* Browser Run will expire the idle session. */ }
    }
  }
}

async function readBrowserResult(response: Response): Promise<unknown> {
  const bytes = await readBytes(response, 64 * 1024, "Tracking view was too large.");
  return JSON.parse(new TextDecoder().decode(bytes));
}

function parsePublicPage(value: unknown, trackingNumber: string, url: string): PublicTrackingObservation {
  const page = value as BrowserRunScrapeSuccessResponse | null | undefined;
  if (page?.success !== true || !page.meta) return browserUnavailable();
  const preparation = globalThis.SCWholesalePreparation;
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
  const headings = visible(nodes(currentHeading));
  const alt = statuses[0]?.attributes.filter(attr => attr.name === "alt") ?? [];
  const unreadable = { kind: "unavailable", reason: "status-unreadable" } as const;
  if (statuses.length > 1 || headings.length > 1 || alt.length > 1) return unreadable;
  const iconLabel = statusLabel(alt[0]?.value ?? "");
  const headingLabel = statusLabel(headings[0]?.text ?? "");
  const icon = observedStatus(iconLabel);
  const heading = observedStatus(headingLabel);
  if (icon && heading && (icon.status !== heading.status || icon.royalMailHasParcel !== heading.royalMailHasParcel ||
    icon.returnedToSender !== heading.returnedToSender || icon.laterCustody !== heading.laterCustody)) {
    return { ...unreadable, source: "parcel" };
  }
  if (icon) return icon;
  if (!iconLabel && heading) return heading;
  return iconLabel || headingLabel ? { ...unreadable, source: "parcel" } : unreadable;
}
