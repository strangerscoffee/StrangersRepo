// Exercise the actual navigation on each layout instead of changing the hash directly.
export async function selectWholesaleSection(page, id) {
  if (await page.locator('.admin-settings, #main .more-grid').count() && await page.locator('#tabBar [data-go="wholesale"]').isVisible()) {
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
  await page.waitForFunction(section => location.hash === "#wholesale/" + section &&
    document.querySelector('#main[aria-busy="false"] .w-content'), id);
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
  const desktop = page.locator('#sideNav [data-go="payment-hub"]');
  const more = page.locator('#tabBar [data-go="more"]');
  await page.locator('#sideNav [data-go="payment-hub"]:visible, #tabBar [data-go="more"]:visible').first().waitFor();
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
  const picker = main.locator('.iw-view-picker:visible #iwView:visible');
  const tab = main.locator(`nav.iw-tabs [data-id="${id}"]:visible`);
  for (let attempt = 0; attempt < 2; attempt++) {
    await picker.or(tab).first().waitFor();
    const usePicker = await picker.isVisible();
    const control = usePicker ? picker : tab;
    try {
      if (usePicker) await control.selectOption(id, { timeout: 2500 });
      else await control.click({ timeout: 2500 });
      break;
    } catch (error) {
      // A responsive reflow can replace the control between detection and action.
      // Retry only if it disappeared. Other actionability failures still fail the test.
      if (attempt || error.name !== 'TimeoutError' || await control.isVisible()) throw error;
    }
  }
  const hash = id === 'today' ? '#payment-hub' : '#payment-hub/' + id;
  await page.waitForURL(url => url.hash.split('?')[0] === hash);
  await main.locator(`nav.iw-tabs [data-id="${id}"][aria-current="page"]`).waitFor({ state: 'attached' });
}

export async function openInvoiceDocument(page, row) {
  const id = await row.getAttribute("data-id");
  await row.click();
  await page.locator(`#iwRegisterPreview [data-act="wh-invoice-document"][data-id="${id}"]`).click();
}
