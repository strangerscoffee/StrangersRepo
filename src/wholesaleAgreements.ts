import type { Coffee } from "./wholesaleCatalogue";
import { ukDay } from "./insightsMath";

export interface PriceAgreement { productId: string; pack: "kilo" | "quarter"; pence: number; from: string }
export function agreedCatalogue(coffees: Coffee[], agreements: PriceAgreement[] | undefined, day = ukDay(Date.now())): Coffee[] {
  if (!agreements?.length) return coffees;
  const rates = new Map<string, PriceAgreement>();
  for (const a of agreements) {
    if (a.from > day) continue;
    const key = a.productId + "/" + a.pack;
    const current = rates.get(key);
    if (!current || current.from < a.from) rates.set(key, a);
  }
  return coffees.map(coffee => {
    const quarter = rates.get(coffee.id + "/quarter"), kilo = rates.get(coffee.id + "/kilo");
    if (!quarter && !kilo) return coffee;
    return { ...coffee, price:kilo?.pence ?? coffee.price, prices: { ...coffee.prices, ...(quarter ? { quarter: quarter.pence } : {}), ...(kilo ? { kilo: kilo.pence } : {}) } };
  });
}
