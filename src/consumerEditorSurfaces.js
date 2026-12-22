// Only the authenticated editor canvas calls these presenters. Preview carts, account details
// and receipts exist solely for this request and never call a shopper or fulfilment service.
import { storefrontProducts } from "../public/consumer-preview/assets/availability.js";
import { highlightsMarkup } from "../public/consumer-preview/assets/home.js";
import { authField, authModes, modeLabels, ordersMarkup } from "../public/consumer-preview/assets/account.js";
import { detailsStage, emptyCheckoutMarkup, priceAction, processingMarkup, recoveryStage, reviewStage, summary } from "../public/consumer-preview/assets/checkout.js";
import { receiptMarkup } from "../public/consumer-preview/assets/order-confirmation.js";
import { finderActions, finderMarkup } from "../public/consumer-preview/assets/finder.js";
import { productPageView } from "../public/consumer-preview/assets/product-page.js";
import { cafes, products } from "../public/consumer-preview/assets/products.js";
import { createStore } from "../public/consumer-preview/assets/store.js";
import { cartView, giftProducts, shelfProducts } from "../public/consumer-preview/assets/storefront-views.js";

const sampleContact = {
  name: "Jamie Reed", email: "jamie@example.com", phone: "",
  address: "12 Example Lane", town: "Norwich", postcode: "NR2 1AA",
};
const blankContact = { name: "", email: "", phone: "", address: "", town: "", postcode: "" };

function sampleCart() {
  const store = createStore(products, null);
  store.add("bom-jesus", "250g", "Whole bean", 2);
  return store;
}

function sampleOrder(store) {
  return {
    reference: "SC-00000000", createdAt: "2026-11-25T10:00:00Z", status: "placed",
    paymentMode: "test", method: "delivery", contact: sampleContact,
    lines: store.cart(), pricing: store.totals("delivery"),
  };
}

function contents(rewriter, selector, value, html = false) {
  rewriter.on(selector, { element(element) { element.setInnerContent(value, { html }); } });
}
function attribute(rewriter, selector, name, value) {
  rewriter.on(selector, { element(element) {
    if (value === null) element.removeAttribute(name);
    else element.setAttribute(name, value);
  } });
}

function accountSurface(rewriter, state) {
  if (state === "orders" || state === "details") {
    attribute(rewriter, "#account-access", "hidden", "");
    attribute(rewriter, "#account-session, #account-dashboard, #account-avatar, #account-hero-label", "hidden", null);
    contents(rewriter, "#account-title", "Welcome back, Jamie.");
    contents(rewriter, "#account-avatar", "J");
    attribute(rewriter, "#account-profile fieldset, #account-profile button", "disabled", null);
    for (const [key, value] of Object.entries(sampleContact)) attribute(rewriter, "#account-" + key, "value", value);
    if (state === "details") {
      attribute(rewriter, "#account-overview", "hidden", "");
      attribute(rewriter, "#account-details", "hidden", null);
      attribute(rewriter, '[data-account-tab="orders"]', "aria-pressed", "false");
      attribute(rewriter, '[data-account-tab="details"]', "aria-pressed", "true");
    } else {
      contents(rewriter, "#account-order-history", ordersMarkup([sampleOrder(sampleCart())]), true);
    }
    return;
  }
  const mode = Object.hasOwn(authModes, state) ? state : "login";
  const config = authModes[mode];
  contents(rewriter, "#account-access-title", config.heading);
  for (const [id, part] of [["access-title", "heading"], ["access-copy", "copy"], ["auth-submit", "submit"]]) {
    attribute(rewriter, "#account-" + id, "data-edit", `account.${mode}-${part}`);
  }
  contents(rewriter, "#account-access-copy", config.copy);
  contents(rewriter, "#account-access-status", "");
  attribute(rewriter, "#account-auth, #account-auth-form", "hidden", null);
  attribute(rewriter, "#account-auth-fields, #account-auth-submit", "disabled", null);
  attribute(rewriter, "#account-auth-form", "data-auth-mode", mode);
  contents(rewriter, "#account-auth-fields", config.fields.map(name => authField(name, mode)).join(""), true);
  contents(rewriter, "#account-auth-submit", config.submit);
  contents(rewriter, "#account-auth-links", config.links.map(link =>
    `<a href="/account/?mode=${link}">${modeLabels[link]}</a>`).join(""), true);
}

function checkoutSurface(rewriter, state) {
  const store = sampleCart();
  const collection = state === "collection";
  const method = collection ? "collection" : "delivery";
  const lines = store.cart();
  const pricing = store.totals(method);
  const kind = state === "review" ? "review" : "details";
  const totals = summary(lines, pricing, method, priceAction(kind, pricing), { showEstimate: false, showProgress: kind === "details" });
  let markup;
  switch (state) {
    case "empty": markup = emptyCheckoutMarkup; break;
    case "processing": markup = processingMarkup(); break;
    case "recovery":
      markup = recoveryStage({
        message: "Your test order was interrupted. Confirm the same attempt to check its outcome.",
        count: pricing.count, method, total: pricing.total, guest: true,
      });
      break;
    case "express":
      markup = detailsStage({
        cafes, method, cafe: cafes[0].id, contact: sampleContact, signedIn: true, express: true,
        savedAddress: "12 Example Lane, Norwich, NR2 1AA", deliveryCharge: pricing.shipping,
      }, "", totals);
      break;
    case "confirmation":
      contents(rewriter, "#retail-checkout-heading", "Order confirmation");
      attribute(rewriter, "#retail-checkout-heading", "data-edit", "checkout.confirmation-heading");
      markup = receiptMarkup(sampleOrder(store), { confirmed: true, guest: false });
      break;
    case "review": markup = reviewStage({ contact: sampleContact, method, cafe: null }, totals); break;
    default:
      markup = detailsStage({ cafes, method, cafe: cafes[0].id, contact: blankContact, signedIn: false, deliveryCharge: store.totals("delivery").shipping }, "", totals);
      break;
  }
  contents(rewriter, "#retail-checkout", markup, true);
  contents(rewriter, "#bag-count", state === "empty" || state === "confirmation" ? "0" : String(pricing.count));
}

function drawerSurface(rewriter, scope, state) {
  const finder = scope === "finder";
  const step = ["taste", "match"].includes(state) ? state : "brew";
  const store = state === "empty" ? createStore(products, null) : sampleCart();
  const answers = { brew: step === "brew" ? "" : "Filter / Medium", taste: step === "match" ? "Chocolatey" : "", caffeine: "regular" };
  const { content, actions } = finder
    ? { content: finderMarkup(step, products, answers), actions: finderActions(step, answers) }
    : cartView(store, false);
  contents(rewriter, "#panel-body", content, true);
  if (actions) {
    contents(rewriter, "#panel-actions", actions, true);
    attribute(rewriter, "#panel-actions", "hidden", null);
  }
  contents(rewriter, "#dialog-title", finder ? "Find my coffee" : "Your cart");
  attribute(rewriter, "#dialog-title", "data-edit", finder ? "finder.title" : "cart.title");
  if (!finder) contents(rewriter, "#bag-count", String(store.totals().count));
  attribute(rewriter, "#dialog", "open", "");
  attribute(rewriter, "#dialog", "data-view", finder ? "finder" : "bag");
  // Non-scripted <dialog open> has no top layer or ::backdrop; the real modal uses showModal().
  rewriter.on("head", { element(element) {
    element.append('<style>dialog[open]{z-index:100;box-shadow:0 0 0 100vmax #0d2418a3,0 20px 80px #061d2d3d}</style>', { html: true });
  } });
}

export function applyEditorPreviewSurfaces(rewriter, scope, state, rows) {
  const catalogue = rows ? storefrontProducts(rows) : products;
  if (scope === "home" && rows) {
    const markup = highlightsMarkup(catalogue);
    contents(rewriter, "#home-roasting-grid", markup, true);
    if (!markup) contents(rewriter, "#home-roasting-intro", "Explore the full coffee range online.");
  }
  if (scope === "product" || scope.startsWith("product:")) {
    const id = scope === "product" ? (catalogue.find(item => item.id === "bom-jesus") ?? catalogue.find(item => !item.category))?.id : scope.slice(8);
    const view = productPageView(id, null, true, catalogue);
    if (view) {
      contents(rewriter, "[data-retail-product]", view.markup, true);
      attribute(rewriter, "[data-retail-product]", "aria-busy", null);
    } else {
      contents(rewriter, "[data-retail-product]", "<p>This product is outside the current range.</p>", true);
      attribute(rewriter, "[data-retail-product]", "aria-busy", null);
    }
  } else if (scope === "shop") {
    if (rows) {
      rewriter.on("[data-catalogue-gifts] [data-catalogue-id]", { element(element) { element.remove(); } });
      const gifts = giftProducts(catalogue.filter(product => product.category));
      rewriter.on("[data-catalogue-gifts]", { element(element) { element.append(gifts, {html:true}); } });
    }
    const coffees = catalogue.filter(product => !product.category);
    contents(rewriter, "#products", shelfProducts(coffees, true), true);
    contents(rewriter, "#shelf-status", `${coffees.length} coffees`);
  } else if (scope === "account") accountSurface(rewriter, state);
  else if (scope === "checkout") checkoutSurface(rewriter, state);
  else if (scope === "cart" || scope === "finder") drawerSurface(rewriter, scope, state);
  return rewriter;
}
