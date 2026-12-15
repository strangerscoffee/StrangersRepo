import { readBytes, type Env } from "../http";
import type { PublicTrackingObservation } from "../royalMailPublicPage";

const unavailable: PublicTrackingObservation = { kind: "unavailable", reason: "page-unavailable", source: "browser" };
const states = new Set(["awaiting", "in-transit", "out-for-delivery", "delivered", "exception"]);
const reasons = new Set(["different-page", "reference-mismatch", "status-unreadable", "page-unavailable"]);

export function publicTrackingAvailable(env: Env) {
  return env.WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING === "yes" && !!(env.ROYAL_MAIL_TRACKING_READ || env.ROYAL_MAIL_BROWSER);
}

export async function readPrivateTracking(
  service: Fetcher, reference: string, useFormScript: boolean,
): Promise<PublicTrackingObservation> {
  try {
    const response = await service.fetch("https://royal-mail-tracking.internal/v1/observe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reference, useFormScript }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return unavailable;
    }
    const { kind, status, royalMailHasParcel, laterCustody, returnedToSender, retryAfterMs, reason, source, browserMs } =
      JSON.parse(new TextDecoder().decode(await readBytes(response, 1024, "Tracking observation is too large.")));
    const metering = Number.isSafeInteger(browserMs) && browserMs >= 0 ? { browserMs } : {};
    if (kind === "observed" && states.has(status)) {
      return { kind, status, ...metering,
        ...(status === "in-transit" && royalMailHasParcel === true ? { royalMailHasParcel: true } : {}),
        ...((status === "out-for-delivery" || status === "delivered") && laterCustody === true ? { laterCustody: true } : {}),
        ...(status === "exception" && returnedToSender === true ? { returnedToSender: true } : {}),
      };
    }
    if ((kind === "blocked" || kind === "rate-limited") && (source === "browser" || source === "carrier")) {
      return { kind, source, ...metering, ...(Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0 ? { retryAfterMs } : {}) };
    }
    if (kind === "unavailable") {
      return { kind, ...metering, ...(reasons.has(reason) ? { reason } : {}),
        ...(source === "browser" || source === "carrier" || source === "parcel" ? { source } : {}),
      };
    }
  } catch { /* The existing monitor classifies this as a failed browser lookup. */ }
  return unavailable;
}
