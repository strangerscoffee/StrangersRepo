import { selectInvoiceView, openPaymentHub } from "./admin-workspace-helpers.mjs";
import { openWholesaleOrders } from './wholesale-ui-helpers.mjs';
// VAT invoicing in the native Admin and customer interfaces. Payment records never move money.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, readFile } from "node:fs/promises";
import { startServer, SETUP_CODE } from "./harness.mjs";
const { chromium } = createRequire(import.meta.url)("playwright");
let srv, browser, ADMIN;
const cookieOf = (response) => (response.headers.getSetCookie().find((value) => /^sf(?:bb|_wholesale)_session=[\w-]/.test(value)) || "").split(";")[0];
async function api(method, path, body, cookie = ADMIN) {
  const response = await fetch(srv.base + path, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json();
  assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`);
  return { response, body: result, cookie: cookieOf(response) };
}
before(async () => {
  srv = await startServer({ writeLimit: 5000 });
  ADMIN = (await api("POST", "/api/auth/setup", { name: "Invoice Admin", username: "owner", password: "invoice-owner-password", code: SETUP_CODE }, null)).cookie;
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
});
after(async () => { await browser?.close(); await srv?.stop(); });
async function buyer(label, paymentTerms = "net-14", localBikeDelivery = false) {
  const username = `invoice.${label}`, password = username + "-password";
  const customer = (await api("POST", "/api/admin/wholesale/customers", { business: `${label} Invoice Coffee`, contact: "Accounts Buyer", email: `${username}@example.test`, phone: "01603 123456", address: "10 Coffee Street\nNorwich", postcode: "NR1 1AA", deliveryNotes: "Use the side door", status: "Active", note: "Private customer note", paymentTerms, localBikeDelivery, paymentNote: "Use the invoice number as the bank reference." })).body.customer;
  const account = (await api("POST", `/api/admin/wholesale/customers/${customer.id}/account`, { username })).body;
  const cookie = (await api("POST", "/api/wholesale/auth/change-password", { username, password: account.temporaryPassword, newPassword: password }, null)).cookie;
  return { username, password, cookie, customer: (await api("GET", "/api/wholesale/session", undefined, cookie)).body.customer };
}
async function screenshot(page, name) {
  if (!process.env.WHOLESALE_SCREENSHOT_DIR) return;
  await mkdir(process.env.WHOLESALE_SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: `${process.env.WHOLESALE_SCREENSHOT_DIR}/${name}.png` });
}
async function pdfFrom(page, href) {
  return page.evaluate(async (url) => {
    const response = await fetch(url, { cache: "no-store" });
    return { status: response.status, type: response.headers.get("content-type"), disposition: response.headers.get("content-disposition"), bytes: [...new Uint8Array(await response.arrayBuffer())] };
  }, href);
}
function pdfCheck(pdf) {
  assert.equal(pdf.status, 200);
  assert.match(pdf.type, /^application\/pdf/);
  assert.ok(Buffer.from(pdf.bytes).subarray(0, 5).equals(Buffer.from("%PDF-")), "the protected download is a real PDF");
}
function noOverflow(page) { return page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1); }
const londonDay = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
const addDays = (day, count) => new Date(Date.parse(day + "T12:00:00Z") + count * 86400000).toISOString().slice(0, 10);

test("the invoice form explains the fixed due date for payment before dispatch", async () => {
  const root = "/api/admin/wholesale";
  const config = (await api("GET", root + "/invoice-settings")).body;
  await api("PUT", root + "/invoice-settings", { ifVersion: config.version, seller: { legalName: "Test Roastery", address: "Test Street, Norwich", vatNumber: "GB123456789" }, priceBasis: "inclusive", vatRates: [{ id: "zero", label: "Zero", basisPoints: 0 }], defaultCoffeeRateId: "zero", invoicePrefix: "TEST-", firstInvoiceNumber: 500, confirmed: true });
  const owner = await buyer("before.dispatch", "before-dispatch");
  const order = (await api("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), customerVersion: owner.customer.version, delivery: "Roastery collection", lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 1, price: 1800 }] }, owner.cookie)).body.order;
  const context = await browser.newContext({ viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true });
  try {
    const [name, value] = ADMIN.split("=");
    await context.addCookies([{ name, value, url: srv.base }]);
    const page = await context.newPage();
    await page.goto(srv.base + "/admin#wholesale");
    await page.locator(`[data-act="wh-order"][data-id="${order.id}"]`).click();
    await page.locator('[data-sheet="invoice-open"]').click();
    await page.waitForURL(url => url.hash.startsWith("#payment-hub/invoices?") && new URLSearchParams(url.hash.split("?")[1]).get("order") === order.id);
    await page.locator('[data-act="wh-invoice-issue-order"]').click();
    const form = page.locator("#wiInvoiceForm");
    await form.getByText("Payment is due on the invoice date, before dispatch.").waitFor();
    assert.equal(await form.locator("#wiDueDate").count(), 0);
    const response = page.waitForResponse(res => res.url().endsWith("/invoice/preview") && res.request().method() === "POST");
    await form.getByRole("button", { name: "Preview invoice" }).click();
    const { invoice } = await (await response).json();
    assert.equal(invoice.dueDate, invoice.invoiceDate);
    await page.locator("#wiPreviewForm").getByText(/Payment due/).waitFor();
  } finally {
    await context.close();
  }
});

for (const [device, viewport] of [["phone", { width: 393, height: 852 }], ["desktop", { width: 1440, height: 1000 }]]) for (const color of ["light", "dark"]) {
  test(`wholesale invoices ${device} ${color}: reviewed VAT issue, protected customer documents and manual payment`, { timeout: 180000 }, async () => {
    const label = `${device}.${color}`, supplier = `Test Coffee ${device} ${color} Limited`, prefix = `TEST-${device}-${color}-`;
    // Start each viewport with a saved incomplete configuration; existing numbering must remain fixed.
    const previous = (await api("GET", "/api/admin/wholesale/invoice-settings")).body;
    await api("PUT", "/api/admin/wholesale/invoice-settings", { ...previous.settings, seller: { ...previous.settings.seller, legalName: "" }, confirmed: false, ifVersion: previous.version });
    const owner = await buyer(label, "net-14", device === "phone"), stranger = await buyer(`other.${label}`);
    const order = (await api("POST", "/api/wholesale/orders", { requestId: crypto.randomUUID(), customerVersion: owner.customer.version, locationId: "primary", delivery: "Delivery", reference: `PO-INVOICE-${label}`, lines: [{ productId: "brazil", pack: "kilo", grind: "beans", quantity: 2, price: 1800 }] }, owner.cookie)).body.order;
    const options = { viewport, colorScheme: color, hasTouch: device === "phone", isMobile: device === "phone", acceptDownloads: true };
    const adminContext = await browser.newContext(options), customerContext = await browser.newContext(options), strangerContext = await browser.newContext(options);
    for (const [context, cookie] of [[adminContext, ADMIN], [customerContext, owner.cookie], [strangerContext, stranger.cookie]]) {
      const [name, value] = cookie.split("="); await context.addCookies([{ name, value, url: srv.base }]);
    }
    let releaseIssue = () => {};
    try {
      const admin = await adminContext.newPage(), customer = await customerContext.newPage(), other = await strangerContext.newPage(), errors = [];
      for (const page of [admin, customer, other]) page.on("pageerror", (error) => errors.push(error.message));
      await admin.goto(srv.base + "/admin#wholesale");
      await admin.locator(`[data-act="wh-order"][data-id="${order.id}"]`).click();
      if (device === "desktop") await admin.getByRole("region", { name: "Order preview" }).getByRole("button", { name: "Open order" }).click();
      await admin.locator('[data-sheet="invoice-open"]').click();
      await admin.waitForURL(url => url.hash.startsWith("#payment-hub/invoices?") && new URLSearchParams(url.hash.split("?")[1]).get("order") === order.id);
      await admin.locator('[data-act="wh-invoice-issue-order"]').click();
      await admin.locator("#wiSetupRequired").waitFor();
      await admin.locator('[data-sheet="wi-setup"]').click();
      await admin.locator("#wiSettingsForm").waitFor();
      await admin.locator("#wiLegalName").fill("");
      await admin.locator("#wiConfirmed").uncheck();
      if (await admin.locator("#wiFirstNumber").isEditable()) await admin.locator("#wiFirstNumber").fill("500");
      else assert.equal(await admin.locator("#wiFirstNumber").inputValue(), "500", "issued numbering cannot be reset by a later settings editor");
      await admin.locator('#wiSettingsForm button[type="submit"]').click();
      await admin.locator("#wiSetupRequired").waitFor();
      assert.equal((await api("GET", "/api/admin/wholesale/invoice-settings")).body.ready, false);
      assert.equal((await api("GET", `/api/admin/wholesale/orders/${order.id}/invoice`)).body.invoice, null, "saving incomplete settings cannot issue an invoice");
      assert.equal(await admin.locator("#wiIssueInvoice").count(), 0);
      await admin.locator('[data-sheet="wi-setup"]').click();
      await admin.locator("#wiSettingsForm").waitFor();
      for (const [id, value] of Object.entries({ wiLegalName: supplier, wiSellerAddress: "1 Test Roastery Street\nNorwich\nNR1 1ZZ", wiVatNumber: "GBTEST123456", wiCompanyNumber: "TEST01234", wiSellerEmail: "accounts@example.test", wiSellerPhone: "01603 987654", wiPrefix: prefix, wiPaymentInstructions: "Bank transfer using this invoice number. Test account details only." })) await admin.locator("#" + id).fill(value);
      await admin.locator('[data-sheet="wi-settings-choice"][data-key="priceBasis"]').click();
      await admin.locator('#wiChoiceList [data-sheet="wi-choice"][data-value="exclusive"]').click();
      const rateLabels = { coffee: `Zero coffee ${label}`, delivery: `Standard delivery ${label}` };
      for (const [name, percent] of [[rateLabels.coffee, "0"], [rateLabels.delivery, "20"]]) {
        await admin.locator('[data-sheet="wi-rate-add"]').click();
        await admin.locator("#wiRateLabel").fill(name); await admin.locator("#wiRatePercent").fill(percent);
        await admin.locator('#wiRateForm button[type="submit"]').click();
        await admin.locator("#wiSettingsForm").waitFor();
      }
      for (const [key, name] of [["defaultCoffeeRateId", rateLabels.coffee], ["deliveryRateId", rateLabels.delivery]]) {
        await admin.locator(`[data-sheet="wi-settings-choice"][data-key="${key}"]`).click();
        await admin.locator('#wiChoiceList [data-sheet="wi-choice"]', { hasText: name }).click();
      }
      await admin.locator("#wiConfirmed").check();
      assert.match(await admin.locator("#wiSetupStatus").textContent(), /Save invoice settings to check the updated/);
      assert.doesNotMatch(await admin.locator("#wiSetupStatus").textContent(), /Add the supplier/);
      assert.equal(await noOverflow(admin), true);
      await screenshot(admin, `invoice-settings-${device}-${color}`);
      await admin.locator('#wiSettingsForm button[type="submit"]').click();
      await admin.locator("#wiInvoiceForm").waitFor();
      const config = (await api("GET", "/api/admin/wholesale/invoice-settings")).body;
      assert.equal(config.ready, true); assert.equal(config.settings.priceBasis, "exclusive");
      const now = Number((await api("GET", "/api/wholesale/session", undefined, owner.cookie)).response.headers.get("x-now")) || Date.now();
      const day = londonDay(now), invoiceDate = addDays(day, -28), dueDate = addDays(invoiceDate, 14);
      await admin.locator("#wiInvoiceDate").fill(invoiceDate); await admin.locator("#wiSupplyDate").fill(invoiceDate);
      assert.equal(await admin.locator("#wiDeliveryDescription").inputValue(), device === "phone" ? "Local bike delivery" : "Delivery");
      await admin.locator("#wiDeliveryPounds").fill("5.00");
      await admin.locator("#wiDeliveryDescription").fill("Delivery to the café");
      assert.match(await admin.locator("#wiInvoiceForm").textContent(), /14 days from invoice/);
      await admin.locator("#sheet").evaluate(sheet => {
        const observer = new MutationObserver(() => {
          if (!sheet.querySelector("#wiPreviewForm")) return;
          observer.disconnect();
          const reveal = sheet.getAnimations().find(animation => animation.id === "sc-reveal");
          if (reveal) {
            reveal.pause();
            reveal.currentTime = 0;
          }
        });
        observer.observe(sheet, { childList: true });
      });
      await admin.locator('#wiInvoiceForm button[type="submit"]').click();
      await admin.locator("#wiPreviewForm").waitFor();
      assert.deepEqual(await admin.locator("#wiPreviewForm .wi-totals dd").allTextContents(), ["£41.00", "£1.00", "£42.00"]);
      assert.match(await admin.locator("#wiPreviewForm").textContent(), /Draft invoice/);
      assert.equal(await admin.locator("#wiPreviewForm tbody tr").count(), 2, "preview includes the saved coffee and delivery lines");
      const invoiceTable = await admin.locator("#wiPreviewForm .wi-table-wrap").evaluate(region => ({ visibleHeight: region.clientHeight, tableHeight: region.querySelector("table").getBoundingClientRect().height }));
      assert.ok(invoiceTable.visibleHeight + 1 >= invoiceTable.tableHeight, "invoice lines use their full height; only the window body scrolls vertically");
      assert.equal((await api("GET", `/api/admin/wholesale/orders/${order.id}/invoice`)).body.invoice, null, "preview is a readonly review and does not allocate an invoice");
      assert.equal(await noOverflow(admin), true);
      const footerFrames = await admin.locator("#wiPreviewForm .wi-foot").evaluate(footer => {
        const reveal = footer.closest("#sheet").getAnimations().find(animation => animation.id === "sc-reveal");
        const fits = () => { const box = footer.getBoundingClientRect(); return box.top >= 0 && box.bottom <= innerHeight + 1; };
        if (!reveal) return [];
        const duration = reveal.effect.getTiming().duration;
        const frames = [0, duration / 2, duration].map(time => { reveal.currentTime = time; return fits(); });
        reveal.finish();
        return frames;
      });
      assert.deepEqual(footerFrames, [true, true, true], "issue controls stay inside the viewport throughout the invoice reveal");
      await screenshot(admin, `invoice-preview-${device}-${color}`);

      let issueCount = 0, arrived;
      const issueArrived = new Promise((resolve) => { arrived = resolve; }), issueReleased = new Promise((resolve) => { releaseIssue = resolve; });
      await admin.route(`**/api/admin/wholesale/orders/${order.id}/invoice`, async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        issueCount++; arrived(route.request().postDataJSON()); await issueReleased; await route.continue();
      });
      const issueButton = admin.locator("#wiIssueInvoice");
      await issueButton.click();
      const submitted = await issueArrived;
      assert.equal(submitted.orderVersion, order.version); assert.equal(submitted.settingsVersion, config.version);
      assert.equal(await issueButton.isDisabled(), true, "issuing blocks repeated actions while the save is pending");
      const bounds = await issueButton.boundingBox();
      await admin.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await admin.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      assert.equal((await api("GET", `/api/admin/wholesale/orders/${order.id}/invoice`)).body.invoice, null);
      assert.equal(issueCount, 1, "repeat clicks send exactly one issuance request");
      releaseIssue();
      await admin.locator("#wiIssuedInvoice").waitFor();
      const issued = (await api("GET", `/api/admin/wholesale/orders/${order.id}/invoice`)).body.invoice;
      const issuedDetail = (await api("GET", `/api/admin/wholesale/invoices/${issued.id}`)).body.invoice;
      assert.deepEqual(issuedDetail, issued, "both Admin invoice endpoints return the same issued record");
      assert.ok(issued.id); assert.ok(issued.number.startsWith(prefix));
      assert.deepEqual(issued.totals, { netPence: 4100, vatPence: 100, grossPence: 4200 });
      assert.equal(issued.invoiceDate, invoiceDate); assert.equal(issued.dueDate, dueDate); assert.equal(issued.paymentTerms.id, "net-14");
      assert.equal(issued.payment.status, "overdue"); assert.equal(issued.payment.outstandingPence, 4200);
      const all = (await api("GET", "/api/admin/wholesale/invoices")).body.invoices;
      assert.equal(all.filter((invoice) => invoice.orderId === order.id).length, 1);
      const adminPdf = await pdfFrom(admin, await admin.locator("#wiDownloadPdf").getAttribute("href")); pdfCheck(adminPdf);
      assert.match(adminPdf.disposition, new RegExp(issued.number));
      // The remaining customer/payment steps use the public hooks supplied by WholesaleInvoices.
      await customer.goto(srv.base + "/wholesale/");
      await customer.locator("#products article").first().waitFor();
      await openWholesaleOrders(customer);
      await customer.locator("#history-invoices").click();
      const card = customer.locator(`[data-customer-invoice="${issued.id}"]`);
      await card.waitFor();
      const statement = customer.getByRole("link", { name: "Download statement PDF" });
      assert.equal(await statement.getAttribute("href"), "/api/wholesale/invoices/statement/pdf");
      const [download] = await Promise.all([customer.waitForEvent("download"), statement.click()]);
      assert.match(download.suggestedFilename(), /\.pdf$/i);
      assert.equal((await readFile(await download.path())).subarray(0, 5).toString(), "%PDF-");
      assert.ok(await card.isVisible(), "the statement download keeps the invoice list open");
      await screenshot(customer, `statement-download-${device}-${color}`);
      await customer.locator("#orders-body").evaluate(async body => {
        body.scrollTop = body.scrollHeight;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      });
      // Read one settled layout: invoice loading can resize and recenter the native dialog.
      const { invoiceHeader, invoiceTabs, invoiceTitle } = await customer.evaluate(() => {
        const bounds = selector => { const rect = document.querySelector(selector).getBoundingClientRect(); return { y: rect.y, height: rect.height }; };
        return { invoiceHeader: bounds("#orders-dialog .dialog-chrome"), invoiceTabs: bounds(".history-sections"), invoiceTitle: bounds("#orders-title") };
      });
      assert.ok(invoiceHeader.y >= 0 && invoiceTitle.y >= invoiceHeader.y && invoiceTitle.y + invoiceTitle.height <= invoiceHeader.y + invoiceHeader.height + 1, "invoice title stays in the pinned close toolbar");
      assert.ok(invoiceTabs.y >= invoiceHeader.y + invoiceHeader.height - 1 && invoiceTabs.y + invoiceTabs.height <= viewport.height, "invoice navigation remains visible below the toolbar after content scrolls");
      assert.match(await card.textContent(), new RegExp(issued.number));
      assert.equal((await card.locator(".invoice-state").textContent()).trim(), "Overdue");
      assert.match(await card.locator(".invoice-balance").textContent(), /£42\.00/);
      assert.deepEqual(await customer.locator("#customer-invoice-summary > div strong").allTextContents(), ["£42.00", "£42.00"]);
      await card.locator(".invoice-details summary").click();
      await card.locator("[data-payment-instructions]").first().waitFor();
      assert.equal(await card.locator("[data-invoice-receipt-pdf]").count(), 0);
      assert.match(await card.locator(".invoice-details").textContent(), /Use the invoice number|Bank transfer/);
      const customerPdfHref = await card.locator("[data-invoice-pdf]").getAttribute("href");
      assert.equal(customerPdfHref, `/api/wholesale/invoices/${issued.id}/pdf`);
      assert.equal(await card.locator("[data-invoice-pdf]").getAttribute("target"), "_blank", "the invoice opens in the browser's built-in PDF window");
      const customerPdf = await pdfFrom(customer, customerPdfHref); pdfCheck(customerPdf);
      assert.deepEqual(customerPdf.bytes, adminPdf.bytes, "customer and admin receive the same protected issued document");
      assert.equal(await noOverflow(customer), true);
      await screenshot(customer, `invoice-customer-overdue-${device}-${color}`);

      await other.goto(srv.base + "/wholesale/");
      await other.locator("#products article").first().waitFor();
      await openWholesaleOrders(other); await other.locator("#history-invoices").click();
      await other.locator("#customer-invoices-list", { hasText: "Your issued invoices will appear here" }).waitFor();
      assert.equal(await other.locator("[data-customer-invoice]").count(), 0);
      const privateReads = await other.evaluate(async (id) => {
        const invoice = await fetch(`/api/wholesale/invoices/${id}`), pdf = await fetch(`/api/wholesale/invoices/${id}/pdf`), list = await fetch("/api/wholesale/invoices").then((response) => response.json());
        return { invoice: invoice.status, pdf: pdf.status, invoices: list.invoices, outstanding: list.summary.outstandingPence };
      }, issued.id);
      assert.equal(privateReads.invoice, 404); assert.equal(privateReads.pdf, 404);
      assert.deepEqual(privateReads.invoices, []); assert.equal(privateReads.outstanding, 0);

      const changedSettings = { ...config.settings, seller: { ...config.settings.seller, legalName: "Changed supplier for future invoices", address: "20 New Office Road\nNorwich" }, priceBasis: "inclusive", vatRates: config.settings.vatRates.map((rate) => rate.id === config.settings.defaultCoffeeRateId ? { ...rate, basisPoints: 2000 } : rate), paymentInstructions: "Changed instructions for future invoices only." };
      await api("PUT", "/api/admin/wholesale/invoice-settings", { ...changedSettings, ifVersion: config.version });
      const unchanged = (await api("GET", `/api/admin/wholesale/invoices/${issued.id}`)).body.invoice;
      assert.deepEqual(unchanged, issuedDetail, "issued dates, VAT, supplier and agreed terms are immutable after settings edits");
      const afterSettingsPdf = await pdfFrom(customer, customerPdfHref); pdfCheck(afterSettingsPdf);
      assert.deepEqual(afterSettingsPdf.bytes, customerPdf.bytes, "changing invoice settings cannot rewrite an issued PDF");

      await admin.locator('[data-sheet="wi-payment"]').click();
      await admin.locator("#wiPaymentForm").waitFor();
      await admin.locator("#wiPaymentPaid").check(); await admin.locator("#wiPaymentDate").fill(day);
      await admin.locator("#wiPaymentReference").fill(`BANK-${label}`);
      const recorded = admin.waitForResponse((response) => response.request().method() === "PATCH" && new URL(response.url()).pathname === `/api/admin/wholesale/invoices/${issued.id}/payment`);
      await admin.locator('#wiPaymentForm button[type="submit"]').click();
      const paymentResponse = await recorded;
      assert.equal(paymentResponse.status(), 200);
      assert.equal(paymentResponse.request().postDataJSON().ifVersion, issued.payment.version, "manual payment recording uses the displayed version");
      await admin.locator("#wiIssuedInvoice .wi-issued-heading .pill", { hasText: "Paid" }).waitFor();
      const paid = (await api("GET", `/api/admin/wholesale/invoices/${issued.id}`)).body.invoice;
      assert.equal(paid.payment.paid, true); assert.equal(paid.payment.paidDate, day); assert.equal(paid.payment.reference, `BANK-${label}`);
      assert.equal(paid.payment.outstandingPence, 0);
      await customer.locator("#refresh-invoices").click();
      await card.locator(".invoice-state", { hasText: "Paid" }).waitFor();
      assert.deepEqual(await customer.locator("#customer-invoice-summary > div strong").allTextContents(), ["£0.00", "£0.00"]);
      assert.equal(await card.locator(".invoice-balance").count(), 0);
      const paidPdf = await pdfFrom(customer, customerPdfHref); pdfCheck(paidPdf);
      assert.deepEqual(paidPdf.bytes, customerPdf.bytes, "recording payment does not rewrite the issued financial document");
      assert.equal(await card.locator("[data-payment-instructions]").count(), 0);
      await card.locator(".invoice-paid-date").waitFor();
      for (const kind of ["status", "receipt"]) {
        const link = card.locator(`[data-invoice-${kind}-pdf]`);
        await link.waitFor();
        const path = await link.getAttribute("href");
        assert.equal(path, `/api/wholesale/invoices/${issued.id}/${kind}/pdf`);
        const pdf = await pdfFrom(customer, path);
        pdfCheck(pdf);
        assert.notDeepEqual(pdf.bytes, customerPdf.bytes);
        assert.equal((await pdfFrom(other, path)).status, 404);
      }
      assert.ok(await card.locator(".invoice-pdf").evaluateAll(links => links.every(link =>
        link.getBoundingClientRect().height >= 44 && link.scrollWidth <= link.clientWidth + 1)));
      await screenshot(customer, `invoice-customer-paid-${device}-${color}`);

      // Issued financial records remain available even when the source order is removed.
      await api("DELETE", `/api/admin/wholesale/orders/${order.id}`, { ifVersion: order.version });
      await customer.locator("#refresh-invoices").click(); await card.waitFor();
      assert.equal((await api("GET", "/api/wholesale/invoices", undefined, owner.cookie)).body.invoices.length, 1);
      await admin.locator('#wiIssuedInvoice .wi-foot [data-sheet="wi-back"]').click();
      // Return from the old order editor, then open the independent invoicing work queue.
      const closeOrder = admin.getByRole("button", { name: "Close order details", exact: true });
      if (await closeOrder.isVisible()) await closeOrder.click();
      await openPaymentHub(admin);
      await selectInvoiceView(admin, "invoices");
      await admin.locator(`[data-act="wh-invoice-open"][data-id="${issued.id}"]`).waitFor();
      assert.equal(await noOverflow(admin), true); assert.equal(await noOverflow(customer), true);
      assert.deepEqual(errors, []);
    } finally {
      releaseIssue();
      await adminContext.close(); await customerContext.close(); await strangerContext.close();
    }
  });
}
