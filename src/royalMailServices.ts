// Royal Mail services a wholesale business can be set to instead of the usual one in Royal Mail settings (the owner's
// request, 30 Nov 2026: NDA for nearly everyone, TPS48 for Sam Crooks, TPN24 now and then). Import-free.
export const ROYAL_MAIL_CUSTOMER_SERVICES = [
  { code: "TPS48", label: "TPS48" },
  { code: "TPN24", label: "TPN24" },
] as const;
export type CustomerRoyalMailService = (typeof ROYAL_MAIL_CUSTOMER_SERVICES)[number]["code"];

export function isCustomerRoyalMailService(value: unknown): value is CustomerRoyalMailService {
  return ROYAL_MAIL_CUSTOMER_SERVICES.some((service) => service.code === value);
}

/** The service a label for this business uses: its own, else the usual service in Royal Mail settings. */
export function serviceForCustomer<T extends { serviceCode: string | null }>(settings: T, customer: { royalMailService?: unknown } | null | undefined): T {
  const own = customer?.royalMailService;
  return isCustomerRoyalMailService(own) && settings.serviceCode ? { ...settings, serviceCode: own } : settings;
}
