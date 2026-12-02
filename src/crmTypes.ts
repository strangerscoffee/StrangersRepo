export type CrmSource = "consumer" | "wholesale";
export type CrmMode = "preview" | "live";
export type CrmPayment = "test" | "unverified" | "paid" | "partially_refunded" | "refunded";

export interface CrmOrder {
  reference: string;
  at: number;
  status: string;
  totalPence: number | null;
  test: boolean;
  payment: CrmPayment;
  netPaidPence: number | null;
  // Optional facts supplied by the trusted live shop. Older feeds omit them.
  carrierAcceptedAt?: number;
  deliveredAt?: number;
  netCoffeePence?: number;
  coffee?: { name: string; grams: 250 | 500 | 1000; grind: string; availableForReorder: boolean };
}

export interface CrmSourceProfile {
  externalId: string;
  name: string;
  email: string | null;
  status: string;
  orderCount: number;
  lastOrderAt: number | null;
  netPaidPence: number | null;
  outstandingPence: number | null;
  orders: CrmOrder[];
}

export interface CrmSourcePage {
  profiles: CrmSourceProfile[];
  nextCursor: string | null;
}
