// A business's billing address (the owner's request, 16 Dec 2026): the newest of the one typed in Payment Hub's billing
// policy (`billingAddress` on the customer) and the one confirmed while reviewing a QuickBooks invoice; otherwise
// invoices go to the main location's address. Delivery addresses are never changed by it.
import type { Env } from "../http";
import { billingAddressFor } from "../quickbooks/billingReviews";
import type { Customer } from "../wholesaleAccounts";
import { tidyPostalAddress } from "../wholesaleCustomers";

export type BillingSource = "own" | "quickbooks" | "main";
export interface Billing { address: string; postcode: string; source: BillingSource; reviewId: number }

/** The billing address chosen for a business, or null when it has neither its own nor a confirmed one. `reviewId` is the
 * latest QuickBooks review's id (0 if none), which invoice issuing already guards on. */
export async function chosenBilling(env: Env, customerId: string, customer: Pick<Customer, "billingAddress"> | null): Promise<Billing | null> {
  const review = await billingAddressFor(env, customerId);
  const own = customer?.billingAddress;
  const reviewId = review?.id ?? 0;
  if (own?.address && (!review || own.at > review.created_at)) return { address: tidyPostalAddress(own.address), postcode: own.postcode, source: "own", reviewId };
  if (review) return { address: review.address, postcode: review.postcode, source: "quickbooks", reviewId };
  return null;
}
