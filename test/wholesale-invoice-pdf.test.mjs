// Invoice PDF fields, immutable output and real text geometry, without a browser or external PDF service.
import { test } from "node:test";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { pdf as financePdf, money } from "../src/financePdf.ts";
import { readFileSync } from "node:fs";
import { accountStatementPdf, renderWholesaleInvoicePdf, invoicePdf } from "../src/wholesaleInvoicePdf.ts";
import { wholesaleInvoiceLogo } from "../src/wholesaleInvoiceLogo.js";

test("zero-rated VAT on a credit never prints negative zero", () => {
  assert.equal(money(-0), "£0.00");
  assert.equal(money(-125), "-£1.25");
});

function fixture() {
  return {
    id: 42, number: "INV-2026-000042", orderId: "WS-11111111111111111111111111111111", customerId: "buyer-a",
    orderReference: "PO-COFFEE-42", invoiceDate: "2026-11-09", supplyDate: "2026-11-08", issuedAt: Date.UTC(2026, 10, 9, 14, 25, 17), issuedBy: "Internal Admin Name",
    seller: { legalName: "Strangers Example Coffee Limited", address: "10 Example Street\nNorwich\nNR1 1AA", vatNumber: "GB123456789", companyNumber: "01234567", email: "accounts@example.test", phone: "01603 000000" },
    billTo: { name: "Example Customer Limited", address: "20 Buyer Street\nNorwich", postcode: "NR2 2BB", vatNumber: "GB987654321" },
    deliveryLocation: { id: "primary", name: "Riverside café", address: "30 Riverside Road", postcode: "NR3 3CC" },
    priceBasis: "inclusive",
    lines: [
      { kind: "coffee", description: "Brazil Natural", quantity: 2, unitPricePence: 3700, rateId: "standard", rateLabel: "Standard rate", vatBasisPoints: 2000, netPence: 6167, vatPence: 1233, grossPence: 7400, packLabel: "1 kg bag", grindLabel: "Beans" },
      { kind: "delivery", description: "Delivery", quantity: 1, unitPricePence: 600, rateId: "zero", rateLabel: "Zero rate", vatBasisPoints: 0, netPence: 600, vatPence: 0, grossPence: 600 },
    ],
    totals: { netPence: 6767, vatPence: 1233, grossPence: 8000 },
    vatBreakdown: [
      { rateId: "standard", label: "Standard rate", basisPoints: 2000, netPence: 6167, vatPence: 1233, grossPence: 7400 },
      { rateId: "zero", label: "Zero rate", basisPoints: 0, netPence: 600, vatPence: 0, grossPence: 600 },
    ],
    paymentTerms: { id: "net-14", label: "14 days from invoice", note: "Use the invoice number as your payment reference." },
    paymentInstructions: "Example Bank\nAccount name: Strangers Example Coffee Limited\nSort code: 00-00-00\nAccount number: 00000000\nReference: invoice number",
    dueDate: "2026-11-23", orderVersion: 3, settingsVersion: 2,
    payment: { status: "unpaid", paid: false, paidDate: null, reference: "", version: 0, outstandingPence: 8000 },
  };
}

function pdfText(bytes) {
  const raw = Buffer.from(bytes).toString("latin1"), decoder = new TextDecoder("windows-1252");
  const strings = [...raw.matchAll(/<([0-9a-f]+)>\s*Tj/g)].map((match) => decoder.decode(Buffer.from(match[1], "hex")));
  return { raw, text: strings.join("\n"), strings };
}

function capture(invoice, options) {
  return capturePdf(() => renderWholesaleInvoicePdf(invoice, options));
}

function capturePdf(render) {
  const api = financePdf, original = api.Doc.prototype.text, originalSvg = api.Doc.prototype.svg, boxes = [], vectors = [];
  api.Doc.prototype.text = function (value, x, y, style = {}) {
    const size = style.size || 10, width = api.width(value, size, !!style.bold, !!style.headline);
    if (String(value).trim()) {
      const left = style.align === "right" ? x - width : style.align === "center" ? x - width / 2 : x;
      boxes.push({ page: this.pages.indexOf(this.ops), left, right: left + width, top: y - size * .75, bottom: y + size * .2, W: this.W, H: this.H, text: String(value) });
    }
    return original.call(this, value, x, y, style);
  };
  api.Doc.prototype.svg = function (path, x, y, scale, style) {
    vectors.push({ path, x, y, scale, page: this.pages.indexOf(this.ops), style });
    return originalSvg.call(this, path, x, y, scale, style);
  };
  try { return { bytes: render(), boxes, vectors }; }
  finally { api.Doc.prototype.text = original; api.Doc.prototype.svg = originalSvg; }
}

function geometryProblems(boxes) {
  const problems = [];
  for (const box of boxes) {
    if (box.left < 24 || box.right > box.W - 24 || box.top < 24 || box.bottom > box.H - 24) problems.push(`Off page ${box.page + 1}: ${box.text}`);
  }
  const pages = new Set(boxes.map((box) => box.page));
  for (const page of pages) {
    const row = boxes.filter((box) => box.page === page);
    for (let i = 0; i < row.length; i++) for (let j = i + 1; j < row.length; j++) {
      const a = row[i], b = row[j];
      if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) problems.push(`Overlap page ${page + 1}: ${a.text} / ${b.text}`);
    }
  }
  return problems;
}

test("invoice PDF: full supplier/buyer VAT fields, net unit prices, captured terms and integer totals are present", () => {
  const invoice = fixture(), original = structuredClone(invoice), { bytes, boxes, vectors } = capture(invoice);
  const { raw, text, strings } = pdfText(bytes);
  assert.match(raw, /^%PDF-1\.4/);
  assert.match(raw, /\/Type \/Pages \/Kids \[[^\]]+\] \/Count 1\b/, "an ordinary two-line/two-rate invoice with full payment details fits one A4 page");
  const sourceLogo = readFileSync(new URL("../public/mark.svg", import.meta.url), "utf8");
  assert.equal(wholesaleInvoiceLogo.path, sourceLogo.match(/\sd="([^"]+)"/)[1], "the generated vector is the actual website logo");
  const drawnLogo = vectors.find((vector) => vector.path === wholesaleInvoiceLogo.path);
  assert.ok(drawnLogo && drawnLogo.y === 36 && drawnLogo.scale * wholesaleInvoiceLogo.width === 46);
  assert.equal(drawnLogo.x + drawnLogo.scale * wholesaleInvoiceLogo.width / 2, boxes[0].W / 2);
  assert.equal((raw.match(/\/FontFile2 /g) || []).length, 3);
  const files = [...raw.matchAll(/\/Length1 (\d+) \/Filter \/FlateDecode \/Length (\d+) >>\nstream\n/g)];
  assert.equal(files.length, 3);
  for (const file of files) {
    const start = file.index + file[0].length;
    const font = inflateSync(bytes.subarray(start, start + Number(file[2])));
    assert.equal(font.length, Number(file[1]));
    assert.equal(font.readUInt32BE(0), 0x00010000, "valid TrueType header");
  }
  const xref = Number(raw.match(/startxref\n(\d+)\n%%EOF/)[1]);
  assert.equal(raw.slice(xref, xref + 4), "xref", "PDF offsets refer to a valid cross-reference table");
  for (const expected of ["VAT INVOICE", invoice.number, invoice.seller.legalName, invoice.seller.vatNumber, invoice.seller.companyNumber, invoice.billTo.name, invoice.billTo.vatNumber, invoice.orderReference, "9 Nov 2026", "8 Nov 2026", "23 Nov 2026", "Riverside café", "Brazil Natural", "1 kg bag", "Beans", "20%", "0%", "14 days from invoice", "Account number: 00000000"]) assert.ok(text.includes(expected), `PDF includes ${expected}`);
  assert.ok(strings.includes("£30.8333"), "VAT-inclusive £37 unit is displayed exclusive of20% VAT to four decimal places");
  for (const amount of ["£61.67", "£12.33", "£67.67", "£80.00"]) assert.ok(strings.includes(amount), `server-calculated amount ${amount} is retained`);
  assert.doesNotMatch(text, /Internal Admin Name|Outstanding|Payment received/);
  assert.deepEqual(geometryProblems(boxes), []);
  assert.deepEqual(invoice, original, "rendering cannot mutate the saved document");
  const longNumber = fixture();
  longNumber.number = "W".repeat(40) + "-000042";
  assert.ok(pdfText(renderWholesaleInvoicePdf(longNumber)).strings.includes(longNumber.number), "an unusually long invoice number is retained in full even when the running header shortens it");
});

test("invoice PDF: long addresses, 150 lines and long instructions paginate without overlap or loss", () => {
  const invoice = fixture();
  invoice.seller.legalName = "Strangers Example Coffee Company With A Very Long Registered Legal Trading Name Limited";
  invoice.seller.address = Array.from({ length: 14 }, (_, i) => `Supplier address line ${i + 1}, Norwich`).join("\n");
  invoice.billTo.name = "An exceptionally long customer company name serving multiple café delivery locations Limited";
  invoice.billTo.address = "BuyerAddressWithoutAnyWordBreaks".repeat(16) + "\n20 Buyer Street\nNorwich";
  invoice.paymentTerms.note = "Agreed payment details. ".repeat(22);
  invoice.paymentInstructions = Array.from({ length: 90 }, (_, i) => `Payment instruction ${i + 1}: use the saved invoice reference.`).join("\n") + "\nFINAL PAYMENT INSTRUCTION";
  invoice.lines = Array.from({ length: 150 }, (_, i) => ({ ...invoice.lines[0], description: i === 0 ? "ExceptionallyLongUnbrokenCoffeeName".repeat(160) : `Coffee ${i + 1}: ${"Long coffee description ".repeat(9)}`, quantity: 99 }));
  const { bytes, boxes, vectors } = capture(invoice), { text, raw } = pdfText(bytes);
  const pages = Number(raw.match(/\/Type \/Pages \/Kids \[[\s\S]*?\] \/Count (\d+)/)[1]);
  assert.ok(pages > 8, `long document paginated across ${pages} pages`);
  const marks = vectors.filter(v => v.path === wholesaleInvoiceLogo.path);
  assert.deepEqual(marks.map(v => v.page), Array.from({ length: pages }, (_, i) => i));
  assert.ok(marks.every(mark => mark.x + mark.scale * wholesaleInvoiceLogo.width / 2 === boxes[0].W / 2));
  assert.equal((raw.match(/\/FontFile2 /g) || []).length, 3, "all pages share one copy of the fonts");
  assert.ok(text.includes("Coffee 150:"), "the final coffee line is retained");
  assert.ok(text.includes("FINAL PAYMENT INSTRUCTION"), "payment instructions finish after page breaks");
  assert.equal((text.match(/Page \d+ of \d+/g) || []).length, pages, "every page has a footer");
  assert.ok((text.match(/Description/g) || []).length > 1, "item column labels repeat on continuation pages");
  assert.deepEqual(geometryProblems(boxes).slice(0, 12), []);
});

test("invoice PDF: draft has no allocated number, and issued bytes ignore later payment metadata", () => {
  const invoice = fixture();
  const { text: draft } = pdfText(renderWholesaleInvoicePdf(invoice, { draft: true }));
  assert.match(draft, /DRAFT - VAT INVOICE/);
  assert.match(draft, /not been issued/);
  assert.match(draft, /Not allocated - draft/);
  assert.doesNotMatch(draft, new RegExp(invoice.number));
  const original = renderWholesaleInvoicePdf(invoice);
  invoice.payment = { status: "paid", paid: true, paidDate: "2026-11-20", reference: "PRIVATE BANK RECORD", version: 1, outstandingPence: 0 };
  const paid = renderWholesaleInvoicePdf(invoice);
  assert.deepEqual(paid, original, "stored issue timestamp and financial fields make the PDF immutable after payment recording");
  assert.match(Buffer.from(paid).toString("latin1"), /CreationDate \(D:20261109142517Z\)/);
  assert.doesNotMatch(pdfText(paid).text, /PRIVATE BANK RECORD/);
  invoice.id = null; invoice.number = null; invoice.issuedAt = null;
  assert.match(pdfText(renderWholesaleInvoicePdf(invoice)).text, /DRAFT - VAT INVOICE/);
});

test("invoice PDF: part payment, review and reversing a payment never void the invoice", () => {
  const invoice = fixture();
  const issued = renderWholesaleInvoicePdf(invoice);
  for (const changes of [
    { status: "part-paid", outstandingPence: 5000, paidPence: 3000 },
    { status: "review", outstandingPence: null },
    { status: "unpaid", outstandingPence: 8000, hasVoidedPayment: true },
  ]) {
    const payment = { ...invoice.payment, source: "quickbooks", ...changes };
    assert.deepEqual(renderWholesaleInvoicePdf({ ...invoice, payment }), issued, changes.status);
  }
});

test("invoice PDF: safe private response and exclusive-price unit display", async () => {
  const invoice = fixture();
  invoice.priceBasis = "exclusive";
  const response = invoicePdf(invoice);
  assert.equal(response.headers.get("content-type"), "application/pdf");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("content-disposition"), 'inline; filename="invoice-INV-2026-000042.pdf"');
  const { text } = pdfText(new Uint8Array(await response.arrayBuffer()));
  assert.ok(text.includes("£37.00"));
  assert.doesNotMatch(text, /converted from the saved VAT-inclusive/);
  invoice.number = 'unsafe/number"\r\n';
  assert.match(invoicePdf(invoice).headers.get("content-disposition"), /^inline; filename="invoice-[a-zA-Z0-9_-]+\.pdf"$/);
});

test("invoice PDF: a corrected invoice displays the current and original invoice numbers", async () => {
  const invoice = fixture();
  const corrected = {...invoice, number: "10483", originalInvoiceNumber: invoice.number};
  const {bytes, boxes} = capture(corrected);
  const {strings} = pdfText(bytes);
  assert.ok(strings.includes(corrected.number));
  assert.ok(strings.includes("Replaces invoice"));
  assert.ok(strings.includes(invoice.number));
  assert.ok(!pdfText(renderWholesaleInvoicePdf(invoice)).strings.includes("Replaces invoice"));
  assert.ok(!pdfText(renderWholesaleInvoicePdf(corrected, {draft: true})).strings.includes(invoice.number));
  assert.equal(invoicePdf(corrected).headers.get("content-disposition"), 'inline; filename="invoice-10483.pdf"');
  assert.deepEqual(geometryProblems(boxes), []);
});

test("invoice PDF: grouped and voided invoices keep the source and remove payment instructions when voided", () => {
  const invoice = { ...fixture(), orderIds: ["WS-1", "WS-2"], orderReference: "Tab: 2 orders" };
  const { text: grouped } = pdfText(renderWholesaleInvoicePdf(invoice));
  assert.match(grouped, /Order coverage\nTab: 2 orders/);
  assert.doesNotMatch(grouped, /Purchase reference/);
  invoice.payment.status = "voided";
  const { bytes, boxes } = capture(invoice);
  const { text } = pdfText(bytes);
  assert.match(text, /VOIDED - VAT INVOICE/);
  assert.match(text, /Original total\n£80\.00\nAmount due\n£0\.00/);
  assert.match(text, /Amount due £0\.00/);
  assert.match(text, /ORIGINAL INVOICE TOTAL\n£80\.00/);
  assert.doesNotMatch(text, /Account number|Example Bank|Payment details/);
  assert.deepEqual(geometryProblems(boxes), []);
});

const statementLine = (number, dueDate, balancePence, extra = {}) => ({
  number, dueDate, balancePence, invoiceDate: "2026-06-12", totalPence: 25000,
  appliedPence: balancePence === null ? null : 25000 - balancePence,
  source: "QuickBooks", checkedAt: Date.UTC(2026, 5, 30, 23), orderId: "PRIVATE-ORDER-ID", voided: 0, ...extra,
});
function statementFixture(lines) {
  return {
    asAt: Date.UTC(2026, 5, 30, 23, 15), periodStart: "2026-07-01", business: "Juniper Coffee · Market",
    address: "11 Example Lane", postcode: "NR1 0XX", seller: "Example Coffee Ltd", recipient: "PRIVATE-RECIPIENT",
    lines, unconfirmed: lines.filter(row => row.balancePence === null).length,
    balancePence: lines.reduce((sum, row) => sum + (row.balancePence ?? 0), 0),
  };
}

test("statement PDF: UK day boundaries, partial payments, no due date, excluded balances and branch scope", async () => {
  const source = statementFixture([
    statementLine("LATER", "2026-07-06", 5000),
    statementLine("TODAY", "2026-07-01", 12000),
    statementLine("EARLIER", "2026-06-30", 21000),
    statementLine("UNKNOWN", "2026-06-28", null),
    statementLine("UNDATED", null, 1300),
    statementLine("CLOSED", "2026-06-12", 0),
    statementLine("VOID", null, 0, { voided: 1, totalPence: 0, appliedPence: 0 }),
  ]);
  const original = structuredClone(source);
  const options = { branch: true, incomingPayment: true };
  const { bytes: response, boxes } = capturePdf(() => accountStatementPdf(source, options));
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("content-disposition"), 'attachment; filename="account-statement.pdf"');
  const bytes = await response.arrayBuffer(), { text } = pdfText(bytes);
  assert.match(text, /As at 1 Jul 2026/);
  assert.match(text, /Confirmed outstanding\n£393\.00\nDue by today\n£330\.00\nOf which overdue\n£210\.00\nNext due date\n6 Jul 2026/);
  assert.match(text, /£13\.00 of the outstanding balance has no due date/);
  assert.match(text, /1 invoice is under review and excluded/);
  assert.match(text, /checking a recent payment/);
  assert.match(text, /Shared invoices excluded/);
  assert.match(text, /EARLIER[\s\S]+Overdue[\s\S]+TODAY[\s\S]+Due today[\s\S]+LATER[\s\S]+Upcoming/);
  assert.match(text, /Unconfirmed[\s\S]+Settled[\s\S]+Voided/);
  assert.doesNotMatch(text, /PRIVATE-|28 Jun 2026/);
  assert.deepEqual(geometryProblems(boxes), []);
  assert.deepEqual(source, original);
  assert.deepEqual(await accountStatementPdf(source, options).arrayBuffer(), bytes);
});

test("statement PDF: review-only balances never appear as a confirmed nil balance, empty statements are explicit", async () => {
  const review = statementFixture([statementLine("PENDING", null, null)]);
  const { text } = pdfText(await accountStatementPdf(review).arrayBuffer());
  assert.match(text, /Confirmed outstanding\nUnder review/);
  assert.doesNotMatch(text, /£0\.00|Shared invoices excluded|checking a recent payment/);
  const { text: empty } = pdfText(await accountStatementPdf(statementFixture([])).arrayBuffer());
  assert.match(empty, /Confirmed outstanding\n£0\.00/);
  assert.match(empty, /no open or recent invoices/);
});

test("statement PDF: long statements repeat scope and headers with no missing rows or clipped amounts", async () => {
  const lines = Array.from({ length: 102 }, (_, i) =>
    statementLine("INV-" + (1000 + i), "2026-07-01", 234567890, { totalPence: 234567890, appliedPence: 0 }));
  const source = statementFixture(lines);
  source.business = "Juniper Coffee and Bakery ".repeat(5);
  const { bytes: response, boxes } = capturePdf(() => accountStatementPdf(source, { branch: true }));
  const { text } = pdfText(await response.arrayBuffer());
  const pages = text.match(/Page \d+ of \d+/g).length;
  assert.ok(pages >= 5);
  assert.equal(text.match(/Shared invoices excluded/g).length, pages);
  assert.ok(text.match(/Invoice \/ issued/g).length >= 5);
  assert.deepEqual(text.match(/INV-\d+/g), lines.map(row => row.number));
  assert.equal(text.match(/£2,345,678\.90/g).length, 2 * lines.length);
  assert.deepEqual(geometryProblems(boxes).slice(0, 8), []);
});

test("the standalone browser writer retains its built-in fonts after a finance export", () => {
  renderWholesaleInvoicePdf(fixture());
  const doc = globalThis.DiaryPDF.create({ title: "Diary report" });
  doc.text("Kitchen record", 30, 40);
  const raw = Buffer.from(doc.output()).toString("latin1");
  assert.match(raw, /\/BaseFont \/Helvetica /);
  assert.match(raw, /\/BaseFont \/Helvetica-Bold /);
  assert.doesNotMatch(raw, /FontFile2|StrangersSans|StrangersSerif/);
});

test("native PDF wrapping: binary prefix search preserves old wrapping with bounded long-token work", () => {
  const pdf = globalThis.DiaryPDF;
  // The previous backwards scan is a compatibility oracle for the shared browser reports.
  function previousWrap(value, available, size, bold) {
    const lines = [];
    for (const para of String(value == null ? "" : value).split(/\r?\n/)) {
      let line = "";
      for (let word of para.split(/ +/)) {
        const candidate = line ? line + " " + word : word;
        if (pdf.width(candidate, size, bold) <= available) { line = candidate; continue; }
        if (line) lines.push(line);
        while (pdf.width(word, size, bold) > available && word.length > 1) {
          let end = word.length - 1;
          while (end > 1 && pdf.width(word.slice(0, end), size, bold) > available) end--;
          lines.push(word.slice(0, end)); word = word.slice(end);
        }
        line = word;
      }
      lines.push(line);
    }
    return lines;
  }
  const examples = ["", "one  two   three", "Line one\n\nLine two\r\nLast line", "Café £37.00 × 99 – paid", "Žluťoučký kůň", "Unicode😀😀 ending", "W".repeat(180), "prefix " + "é£😀".repeat(30) + " suffix", "a\tlong\tvalue", "zero\u200bwidth\u00a0space"];
  for (const value of examples) for (const width of [1, 16, 48, 120, 300]) for (const size of [7, 12]) for (const bold of [false, true]) {
    assert.deepEqual(pdf.wrap(value, width, size, bold), previousWrap(value, width, size, bold), `${JSON.stringify(value.slice(0, 30))}, ${width}/${size}/${bold}`);
  }
  const nativeIterator = String.prototype[Symbol.iterator];
  let visits = 0;
  String.prototype[Symbol.iterator] = function* () {
    for (const value of nativeIterator.call(this)) { visits++; yield value; }
  };
  let lines;
  try { lines = pdf.wrap("W".repeat(1200), 210, 8, false); }
  finally { String.prototype[Symbol.iterator] = nativeIterator; }
  assert.equal(lines.join(""), "W".repeat(1200));
  assert.ok(lines.every((line) => pdf.width(line, 8, false) <= 210));
  assert.ok(visits < 500000, `long-token prefix measuring used ${visits} character visits, without the backwards scan's cubic work`);
});

const position = (changes = {}) => ({
  id: 42, number: "INV-2026-000042", invoiceDate: "2026-11-09", totalPence: 8000,
  balancePence: 0, appliedPence: 8000, checkedAt: Date.UTC(2026, 10, 23, 15),
  source: "QuickBooks", status: "paid", adjustments: [],
  payments: [{ date: "2026-11-12", amountPence: 3000 }, { date: "2026-11-20", amountPence: 5000 }],
  ...changes,
});

test("invoice status copies distinguish a dated cash payment, a credit and an amount under review", () => {
  const invoice = fixture();
  const original = renderWholesaleInvoicePdf(invoice);
  const paid = capture(invoice, { current: position() });
  assert.match(pdfText(paid.bytes).text, /PAID  ·  20 Nov 2026[\s\S]*Amount due\n£0.00/);
  assert.match(pdfText(paid.bytes).raw, /0\.09 0\.42 0\.21 rg/); // the shared "ok" green
  assert.deepEqual(geometryProblems(paid.boxes), []);
  const partial = capture(invoice, { current: position({
    status: "part-paid", appliedPence: 3000, balancePence: 5000, payments: position().payments.slice(0, 1),
  }) });
  assert.match(pdfText(partial.bytes).text, /PART-PAID[\s\S]*Original total\n£80\.00\nRemaining balance\n£50\.00/);
  assert.match(pdfText(partial.bytes).text, /£30\.00 applied/);
  assert.deepEqual(geometryProblems(partial.boxes), []);
  const review = position({ status: "review", balancePence: null, appliedPence: null, payments: [] });
  const credit = position({ status: "settled", payments: [], adjustments: [{date:"2026-11-13",amountPence:8000}] });
  const partialCredit = capture(invoice, { current: position({
    status: "part-paid", appliedPence: 3000, balancePence: 5000, payments: [], adjustments: [{date:"2026-11-12",amountPence:3000}],
  }) });
  assert.match(pdfText(partialCredit.bytes).text, /CREDIT APPLIED[\s\S]*Remaining balance\n£50\.00/);
  assert.doesNotMatch(pdfText(partialCredit.bytes).text, /PART-PAID/);
  const copies = [
    [{ ...invoice, payment: { status: "voided" } }, { current: review }, /UNDER REVIEW/],
    [invoice, { current: credit }, /SETTLED/],
    [invoice, { current: review }, /UNDER REVIEW/],
    [invoice, { current: position({balancePence:8000, appliedPence:0, payments:[], status:"unpaid"}), incoming: true }, /PAYMENT BEING CHECKED/],
    [{ ...invoice, cancellationReview: { reason: "Private detail" } }, { current: position() }, /ORDER CANCELLED/],
  ];
  for (const [source, options, expected] of copies) {
    const {bytes, boxes} = capture(source, options);
    const {text} = pdfText(bytes);
    assert.match(text, expected);
    assert.doesNotMatch(text, /PAID|Payment instructions|Account number|Example Bank|Private detail/);
    assert.deepEqual(geometryProblems(boxes), []);
  }
  assert.doesNotMatch(pdfText(paid.bytes).text, /Account number|Example Bank/);
  assert.deepEqual(renderWholesaleInvoicePdf(invoice), original);
});

test("customer receipt sums only cash, and credit notes and refund confirmations keep signs and dates distinct", async () => {
  const { adjustmentPdf, paymentReceiptPdf } = await import("../src/invoicing/documentPdfs.ts");
  const entries = [{date:"2026-11-13", amountPence:5000}];
  const receipt = capturePdf(() => paymentReceiptPdf(fixture(), position({
    status:"settled", payments:position().payments.slice(0,1), adjustments:entries,
  })));
  const {text} = pdfText(await receipt.bytes.arrayBuffer());
  assert.match(text, /Payment receipt[\s\S]*Received\n£30.00/);
  assert.match(text, /Credits applied separately.*£50.00/);
  assert.doesNotMatch(text, /Account number|Example Bank|Internal Admin/);
  assert.deepEqual(geometryProblems(receipt.boxes), []);
  for (const kind of ["credit", "refund"]) {
    const entry = {
      kind, number:"CN-102", day:"2026-11-13", netPence:-5000, grossPence:-6000, capturedAt:Date.UTC(2026,10,14),
      id:"INTERNAL", details:{lines:[{description:"Bag of coffee", quantity:2, netPence:-5000}],
        vat:[{basisPoints:2000,netPence:-5000,vatPence:-1000}], invoices:[{number:"102",day:"2026-11-09"}]},
    };
    const {bytes, boxes} = capturePdf(() => adjustmentPdf(entry,"Sample account","Example Coffee Ltd"));
    const {text} = pdfText(await bytes.arrayBuffer());
    assert.match(text, kind === "credit" ? /Credit note[\s\S]*does not confirm a cash refund/ : /Refund confirmation[\s\S]*REFUND RECORDED/);
    assert.match(text, /13 Nov 2026\nNet\n£50.00\nVAT\n£10.00[\s\S]*£60.00/);
    assert.match(text, /102\n9 Nov 2026[\s\S]*Bag of coffee[\s\S]*20%/);
    assert.doesNotMatch(text, /INTERNAL|Amount due|Payment details/);
    assert.deepEqual(geometryProblems(boxes), []);
  }
});
