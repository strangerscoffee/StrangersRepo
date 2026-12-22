import type { InvoiceDocument, InvoiceLine } from "./wholesaleInvoices";
import type { AccountStatement, StatementLine } from "./invoicing/accounts";
import { ukDay } from "./insightsMath.ts";
import type { InvoicePayments } from "./invoicing/paymentDocuments";
import { calendarDate, privatePdf, colours, financeFlow, money, pdf, roundedPanel, summaryStrip, tableStyle, type PdfFlow } from "./financePdf.ts";

const percent = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 });
const rate = (basisPoints: number) => `${percent.format(basisPoints / 100)}%`;
// Unit net is a display value to four decimal places. The server's integer line totals remain authoritative.
function unitNet(line: InvoiceLine, priceBasis: InvoiceDocument["priceBasis"]): string {
  const numerator = BigInt(line.unitPricePence) * 100n * (priceBasis === "inclusive" ? 10000n : 1n);
  const denominator = priceBasis === "inclusive" ? BigInt(10000 + line.vatBasisPoints) : 1n;
  const tenThousandths = (numerator + denominator / 2n) / denominator;
  const whole = (tenThousandths / 10000n).toLocaleString("en-GB");
  const fraction = String(tenThousandths % 10000n).padStart(4, "0").replace(/0{1,2}$/, "");
  return `£${whole}.${fraction}`;
}

// Both addresses start at the same baseline and may continue on another page.
function addressColumns(flow: PdfFlow, invoice: InvoiceDocument) {
  const { seller, billTo, deliveryLocation: location } = invoice;
  const width = (flow.width - 24) / 2;
  const column = (title: string, name: string, details: (string | undefined)[]) => {
    const text = details.filter(Boolean).join("\n");
    return [
      { text: title, size: 8, color: colours.accentText, bold: true },
      ...pdf.wrap(name, width, 10, true).map(text => ({ text, size: 10, color: colours.text, bold: true })),
      ...pdf.wrap(text, width, 9).map(text => ({ text, size: 9, color: colours.quiet, bold: false })),
    ];
  };
  const supplier = column("FROM", seller.legalName, [
    seller.address, "VAT registration " + seller.vatNumber, seller.companyNumber && "Company number " + seller.companyNumber,
    seller.email, seller.phone,
  ]);
  const buyer = column("BILL TO", billTo.name, [
    billTo.address, billTo.postcode, billTo.vatNumber && "VAT registration " + billTo.vatNumber,
    location?.name && (invoice.orderIds?.length ? "Last delivery location · " : "Delivery location · ") + location.name,
    location?.address, location?.postcode,
  ]);
  flow.need(40);
  for (let i = 0; i < Math.max(supplier.length, buyer.length); i++) {
    flow.need(12.5);
    if (supplier[i]) flow.doc.text(supplier[i].text, flow.m, flow.y + 9.5, supplier[i]);
    if (buyer[i]) flow.doc.text(buyer[i].text, flow.m + width + 24, flow.y + 9.5, buyer[i]);
    flow.gap(12.5);
  }
}

interface PrintOptions {
  draft?: boolean;
  current?: InvoicePayments;
  incoming?: boolean;
}

// A status copy has the original invoice lines and a separate, checked payment position.
// Neither the original invoice nor the saved terms are rewritten when money is applied.
function statusCopy(invoice: InvoiceDocument, current: InvoicePayments, incoming?: boolean) {
  const { balancePence, payments, status, appliedPence, totalPence } = current;
  const cancelled = !!invoice.cancellationReview;
  const review = cancelled || status === "review" || balancePence === null || !!incoming || invoice.accounting?.invoiceChanged ||
    totalPence !== invoice.totals.grossPence || (balancePence !== null && balancePence + (appliedPence ?? 0) !== totalPence);
  if (review) return {
    notice: cancelled ? "ORDER CANCELLED  ·  Financial review in progress" :
      incoming ? "PAYMENT BEING CHECKED  ·  Please wait before paying again" : "UNDER REVIEW  ·  Balance unconfirmed",
    label: "Balance", value: "Under review", color: colours.warn, allowPayment: false,
    text: cancelled ? "A covered order was cancelled. Please wait for us to confirm any remaining balance before paying." :
      "Please wait for us to confirm the balance before making a payment.",
  };
  if (balancePence === 0) {
    const paid = status === "paid" && payments.length > 0;
    return {
      notice: paid ? "PAID  ·  " + calendarDate(payments[payments.length - 1].date) : "SETTLED  ·  Nothing left to pay",
      label: "Amount due", value: money(0), color: colours.ok, allowPayment: false,
      text: paid ? "Payment received in full. Thank you." : "This invoice has been settled. No payment is required.",
    };
  }
  const partial = (appliedPence ?? 0) > 0;
  const appliedLabel = payments.length ? "PART-PAID" : current.adjustments.length ? "CREDIT APPLIED" : "BALANCE REMAINING";
  const dueDate = invoice.payment.dueDate ?? invoice.dueDate;
  const due = dueDate ? "  ·  Due " + calendarDate(dueDate) : "";
  return {
    notice: (partial ? appliedLabel : invoice.payment.hasVoidedPayment ? "PAYMENT REVERSED" : "OUTSTANDING") + due,
    label: partial ? "Remaining balance" : "Amount due", value: money(balancePence),
    color: colours.accentText, allowPayment: true,
    text: partial ? `${money(appliedPence!)} applied, including any credits. Only the remaining balance is due.` : "",
  };
}

function paymentAndTotals(flow: PdfFlow, invoice: InvoiceDocument, voided: boolean, position?: ReturnType<typeof statusCopy>) {
  // Current payments, credits and bank metadata must never alter the original issued amounts.
  flow.need(110);
  const { doc, m, width } = flow;
  const boxWidth = 207, x = m + width - boxWidth, top = flow.y, right = m + width - 14;
  const page = doc.pageCount, bottom = top + 104;
  roundedPanel(doc, x, top, boxWidth, 104, colours.sunk);
  for (const [i, [label, value]] of [
    ["Net total", money(invoice.totals.netPence)], ["VAT", money(invoice.totals.vatPence)],
  ].entries()) {
    doc.text(label, x + 14, top + 19 + i * 17, { size: 9, color: colours.quiet });
    doc.text(value, right, top + 19 + i * 17, { size: 10, align: "right", color: colours.text });
  }
  doc.line(x + 14, top + 47, right, top + 47, { color: colours.line, lw: .8 });
  doc.text(voided ? "ORIGINAL INVOICE TOTAL" : "INVOICE TOTAL", x + 14, top + 63, { size: 8, color: colours.quiet, bold: true });
  const total = money(invoice.totals.grossPence);
  doc.text(total, right, top + 89, {
    size: Math.min(21, (boxWidth - 28) / pdf.width(total, 1, true)), bold: true, color: colours.accentText, align: "right",
  });

  // Keep the full captured text, including long unbroken bank references, on continuation pages.
  function paragraph(value: string, bold = false) {
    const size = bold ? 10 : 9;
    for (const line of pdf.wrap(value, width - boxWidth - 22, size, bold)) {
      flow.need(13);
      doc.text(line, m, flow.y + 10, { size, bold, color: bold ? colours.text : colours.quiet });
      flow.gap(13);
    }
  }
  if (voided) {
    paragraph("Voided in QuickBooks", true);
    paragraph("Amount due " + money(0));
    paragraph("No payment is required for this invoice.");
  } else if (position && !position.allowPayment) {
    paragraph("Payment status", true);
    paragraph(position.text);
  } else {
    if (position?.text) paragraph(position.text);
    paragraph("Payment terms", true);
    paragraph(invoice.paymentTerms.label);
    if (invoice.paymentTerms.note) paragraph(invoice.paymentTerms.note);
    if (invoice.paymentInstructions) {
      flow.gap(8).need(27);
      paragraph("Payment details", true);
      paragraph(invoice.paymentInstructions);
    }
  }
  if (doc.pageCount === page) flow.y = Math.max(flow.y, bottom);
}

export function renderWholesaleInvoicePdf(invoice: InvoiceDocument, options: PrintOptions = {}): Uint8Array {
  const draft = options.draft ?? (invoice.id === null || invoice.number === null);
  if (!draft && (!invoice.number || invoice.issuedAt === null)) throw new Error("An issued invoice needs its saved number and issue timestamp.");
  const number = draft ? "Not allocated - draft" : invoice.number!;
  const voided = !draft && (options.current?.status ?? invoice.payment.status) === "voided";
  const current = !draft && !voided ? options.current : undefined;
  const position = current ? statusCopy(invoice, current, options.incoming) : undefined;
  const flow = financeFlow({
    title: draft ? "DRAFT - VAT INVOICE" : voided ? "VOIDED - VAT INVOICE" : "VAT INVOICE",
    reference: number, referenceLabel: draft ? undefined : "Invoice number", author: invoice.seller.legalName,
    createdAt: invoice.issuedAt ?? Date.parse(invoice.invoiceDate + "T00:00:00Z"),
    footer: draft ? "DRAFT · For review only" : number + " · " + (current ? "Status copy · " + current.source +
      (current.checkedAt ? " checked " + statementDate.format(current.checkedAt) + " UK time" : "") : invoice.seller.legalName),
    notice: draft ? "Preview only. This document has not been issued." : voided ? "Voided in QuickBooks. No payment required." : position?.notice,
    noticeColor: position?.color,
  });
  summaryStrip(flow, [
    { label: "Invoice date", value: calendarDate(invoice.invoiceDate) },
    { label: "Supply / tax point", value: calendarDate(invoice.supplyDate) },
    voided || position ? { label: "Original total", value: money(invoice.totals.grossPence) }
      : { label: "Payment due", value: invoice.dueDate ? calendarDate(invoice.dueDate) : "See terms" },
    position || { label: voided ? "Amount due" : "Invoice total", value: money(voided ? 0 : invoice.totals.grossPence) },
  ], "last");
  flow.gap(15);
  addressColumns(flow, invoice);
  flow.gap(10).facts([
    ["Replaces invoice", draft ? null : invoice.originalInvoiceNumber],
    [invoice.orderIds?.length ? "Order coverage" : "Purchase reference", invoice.orderReference],
    [invoice.orderIds?.length ? "Billing reference" : "Order", invoice.orderId],
  ], { size: 8.5, labelW: 100 });
  flow.gap(11).need(74);
  flow.table([
    { label: "Description", w: "flex" }, { label: "Qty", w: 34, align: "right" },
    { label: "Unit net", w: 66, align: "right" }, { label: "VAT rate", w: 49, align: "right" },
    { label: "Net", w: 62, align: "right" }, { label: "VAT", w: 56, align: "right" },
    { label: "Total", w: 70, align: "right", bold: true },
  ], invoice.lines.map(line => [
    { t: line.description, bold: true, color: colours.text, detail: [line.packLabel, line.grindLabel].filter(Boolean).join(" · "), detailColor: colours.quiet },
    String(line.quantity), unitNet(line, invoice.priceBasis), rate(line.vatBasisPoints),
    money(line.netPence), money(line.vatPence), money(line.grossPence),
  ]), tableStyle);
  flow.gap(6).para(invoice.priceBasis === "inclusive"
    ? "Unit prices exclude VAT and are converted from the saved VAT-inclusive prices. All amounts in GBP."
    : "Unit prices exclude VAT. All amounts in GBP.", { size: 8, color: colours.quiet });
  flow.gap(13).need(49);
  flow.table([
    { label: "VAT breakdown", w: "flex" }, { label: "Rate", w: 49, align: "right" },
    { label: "Net", w: 62, align: "right" }, { label: "VAT", w: 56, align: "right" }, { label: "Total", w: 70, align: "right" },
  ], invoice.vatBreakdown.map(item => [
    item.label, rate(item.basisPoints), money(item.netPence), money(item.vatPence), money(item.grossPence),
  ]), { ...tableStyle, size: 8.5, pad: 5, headFill: colours.sunk, headColor: colours.text });
  flow.gap(16);
  paymentAndTotals(flow, invoice, voided, position);
  return flow.finish();
}

/** The caller must enforce admin/customer ownership before returning an invoice PDF. */
export function invoicePdf(invoice: InvoiceDocument, options: PrintOptions = {}): Response {
  const bytes = renderWholesaleInvoicePdf(invoice, options);
  const draft = options.draft ?? (invoice.id === null || invoice.number === null);
  return privatePdf(bytes, draft ? "invoice-preview" : `invoice-${invoice.number}${options.current ? "-status" : ""}`);
}

const statementDate = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" });

function statementRow(line: StatementLine, today: string) {
  const unknown = line.balancePence === null || !!line.cancellationReview, closed = line.balancePence === 0;
  const status = line.voided ? "Voided" : line.cancellationReview ? "Cancellation review" : unknown ? "Under review" : closed ? "Settled"
    : !line.dueDate ? "See terms" : line.dueDate < today ? "Overdue" : line.dueDate === today ? "Due today" : "Upcoming";
  const due = line.dueDate && !unknown && !line.voided ? calendarDate(line.dueDate) + "\n" : "";
  return [
    { t: line.number, bold: true, color: colours.text, detail: calendarDate(line.invoiceDate), detailColor: colours.quiet },
    { t: due + status, color: unknown || status === "Overdue" ? colours.warn : closed ? colours.ok : colours.text },
    money(line.totalPence),
    unknown || line.appliedPence === null ? "—" : money(line.appliedPence),
    { t: unknown ? "Unconfirmed" : money(line.balancePence!), color: unknown ? colours.warn : colours.text },
    { t: line.source, detail: line.checkedAt ? calendarDate(ukDay(line.checkedAt)) : "", color: colours.quiet },
  ];
}

export function accountStatementPdf(statement: AccountStatement, options: { branch?: boolean; incomingPayment?: boolean } = {}): Response {
  const today = ukDay(statement.asAt), asAt = statementDate.format(statement.asAt);
  const flow = financeFlow({
    title: "ACCOUNT STATEMENT", reference: "As at " + asAt + " UK time",
    author: statement.seller, createdAt: statement.asAt, footer: statement.business + " · " + asAt,
    notice: options.branch ? "Location only · Shared invoices excluded" : undefined,
  });
  // Work only from the supplied account or branch snapshot. A missing balance is never zero.
  const cancelled = statement.lines.filter(line => line.cancellationReview && !line.voided);
  const confirmed = statement.lines.filter(line => !line.cancellationReview || line.voided);
  const confirmedBalance = cancelled.length ? confirmed.reduce((sum, line) => sum + (line.balancePence ?? 0), 0) : statement.balancePence;
  const outstanding = confirmed.filter(line => !line.voided && (line.balancePence ?? 0) > 0)
    .sort((a, b) => (a.dueDate || "9999-12-31").localeCompare(b.dueDate || "9999-12-31"));
  let overdue = 0, dueToday = 0, undated = 0;
  for (const line of outstanding) {
    const balance = line.balancePence ?? 0;
    if (!line.dueDate) undated += balance;
    else if (line.dueDate < today) overdue += balance;
    else if (line.dueDate === today) dueToday += balance;
  }
  const next = outstanding.find(line => line.dueDate && line.dueDate > today)?.dueDate;
  const pending = [...cancelled, ...confirmed.filter(line => line.balancePence === null)];
  const closed = confirmed.filter(line => line.balancePence !== null && (line.voided || line.balancePence <= 0));
  const unknownOnly = pending.length > 0 && outstanding.length === 0;

  flow.heading(statement.business, { rule: false, color: colours.text, size: 14 });
  const billingAddress = [statement.address, statement.postcode].filter(Boolean).join("\n");
  if (billingAddress) flow.para(billingAddress, { color: colours.quiet, size: 9 });
  flow.gap(12);
  summaryStrip(flow, [
    { label: "Confirmed outstanding", value: unknownOnly ? "Under review" : money(confirmedBalance) },
    { label: "Due by today", value: unknownOnly ? "—" : money(overdue + dueToday), size: 15 },
    { label: "Of which overdue", value: unknownOnly ? "—" : money(overdue), size: 15, color: overdue ? colours.warn : colours.text },
    { label: "Next due date", value: next ? calendarDate(next) : "—" },
  ], "first");
  if (undated) {
    flow.gap(9).para(money(undated) + " of the outstanding balance has no due date. Check the agreed payment terms.",
      { size: 9, color: colours.quiet });
  }
  if (pending.length) {
    const count = pending.length === 1 ? "1 invoice is" : pending.length + " invoices are";
    flow.gap(10).para(count + " under review and excluded from the figures above.", { size: 9, color: colours.warn, bold: true });
  }
  if (cancelled.length) {
    flow.gap(8).para("A cancelled order is under review. Please wait for confirmation before paying the affected invoice.",
      { size: 9, color: colours.warn, bold: true });
  }
  if (options.incomingPayment) {
    flow.gap(8).para("We’re checking a recent payment. Please confirm the remaining balance with us before paying again.",
      { size: 9, color: colours.warn, bold: true });
  }
  flow.gap(15).need(105);
  flow.heading("Invoice activity", { size: 12, color: colours.text, rule: false });
  flow.para("Open invoices, balances under review and invoices issued since " + calendarDate(statement.periodStart) + ". All amounts in GBP.",
    { size: 9, color: colours.quiet });
  if (statement.lines.length) {
    flow.gap(10).table([
      { label: "Invoice / issued", w: "flex" }, { label: "Due / status", w: 85 },
      { label: "Total", w: 75, align: "right" }, { label: "Applied", w: 75, align: "right" },
      { label: "Balance", w: 82, align: "right", bold: true }, { label: "Source / check", w: 82 },
    ], [...outstanding, ...pending, ...closed].map(line => statementRow(line, today)), tableStyle);
    flow.gap(9).para("Applied includes payments, credits and adjustments. Recent transfers may take time to appear.",
      { size: 8.5, color: colours.quiet });
  } else {
    flow.gap(9).para("There are no open or recent invoices for this statement.", { size: 10, color: colours.text });
  }
  flow.gap(16).para("Statement from " + statement.seller, { size: 9, color: colours.quiet });
  const bytes = flow.finish();
  return new Response(bytes.buffer as ArrayBuffer, { headers: {
    "content-type": "application/pdf", "content-disposition": "attachment; filename=\"account-statement.pdf\"", "cache-control": "private, no-store",
  } });
}
