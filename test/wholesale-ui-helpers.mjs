// Follow the same public controls on mobile and desktop.
export async function openWholesaleAccountMenu(page) {
  // The catalogue must finish before the account trigger can open its popover.
  await page.locator('#catalogue-status[hidden]').waitFor({ state: 'attached' });
  const basket = page.locator('#basket-dialog[open]');
  if (await basket.count()) await basket.locator('[data-close]').click();
  if (!await page.locator('#wholesale-account').evaluate(node => node.matches(':popover-open'))) {
    await page.locator('#account-toggle').click();
  }
  await page.locator('#wholesale-account:popover-open').waitFor();
}

export async function openWholesaleAccount(page) {
  await openWholesaleAccountMenu(page);
  await page.locator('#my-account').click();
}

export async function openWholesaleOrders(page) {
  await openWholesaleAccountMenu(page);
  await page.locator('#my-orders').click();
  await page.locator('#orders-dialog[open]').waitFor();
}

export async function openWholesaleBasket(page) {
  if (!await page.locator('#basket-dialog[open]').count()) {
    await page.locator('.site-header [data-basket]').click();
    await page.locator('#basket-dialog[open]').waitFor();
  }
}

export async function chooseWholesalePack(page, card, value) {
  await card.locator('[data-pack-open]').click();
  await page.locator(`#coffee-choice-menu [data-choice="${value}"]`).click();
}

export async function chooseWholesaleGrind(page, card, value) {
  await card.locator('[data-grind-open]').click();
  await page.locator(`#coffee-choice-menu [data-choice="${value}"]`).click();
}

export async function fillWholesaleSearch(page, value) {
  if (!await page.locator('#coffee-search').isVisible()) await page.locator('#search-toggle').click();
  await page.locator('#coffee-search').fill(value);
}

export async function openBillingPolicy(page) {
  await page.locator('#wCustomerForm [data-sheet="billing-policy"]').click();
  await page.waitForURL(url => url.hash.startsWith("#payment-hub/invoices?tool=policy&customer="));
  const form = page.locator("#wBillingPolicy");
  await form.waitFor();
  return form;
}

export async function saveBillingPolicy(page, form = page.locator("#wBillingPolicy")) {
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/billing") && response.request().method() === "PUT"),
    form.getByRole("button", {name:"Save billing policy"}).click(),
  ]);
  if (!response.ok()) throw new Error("Could not save billing policy: " + await response.text());
  await page.getByText("Billing policy saved.").waitFor();
  return response.request().postDataJSON();
}
