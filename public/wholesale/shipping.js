// Delivery charges on wholesale orders, shared by the server and ordering page.
// Each order keeps the charge and fulfilment method it was placed with.
export const SHIPPING_PENCE = 744; // including VAT
export const FREE_SHIPPING_FROM_PENCE = 25000;
export const LOCAL_BIKE_DELIVERY = "Local bike delivery";

// Older imported records use "courier" for postal orders.
export function isPostalDelivery(value) {
  return typeof value === "string" && /^(?:delivery|courier)$/i.test(value.trim());
}

export function isWholesaleDelivery(value) {
  return value === LOCAL_BIKE_DELIVERY || isPostalDelivery(value);
}

// Apply the customer's current preference to new deliveries only, including new standing runs.
export function customerDeliveryMethod(method, localBikeDelivery) {
  if (localBikeDelivery && isWholesaleDelivery(method)) return LOCAL_BIKE_DELIVERY;
  return method === LOCAL_BIKE_DELIVERY ? "Delivery" : method;
}

export const shippingFor = (delivery, coffeePence) => (delivery === "Delivery" || delivery === LOCAL_BIKE_DELIVERY) && coffeePence < FREE_SHIPPING_FROM_PENCE ? SHIPPING_PENCE : 0;
