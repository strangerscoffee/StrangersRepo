export const SHIPPING_PENCE: number;
export const FREE_SHIPPING_FROM_PENCE: number;
export const LOCAL_BIKE_DELIVERY: "Local bike delivery";
export function isPostalDelivery(value: unknown): boolean;
export function customerDeliveryMethod(method: string, localBikeDelivery?: boolean): string;
export function isWholesaleDelivery(value: unknown): boolean;
export function shippingFor(delivery: string, coffeePence: number): number;
