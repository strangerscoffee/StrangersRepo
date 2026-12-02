import "../../public/shared/wholesale-preparation.js";

/** References captured at dispatch, or the reference from a historical single-parcel tracking link. */
export function orderTrackingNumbers(order: { trackingNumbers?: unknown; trackingUrl?: string | null }): string[] {
  const { royalMailTrackingNumber, numberFromRoyalMailLink } = globalThis.SCWholesalePreparation;
  const stored = Array.isArray(order.trackingNumbers)
    ? order.trackingNumbers.map(royalMailTrackingNumber).filter((number): number is string => number !== null)
    : [];
  if (stored.length) return [...new Set(stored)];
  const single = numberFromRoyalMailLink(order.trackingUrl);
  return single ? [single] : [];
}
