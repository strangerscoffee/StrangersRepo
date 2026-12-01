// Parcel estimates are shared with the classic scripts on the Admin and Staff packing desks.
export {};
declare global {
  var SCWholesalePreparation: Readonly<{
    canFinishParcelPreparation(shipping: {
      scanDispatch?: { state: string; total: number };
      planChanged?: boolean;
      eligibility?: { eligible: boolean } | null;
      multiBox?: boolean;
      readyForHandover?: boolean;
      shipment?: { labelDownloadedAt?: number | null; state?: string; reviewRequired?: boolean; orderChanged?: boolean } | null;
    } | null): boolean;
    canManuallyDispatchBoxes(shipping: { scanDispatch?: { state: string }; planChanged?: boolean; readyForHandover?: boolean } | null): boolean;
    royalMailDeliveredLabel(progress?: { delivered: number; total: number } | null): string;
    royalMailReviewText(issue: "returned" | "exception" | "delivery_review", boxes: number[], total: number): string;
    royalMailScanStage(scan: { state: string; total: number; confirmed: number; source?: string; deliveryProgress?: { delivered: number; total: number } } | null): { title: string; detail: string } | null;
    royalMailRecoverySchedule(recovery: { status: string; nextCheckAt?: number | null; lastCheckedAt?: number | null } | null, formatDate: (time: number) => string): string;
    royalMailTrackingNumber(value: unknown): string | null;
    royalMailBarcode(value: unknown): string | null;
    royalMailTrackingUrl(value: unknown): string | null;
    numberFromRoyalMailLink(value: unknown): string | null;
    isRoyalMailTrackingHost(hostname: unknown): boolean;
    tooHeavyForOneParcel(order: { grams: number; lines?: readonly { grams: number; quantity: number; pack: string }[] }): boolean;
  }>;
}
