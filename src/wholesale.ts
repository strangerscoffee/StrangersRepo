import { upcomingDeliveries } from "./wholesale/upcomingDeliveries";
import { ukDay } from "./insightsMath";
import { crmFeatureSQL, crmFeaturesEnabled, requireCrmFeatures } from "./crmFeatures";
import { agreedCatalogue } from "./wholesaleAgreements";
import { handleBikeConnection } from "./bikeCourier/connection";
import { ROYAL_MAIL_CUSTOMER_SERVICES, isCustomerRoyalMailService } from "./royalMailServices";
import { handleQuickBooks } from "./quickbooks/index";
import { digest } from "./quickbooks/crypto";
import { chosenBilling } from "./invoicing/billingAddress";
// Wholesale beta: real customer orders and isolated staff test orders. Payments and fulfilment are managed by the team.
import { validGrindId } from "../public/wholesale/grinds.js";
import { LOCAL_BIKE_DELIVERY, customerDeliveryMethod, isPostalDelivery, isWholesaleDelivery, shippingFor } from "../public/wholesale/shipping.js";
import { MAX_QUANTITY, MINIMUM_ORDER_GRAMS } from "../public/wholesale/limits.js";
import { catalogueRetrievedAt } from "./wholesale/catalogue.js";
import { staffLogoutScope, staffSessionForWrite, type StaffSession, type User } from "./auth";
import { object, text, version, decode, get, save, recordAdminEmails, type Row, type Versioned } from "./wholesaleStore";
import { catalogue, handleCatalogueAdmin, serveCatalogueImage, packsOf, catalogueRevisions, CATALOGUE_REVISIONS_MATCH_SQL } from "./wholesaleCatalogue";
import { adminOrderReferences, adminStandingIssues, adminStandingRequests, adminWholesalePage, adminWholesaleStats, pendingWholesaleAccounts } from "./wholesaleAdminLists";
import { packingTotals } from "./wholesalePacking";
import { audit } from "./audit";
import { ApiError, type Env, invalid, json, readJson, SQL_NOW_MS } from "./http";
import { dispatcherLabel, withDispatchedBy } from "./wholesaleDispatchedBy";
import { linkQuickBooksCustomer, searchQuickBooksCustomers } from "./quickbooks/customerLookup";
import { orderOperation, matchesOrderCommand, recordOrderCommand, orderAudit, type OrderOperation } from "./orderCommand";
import { dispatchInvoiceIntent, wakeAutoInvoice, handleAutoInvoiceAdmin, startAutoInvoice } from "./autoInvoice";
import { manageWholesaleAccount, publicCustomer, wholesaleAccounts, wholesaleCustomer, paymentTermsFor, PAYMENT_TERMS, WHOLESALE_SESSION_SQL, wholesaleSessionHash, type Customer, type OrderingUser } from "./wholesaleAccounts";
import { buyerLocationDrafts, customerLocations, editedCustomerLocations, locationDefaults, tidyPostalAddress, validLocationId, type CustomerLocation } from "./wholesaleCustomers";
import { notifyCustomerChange, standingChangeToCustomer, standingRequestToCustomer, prepareCheckoutEmails, prepareDispatchEmail, prepareReadyEmail, handleOrderEmailsAdmin } from "./email/orders";
import { DEFAULT_ORDER_EMAIL, orderEmailSettings } from "./email/orderSettings";
import { checkoutEmailEvent, dispatchEvent } from "./email/outbox";
import { wakeOrderNotifications } from "./workers/notificationClient";
import { checkoutSlackEvent, notifySlackChange } from "./slackOrders";
import { handleInsights } from "./insights";
import { autoTabFor, clearTab, listTabs, setOnTab } from "./wholesaleTabs";
import { importCustomers, inviteCustomer, inviteStates, matchAccountsEmails } from "./wholesaleImport";
import { canOrder, catalogueFor, customerLines, recipeText } from "./wholesaleWhiteLabel";
import { activeAnnouncement, handleAnnouncementAdmin } from "./wholesaleAnnouncement";
import { amendLines, bagOptions, rollStanding, scheduleFields, skipRun, STANDING_EVERY, type Every, type Standing } from "./wholesaleStanding";
import { customersSeeInvoices, handleInvoiceAdmin, handleInvoiceCustomer, invoiceLinks } from "./wholesaleInvoices";
import { handleInvoiceReminders } from "./wholesaleInvoiceReminders";
import { handleBillingAccounts } from "./invoicing/accounts";
import { handleBatches } from "./invoicing/batches";
import { handleReconciliation } from "./invoicing/reconciliation";
import { handleQuickBooksMatches } from "./invoicing/quickbooksMatches";
import { handleRoyalMailSetupChecks } from "./royalMailSetupChecks";
import { handleRoyalMailSettings } from "./royalMailAppSettings";
import { dispatchQueue, visibleWorkSteps, attentionWorkSteps } from "./wholesale/dispatchQueue";
import { handleCollectionHandovers, type CollectionDispatch } from "./wholesale/collectionHandover";
import { customerParcelDeliveries, customerDeliveryFields, wholesaleDeliveryProgress } from "./wholesale/customerParcels";
import { bikeCourierEvent, drainBikeCourier, keepBikePickup, listBikeCourierNotifications, withdrawBikePickup } from "./wholesale/bikeCourierOutbox";
import { orderTrackingNumbers } from "./wholesale/orderTracking";
import { wholesaleOrderTotal } from "./wholesale/orderAmounts";
import { resolveScannedHandover } from "./wholesale/carrierDispatch";
import { handleTrackingReconciliation } from "./wholesale/trackingReconciliation";
import { listDeliveryAttention } from "./wholesale/deliveryAttention";
import { listTrackedParcels } from "./wholesale/trackedParcels";
import { listRoyalMailLabels } from "./wholesale/labelLibrary";
import { handleWholesaleRoyalMail, requireStaffLabelEligibility, resolveWholesaleHandover, ROYAL_MAIL_ORDER_ROUTE, type ShippingGuard } from "./wholesaleRoyalMail";
import { staffWritePermission, type StaffWritePermission } from "./access";

type Pack = "quarter" | "half" | "kilo";
/** The minimum this business must order, in grams of coffee (0 when Admin has exempted it). */
const standardMinimum = (env: Env) => /^\d+$/.test(env.WHOLESALE_MINIMUM_ORDER_GRAMS || "") ? Number(env.WHOLESALE_MINIMUM_ORDER_GRAMS) : MINIMUM_ORDER_GRAMS;
export const minimumOrderGrams = (env: Env, customer: { noMinimumOrder?: boolean } | null | undefined) => customer?.noMinimumOrder ? 0 : standardMinimum(env);
const kg = (grams: number) => `${(grams / 1000).toLocaleString("en-GB", { maximumFractionDigits: 2 })} kg`;
const PACKS: Record<Pack, { label: string; grams: number }> = { quarter: { label: "250 g bag", grams: 250 }, half: { label: "500 g bag", grams: 500 }, kilo: { label: "1 kg bag", grams: 1000 } };
// 500 g bags are no longer sold or priced: kept above only so past orders and their exact retries still read; refused for new orders.
const ORDERABLE_PACKS: Pack[] = ["quarter", "kilo"]; // checked before any price is read (the catalogue has none for 500 g)
const STATUSES = ["New", "Preparing", "Ready", "Dispatched", "Cancelled"];
interface Line { productId: string; title: string; pack: Pack; packLabel: string; grind: string; grindLabel: string; grindHint?: string; decaf?: boolean; quantity: number; price: number; grams: number; recipe?: string }
interface Order {
  createdBy: string; createdName: string; business: string; reference: string; delivery: string;
  customerId: string | null; status: string; note: string; date: string; createdAt: number;
  requestKey: string; lines: Line[]; pence: number; grams: number; packs: number;
  /** Skipped (a standing delivery): by whom (a name, admin only) and whether the customer did it. */
  skipped?: { by: string; customer: boolean; at: number };
  /** Checked line indices for this run only. Order amendments invalidate them. */
  packedLines?: number[];
  bikeParcel?: { boxes: number; weightGrams: number };
  /** A closure withdrew Ready; require a fresh staff decision on/after the new day. */
  bikeCourierPausedUntil?: string;
  /** The last switch between Royal Mail and the bike courier (switchOrderCourier). */
  courierChanged?: { from: string; to: string; by: string; at: number };
  /** Standing order changed for one delivery only: the usual bags, which the next run goes back to. */
  repeatLines?: Line[];
  amendedByCustomer?: boolean;
  /** Taken by staff for the customer (it came by email, phone or in person); who took it is createdName. */
  takenFor?: { source: string; at: number };
  /** Delivery charge in pence including VAT, fixed when the order was placed (absent on orders from before it was automatic). */
  deliveryPence?: number; totalPence?: number;
  /** Placed for a business with Free delivery: no delivery charge, now or when its bags change. */
  freeDelivery?: boolean;
  preview?: boolean; customerSnapshot?: Omit<ReturnType<typeof publicCustomer>, "locations" | "defaultLocationId">; deliveryNotes?: string;
  paymentTerms?: ReturnType<typeof paymentTermsFor>;
  locationId?: string; locationSnapshot?: CustomerLocation;
  deletedAt?: number; deletedBy?: string;
  trackingUrl?: string;
  trackingNumbers?: string[];
  /** The customer's own optional note at checkout ("Use our own custom labels"); shown back to them, unlike the internal `note`. */
  customerNote?: string;
  /** Legacy marker retained for historical dispatch mail. New mail uses the durable outbox. */
  dispatchEmailedAt?: number;
  /** When it was last marked Dispatched (cleared if it's moved back): sorts the Dispatched list newest first. */
  dispatchedAt?: number;
  dispatchedBy?: string;
  dispatchSource?: "royal_mail_scan";
  manualDispatch?: { by: string; at: number; collectionToken?: string; collectionVersion?: number; staffHandover?: CollectionDispatch["request"] };
  /** The latest consumed physical observation survives an explicit order reopening. */
  lastCarrierDispatchAt?: number;
  /** On the customer's open tab (src/wholesaleTabs.ts), and the cleared tab it went into. Staff/admin only. */
  tab?: { at: number; by: string; auto?: boolean }; tabClearedId?: string;
  /** Admin only to set (src/wholesaleStanding.ts): the day it's due to go out, and the standing order it belongs to. */
  standingIssue?: { code: string; at: number }; standingRetryAt?: number;
  dispatchDate?: string; standing?: Standing; nextRunId?: string; previousRunId?: string;
  /** The customer asked at checkout for this order to repeat (the owner's request, 7 Dec 2026). An admin approves it
   *  (choosing the dispatch day, src/wholesaleStanding.ts) or declines it; until then it's a one-off order. */
  standingRequest?: StandingRequest;
  /** When an admin changed the bags; `originalLines` are the bags as first placed. */
  amendedAt?: number; amendedBy?: string; originalLines?: Line[];
}
export interface StandingRequest { every: Every; at: number; status: "requested" | "approved" | "declined"; decidedAt?: number; decidedBy?: string }
type Links = { admin: string; diary: string; preview?: string };
/** My orders on the customer ordering site, for links in customers' emails (…/#orders opens it). */
export function customerOrdersUrl(env: Env, links: { preview?: string }, req: Request) {
  const site = /^https?:\/\//.test(links.preview || "") ? links.preview! : env.PREVIEW_HOST ? `https://${env.PREVIEW_HOST}/` : new URL("/wholesale/", req.url).href;
  return site.replace(/\/?$/, "/") + "#orders";
}

/** After a standing delivery is changed or skipped: what kind of change, and (for a skip) the next run's dispatch day. */
async function standingChange(env: Env, saved: Record<string, any>, kind: "lines" | "skip", body: unknown) {
  const change: "skipped" | "once" | "ongoing" = kind === "skip" ? "skipped" : (body as any)?.scope === "once" ? "once" : "ongoing";
  const next = kind === "skip" && typeof saved.nextRunId === "string" ? await get<Record<string, any>>(env, "order", saved.nextRunId) : null;
  return { change, nextDispatchDate: typeof next?.dispatchDate === "string" ? next.dispatchDate : undefined };
}

/** Strangers (staff with wholesale orders access, or an admin) changed or skipped a standing delivery for the
 *  customer: the customer is emailed (one-off orders aren't), and the Order alerts addresses and the orders Slack
 *  channel hear who did it (the owner's decision, 17 Nov 2026). Background; never throws. */
export async function tellCustomerStandingChange(env: Env, ctx: ExecutionContext | undefined, saved: Record<string, any>, kind: "lines" | "skip", body: unknown, ordersUrl: string, diaryBase: string, by: string) {
  if (!saved.standing) return;
  try {
    const { change, nextDispatchDate } = await standingChange(env, saved, kind, body);
    await standingChangeToCustomer(env, ctx, saved as any, change, ordersUrl, nextDispatchDate);
    await notifyCustomerChange(env, ctx, saved as any, change, diaryBase, undefined, by);
    await notifySlackChange(env, ctx, { ...(saved as any), nextDispatchDate, by }, change, diaryBase);
  } catch {}
}
const denied = () => new ApiError(403, "permission_denied", "Only admins can manage wholesale ordering.");
export function visibleOrder(order: Order & Versioned, admin = false) {
  const { requestKey, note, tab, tabClearedId, amendedBy, packedLines, lastCarrierDispatchAt, manualDispatch, trackingNumbers, courierChanged, dispatchedBy, ...fields } = order;
  const visible = { ...fields, totalPence: wholesaleOrderTotal(order) };
  // Customers receive only references from the links shared with them for this dispatch.
  // Stored references can include withdrawn or held boxes that remain visible to staff.
  const refs = admin ? orderTrackingNumbers({ trackingNumbers, trackingUrl: order.trackingUrl }) :
    order.preview === false && order.status === "Dispatched" && !order.skipped && isPostalDelivery(order.delivery)
      ? orderTrackingNumbers({ trackingUrl: order.trackingUrl }) : [];
  const tracking = refs.length ? { trackingNumbers: refs } : {};
  if (admin) return { ...visible, ...tracking, ...(packedLines ? { packedLines } : {}), trackingUrl: order.trackingUrl || "", note, ...(tab ? { tab } : {}), ...(tabClearedId ? { tabClearedId } : {}), ...(amendedBy ? { amendedBy } : {}), ...(dispatchedBy ? { dispatchedBy } : {}), ...(manualDispatch ? { manualDispatch } : {}), ...(courierChanged ? { courierChanged } : {}) };
  // Customers never see which member of staff took, changed or skipped an order: only whether they did it themselves.
  const { createdBy, createdName, skipped, standingRequest, invoice: _storedInvoice, ...rest } = visible as typeof visible & {
    createdBy?: string; createdName?: string; skipped?: { customer?: boolean; at?: number }; invoice?: unknown;
  };
  const own = order.takenFor ? rest : { ...rest, ...(createdBy !== undefined ? { createdBy } : {}), ...(createdName !== undefined ? { createdName } : {}) };
  return {
    ...own, ...tracking, lines: customerLines(rest.lines)!, ...(rest.originalLines ? { originalLines: customerLines(rest.originalLines) } : {}),
    ...((rest as any).repeatLines ? { repeatLines: customerLines((rest as any).repeatLines) } : {}),
    ...(skipped ? { skipped: { customer: !!skipped.customer, at: skipped.at } } : {}), trackingUrl: order.trackingUrl || "",
    ...(standingRequest ? { standingRequest: { every: standingRequest.every, at: standingRequest.at, status: standingRequest.status } } : {}),
  };
}
function trackingUrl(value: unknown, allowRoyalMailNumber = false): string {
  if (typeof value !== "string" || /[\u0000-\u001f\u007f]/.test(value) || /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(value)) throw invalid("Use a tracking link without control characters.");
  const link = value.trim();
  if (!link) return "";
  if (allowRoyalMailNumber) {
    const canonical = globalThis.SCWholesalePreparation.royalMailTrackingUrl(link);
    if (canonical) return canonical;
  }
  if (link.length > 2000 || !/^https?:\/\//i.test(link)) throw invalid("Use a full http or https tracking link, up to 2,000 characters.");
  let url: URL;
  try { url = new URL(link); } catch { throw invalid("Check the tracking link."); }
  const authority = link.slice(link.indexOf("//") + 2).split(/[/?#]/, 1)[0];
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password || authority.includes("@") || url.href.length > 2000) throw invalid("Use a tracking link without a username or password.");
  return url.href;
}
function orderBody(value: unknown, priced = true) {
  const body = object(value);
  if (typeof body.requestId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(body.requestId)) throw invalid("Send a unique requestId for this order.");
  if (!Array.isArray(body.lines) || !body.lines.length || body.lines.length > 150) throw invalid("Choose from 1 to 150 coffee variants.");
  const lines: { productId: string; pack: Pack; grind: string; quantity: number; price: number }[] = [];
  for (const value of body.lines) {
    const line = object(value);
    if ((typeof line.productId !== "string" || !/^[a-z][a-z0-9-]{0,79}$/.test(line.productId)) || typeof line.pack !== "string" || !Object.hasOwn(PACKS, line.pack) || typeof line.grind !== "string" || !validGrindId(line.grind)) throw invalid("Choose a listed coffee, bag size and grind.");
    if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > MAX_QUANTITY) throw invalid(`Choose a whole number of bags from 1 to ${MAX_QUANTITY}.`);
    // Orders staff take for a customer carry no prices (the staff page shows none): the catalogue's prices apply.
    if (!priced) line.price = 0;
    else if (!Number.isInteger(line.price) || line.price < 1 || line.price > 1000000) throw invalid("Check the quoted coffee price.");
    const previous = lines.find((item) => item.productId === line.productId && item.pack === line.pack && item.grind === line.grind);
    if (previous) {
      if (previous.price !== line.price || previous.quantity + line.quantity > MAX_QUANTITY) throw invalid(`Each coffee, weight and grind can have at most ${MAX_QUANTITY} bags at one price.`);
      previous.quantity += line.quantity;
    } else lines.push({ productId: line.productId, pack: line.pack as Pack, grind: line.grind, quantity: line.quantity, price: line.price });
  }
  if (body.delivery !== "Delivery" && body.delivery !== LOCAL_BIKE_DELIVERY && body.delivery !== "Roastery collection") throw invalid("Choose delivery or roastery collection.");
  const locationId = body.locationId === undefined ? undefined : text(body.locationId, "location", 36, true);
  if (locationId !== undefined && !validLocationId(locationId)) throw invalid("Choose a saved business location.");
  const customerNote = text(body.customerNote, "order comments", 1000);
  let standingRequest: { every: Every } | undefined;
  if (body.standingRequest !== undefined) {
    const every = object(body.standingRequest).every;
    if (!STANDING_EVERY.includes(every as Every)) throw invalid("Choose how often the standing order should repeat: every week, every 2 weeks, every 4 weeks or every month.");
    standingRequest = { every: every as Every };
  }
  return {
    id: `PREVIEW-${body.requestId.replaceAll("-", "").toUpperCase()}`,
    lines: lines.sort((a, b) => `${a.productId}:${a.pack}:${a.grind}`.localeCompare(`${b.productId}:${b.pack}:${b.grind}`)),
    delivery: body.delivery as string, reference: text(body.reference, "purchase reference", 80), business: text(body.business, "business name", 120),
    ...(locationId === undefined ? {} : { locationId }),
    // Only present when written, so requests from before the comments box keep their original requestKey.
    ...(customerNote ? { customerNote } : {}),
    // Likewise only when asked for, so other requests' hashes are unchanged.
    ...(standingRequest ? { standingRequest } : {}),
  };
}
/** How an order taken by staff for a customer reached Strangers. */
export const TAKEN_SOURCES = ["Email", "In person", "Phone", "Other"] as const;
/** An order staff take for a customer (it came by email, phone or at the door): a real customer order. */
interface TakenFor { customerId: string; source: string; emailCustomer: boolean; onTab: boolean }

async function createOrder(req: Request, env: Env, user: OrderingUser, links: Links, ctx?: ExecutionContext, takenFor?: TakenFor): Promise<Response> {
  const saved = await placeOrder(req, env, user, links, ctx, takenFor);
  return json({ order: visibleOrder(saved.order), preview: saved.order.preview !== false }, saved.created ? 201 : 200);
}

/** Staff with wholesale orders access (and admins) take an order for a customer. */
export async function takeOrderFor(req: Request, env: Env, staff: User, links: Links, ctx?: ExecutionContext, before?: (submitted: Record<string, any>) => Promise<unknown>) {
  const submitted = object(await readJson(req, 32 * 1024));
  // An email order being approved (src/emailOrders/routes.ts) is checked before anything is placed.
  await before?.(submitted);
  const customerId = text(submitted.customerId, "customer", 36, true);
  const source = TAKEN_SOURCES.find((s) => s === submitted.source);
  if (!source) throw invalid("Choose how the order came in: email, in person, phone or other.");
  if (submitted.emailCustomer !== undefined && typeof submitted.emailCustomer !== "boolean") throw invalid("Choose whether to email the customer.");
  if (submitted.onTab !== undefined && typeof submitted.onTab !== "boolean") throw invalid("Choose whether to put the order on the customer's tab.");
  return placeOrder(req, env, staff, links, ctx, { customerId, source, emailCustomer: submitted.emailCustomer === true, onTab: submitted.onTab === true }, submitted);
}

async function placeOrder(req: Request, env: Env, user: OrderingUser, links: Links, ctx: ExecutionContext | undefined, takenFor?: TakenFor, already?: Record<string, any>): Promise<{ order: Order & Versioned; created: boolean }> {
  const submitted = already || object(await readJson(req, 32 * 1024));
  if (!takenFor && submitted.orderingIdentity !== undefined && submitted.orderingIdentity !== user.id) throw new ApiError(409, "account_changed", "The signed-in account changed. Reload ordering before placing an order.");
  const body = orderBody(submitted, !takenFor);
  const customer = takenFor ? await wholesaleCustomer(env, takenFor.customerId) : user.role === "wholesale" ? await wholesaleCustomer(env, user.customerId) : null;
  if (takenFor && !customer) throw new ApiError(404, "not_found", "That customer wasn't found. Reload the customer list.");
  if (user.role === "wholesale" && !customer) throw new ApiError(403, "permission_denied", "Your wholesale account is unavailable. Contact Strangers.");
  if (customer) {
    body.id = body.id.replace("PREVIEW-", "WS-");
    body.business = customer.business;
  }
  // Retrying a customer request still finds its original snapshot if business details changed meanwhile.
  const request = takenFor ? { ...body, business: takenFor.customerId, takenBy: user.id, source: takenFor.source, onTab: takenFor.onTab } : user.role === "wholesale" ? { ...body, business: user.customerId } : body;
  const requestKey = await digest(JSON.stringify(request));
  const existing = await get<Order>(env, "order", body.id);
  if (existing) {
    if (existing.createdBy !== user.id || existing.requestKey !== requestKey) throw new ApiError(409, "conflict", "That requestId has already been used for another order.");
    if (existing.deletedAt != null) throw new ApiError(410, "order_deleted", "This order was removed by Strangers. Close this review and review your basket before placing a new order.");
    return { order: existing, created: false };
  }
  // New staff and Admin forms submit the customer snapshot reviewed with the catalogue.
  // A retry of a confirmed order above still recovers its original receipt after an edit.
  if (takenFor && customer && submitted.customerVersion !== undefined && submitted.customerVersion !== customer.version) {
    throw new ApiError(409, "account_changed", "This customer changed. Close the unplaced request and review the customer’s latest details before ordering.");
  }
  if (body.standingRequest && (takenFor || !customer)) throw invalid("Only a wholesale customer can ask for a standing order when ordering. An admin can set one up by opening the order in Admin → Orders.");
  if (customer?.status === "On hold") throw new ApiError(403, "account_on_hold", takenFor ? `${customer.business} is on hold. Ask an admin to open Customers and change the business status to Active.` : "Your account is on hold. Contact Strangers before placing an order.");
  if (body.delivery === LOCAL_BIKE_DELIVERY && !customer?.localBikeDelivery) throw invalid("Local bike delivery is unavailable for this business.");
  const delivery = customerDeliveryMethod(body.delivery, customer?.localBikeDelivery);
  const location = customer ? customerLocations(customer).find((location) => location.id === (body.locationId || (takenFor ? customer.defaultLocationId || "primary" : "primary"))) || (takenFor && !body.locationId ? customerLocations(customer)[0] : null) : null;
  if (customer && location && isWholesaleDelivery(delivery) && (!location.address.trim() || !location.postcode.trim())) throw invalid(takenFor ? `${location.name} has no delivery address and postcode saved. Choose collection, or ask an admin to add the address.` : "Add the selected location's delivery address and postcode in My account before ordering delivery.");
  if (customer && !takenFor && !Number.isSafeInteger(submitted.customerVersion)) throw new ApiError(409, "account_changed", "Reload the page to update ordering, then review your basket again.");
  if (customer && !takenFor && submitted.customerVersion !== customer.version) throw new ApiError(409, "account_changed", "Your business details or payment terms changed. Close this review and review your basket again.");
  if (customer && !location) throw invalid("Choose a location saved to your business.");
  if (!customer && body.locationId !== undefined) throw invalid("Saved locations are available for wholesale customer accounts.");
  const coffees = agreedCatalogue(await catalogue(env), customer?.priceAgreements);
  const lines = body.lines.map((line): Line => {
    const product = coffees.find((product) => product.id === line.productId);
    if (!product || !canOrder(product, customer?.id || null)) throw invalid("Choose a listed coffee.");
    if (!product.inStock) throw new ApiError(409, "out_of_stock", `${product.name} is out of stock. Remove it from your basket to continue.`);
    if (!ORDERABLE_PACKS.includes(line.pack)) throw new ApiError(409, "pack_unavailable", `${PACKS[line.pack].label}s are no longer available. Remove the ${PACKS[line.pack].label} of ${product.name} from your basket and choose 250 g or 1 kg.`);
    if (!packsOf(product).includes(line.pack as "quarter" | "kilo")) throw new ApiError(409, "pack_unavailable", `${product.name} is sold in ${PACKS[packsOf(product)[0]].label}s only. Remove the ${PACKS[line.pack].label} of ${product.name} from your basket and choose a ${PACKS[packsOf(product)[0]].label}.`);
    if (!product.active) throw new ApiError(409, "conflict", `${product.name} is no longer in the catalogue. Reload your basket.`);
    if (!takenFor && line.price !== product.prices[line.pack as "quarter" | "kilo"]) throw new ApiError(409, "conflict", "The prices have changed. Reload and review your order again.");
    const grind = product.grindOptions.find(option => option.id === line.grind && option.enabled);
    if (!grind) throw new ApiError(409, "grind_unavailable", `${product.name} no longer offers this grind. Remove it from your basket and choose an available option.`);
    return { ...line, title: product.title, packLabel: PACKS[line.pack].label, grindLabel: grind.label, grindHint: grind.hint || "", decaf: product.categories.includes("decaf"), price: product.prices[line.pack as "quarter" | "kilo"], grams: PACKS[line.pack].grams, ...(product.recipe?.length ? { recipe: recipeText(product) } : {}) };
  });
  // After the retry check above, so an order already placed is still returned if the minimum changes later.
  // Orders staff take for a customer skip the minimum (the owner's decision): a few bags at the door are fine.
  const minimum = takenFor ? 0 : minimumOrderGrams(env, customer), grams = lines.reduce((sum, line) => sum + line.grams * line.quantity, 0);
  if (grams < minimum) throw new ApiError(409, "below_minimum", `The minimum order is ${kg(minimum)} of coffee. Add ${kg(minimum - grams)} more to your basket.`);
  const at = Date.now();
  const customerSnapshot = customer && location ? (() => {
    const { locations, defaultLocationId, ...profile } = publicCustomer(customer);
    return { ...profile, contact: location.contact, phone: location.phone, address: location.address, postcode: location.postcode, deliveryNotes: location.deliveryNotes };
  })() : undefined;
  const order: Order = {
    createdBy: user.id, createdName: user.name, business: body.business, reference: body.reference, delivery,
    customerId: customer?.id || null, status: "New", note: "", trackingUrl: "", preview: !customer, ...(customer && location ? { customerSnapshot, deliveryNotes: location.deliveryNotes, paymentTerms: paymentTermsFor(customer), locationId: location.id, locationSnapshot: { ...location } } : {}), date: new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "Europe/London" }).format(new Date(at)),
    createdAt: at, requestKey, lines, ...(body.customerNote ? { customerNote: body.customerNote } : {}), ...autoTabFor(customer),
    ...(body.standingRequest && customer ? { standingRequest: { every: body.standingRequest.every, at, status: "requested" as const } } : {}),
    // Staff may put an order they take straight on the customer's tab (a customer set to go on automatically already is).
    ...(takenFor?.onTab && !customer?.autoTab ? { tab: { at: Date.now(), by: user.name } } : {}),
    ...(takenFor ? { takenFor: { source: takenFor.source, at } } : {}),
    pence: lines.reduce((sum, line) => sum + line.price * line.quantity, 0), grams: lines.reduce((sum, line) => sum + line.grams * line.quantity, 0), packs: lines.reduce((sum, line) => sum + line.quantity, 0),
  };
  // A business with Free delivery (Admin, the owner's request of 26 Nov 2026) pays no delivery charge; the order keeps a
  // note of it so later changes to its bags (amendLines) stay free too.
  if (customer?.freeDelivery && isWholesaleDelivery(order.delivery)) order.freeDelivery = true;
  order.deliveryPence = order.freeDelivery ? 0 : shippingFor(order.delivery, order.pence);
  order.totalPence = order.pence + order.deliveryPence;
  const staffSession = user.role === "wholesale" ? null : await staffSessionForWrite(req, env);
  const identity = user.role === "wholesale"
    ? { sql: `AND EXISTS (SELECT 1 ${WHOLESALE_SESSION_SQL} AND a.id = ? AND a.customer_id = ?)`, args: [await wholesaleSessionHash(req), user.accountId, user.customerId] }
    : {
      sql: `AND EXISTS (
        SELECT 1 FROM users u WHERE u.id = ? AND u.role = ? AND u.active = 1 AND u.session_ver = ?
        AND ? >= ${SQL_NOW_MS} AND NOT EXISTS (SELECT 1 FROM revoked_sessions WHERE sid = ?)
        ${takenFor ? "AND (u.role = 'admin' OR EXISTS (SELECT 1 FROM staff_order_access WHERE user_id = u.id AND enabled = 1))" : ""}
      )`,
      args: [staffSession?.user.id === user.id ? user.id : null, user.role, staffSession?.sessionVersion ?? null, staffSession?.exp ?? null, staffSession?.sid ?? null],
    };
  // Compare the records read during validation in the same statement that creates the order.
  // Bundled coffees without a saved override have version zero.
  const record = JSON.stringify(order);
  const write = env.DB.prepare(`
    INSERT INTO wholesale_preview (kind, id, data, version, updated_at)
    SELECT 'order', ?, ?, 1, ?
    WHERE (? IS NULL OR EXISTS (
      SELECT 1 FROM wholesale_preview WHERE kind = 'customer' AND id = ? AND version = ? AND updated_at = ?
    ))
    AND ${CATALOGUE_REVISIONS_MATCH_SQL}
    ${identity.sql}
    ON CONFLICT(kind, id) DO NOTHING`)
    .bind(body.id, record, at, customer?.id ?? null, customer?.id ?? null,
      customer?.version ?? null, customer?.updatedAt ?? null, catalogueRevisions(coffees, lines), ...identity.args);
  const saved = { ...order, id: body.id, version: 1, updatedAt: at };
  const diary = new URL(links.diary || "/", req.url).href;
  const email = customer ? await prepareCheckoutEmails(env, saved, {
    diaryBase: diary, ordersUrl: customerOrdersUrl(env, links, req), showPrices: !customer.hidePrices,
    emailCustomer: !takenFor || takenFor.emailCustomer,
  }) : [];
  const slack = customer ? checkoutSlackEvent(env, saved, diary, record) : null;
  const intents = email.map(({key, outgoing}) => checkoutEmailEvent(env, body.id, record, key, outgoing, at));
  if (slack) intents.push(slack);
  const result = intents.length ? (await env.DB.batch([write, ...intents]))[0] : await write.run();
  if (!result.meta.changes) {
    const raced = await get<Order>(env, "order", body.id);
    if (!raced) throw new ApiError(409, "conflict", "The catalogue or account changed. Reload and review your order again.");
    if (raced.createdBy !== user.id || raced.requestKey !== requestKey) throw new ApiError(409, "conflict", "That requestId has already been used for another order.");
    if (raced.deletedAt != null) throw new ApiError(410, "order_deleted", "This order was removed by Strangers. Close this review and review your basket before placing a new order.");
    return { order: raced, created: false };
  }
  await audit(env, customer ? "wholesale_order" : "wholesale_preview_order", user.name, takenFor
    ? `${user.name} took order ${body.id} for ${customer!.business} (${takenFor.source.toLowerCase()}).`
    : `${user.name} placed ${customer ? "wholesale" : "staff preview"} order ${body.id}.`);
  const wake = async () => {
    for (const {key} of email) {
      await wakeOrderNotifications(env, "email", key).catch(() => {});
    }
    if (slack) await wakeOrderNotifications(env, "slack", saved.id).catch(() => {});
  };
  if (email.length || slack) { if (ctx) ctx.waitUntil(wake()); else await wake(); }
  return { order: saved, created: true };
}

/** All staff can browse the signed-in catalogue and save preview orders. They cannot read others' records. */
/** A separate accounts email (invoices and statements), or "" when it's the same as the order email. Undefined keeps the saved one. */
function accountsEmailFrom(value: unknown, current: string | undefined): string {
  if (value === undefined) return current || "";
  const email = text(value, "accounts email", 150);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid("Check the accounts email.");
  return email;
}
export async function handleWholesale(req: Request, env: Env, route: string, user: OrderingUser, links: Links, ctx?: ExecutionContext, session?: StaffSession): Promise<Response> {
  const expected=req.headers.get('x-expected-ordering-id'),role=req.headers.get('x-expected-ordering-role');
  if((expected&&expected!==user.id)||(role&&role!==user.role))throw new ApiError(409,'session_changed','The signed-in account changed. Reload to continue.');
  if (route === "session" && req.method === "GET" && req.headers.get("x-sc-session-check") === "1") {
    const logout = user.role === "wholesale" ? {} : env.STAFF_HOST_SESSIONS === "2"
      ? await staffLogoutScope(req, env, session?.user.id === user.id ? session : null)
      : env.COOKIE_DOMAIN ? { cookieDomain: env.COOKIE_DOMAIN } : {};
    return json({ user: { id: user.id, role: user.role }, ...logout });
  }
  const invoiceResponse = await handleInvoiceCustomer(req, env, route, user);
  if (invoiceResponse) return invoiceResponse;
  const needsProfile = route === "catalogue" || route === "session" || route === "account";
  const customer = needsProfile && user.role === "wholesale" ? await wholesaleCustomer(env, user.customerId) : null;
  if ((route === "catalogue" || route === "session") && req.method === "GET") {
    const drafts = route === "session" && customer && new URL(req.url).searchParams.get("locationDrafts") === "1";
    const invoices = !!customer && await customersSeeInvoices(env, customer.id);
    return json({ ...(route === "catalogue" ? { products: catalogueFor(agreedCatalogue(await catalogue(env), customer?.priceAgreements), user.role === "wholesale" ? user.customerId : null), sourceDate: catalogueRetrievedAt } : {}), ...(drafts ? { locationDrafts: buyerLocationDrafts(customer) } : {}), stage: "beta", invoices, minimumOrderGrams: minimumOrderGrams(env, customer), showPrices: !customer?.hidePrices, ...(customer?.freeDelivery ? { freeDelivery: true } : {}), announcement: await activeAnnouncement(env), me: user, customer: customer ? publicCustomer(customer) : null, links: { ...(user.role === "wholesale" ? {} : links), preview: links.preview || "/wholesale/" }, preview: user.role !== "wholesale" });
  }
  if (route === "account" && req.method === "PUT" && customer) {
    const body = object(await readJson(req, 64 * 1024));
    if (body.orderingIdentity !== undefined && body.orderingIdentity !== user.id) throw new ApiError(409, "account_changed", "The signed-in account changed. Reload ordering before saving business details.");
    if (body.business !== undefined && text(body.business, "business name", 120, true) !== customer.business) throw new ApiError(403, "permission_denied", "Only Strangers admins can change the registered business name. Contact the team to update it.");
    const expected = version(body.ifVersion);
    if (expected !== customer.version) throw new ApiError(409, "conflict", "This business changed on another device. Reload it before saving.");
    const email = body.email === undefined ? customer.email : text(body.email, "email", 150);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid("Check the contact email.");
    const accountsEmail = accountsEmailFrom(body.accountsEmail, customer.accountsEmail);
    const { id, version: oldVersion, updatedAt, accountsEmail: _old, ...current } = customer;
    const data = editedCustomerLocations({ ...current, business: customer.business, contact: body.contact === undefined ? customer.contact : text(body.contact, "contact name", 120), email, ...(accountsEmail ? { accountsEmail } : {}), phone: body.phone === undefined ? customer.phone || "" : text(body.phone, "phone number", 40), address: body.address === undefined ? customer.address || "" : text(body.address, "delivery address", 500), postcode: body.postcode === undefined ? customer.postcode || "" : text(body.postcode, "postcode", 20), deliveryNotes: body.deliveryNotes === undefined ? customer.deliveryNotes || "" : text(body.deliveryNotes, "delivery notes", 1000) }, body, { buyerDrafts: true });
    const saved = await save(env, "customer", id, data, expected);
    await audit(env, "wholesale_profile", user.name, `${user.name} updated their wholesale business details.`);
    return json({ customer: publicCustomer(saved) });
  }
  if (route === "orders/upcoming" && req.method === "GET" && user.role === "wholesale") {
    return json(await upcomingDeliveries(env, user.customerId));
  }
  if ((route === "orders" || route === "orders/repeat") && req.method === "GET") {
    const owner = user.role === "wholesale" ? user.customerId : user.id;
    const scope = user.role === "wholesale"
      ? "kind = 'order' AND json_extract(data, '$.deletedAt') IS NULL AND json_extract(data, '$.customerId') = ? AND json_extract(data, '$.preview') = 0"
      : "kind = 'order' AND json_extract(data, '$.deletedAt') IS NULL AND id GLOB 'PREVIEW-*' AND json_extract(data, '$.preview') IS NOT 0 AND json_extract(data, '$.createdBy') = ?";
    if (route === "orders/repeat") {
      const order = await env.DB.prepare(`SELECT id, COALESCE(json_extract(data,'$.createdAt'),updated_at) AS createdAt,
        json_extract(data,'$.packs') AS packs FROM wholesale_preview WHERE ${scope}
        AND json_extract(data,'$.status') IS NOT 'Cancelled' AND json_array_length(data,'$.lines') > 0
        ORDER BY createdAt DESC, id LIMIT 1`).bind(owner).first<{ id: string; createdAt: number; packs: number }>();
      return json({ order });
    }
    const cursor = new URL(req.url).searchParams.get("cursor");
    let after = "";
    const values: (string | number)[] = [owner];
    if (cursor) {
      const match = /^(\d{1,16}):([a-zA-Z0-9-]{1,80})$/.exec(cursor);
      if (!match || !Number.isSafeInteger(Number(match[1]))) throw invalid("Refresh your order history before loading more orders.");
      after = " AND (updated_at < ? OR (updated_at = ? AND id > ?))";
      values.push(Number(match[1]), Number(match[1]), match[2]);
    }
    const [rows, total] = await Promise.all([
      env.DB.prepare(`SELECT id, data, version, updated_at FROM wholesale_preview WHERE ${scope}${after} ORDER BY updated_at DESC, id LIMIT 201`).bind(...values).all<Row>(),
      env.DB.prepare(`SELECT COUNT(*) AS n FROM wholesale_preview WHERE ${scope}`).bind(owner).first<{ n: number }>(),
    ]);
    const page = rows.results.slice(0, 200);
    const last = page.at(-1);
    // Coverage includes tab and consolidated invoices. Only the buyer's invoice number and link are added.
    const decoded = page.map(row => decode<Order>(row));
    const [invoices, parcels] = await Promise.all([
      user.role === "wholesale" && await customersSeeInvoices(env, user.customerId) ? invoiceLinks(env, user.customerId, decoded) : undefined,
      user.role === "wholesale" ? customerParcelDeliveries(env, user.customerId, decoded) : undefined,
    ]);
    const visible = decoded.map(order => {
      const shown = visibleOrder(order);
      const invoice = invoices?.get(order.id);
      const deliveryParcels = parcels?.get(order.id);
      return { ...shown, ...(invoice ? { invoice } : {}), ...customerDeliveryFields(deliveryParcels) };
    });
    return json({ orders: visible, count: total?.n || 0, nextCursor: rows.results.length > 200 && last ? `${last.updated_at}:${last.id}` : null });
  }
  if (/^images\/[a-f0-9]{32}$/.test(route) && req.method === "GET") return serveCatalogueImage(env, route.slice("images/".length), user.role === "wholesale" ? user.customerId : null);
  if (route === "orders" && req.method === "POST") return createOrder(req, env, user, links, ctx);
  // A customer changes or skips a delivery of their own standing order while it's still New.
  const changeMatch = /^orders\/(WS-[A-F0-9]{32})\/(lines|skip)$/.exec(route);
  if (changeMatch && user.role === "wholesale" && ((changeMatch[2] === "lines" && req.method === "PUT") || (changeMatch[2] === "skip" && req.method === "POST"))) {
    const owner = await wholesaleCustomer(env, user.customerId);
    if (!owner || owner.status === "On hold") throw new ApiError(403, "account_on_hold", "Your account is on hold. Contact Strangers about this order.");
    const body = await readJson(req, 32 * 1024), id = changeMatch[1], by = { customerId: user.customerId, minimumGrams: minimumOrderGrams(env, owner) };
    // Strangers is warned when the delivery was already being prepared or was ready to go.
    const wasStatus = (await get<Order>(env, "order", id))?.status;
    const already = wasStatus === "Preparing" || wasStatus === "Ready" ? wasStatus : undefined;
    const saved = changeMatch[2] === "lines"
      ? await amendLines(env, id, body, user.name, by)
      : await skipRun(env, id, body, user.name, by, ctx);
    const { change, nextDispatchDate } = await standingChange(env, saved as any, changeMatch[2] as "lines" | "skip", body);
    const diary = new URL(links.diary || "/", req.url).href;
    await notifyCustomerChange(env, ctx, saved as any, change, diary, already);
    await notifySlackChange(env, ctx, { ...(saved as any), nextDispatchDate, already }, change, diary);
    return json({ order: visibleOrder(saved as Order & Versioned) });
  }
  const match = /^orders\/((?:PREVIEW|WS)-[A-F0-9]{32})$/.exec(route);
  if (match && req.method === "GET") {
    const order = await get<Order>(env, "order", match[1]);
    const permitted = order && (user.role === "wholesale" ? order.customerId === user.customerId && order.preview === false
      : user.role === "admin" || (order.createdBy === user.id && order.preview !== false && order.id.startsWith("PREVIEW-")));
    if (!order || order.deletedAt != null || !permitted) throw new ApiError(404, "not_found", "Order not found.");
    const shown = visibleOrder(order, user.role === "admin");
    const parcels = user.role === "wholesale" ? (await customerParcelDeliveries(env, user.customerId, [order])).get(order.id) : undefined;
    return json({ order: { ...shown, ...customerDeliveryFields(parcels) }, preview: order.preview !== false });
  }
  throw new ApiError(404, "not_found", "Unknown wholesale ordering route.");
}

/** Management is part of the existing admin app and uses its admin-only API boundary. */
/** Orders to print or count: customer orders with the given statuses (no previews or removed orders, oldest first, up
 * to 500), or exactly the picked ids (up to 200, in the order given). Shared by Admin and the staff orders page. */
export async function ordersToPrint(env: Env, query: URLSearchParams, { customerOnly = false } = {}): Promise<(Order & Versioned)[]> {
  const ids = (query.get("ids") || "").split(",").filter(Boolean), statuses = (query.get("status") || "").split(",").filter(Boolean);
  if (ids.length > 200 || ids.some((id) => !/^(?:PREVIEW|WS)-[A-F0-9]{32}$/.test(id))) throw invalid("Choose up to 200 orders to print.");
  if (!ids.length && (!statuses.length || statuses.some((value) => !STATUSES.includes(value)))) throw invalid("Choose which orders to print.");
  const rows = ids.length
    ? await env.DB.prepare(`SELECT id, data, version, updated_at FROM wholesale_preview WHERE kind = 'order' AND id IN (SELECT value FROM json_each(?)) AND json_extract(data, '$.deletedAt') IS NULL${customerOnly ? " AND json_extract(data, '$.preview') = 0" : ""}`).bind(JSON.stringify(ids)).all<Row>()
    : await env.DB.prepare(`SELECT id, data, version, updated_at FROM wholesale_preview WHERE kind = 'order' AND json_extract(data, '$.preview') = 0 AND json_extract(data, '$.deletedAt') IS NULL AND json_extract(data, '$.status') IN (${statuses.map(() => "?").join(",")}) ORDER BY json_extract(data, '$.createdAt') LIMIT 501`).bind(...statuses).all<Row>();
  if (rows.results.length > 500) throw invalid("There are more than 500 orders to print. Choose fewer.");
  const orders = rows.results.map((row) => decode<Order>(row) as Order & Versioned);
  if (ids.length) orders.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
  return orders;
}

/** Changes an order's status, internal note and (optionally) tracking link, version-checked. Shared by Admin and the
 * staff orders page; only Admin may relink a staff preview to a customer. */
export async function updatePackingLine(env: Env, id: string, body: Record<string, any>, permission?: StaffWritePermission) {
  const expected = version(body.ifVersion);
  const order = await get<Order>(env, "order", id);
  if (!order || order.deletedAt != null || order.preview !== false) throw new ApiError(404, "not_found", "Order not found.");
  if (order.version !== expected) throw new ApiError(409, "conflict", "This order changed. Review the latest packing list before checking any more bags.");
  if (order.status !== "Preparing") throw new ApiError(409, "packing_closed", "Start preparing this order before checking off its bags.");
  const inRange = (line: unknown): line is number => Number.isSafeInteger(line) && (line as number) >= 0 && (line as number) < order.lines.length;
  let marks: Set<number>;
  if (Array.isArray(body.packedLines)) {
    // The whole set of ticked lines at once: what a phone sends after several quick ticks, or "Mark all coffees as bagged".
    if (body.packedLines.length > order.lines.length || !body.packedLines.every(inRange) || new Set(body.packedLines).size !== body.packedLines.length) throw invalid("Choose lines from this order's packing list.");
    marks = new Set(body.packedLines);
  } else {
    if (!inRange(body.line) || typeof body.packed !== "boolean") throw invalid("Choose a line from this order's packing list.");
    marks = new Set(order.packedLines || []);
    if (body.packed) marks.add(body.line);
    else marks.delete(body.line);
  }
  const next = [...marks].sort((a, b) => a - b), now = [...(order.packedLines || [])].sort((a, b) => a - b);
  if (next.join() === now.join()) return order;
  const { id: savedId, version: oldVersion, updatedAt, ...data } = order;
  const packed = { ...data, packedLines: next };
  const at = Date.now();
  const result = await orderUpdate(env, savedId, JSON.stringify(packed), expected, at, undefined, permission).run();
  if (!result.meta.changes) {
    await permission?.check(env);
    throw new ApiError(409, "conflict", "This order changed. Review the latest packing list before checking any more bags.");
  }
  return { ...packed, id: savedId, version: expected + 1, updatedAt: at };
}

/** Send a delivery order by Royal Mail or the bike courier instead of its customer's usual way (the owner's request,
 *  10 Dec 2026): staff with wholesale orders access and admins, until it goes out. Going by bike: refused while a Royal
 *  Mail label stands (replace it first); an order already Ready needs its packed weight and boxes, and the courier is told
 *  straight away (within his hours). Going by Royal Mail: an unsent courier message is dropped, and if he was already
 *  told, a cancellation is queued to him. The delivery charge is the same either way, so it doesn't change. */
export async function switchOrderCourier(env: Env, id: string, body: Record<string, any>, actor: string,
  options: { permission?: StaffWritePermission; ctx?: ExecutionContext; fetcher?: typeof fetch } = {}) {
  const courier = body?.courier;
  if (courier !== "royal-mail" && courier !== "bike") throw invalid("Choose Royal Mail or the bike courier.");
  const expected = version(body.ifVersion);
  const order = await get<Order>(env, "order", id);
  await options.permission?.check(env);
  if (!order || order.deletedAt != null || order.preview !== false) throw new ApiError(404, "not_found", "Order not found.");
  if (!isWholesaleDelivery(order.delivery)) throw invalid("This order is being collected from the Roastery, so it doesn't go by courier.");
  if (order.version !== expected) throw new ApiError(409, "conflict", "This order changed on another device. Reload it before changing the courier.");
  if (!["New", "Preparing", "Ready"].includes(order.status)) throw new ApiError(409, "order_closed", "This order has already gone out, so its courier can't change.");
  const target = courier === "bike" ? LOCAL_BIKE_DELIVERY : "Delivery";
  const now = isPostalDelivery(order.delivery) ? "Delivery" : order.delivery;
  if (now === target) return { order, cancellation: false };
  const { id: _id, version: _version, updatedAt: _updated, ...rest } = order;
  const at = Date.now();
  const data: Order = { ...rest, delivery: target, courierChanged: { from: now, to: target, by: actor, at } };
  if (courier === "bike") {
    const booked = await env.DB.prepare(`SELECT 1 FROM wholesale_royal_mail_shipments WHERE (order_id=? OR order_id LIKE ?) AND state<>'failed' LIMIT 1`)
      .bind(id, id + "-%").first();
    if (booked) throw new ApiError(409, "royal_mail_booked", "This order already has a Royal Mail label. Replace the label first (Royal Mail → Replace label), then switch it to the bike courier.");
    if (order.status === "Ready") {
      const parcel = body.bikeParcel;
      if (!parcel || !Number.isSafeInteger(parcel.boxes) || parcel.boxes < 1 || parcel.boxes > 100 ||
          !Number.isSafeInteger(parcel.weightGrams) || parcel.weightGrams < Math.max(1, order.grams) || parcel.weightGrams > 1000000) {
        throw invalid("This order is already Ready: enter its box count (1–100) and packed weight in grams, including the coffee, so the courier can be told.");
      }
      data.bikeParcel = { boxes: parcel.boxes, weightGrams: parcel.weightGrams };
    }
  } else { delete data.bikeParcel; delete data.bikeCourierPausedUntil; }
  const write = orderUpdate(env, id, JSON.stringify(data), expected, at, undefined, options.permission);
  // A Ready pickup follows the order write directly (its changes() guard); the others check the saved version.
  const tellCourier = courier === "bike" && order.status === "Ready" ? await bikeCourierEvent(env, id, expected + 1, "Preparing", data) : null;
  const statements = [write, ...(tellCourier ? [tellCourier] : []),
    ...(courier === "bike" ? [keepBikePickup(env, id, expected + 1, at)] : withdrawBikePickup(env, id, expected + 1, at, order.business))];
  const results = await env.DB.batch(statements);
  if (!results[0].meta.changes) {
    await options.permission?.check(env);
    throw new ApiError(409, "conflict", "This order changed on another device. Reload it before changing the courier.");
  }
  const cancellation = courier === "royal-mail" && !!results[1]?.meta.changes;
  await audit(env, "wholesale_courier_changed", actor, `${actor} switched wholesale order ${id} (${order.business}) from ${now === "Delivery" ? "Royal Mail" : "the bike courier"} to ${courier === "bike" ? "the bike courier" : "Royal Mail"}.${tellCourier ? " The courier will be told it's ready." : ""}${cancellation ? " A cancellation message was queued to the courier." : ""}`);
  if (tellCourier || cancellation) {
    const drain = drainBikeCourier(env, id, options.fetcher).catch(() => {});
    if (options.ctx) options.ctx.waitUntil(drain); else await drain;
  }
  return { order: { ...data, id, version: expected + 1, updatedAt: at } as Order & Versioned, cancellation };
}

function orderUpdate(env: Env, id: string, data: string, expected: number, at: number, shipping?: ShippingGuard, permission?: StaffWritePermission, op?: OrderOperation) {
  return env.DB.prepare(`UPDATE wholesale_preview SET data=?,version=version+1,updated_at=?
    WHERE kind='order' AND id=? AND version=? AND json_extract(data,'$.deletedAt') IS NULL${shipping?.sql ?? ""}${permission?.sql ?? ""}
      ${op ? " AND NOT EXISTS (SELECT 1 FROM order_commands WHERE actor_id=? AND operation=?)" : ""}`)
    .bind(data, at, id, expected, ...(shipping?.args ?? []), ...(permission?.args ?? []), ...(op ? [op.actorId, op.key] : []));
}

export async function updateOrderStatus(env: Env, id: string, body: Record<string, any>, actor: string, options: {
  allowRelink?: boolean; customerOnly?: boolean; allowSchedule?: boolean; staffHandover?: boolean; carrierScan?: boolean; allowManualHandover?: boolean;
  operation?: OrderOperation; collection?: CollectionDispatch; notify?: { ctx?: ExecutionContext; ordersUrl: string }; permission?: StaffWritePermission;
} = {}): Promise<Order & Versioned> {
  const { allowRelink, customerOnly, allowSchedule, staffHandover, carrierScan, allowManualHandover, collection, notify, permission } = options;
  const order = await get<Order>(env, "order", id);
  if (!order || order.deletedAt != null || (customerOnly && order.preview !== false)) throw new ApiError(404, "not_found", "Order not found.");
  if (!STATUSES.includes(body.status)) throw invalid("Choose a listed order status.");
  const expected = version(body.ifVersion), op = options.operation;
  if (op && order.version !== expected && await matchesOrderCommand(env, op, id, order.version)) {
    await permission!.check(env);
    return order;
  }
  if (order.version !== expected) throw new ApiError(409, "conflict", "This order changed on another device. Reload it before saving.");
  if (body.requirePacked === true && (order.preview !== false || body.status !== "Ready" || order.status !== "Preparing" ||
      !order.lines.length || !order.lines.every((_, index) => order.packedLines?.includes(index)))) {
    throw new ApiError(409, "packing_incomplete", "Check off every coffee line before marking this order ready.");
  }
  let customerId = order.customerId ?? null;
  if (allowRelink) {
    customerId = body.customerId ?? null;
    if (customerId !== null && (typeof customerId !== "string" || !await get<Customer>(env, "customer", customerId))) throw invalid("Choose an existing wholesale customer.");
    if (order.preview === false && customerId !== order.customerId) throw invalid("Customer orders stay linked to the business that placed them.");
  }
  const { id: savedId, version: oldVersion, updatedAt, ...current } = order;
  const note = body.note === undefined ? order.note || "" : text(body.note, "order note", 1000);
  // Dispatch day and standing order: Admin only (the staff orders page never sends `schedule`).
  const schedule = allowSchedule ? scheduleFields(order, body.schedule) : null;
  // The first time a customer order is marked Dispatched, the customer is emailed (shipped or collected); recorded on
  // a unique durable event so going back and forth never sends it twice.
  const firstDispatch = body.status === "Dispatched" && order.status !== "Dispatched" && order.preview === false && !order.dispatchEmailedAt;
  // A collection order marked Ready: the customer is told it's ready to collect from the Roastery (the owner's request,
  // 23 Nov 2026). Never for delivery orders; once per order ("ready:<id>"), however often it goes back and forth.
  const firstReady = body.status === "Ready" && order.status !== "Ready" && order.preview === false && !isWholesaleDelivery(order.delivery);
  if (body.queueHandover === true && (order.status !== "Ready" || order.skipped || body.status !== "Dispatched" ||
      order.preview !== false || !customerId || !isPostalDelivery(order.delivery))) {
    throw new ApiError(409, "royal_mail_handover_review", "Reload the dispatch queue and review this parcel before handover.");
  }
  const manualHandover = body.manualHandover === true;
  if (manualHandover && (!allowManualHandover || order.status !== "Ready" || body.status !== "Dispatched" || order.preview !== false ||
      !customerId || !isPostalDelivery(order.delivery) || body.queueHandover === true)) {
    throw new ApiError(409, "royal_mail_handover_review", "Only a Ready delivery order can be marked dispatched without a Royal Mail scan.");
  }
  if (collection && (!manualHandover || id !== collection.selection.id || expected !== collection.selection.version || order.skipped)) {
    throw new ApiError(409, "royal_mail_handover_review", "Reload and check the order before confirming collection.");
  }
  const suppliedTracking = body.trackingUrl === undefined ? order.trackingUrl || "" : trackingUrl(body.trackingUrl, manualHandover);
  const handover = collection?.shipment ?? (carrierScan ? await resolveScannedHandover(env, order) : body.status === "Dispatched" && order.status !== "Dispatched" && order.preview === false &&
    customerId && isPostalDelivery(order.delivery) ? await resolveWholesaleHandover(env, order, suppliedTracking, staffHandover, body.queueHandover === true, false, manualHandover) : null);
  const guard = handover?.guard;
  const data: Order = { ...current, ...(schedule || {}), status: body.status, customerId, note, trackingUrl: handover?.trackingUrl ?? suppliedTracking };
  if (body.bikeParcel !== undefined && (order.delivery !== LOCAL_BIKE_DELIVERY || body.status !== "Ready")) throw invalid("Record bike parcels when marking a local bike delivery ready.");
  if (order.delivery === LOCAL_BIKE_DELIVERY) {
    if (body.status === "Ready") {
      if (order.bikeCourierPausedUntil && ukDay(Date.now()) < order.bikeCourierPausedUntil) {
        throw new ApiError(409, "bike_pickup_paused", "This bike pickup is paused for a closure. Mark it ready on or after " + order.bikeCourierPausedUntil + ".");
      }
      delete data.bikeCourierPausedUntil;
      const parcel = body.bikeParcel ?? order.bikeParcel;
      if (!parcel || !Number.isSafeInteger(parcel.boxes) || parcel.boxes < 1 || parcel.boxes > 100 ||
          !Number.isSafeInteger(parcel.weightGrams) || parcel.weightGrams < Math.max(1, order.grams) || parcel.weightGrams > 1000000) {
        throw invalid("Enter the actual box count (1–100) and packed weight in grams, including the coffee.");
      }
      if (order.status === "Ready" && order.bikeParcel && (parcel.boxes !== order.bikeParcel.boxes || parcel.weightGrams !== order.bikeParcel.weightGrams)) {
        throw invalid("Move the order back to Preparing before changing packed parcel details.");
      }
      data.bikeParcel = { boxes: parcel.boxes, weightGrams: parcel.weightGrams };
    } else if (body.status === "Dispatched") {
      if (!order.bikeParcel || (order.status !== "Ready" && order.status !== "Dispatched")) throw invalid("Record the boxes and packed weight in Ready before dispatching a bike order.");
    } else if (body.status !== "Preparing" || !order.bikeCourierPausedUntil) delete data.bikeParcel;
  }
  if (data.status !== "Dispatched") delete data.trackingNumbers;
  else if (handover || suppliedTracking !== (order.trackingUrl || "")) {
    const numbers = orderTrackingNumbers({ trackingNumbers: handover?.deliveryParcels?.map(parcel => parcel.trackingNumber), trackingUrl: data.trackingUrl });
    if (manualHandover && numbers.length !== (handover?.deliveryParcels?.length || 1)) {
      throw invalid("Confirm a valid Royal Mail tracking number for every parcel before manual dispatch.");
    }
    if (numbers.length) data.trackingNumbers = numbers;
    else delete data.trackingNumbers;
  }
  if (data.status === "New" || data.status === "Cancelled") delete data.packedLines;
  if (data.status === "Dispatched") { if (order.status !== "Dispatched" || !data.dispatchedAt) data.dispatchedAt = handover?.custodyAt ?? Date.now();
    // Who dispatched it (the owner's request, 16 Dec 2026), kept on later saves while it stays Dispatched.
    if (order.status !== "Dispatched" || !data.dispatchedBy) data.dispatchedBy = dispatcherLabel(actor);
    if (handover?.custodyAt) { data.dispatchSource = "royal_mail_scan"; data.lastCarrierDispatchAt = handover.custodyAt; }
    if (manualHandover) {
      delete data.dispatchSource;
      data.manualDispatch = { by: actor, at: Date.now(), ...(collection
        ? { collectionToken: collection.selection.token, collectionVersion: expected, staffHandover: collection.request } : {}) };
    }
  } else { delete data.dispatchedAt; delete data.dispatchedBy; delete data.dispatchSource; delete data.manualDispatch; }
  for (const key of ["dispatchDate", "standing"] as const) if (data[key] === undefined) delete data[key];
  // A customer's request for a standing order: setting the order up as standing approves it; Decline says no.
  let requestDecision: "approved" | "declined" | null = null;
  if (body.standingRequest !== undefined) {
    if (!allowSchedule || body.standingRequest !== "decline") throw invalid("Approve a standing order request by ticking Standing order, or decline it.");
    if (order.standingRequest?.status !== "requested") throw new ApiError(409, "conflict", "This standing order request has already been dealt with. Reload the order.");
    if (data.standing) throw invalid("Untick Standing order to decline the request, or keep it ticked to approve it.");
    requestDecision = "declined";
  } else if (allowSchedule && data.standing && order.standingRequest?.status === "requested") requestDecision = "approved";
  if (requestDecision) data.standingRequest = { ...order.standingRequest!, status: requestDecision, decidedAt: Date.now(), decidedBy: actor };
  if (!data.standing) { delete data.standingIssue; delete data.standingRetryAt; }
  const emailKind = firstDispatch ? "dispatch" : firstReady ? "ready" : null;
  const outgoing = emailKind && notify ? await (emailKind === "ready" ? prepareReadyEmail : prepareDispatchEmail)(
    env, { ...data, id, shippingDestination: handover?.destination, deliveryParcels: handover?.deliveryParcels }, notify.ordersUrl,
  ) : null;
  const bikeEvent = await bikeCourierEvent(env, id, expected + 1, order.status, data);
  const at = Date.now(), record = JSON.stringify(data);
  const write = orderUpdate(env, id, record, expected, at, guard, permission, op);
  const attempt = crypto.randomUUID();
  const statements = [write, recordOrderCommand(env, attempt, op, id, expected + 1, at)];
  // The receipt propagates the guarded update's changes() to the outbox.
  if (outgoing) statements.push(dispatchEvent(env, id, expected + 1, outgoing, emailKind!, true));
  else if (bikeEvent) statements.push(bikeEvent);
  statements.push(orderAudit(env, attempt, actor, order.preview === false ? "wholesale_order_status" : "wholesale_preview_status",
    `${actor} marked ${order.preview === false ? "wholesale" : "staff preview"} order ${id} as ${body.status}${manualHandover ? " without a Royal Mail scan" : ""}.${collection?.request ? ` Handover reported by ${collection.request.by}.` : ""}`,
    !!outgoing, requestDecision ? ` ${requestDecision === "approved" ? "Approved" : "Declined"} the customer's standing order request.` : ""));
  const invoicePosition = body.status === "Dispatched" && order.status !== "Dispatched" && order.preview === false
    ? statements.push(dispatchInvoiceIntent(env, id, attempt, at)) - 1 : -1;
  // Pin legacy labels only for the committed order and the reviewed shipping details.
  if (handover?.legacyFingerprint && guard) statements.push(env.DB.prepare(`UPDATE wholesale_royal_mail_shipments
    SET shipping_fingerprint=? WHERE order_id=? AND shipping_fingerprint IS NULL AND EXISTS (
      SELECT 1 FROM wholesale_preview WHERE kind='order' AND id=? AND version=? AND updated_at=? AND data=?${guard.sql})`)
    .bind(handover.legacyFingerprint, id, id, expected + 1, at, record, ...guard.args));
  const writes = await env.DB.batch(statements);
  if (!writes[0].meta.changes) {
    await permission?.check(env);
    if (op) {
      const current = await get<Order>(env, "order", id);
      if (current && current.deletedAt == null && (!customerOnly || current.preview === false) &&
          await matchesOrderCommand(env, op, id, current.version)) return current;
    }
    if (guard && (await get<Order>(env, "order", id))?.version === expected) {
      if (handover?.staffRoyalMail) await requireStaffLabelEligibility(env, order);
      throw new ApiError(409, "royal_mail_handover_review", "Royal Mail shipping changed while confirming dispatch. Review the shipment and try again.");
    }
    throw new ApiError(409, "conflict", "This order changed on another device. Reload it before saving.");
  }
  const emailQueued = !!outgoing && !!writes[2].meta.changes;
  const updated = { ...data, id, version: expected + 1, updatedAt: at };
  if ((body.status === "Dispatched" || emailQueued && emailKind === "ready") && notify) {
    const key = (body.status === "Dispatched" ? "dispatch:" : "ready:") + id;
    const delivery = wakeOrderNotifications(env, "email", key).catch(() => {});
    if (notify.ctx) notify.ctx.waitUntil(delivery); else await delivery;
  }
  if (bikeEvent && notify?.ctx) notify.ctx.waitUntil(drainBikeCourier(env, id));
  // Automatic invoicing (src/autoInvoice.ts) invoices a customer order when it goes out; the five-minute job catches any
  // dispatched without a page to wait on.
  if (invoicePosition !== -1 && writes[invoicePosition].meta.changes && notify) await wakeAutoInvoice(env, "order:" + id, notify.ctx);
  // A standing run that went out (or was skipped) makes the next one, which also records it on this order.
  await rollStanding(env, updated, actor, notify?.ctx, attempt);
  const final = updated.standing && ["Dispatched", "Cancelled"].includes(updated.status) ? (await get<Order>(env, "order", id))! : updated as Order & Versioned;
  // The customer hears whether their standing order request was set up, with the next dispatch day.
  if (requestDecision && notify) {
    const next = final.nextRunId ? await get<Order>(env, "order", final.nextRunId) : null;
    const nextDispatchDate = ["Dispatched", "Cancelled"].includes(final.status) ? next?.dispatchDate : final.dispatchDate;
    await standingRequestToCustomer(env, notify.ctx, final as any, requestDecision, notify.ordersUrl, nextDispatchDate);
  }
  return final;
}

async function adminOrderViews(env: Env, listed: (Order & Versioned)[]) {
  const orders = await withDispatchedBy(env, listed);
  const customers = orders.filter(order => order.preview === false && order.customerId).map(({ id, customerId }) => ({ id, customerId }));
  const [progress, documents] = await Promise.all([
    wholesaleDeliveryProgress(env, orders),
    customers.length ? env.DB.prepare(`WITH owned AS (
      SELECT json_extract(value,'$.id') AS id,json_extract(value,'$.customerId') AS customer FROM json_each(?)
    ) SELECT owned.id AS orderId,i.seq AS id,i.invoice_number AS number,0 AS paired
      FROM owned JOIN wholesale_invoice_coverage c ON c.order_id=owned.id
      JOIN wholesale_invoices i ON i.seq=c.invoice_id AND i.customer_id=owned.customer
    UNION ALL SELECT owned.id,NULL,x.doc_number,1
      FROM owned JOIN wholesale_invoiced_elsewhere x ON x.order_id=owned.id AND x.customer_id=owned.customer
      JOIN quickbooks_connections q ON q.environment=x.environment AND q.realm_id=x.realm_id
      WHERE x.environment='production' AND x.remote_id NOT GLOB 'none:*'
    ORDER BY paired DESC`).bind(JSON.stringify(customers)).all<{ orderId: string; id: number | null; number: string; paired: number }>() : null,
  ]);
  const invoices = new Map(documents?.results.map(({ orderId, id, number, paired }) => [orderId, { id, number, paired: !!paired }]));
  return orders.map(order => ({ ...visibleOrder(order, true), deliveryProgress: progress.get(order.id), invoice: invoices.get(order.id) }));
}

/** Both desks confirm the same verified booking, subject to the caller's existing role. */
export async function handleOrderCollection(req: Request, env: Env, user: User, links: { preview?: string }, ctx?: ExecutionContext, orderId?: string, session?: StaffSession) {
  const permission = req.method === "POST" && user.role === "admin" ? await staffWritePermission(req, env, user, "admin", session) : undefined;
  const dispatch = (collection: CollectionDispatch) => updateOrderStatus(env, collection.selection.id,
    { status: "Dispatched", ifVersion: collection.selection.version, manualHandover: true }, user.name,
    { customerOnly: true, allowManualHandover: true, collection, notify: { ctx, ordersUrl: customerOrdersUrl(env, links, req) }, permission });
  const result = await handleCollectionHandovers(req, env, user, user.role === "admin" ? dispatch : undefined, orderId);
  await permission?.check(env);
  return result;
}

async function adminCustomerLinks(env: Env, customers: (Customer & Versioned)[]) {
  if (!customers.length) return [];
  const { results } = await env.DB.prepare(`SELECT external_id FROM crm_profiles p JOIN crm_sources s
    ON s.id=p.source AND s.active_generation=p.generation WHERE p.source='wholesale'
    AND p.external_id IN (SELECT value FROM json_each(?)) AND ${crmFeatureSQL("customers","sources.wholesale")}`)
    .bind(JSON.stringify(customers.map(customer=>customer.id))).all<{external_id:string}>();
  const synced = new Set(results.map(row=>row.external_id));
  return customers.map(customer=>({...locationDefaults(customer), ...(synced.has(customer.id)?{crmProfile:true}:{})}));
}

// Scope a create request to its admin. The database's existing customer key
// arbitrates simultaneous retries without letting the caller pick an account ID.
async function newCustomerId(actor: string, requestId: unknown) {
  if (requestId === undefined) return crypto.randomUUID(); // Older forms.
  if (typeof requestId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId)) throw invalid("Check the customer request ID.");
  const hash = await digest(JSON.stringify(["create-customer", actor, requestId]));
  // UUIDv8 with a SHA-256 payload.
  const variant = (8 | (parseInt(hash[16], 16) & 3)).toString(16);
  return `${hash.slice(0,8)}-${hash.slice(8,12)}-8${hash.slice(13,16)}-${variant}${hash.slice(17,20)}-${hash.slice(20,32)}`;
}

export async function handleWholesaleAdmin(req: Request, env: Env, route: string, user: User, links: Links, ctx?:ExecutionContext, session?: StaffSession): Promise<Response> {
  const quickbooks = await handleQuickBooks(req, env, route, user, ctx, session); if (quickbooks) return quickbooks;
  if (user.role !== "admin") throw denied();
  if (route === "navigation" && req.method === "GET") {
    const [pendingAccounts, customerDirectory] = await Promise.all([
      pendingWholesaleAccounts(env), crmFeaturesEnabled(env, "account.access", "sources.wholesale"),
    ]);
    return json({ pendingAccounts, ...(customerDirectory && { customerDirectory: true }) });
  }
  if (route === "bike-courier/notifications" && req.method === "GET") return listBikeCourierNotifications(env);
  if (route === "bike-courier" || route.startsWith("bike-courier/")) {
    return handleBikeConnection(req, env, route.slice("bike-courier/".length), user);
  }
  if (route === "dispatch-queue") return dispatchQueue(req, env, "admin");
  if (route === "handover") return handleOrderCollection(req, env, user, links, ctx, undefined, session);
  const orderHandover = /^orders\/(WS-[A-F0-9]{32})\/handover$/.exec(route);
  if (orderHandover) return handleOrderCollection(req, env, user, links, ctx, orderHandover[1], session);
  if (route === "royal-mail/reconciliation") return handleTrackingReconciliation(req, env, user);
  if (route === "royal-mail/attention") return listDeliveryAttention(req, env);
  if (route === "royal-mail/tracked-parcels") return listTrackedParcels(req, env);
  if (route === "royal-mail/labels") return listRoyalMailLabels(req, env);
  if (route === "royal-mail/checks") return handleRoyalMailSetupChecks(req, env, user.name);
  if (route === "royal-mail" || route === "royal-mail/credentials") {
    return handleRoyalMailSettings(req, env, user.name, route === "royal-mail/credentials");
  }
  const shipping = ROYAL_MAIL_ORDER_ROUTE.exec(route);
  if (shipping) return handleWholesaleRoyalMail(req, env, shipping[1], shipping[2], user);
  if (route.startsWith("invoicing/")) {
    const action = route.slice("invoicing/".length);
    const workspace = await handleBillingAccounts(req, env, action, user)
      || await handleBatches(req, env, action, user) || await handleReconciliation(req, env, action, user)
      || await handleQuickBooksMatches(req, env, action, user);
    if (!workspace) throw new ApiError(404, "not_found", "Invoicing action not found.");
    return workspace;
  }
  const reminders = await handleInvoiceReminders(req, env, route, user);
  if (reminders) return reminders;
  const invoiceResponse = await handleInvoiceAdmin(req, env, route, user.name);
  if (invoiceResponse) return invoiceResponse;
  const autoInvoicing = await handleAutoInvoiceAdmin(req, env, route, user, ctx);
  if (autoInvoicing) return autoInvoicing;
  const announcement = await handleAnnouncementAdmin(req, env, route, user.name);
  if (announcement) return announcement;
  const orderEmails = await handleOrderEmailsAdmin(req, env, route, user.name, links.diary, ctx);
  if (orderEmails) return orderEmails;
  const insightsResponse = await handleInsights(req, env, route, user.name);
  if (insightsResponse) return insightsResponse;
  if (route === "" && req.method === "GET") {
    const [standingIssues, orderPage, customerPage, products, counts, stats, accounts, standingRequests] = await Promise.all([
      adminStandingIssues(env),
      adminWholesalePage<Order>(env, "order"), adminWholesalePage<Customer>(env, "customer"), catalogue(env, true),
      env.DB.prepare("SELECT kind, COUNT(*) AS n FROM wholesale_preview WHERE kind <> 'order' OR json_extract(data, '$.deletedAt') IS NULL GROUP BY kind").all<{ kind: string; n: number }>(),
      adminWholesaleStats(env),
      wholesaleAccounts(env), adminStandingRequests(env),
    ]);
    const [orderViews,linkedCustomers] = await Promise.all([adminOrderViews(env,orderPage.records),adminCustomerLinks(env,customerPage.records)]);
    return json({ standingIssues, standingRequests, minimumOrderGrams: standardMinimum(env), orders: orderViews, customers: linkedCustomers, orderCursor: orderPage.nextCursor, customerCursor: customerPage.nextCursor, stats: { ...stats, totalCustomers: customerPage.count, visibleCoffees: products.filter((product) => product.active).length, totalCoffees: products.length }, accounts, products, paymentTermChoices: PAYMENT_TERMS, royalMailServiceChoices: ROYAL_MAIL_CUSTOMER_SERVICES, statuses: STATUSES, sourceDate: catalogueRetrievedAt, counts: Object.fromEntries(counts.results.map((row) => [row.kind, row.n])), links: { ...links, preview: links.preview || "/wholesale/" }, preview: true, stage: "beta" });
  }
  // Orders to print (packing sheets and bag totals): customer orders by status, or the orders an admin picked.
  if (route === "orders/print" && req.method === "GET") {
    const orders = (await ordersToPrint(env, new URL(req.url).searchParams)).map((order) => visibleOrder(order, true));
    return json({ orders, printedAt: Date.now() });
  }
  if (route === "orders/packing-totals" && req.method === "GET") return json(await packingTotals(env, new URL(req.url).searchParams));
  const optionsOrder = /^orders\/(WS-[A-F0-9]{32})\/bag-options$/.exec(route);
  if (optionsOrder && req.method === "GET") return json({ products: await bagOptions(env, optionsOrder[1]) });
  const packingOrder = /^orders\/(WS-[A-F0-9]{32})\/packing$/.exec(route);
  if (packingOrder && req.method === "PATCH") {
    const permission = await staffWritePermission(req, env, user, "admin", session);
    const order = await updatePackingLine(env, packingOrder[1], object(await readJson(req, 2048)), permission);
    await permission.check(env);
    return json({ order: visibleOrder(order, true) });
  }
  if ((route === "orders" || route === "customers") && req.method === "GET") {
    const query = new URL(req.url).searchParams;
    // Bulk tools cover the full directory. Send only the fields used by the
    // preview, independent of the filters and page currently on screen.
    if (route === "customers" && query.get("batch") === "import") {
      const {results} = await env.DB.prepare(`SELECT data->>'$.business' AS business, data->>'$.quickbooksName' AS quickbooksName
        FROM wholesale_preview WHERE kind='customer'`).all();
      return json({customers:results});
    }
    if (route === "customers" && query.get("batch") === "invite") {
      const {results} = await env.DB.prepare(`SELECT id, data->>'$.business' AS business, data->>'$.email' AS email, data->>'$.status' AS status
        FROM wholesale_preview c WHERE c.kind='customer'
          AND NOT EXISTS (SELECT 1 FROM wholesale_accounts a WHERE a.customer_id=c.id)`).all();
      return json({customers:results});
    }
    if (route === "customers" && query.get("editor") === "1") {
      // Opening the editor from Customers needs neither the order queue nor
      // the first 200 businesses. Read the exact account at its live version.
      await requireCrmFeatures(env, "account.access");
      const options = { minimumOrderGrams:standardMinimum(env), paymentTermChoices:PAYMENT_TERMS, royalMailServiceChoices:ROYAL_MAIL_CUSTOMER_SERVICES };
      const id = query.get("customer");
      if (id === null) return json(options);
      if (!/^[a-f0-9-]{36}$/.test(id)) throw invalid("Choose a wholesale customer to edit.");
      const customer = await wholesaleCustomer(env, id);
      if (!customer) throw new ApiError(404, "not_found", "Customer not found.");
      const [accounts, products, invite] = await Promise.all([
        wholesaleAccounts(env, [id]), catalogue(env, true),
        env.DB.prepare("SELECT created_at AS invitedAt, expires_at AS expiresAt, used_at AS used FROM wholesale_invites WHERE customer_id=? ORDER BY created_at DESC LIMIT 1")
          .bind(id).first<{invitedAt:number; expiresAt:number; used:number|null}>(),
      ]);
      return json({ ...options, customer:locationDefaults(customer), accounts,
        products:products.filter(coffee => coffee.whiteLabel?.includes(id)).map(coffee => ({...coffee, whiteLabel:[id]})),
        invites:invite ? {[id]:{ invitedAt:invite.invitedAt, used:!!invite.used, expired:!invite.used && invite.expiresAt <= Date.now() }} : {},
      });
    }
    if (route === "orders") {
      const attention = query.get("status") === "attention" ? await attentionWorkSteps(env, "admin") : undefined;
      const [page, workspace] = await Promise.all([
        adminWholesalePage<Order>(env, "order", query, attention),
        query.get("workspace") === "1" ? Promise.all([adminWholesaleStats(env), adminStandingIssues(env), adminStandingRequests(env)]) : null,
      ]);
      const [orders, references, steps] = await Promise.all([
        adminOrderViews(env, page.records), workspace ? adminOrderReferences(env, page.records) : null,
        attention ?? (workspace && query.get("fulfilment") === "1" ? visibleWorkSteps(env, "admin", page.records) : null),
      ]);
      const projected = steps ? orders.map(row => {
        const step = steps.get(row.id);
        return step?.version === row.version ? {...row, dispatchStep:step} : row;
      }) : orders;
      const result = { orders: projected, nextCursor: page.nextCursor, count: page.count };
      if (!workspace) return json(result);
      const [{ statusCounts, openOrders, toPrepare, ready, pendingAccounts }, standingIssues, standingRequests] = workspace;
      return json({ ...result, ...references, stats: { statusCounts, openOrders, toPrepare, ready, pendingAccounts },
        standingIssues, standingRequests, statuses: STATUSES, links: { diary: links.diary, preview: links.preview || "/wholesale/" } });
    }
    const page = await adminWholesalePage<Customer>(env, "customer", query);
    const [accounts,customers] = await Promise.all([wholesaleAccounts(env, page.records.map(customer=>customer.id)),adminCustomerLinks(env,page.records)]);
    return json({ customers, accounts, nextCursor: page.nextCursor, count: page.count });
  }
  const catalogueResponse = await handleCatalogueAdmin(req, env, route, user.name);
  if (catalogueResponse) return catalogueResponse;
  const accountMatch = /^customers\/([a-f0-9-]{36})\/account(\/reset-password)?$/.exec(route);
  if (accountMatch && ((accountMatch[2] && req.method === "POST") || (!accountMatch[2] && ["POST", "PUT"].includes(req.method)))) return manageWholesaleAccount(req, env, accountMatch[1], !!accountMatch[2], user.name);
  // Customer tabs (also on the staff orders page): list, put an order on or off, clear.
  if (route === "tabs" && req.method === "GET") return json(await listTabs(env, { admin: true }));
  const tabOrder = /^orders\/(WS-[A-F0-9]{32})\/tab$/.exec(route), tabClear = /^tabs\/([a-f0-9-]{36})\/clear$/.exec(route);
  if (tabOrder && req.method === "PUT") {
    const permission = await staffWritePermission(req, env, user, "admin", session);
    const order = await setOnTab(env, tabOrder[1], await readJson(req, 4096), user.name, permission);
    return json({ order: visibleOrder(order as Order & Versioned, true) });
  }
  const courierOrder = /^orders\/(WS-[A-F0-9]{32})\/courier$/.exec(route);
  if (courierOrder && req.method === "PUT") {
    const { order, cancellation } = await switchOrderCourier(env, courierOrder[1], await readJson(req, 4096), user.name, { ctx });
    return json({ order: visibleOrder(order, true), cancellation });
  }
  if (tabClear && req.method === "POST") {
    const permission = await staffWritePermission(req, env, user, "admin", session);
    const cleared = await clearTab(env, tabClear[1], await readJson(req, 64 * 1024), user.name, permission, { admin: true });
    await startAutoInvoice(env, "tab:" + cleared.id, ctx);
    return json({ cleared });
  }
  // Find a business in QuickBooks before its first invoice (the owner's request, 16 Dec 2026; src/quickbooks/customerLookup.ts).
  if (route === "customers/quickbooks" && req.method === "GET") {
    const params = new URL(req.url).searchParams;
    return json(await searchQuickBooksCustomers(req, env, params.get("q") || "", /^[a-f0-9-]{36}$/.test(params.get("customer") || "") ? params.get("customer")! : ""));
  }
  const qbLink = /^customers\/([a-f0-9-]{36})\/quickbooks$/.exec(route);
  if (qbLink && req.method === "PUT") {
    const permission = await staffWritePermission(req, env, user, "admin", session);
    const linked = await linkQuickBooksCustomer(req, env, qbLink[1], object(await readJson(req, 1024)), user.name);
    await permission.check(env);
    return json(linked);
  }
  // Every business's name, for choosing who a white-label coffee belongs to.
  if (route === "customers/names" && req.method === "GET") {
    const rows = await env.DB.prepare("SELECT id, json_extract(data, '$.business') AS business FROM wholesale_preview WHERE kind = 'customer' ORDER BY business COLLATE NOCASE").all<{ id: string; business: string }>();
    return json({ customers: rows.results.map((r) => ({ id: r.id, business: r.business || "" })) });
  }
  // QuickBooks customer import and invites to order online (src/wholesaleImport.ts).
  if (route === "customers/invites" && req.method === "GET") return json({ invites: await inviteStates(env) });
  if (route === "customers/import" && req.method === "POST") return json(await importCustomers(env, await readJson(req, 512 * 1024), user.name));
  if (route === "customers/accounts-emails" && req.method === "POST") return json(await matchAccountsEmails(env, await readJson(req, 512 * 1024), user.name));
  const billingPolicy = /^customers\/([A-Za-z0-9_-]{1,100})\/billing$/.exec(route);
  if (billingPolicy && (req.method === "GET" || req.method === "PUT")) {
    const id = billingPolicy[1];
    const account = await get<Customer>(env, "customer", id);
    if (!account) throw new ApiError(404, "not_found", "Billing account not found.");
    const chosen = await chosenBilling(env, id, account);
    const billing = chosen ? { address: chosen.address, postcode: chosen.postcode, source: chosen.source }
      : { address: tidyPostalAddress(account.address || ""), postcode: account.postcode || "", source: "main" };
    if (req.method === "GET") return json({
      business: account.business, email: account.email, accountsEmail: account.accountsEmail || "", billing,
      terms: paymentTermsFor(account), choices: PAYMENT_TERMS, hidePrices: !!account.hidePrices,
      noInvoice: !!account.noInvoice, version: account.version,
    });
    const permission = await staffWritePermission(req, env, user, "admin", session);
    const body = object(await readJson(req, 4096));
    const expected = version(body.ifVersion);
    const terms = body.paymentTerms, note = text(body.paymentNote, "payment instructions", 500);
    // Billing address (16 Dec 2026): left out keeps it; an address saves the business's own; a blank address goes back
    // to the main location (or a confirmed QuickBooks one).
    let own: string | null | undefined;
    if (body.billingAddress !== undefined) {
      const given = object(body.billingAddress);
      const address = tidyPostalAddress(text(given.address, "billing address", 500)), postcode = text(given.postcode, "billing postcode", 20).toUpperCase();
      if (!address && postcode) throw invalid("Add the billing address, or clear the postcode too.");
      own = address ? JSON.stringify({ address, postcode, at: Date.now(), by: user.name }) : null;
    }
    const email = accountsEmailFrom(body.accountsEmail, account.accountsEmail);
    if (!PAYMENT_TERMS.some(term => term.id === terms) || terms === "custom" && !note
      || typeof body.noInvoice !== "boolean" || typeof body.hidePrices !== "boolean") throw invalid("Check the payment terms and invoice policy.");
    const base = own === undefined ? "data" : own === null ? "json_remove(data,'$.billingAddress')" : "json_set(data,'$.billingAddress',json(?))";
    const update = env.DB.prepare(`UPDATE wholesale_preview SET data=json_set(${base},'$.paymentTerms',?,'$.paymentNote',?,
      '$.accountsEmail',?,'$.noInvoice',json(?),'$.hidePrices',json(?)),version=version+1,updated_at=?
      WHERE kind='customer' AND id=? AND version=?${permission.sql}`)
      .bind(...(own ? [own] : []),terms,note,email,JSON.stringify(body.noInvoice),JSON.stringify(body.hidePrices),Date.now(),id,expected,...permission.args);
    const proof = email !== account.accountsEmail ? recordAdminEmails(env,id,[email]) : [];
    const [saved] = await env.DB.batch([update,...proof]);
    if (!saved.meta.changes) {
      await permission.check(env);
      throw new ApiError(409, "conflict", "This billing policy changed. Reload the account before saving.");
    }
    await audit(env, "wholesale_billing_policy", user.name, `Updated billing policy for wholesale account ${id}`
      + (own === undefined ? "." : own ? "; set its own billing address." : "; billing address back to the main location."));
    return json({saved:true});
  }
  const inviteOne = /^customers\/([a-f0-9-]{36})\/invite$/.exec(route);
  if ((inviteOne || route === "customers/invites") && req.method === "POST") {
    const ids: unknown = inviteOne ? [inviteOne[1]] : (await readJson<Record<string, unknown>>(req, 64 * 1024))?.customerIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 25 || ids.some((x) => typeof x !== "string" || !/^[a-f0-9-]{36}$/.test(x))) throw invalid("Choose from 1 to 25 businesses to invite.");
    const replyTo = (await orderEmailSettings(env)).to[0] || DEFAULT_ORDER_EMAIL;
    const signin = customerOrdersUrl(env, links, req).replace(/#orders$/, "signin");
    const results: Record<string, string> = {};
    for (const id of ids as string[]) { results[id] = await inviteCustomer(env, id, user.name, signin, replyTo); if (results[id] === "limit" || results[id] === "off") break; }
    return json({ results, invites: await inviteStates(env) });
  }
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) throw new ApiError(404, "not_found", "Unknown wholesale management route.");
  const customerMatch = /^customers\/([a-f0-9-]{36})$/.exec(route);
  const customerWrite = (route === "customers" && req.method === "POST") || (customerMatch && req.method === "PUT");
  const body = object(await readJson(req, (customerWrite || route.endsWith("/lines") ? 64 : 16) * 1024));
  if (customerWrite) {
    const expected = customerMatch ? version(body.ifVersion) : 0;
    const oldCustomer = customerMatch ? await get<Customer>(env, "customer", customerMatch[1]) : null;
    if (customerMatch && !oldCustomer) throw new ApiError(404, "not_found", "Customer not found.");
    if (oldCustomer && expected !== oldCustomer.version) throw new ApiError(409, "conflict", "This business changed on another device. Reload it before saving.");
    const business = text(body.business, "business name", 120, true);
    const email = text(body.email, "email", 150);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid("Check the contact email.");
    if (body.status !== "Active" && body.status !== "On hold") throw invalid("Choose Active or On hold.");
    const paymentTerms = body.paymentTerms === undefined ? oldCustomer?.paymentTerms || "to-agree" : body.paymentTerms;
    if (typeof paymentTerms !== "string" || !PAYMENT_TERMS.some((term) => term.id === paymentTerms)) throw invalid("Choose listed payment terms.");
    const data: Customer = { business, email, contact: text(body.contact, "contact name", 120), phone: body.phone === undefined ? oldCustomer?.phone || "" : text(body.phone, "phone number", 40), address: body.address === undefined ? oldCustomer?.address || "" : text(body.address, "delivery address", 500), postcode: body.postcode === undefined ? oldCustomer?.postcode || "" : text(body.postcode, "postcode", 20), deliveryNotes: body.deliveryNotes === undefined ? oldCustomer?.deliveryNotes || "" : text(body.deliveryNotes, "delivery notes", 1000), status: body.status, note: text(body.note, "account note", 1000), locations: oldCustomer?.locations, defaultLocationId: oldCustomer?.defaultLocationId };
    data.paymentTerms = paymentTerms;
    const accountsEmail = accountsEmailFrom(body.accountsEmail, oldCustomer?.accountsEmail);
    if (accountsEmail) data.accountsEmail = accountsEmail;
    if (body.noMinimumOrder !== undefined && typeof body.noMinimumOrder !== "boolean") throw invalid("Choose whether this business has a minimum order.");
    if (body.noMinimumOrder ?? oldCustomer?.noMinimumOrder) data.noMinimumOrder = true;
    if (body.hidePrices !== undefined && typeof body.hidePrices !== "boolean") throw invalid("Choose whether this business sees prices.");
    if (body.hidePrices ?? oldCustomer?.hidePrices) data.hidePrices = true;
    if (body.autoTab !== undefined && typeof body.autoTab !== "boolean") throw invalid("Choose whether this business's orders go on a tab.");
    if (body.autoTab ?? oldCustomer?.autoTab) data.autoTab = true;
    if (body.noInvoice !== undefined && typeof body.noInvoice !== "boolean") throw invalid("Choose whether this business is ever invoiced.");
    if (body.noInvoice ?? oldCustomer?.noInvoice) data.noInvoice = true;
    if (body.localBikeDelivery !== undefined && typeof body.localBikeDelivery !== "boolean") throw invalid("Choose whether to use local bike delivery.");
    if (body.localBikeDelivery ?? oldCustomer?.localBikeDelivery) data.localBikeDelivery = true;
    if (body.freeDelivery !== undefined && typeof body.freeDelivery !== "boolean") throw invalid("Choose whether this business gets free delivery.");
    if (body.freeDelivery ?? oldCustomer?.freeDelivery) data.freeDelivery = true;
    // "" = the usual service from Royal Mail settings; a save that leaves it out keeps it.
    const royalMailService = body.royalMailService === undefined ? oldCustomer?.royalMailService : body.royalMailService;
    if (royalMailService !== undefined && royalMailService !== "" && !isCustomerRoyalMailService(royalMailService)) throw invalid("Choose a listed Royal Mail service.");
    if (royalMailService) data.royalMailService = royalMailService;
    if (oldCustomer?.priceAgreements) data.priceAgreements = oldCustomer.priceAgreements;
    if (oldCustomer?.quickbooksName) data.quickbooksName = oldCustomer.quickbooksName;
    if (oldCustomer?.billingAddress) data.billingAddress = oldCustomer.billingAddress;
    data.paymentNote = body.paymentNote === undefined ? oldCustomer?.paymentNote || "" : text(body.paymentNote, "payment instructions", 500);
    if (paymentTerms === "custom" && !data.paymentNote.trim()) throw invalid("Add the agreed custom payment terms in payment instructions.");
    const permission = await staffWritePermission(req, env, user, "admin", session);
    const id = customerMatch?.[1] || await newCustomerId(user.id, body.requestId);
    const next = editedCustomerLocations(data, body, { previousBusiness: oldCustomer?.business });
    let customer;
    try {
      customer = await save(env, "customer", id, next, expected,
        [email !== oldCustomer?.email ? email : "", accountsEmail !== oldCustomer?.accountsEmail ? accountsEmail : ""], permission);
    } catch (error) {
      if (customerMatch || body.requestId === undefined || !(error instanceof ApiError) || error.code !== "conflict") throw error;
      const existing = await get<Customer>(env, "customer", id);
      if (!existing || existing.version !== 1) throw error;
      // Only the server-issued location IDs may differ on a replay. Reuse
      // the original IDs, compare every saved field and skip a second audit.
      const replay = { ...next, locations: next.locations?.map((loc, i) => ({ ...loc, id: existing.locations?.[i]?.id })) };
      const { id: _id, version: _version, updatedAt: _at, ...original } = existing;
      if (JSON.stringify(replay) !== JSON.stringify(original)) throw new ApiError(409, "conflict", "This request already saved different customer details. Check the directory before making changes.");
      return json({ customer: locationDefaults(existing) });
    }
    await audit(env, "wholesale_preview_customer", user.name, `${user.name} ${customerMatch ? "updated" : "added"} wholesale customer ${business}.`);
    return json({ customer: locationDefaults(customer) }, customerMatch ? 200 : 201);
  }
  const orderMatch = /^orders\/((?:PREVIEW|WS)-[A-F0-9]{32})$/.exec(route);
  if (orderMatch && req.method === "DELETE") {
    const order = await get<Order>(env, "order", orderMatch[1]);
    if (!order || order.deletedAt != null) throw new ApiError(404, "not_found", "Order not found.");
    const { id, version: oldVersion, updatedAt, ...current } = order;
    const removed = await save(env, "order", id, { ...current, deletedAt: Date.now(), deletedBy: user.name }, version(body.ifVersion));
    await audit(env, "wholesale_order_deleted", user.name, `${user.name} removed wholesale ${order.preview === false ? "customer" : "staff preview"} order ${id}.`);
    return json({ deleted: true, id, version: removed.version });
  }
  const linesMatch = /^orders\/(WS-[A-F0-9]{32})\/lines$/.exec(route);
  if (linesMatch && req.method === "PUT") {
    const saved = await amendLines(env, linesMatch[1], body, user.name);
    await tellCustomerStandingChange(env, ctx, saved, "lines", body, customerOrdersUrl(env, links, req), new URL(links.diary || "/", req.url).href, user.name);
    return json({ order: visibleOrder(saved as Order & Versioned, true) });
  }
  const skipMatch = /^orders\/(WS-[A-F0-9]{32})\/skip$/.exec(route);
  if (skipMatch && req.method === "POST") {
    const saved = await skipRun(env, skipMatch[1], body, user.name, {}, ctx);
    await tellCustomerStandingChange(env, ctx, saved, "skip", body, customerOrdersUrl(env, links, req), new URL(links.diary || "/", req.url).href, user.name);
    return json({ order: visibleOrder(saved as Order & Versioned, true) });
  }
  if (orderMatch && req.method === "PATCH") {
    const permission = await staffWritePermission(req, env, user, "admin", session);
    const updated = await updateOrderStatus(env, orderMatch[1], body, user.name, { operation: await orderOperation(req, user.id, body), allowRelink: true, allowSchedule: true, allowManualHandover: true,
      notify: { ctx, ordersUrl: customerOrdersUrl(env, links, req) }, permission });
    await permission.check(env);
    return json({ order: visibleOrder(updated, true) });
  }
  throw new ApiError(404, "not_found", "Unknown wholesale management route.");
}
