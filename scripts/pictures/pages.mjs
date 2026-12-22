// Every page the picture check photographs. To add one: a site, a short name, who is signed in, where it is, and
// what must be on screen before the picture is taken. `steps` can click through to a pop-up; `popup` photographs the
// screen as it stands (a pop-up belongs to one screenful), otherwise the whole page is taken.
import { PICTURE_TIME } from "./clock.mjs";

const day = (days) => new Date(PICTURE_TIME + days * 86400000).toISOString().slice(0, 10);
const MONDAY = day(-1);

const admin = (name, hash, ready = "#main[aria-busy='false']") => ({ site: "admin", name, who: "nora", path: "/#" + hash, ready });
const diary = (name, tab, ready = `[data-panel="${tab}"][aria-busy="false"], [data-panel="${tab}"]:not([hidden]):not([aria-busy])`) => ({ site: "diary", name, who: "nora", path: "/#" + tab, ready });
const rota = (name, hash, more = {}) => ({ site: "rota", name, who: "nora", path: "/#" + hash, ready: "#page[aria-busy='false']", ...more });
const orders = (name, hash, ready) => ({ site: "orders", name, who: "alex", path: "/orders" + hash, ready: `html:not([data-orders-locked]) ${ready}` });
const shop = (name, path, ready = "main", more = {}) => ({ site: "shop", name, path, ready, ...more });
const wholesale = (name, steps, more = {}) => ({ site: "wholesale", name, who: "buyer", path: "/", ready: '#products[aria-busy="false"] .product-card', steps, popup: true, ...more });

async function addCoffee(page) {
  for (const [id, bags] of [["brazil", 6], ["house", 3]]) {
    const card = page.locator(`article[data-product="${id}"]`);
    await card.locator('input[type="number"]').fill(String(bags));
    await card.locator('button[type="submit"]').click();
  }
}
async function openBasket(page) {
  if (!await page.locator("#basket-dialog[open]").count()) await page.locator(".site-header [data-basket]").click();
  await page.locator("#basket-dialog[open]").waitFor();
}
async function openAccountMenu(page) {
  await page.locator("#catalogue-status[hidden]").waitFor({ state: "attached" });
  await page.locator("#account-toggle").click();
  await page.locator("#wholesale-account:popover-open").waitFor();
}
const CART = [{ id: "house-blend", size: "250g", grind: "Whole bean", qty: 2 }, { id: "bom-jesus", size: "1kg", grind: "Filter / Medium", qty: 1 }];

export const PAGES = [
  wholesale("sign-in", undefined, { who: undefined, path: "/signin", ready: "#username", popup: false }),
  wholesale("coffees", undefined, { popup: false }),
  wholesale("basket", async (page) => { await addCoffee(page); await openBasket(page); }),
  wholesale("review", async (page) => { await addCoffee(page); await openBasket(page); await page.locator("#review-order").click(); await page.locator("#review-dialog[open]").waitFor(); }),
  wholesale("my-orders", async (page) => { await openAccountMenu(page); await page.locator("#my-orders").click(); await page.locator("#orders-dialog[open]").waitFor(); await page.getByText("PO-417").first().waitFor(); }),
  wholesale("my-account", async (page) => { await openAccountMenu(page); await page.locator("#my-account").click(); await page.locator("dialog[open]").waitFor(); }),

  shop("home", "/"),
  shop("coffees", "/coffee/"),
  shop("one-coffee", "/coffee/p/house-blend/"),
  shop("basket", "/coffee/", "main", { cart: CART, popup: true, steps: async (page) => { await page.getByRole("button", { name: /^(Open )?(basket|cart|bag)/i }).first().click(); await page.locator("dialog[open], [role=dialog]:visible").first().waitFor(); } }),
  shop("checkout", "/checkout/", "main form", { cart: CART }),
  shop("account-sign-in", "/account/"),
  shop("account", "/account/", "main", { shopper: true }),
  shop("delivery-information", "/shipping/"),

  orders("orders", "", '#orderList[aria-busy="false"] [data-order-id]'),
  orders("customers", "#customers", '#customersView:not([hidden]) #customerList[aria-busy="false"]'),
  orders("tabs", "#tabs", "#tabsView:not([hidden])"),

  rota("week", "week/" + MONDAY),
  rota("day", `day/cafe/${day(0)}`),
  rota("my-shifts", "mine", { who: "alex" }),
  rota("holidays", "leave", { who: "alex" }),
  rota("holiday-management", "leave-admin"),
  rota("requests", "requests"),
  rota("hours", "hours"),
  rota("settings", "settings"),

  diary("today", "day"),
  diary("this-week", "week"),
  diary("records", "records"),
  diary("temperature-log", "templog"),
  diary("cleaning", "cleaning"),
  diary("deliveries", "deliveries"),
  diary("maintenance", "maintenance"),
  diary("management", "more"),
  diary("setup", "setup"),

  { site: "staff", name: "sign-in", host: "diary", path: "/signin", ready: "#username" },

  admin("today", "overview"),
  admin("orders", "wholesale/orders"),
  admin("wholesale-customers", "wholesale/customers/tools"),
  admin("coffee-catalogue", "wholesale/catalogue"),
  admin("sales-reports", "wholesale/insights"),
  admin("roasting", "roasting"),
  admin("customers", "crm"),
  admin("customer-directory", "crm/customers"),
  admin("payment-hub", "payment-hub"),
  admin("invoices", "payment-hub/invoices"),
  admin("shop-orders", "consumer/orders"),
  admin("shop", "consumer"),
  admin("people", "people"),
  admin("rota", "schedule"),
  admin("sickness", "sickness"),
  admin("site-health", "system-health"),
  admin("activity", "activity"),
  admin("settings", "settings"),
  admin("settings-sites", "settings/sites"),
];

export const SITES = [...new Set(PAGES.map((page) => page.site))];
export const SIZES = {
  phone: { viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true },
  ipad: { viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true },
  desktop: { viewport: { width: 1440, height: 900 } },
};
export const MODES = ["light", "dark"];
export const pictureName = (page, size, mode) => `${page.site}--${page.name}--${size}--${mode}`;
