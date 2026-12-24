// Exercise the actual navigation on each layout instead of changing the hash directly.
export async function selectWholesaleSection(page, id) {
  const viaDock = await page.locator('.admin-settings, #main .more-grid').count() && await page.locator('#tabBar [data-go="wholesale"]').isVisible();
  if (viaDock) {
    await page.locator('#tabBar [data-go="wholesale"]').click();
  }
  const picker = page.locator("#wSection");
  await page.locator('#wSection:visible, #sideNav [data-act="wh-sidebar-toggle"]:visible').first().waitFor();
  if (await picker.isVisible()) {
    await picker.click();
    await page.getByRole("dialog", { name: "Wholesale sections" }).locator(`[data-sheet="${id}"]`).click();
  } else {
    const toggle = page.locator('#sideNav [data-act="wh-sidebar-toggle"]');
    if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
    await page.locator(`#sideNav [data-act="wh-tab"][data-id="${id}"]`).click();
  }
  if (id === "bike-courier") {
    await page.waitForURL(url => url.hash === "#settings/bike-courier");
    await page.locator('#main[aria-busy="false"] .as-detail').waitFor();
    return;
  }
  // The Orders dock entry opens Fulfilment directly. Reselecting it retains that stage.
  const section = viaDock && id === "orders" ? "orders/all" : id;
  await page.waitForFunction(expected => location.hash === "#wholesale/" + expected &&
    document.querySelector('#main[aria-busy="false"] .w-content'), section);
}

export async function openWholesaleSetting(page, topic, action) {
  await page.getByRole("link", {name:"Wholesale settings", exact:true}).click();
  await page.locator(`.as-index [data-setting="${topic}"]`).click();
  await page.locator(`.as-content [data-act="${action}"]`).click();
}

export async function openPaymentHub(page) {
  const current = new URL(page.url()).hash;
  if (current.startsWith("#payment-hub/") || current.startsWith("#payment-hub?")) {
    if (new URLSearchParams(current.split("?")[1]).has("tool")) {
      await page.getByRole("link", { name: /^Back to (Invoices|Reconciliation)$/ }).click();
    }
    await selectInvoiceView(page, "today");
    await page.waitForURL(url => url.hash === "#payment-hub");
    return;
  }
  // A page still drawing would replace the More menu just opened on a phone.
  await page.locator('#main[aria-busy="false"]').waitFor();
  const desktop = page.locator('#sideNav [data-go="payment-hub"]');
  const more = page.locator('#adminMenu[data-go="more"]');
  await page.locator('#sideNav [data-go="payment-hub"]:visible, #adminMenu[data-go="more"]:visible').first().waitFor();
  if (await desktop.isVisible()) await desktop.click();
  else {
    const link = page.locator('#main [data-go="payment-hub"]');
    if (!await link.isVisible()) await more.click();
    await link.click();
  }
  await page.waitForURL(url => url.hash === "#payment-hub");
  await page.getByRole("heading", {name:"Payment Hub", exact:true}).waitFor();
}

export async function selectInvoiceView(page, id) {
  const main = page.locator('#main[aria-busy="false"]');
  const tab = main.locator(`nav.iw-tabs a[data-id="${id}"]`);
  await tab.click();
  const hash = id === 'today' ? '#payment-hub' : '#payment-hub/' + id;
  await page.waitForURL(url => url.hash.split('?')[0] === hash);
  await main.locator(`nav.iw-tabs a[data-id="${id}"][aria-current="page"]`).waitFor();
}

export async function openInvoiceDocument(page, row) {
  const id = await row.getAttribute("data-id");
  await row.click();
  await page.locator(`#iwRegisterPreview [data-act="wh-invoice-document"][data-id="${id}"]`).click();
}

// Scope and site are a single draft until Apply. Leave an unspecified field untouched.
export async function applyAdminSearchFilters(dialog, {scope, site}) {
  await dialog.getByRole("button", {name:"Search filters", exact:true}).click();
  const target = dialog.getByRole("combobox", {name:"Search in", exact:true});
  if (scope !== undefined) await target.selectOption(scope);
  if (site !== undefined) await dialog.getByRole("combobox", {name:"Site", exact:true}).selectOption(site);
  await dialog.getByRole("button", {name:"Apply filters", exact:true}).click();
  await target.waitFor({state:"hidden"});
}
