// Saved locations live inside the existing versioned customer JSON record.
import type { Customer } from "./wholesaleAccounts";
import { invalid } from "./http";
import { object, text } from "./wholesaleStore";

export interface CustomerLocation {
  id: string; name: string; contact: string; phone: string;
  address: string; postcode: string; deliveryNotes: string;
}
export type StoredCustomerLocation = CustomerLocation & { buyerDraftKey?: string };
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export const validLocationId = (id: string) => id === "primary" || UUID.test(id);

// Keep deliberately entered line breaks while removing empty parts left by pasted or imported commas.
export const tidyPostalAddress = (address: string) => address.split(/\r\n?|\n/)
  .map(line => line.trim().replace(/^(?:,\s*)+|(?:\s*,)+$/g, "").replace(/,(?:\s*,)+\s*/g, ", ").trim())
  .filter(Boolean).join("\n");

/** The main location is called after the business ("Café Lune"), and follows it if the business is renamed, unless
 *  someone has given it a name of its own. Stored as "Main location" (or no name) while it follows. */
export const MAIN_LOCATION = "Main location";
const mainName = (customer: Customer, saved?: string) => (saved && saved !== MAIN_LOCATION ? saved : String(customer.business || "").trim() || MAIN_LOCATION);

export function customerLocations(customer: Customer): CustomerLocation[] {
  const saved = Array.isArray(customer.locations) ? customer.locations : [];
  const primary = saved.find((location) => location.id === "primary");
  return [{ id: "primary", name: mainName(customer, primary?.name), contact: customer.contact || "", phone: customer.phone || "", address: customer.address || "", postcode: customer.postcode || "", deliveryNotes: customer.deliveryNotes || "" }, ...saved.filter((location) => location.id !== "primary").map(({ buyerDraftKey, ...location }) => location)];
}

export function buyerLocationDrafts(customer: Customer) {
  const locations = Array.isArray(customer.locations) ? customer.locations : [];
  return locations.flatMap(({ id, buyerDraftKey }) => buyerDraftKey ? [{ id, draftKey: buyerDraftKey }] : []);
}

export function locationDefaults<T extends Customer>(customer: T) {
  const locations = customerLocations(customer);
  const defaultLocationId = locations.some((location) => location.id === customer.defaultLocationId) ? customer.defaultLocationId! : "primary";
  return { ...customer, locations, defaultLocationId };
}

/** Explicit location arrays replace the address book; older clients may keep editing the flat primary fields. */
export function editedCustomerLocations(customer: Customer, body: Record<string, any>, { previousBusiness, buyerDrafts = false }: { previousBusiness?: string; buyerDrafts?: boolean } = {}): Customer {
  let locations = customerLocations(customer);
  const draftKeysById = new Map(buyerLocationDrafts(customer).map(({ id, draftKey }) => [id, draftKey]));
  if (body.locations !== undefined) {
    if (!Array.isArray(body.locations) || body.locations.length < 1 || body.locations.length > 20) throw invalid("Keep between one and 20 business locations, including the main location.");
    const owned = new Set(locations.map((location) => location.id));
    const ids = new Set<string>();
    const draftKeys = new Set(draftKeysById.values());
    locations = body.locations.map((value: unknown): CustomerLocation => {
      const location = object(value);
      const id = location.id === undefined ? crypto.randomUUID() : text(location.id, "location ID", 36, true);
      if (!validLocationId(id) || (location.id !== undefined && !owned.has(id))) throw invalid("Choose a location saved to this business, or add a new location without an ID.");
      if (ids.has(id)) throw invalid("Each saved location must have its own ID.");
      ids.add(id);
      if (buyerDrafts && location.draftKey !== undefined) {
        const key = text(location.draftKey, "location draft key", 36, true);
        if (location.id !== undefined || !UUID.test(key) || draftKeys.has(key)) throw invalid("Use a new draft key for each new location.");
        draftKeys.add(key);
        draftKeysById.set(id, key);
      }
      return { id, name: text(location.name, "location name", 80, true), contact: text(location.contact, "location contact", 120), phone: text(location.phone, "location phone", 40), address: tidyPostalAddress(text(location.address, "location address", 500)), postcode: text(location.postcode, "location postcode", 20), deliveryNotes: text(location.deliveryNotes, "location delivery notes", 1000) };
    });
    const primary = locations.find((location) => location.id === "primary");
    if (!primary) throw invalid("Keep the main location. You can rename or edit its address.");
    locations = [primary, ...locations.filter((location) => location.id !== "primary")];
  }
  let defaultLocationId = body.defaultLocationId === undefined ? customer.defaultLocationId || "primary" : text(body.defaultLocationId, "default location", 36, true);
  if (!locations.some((location) => location.id === defaultLocationId)) {
    if (body.defaultLocationId !== undefined) throw invalid("Choose a default location saved to this business.");
    defaultLocationId = "primary";
  }
  const primary = locations[0];
  const address = tidyPostalAddress(primary.address);
  // A main location still called after the business (as it was shown, or renamed in this same save) keeps following it.
  const names = [customer.business, body.business, previousBusiness].filter((v) => typeof v === "string" && v.trim()).map((v) => String(v).trim());
  locations[0] = { ...primary, name: names.includes(primary.name) ? MAIN_LOCATION : primary.name, address };
  const stored = locations.map(location => {
    const buyerDraftKey = draftKeysById.get(location.id);
    return buyerDraftKey ? { ...location, buyerDraftKey } : location;
  });
  return { ...customer, contact: primary.contact, phone: primary.phone, address, postcode: primary.postcode, deliveryNotes: primary.deliveryNotes, locations: stored, defaultLocationId };
}
