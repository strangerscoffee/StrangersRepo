import { calendarDate, colours, financeFlow, money, privatePdf, summaryStrip, tableStyle } from "../financePdf.ts";
import type { InvoiceDocument } from "../wholesaleInvoices";
import type { AdjustmentDocument } from "./adjustmentDocuments";
import type { InvoicePayments } from "./paymentDocuments";

const checked = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/London", dateStyle: "medium", timeStyle: "short",
});
const asAt = (time: number) => checked.format(time) + " UK time";

/** One receipt for all verified cash applied to this invoice. Credits never enter its total. */
export function paymentReceiptPdf(invoice: InvoiceDocument, ledger: InvoicePayments) {
  const { payments, adjustments, source, checkedAt } = ledger;
  const sum = payments.reduce((total, payment) => total + payment.amountPence, 0);
  const flow = financeFlow({
    title: "Payment receipt", referenceLabel: "Invoice number", reference: ledger.number,
    author: invoice.seller.legalName, createdAt: checkedAt ?? undefined,
    footer: invoice.seller.legalName + " · Payment receipt · " + ledger.number,
    notice: "PAYMENT RECEIVED", noticeColor: colours.green,
  });
  summaryStrip(flow, [
    { label: "Invoice date", value: calendarDate(ledger.invoiceDate) },
    { label: "Invoice total", value: money(ledger.totalPence) },
    { label: "Payments", value: String(payments.length) },
    { label: "Received", value: money(sum), color: colours.green },
  ], "last");
  flow.gap(16).heading(invoice.billTo.name, { rule: false, size: 14, color: colours.ink });
  flow.para([invoice.billTo.address, invoice.billTo.postcode].filter(Boolean).join("\n"), { size: 9, color: colours.muted });
  flow.gap(16).need(74);
  flow.table([
    { label: "Paid on", w: 120 }, { label: "Invoice", w: "flex" },
    { label: "Recorded in", w: 105 }, { label: "Received", w: 112, align: "right" },
  ], payments.map(payment => [
    calendarDate(payment.date), ledger.number, source, { t: money(payment.amountPence), bold: true, color: colours.green },
  ]), tableStyle);
  flow.gap(16).need(82);
  flow.heading("Payment record", { size: 12, color: colours.ink, rule: false });
  flow.para("This receipt covers payments allocated to this invoice in GBP. It excludes any credits or other adjustments.",
    { size: 9, color: colours.muted });
  if (adjustments.length) {
    flow.gap(6).para("Credits applied separately  ·  " + money(adjustments.reduce((total, row) => total + row.amountPence, 0)),
      { size: 9, color: colours.ink });
  }
  if (invoice.cancellationReview) {
    flow.gap(8).para("A cancelled order is under review. This receipt does not confirm a refund.",
      { size: 9, bold: true, color: colours.amber });
  }
  flow.gap(12).para([invoice.seller.legalName, invoice.seller.email].filter(Boolean).join("  ·  "),
    { size: 9, color: colours.muted });
  if (checkedAt) flow.gap(4).para(source + " · Checked " + asAt(checkedAt), { size: 9, color: colours.muted });
  return privatePdf(flow.finish(), "payment-receipt-" + ledger.number);
}

/** Use only the approved adjustment. A credit does not mean that cash was returned. */
export function adjustmentPdf(item: AdjustmentDocument, business: string, seller: string) {
  const credit = item.kind === "credit", { details } = item;
  const reference = item.number || calendarDate(item.day);
  const flow = financeFlow({
    title: credit ? "Credit note" : "Refund confirmation",
    reference, referenceLabel: item.number ? "Document number" : "Recorded on",
    author: seller, createdAt: item.capturedAt, footer: seller + " · " + reference,
    notice: credit ? "CREDIT ISSUED" : "REFUND RECORDED", noticeColor: colours.green,
  });
  summaryStrip(flow, [
    { label: credit ? "Credit date" : "Refund date", value: calendarDate(item.day) },
    { label: "Net", value: money(-item.netPence) },
    { label: "VAT", value: money(item.netPence - item.grossPence) },
    { label: credit ? "Credit total" : "Refund total", value: money(-item.grossPence), color: colours.green },
  ], "last");
  flow.gap(16).heading(business, { rule: false, size: 14, color: colours.ink });
  flow.para(seller + "  ·  QuickBooks  ·  " + asAt(item.capturedAt), { size: 9, color: colours.muted });
  if (details?.invoices.length) {
    flow.gap(15).need(56);
    flow.table([{ label: "Related invoice", w: "flex" }, { label: "Issued", w: 126, align: "right" }],
      details.invoices.map(row => [row.number, calendarDate(row.day)]), tableStyle);
  }
  if (details?.lines.length) {
    flow.gap(15).need(56);
    flow.table([{ label: "Description", w: "flex" }, { label: "Qty", w: 65, align: "right" },
      { label: "Net", w: 115, align: "right", bold: true }],
    details.lines.map(row => [row.description, row.quantity === null ? "—" : String(row.quantity), money(-row.netPence)]), tableStyle);
  }
  if (details?.vat.length) {
    flow.gap(15).need(56);
    flow.table([{ label: "VAT rate", w: "flex" }, { label: "Net", w: 115, align: "right" },
      { label: "VAT", w: 115, align: "right" }, { label: "Total", w: 115, align: "right", bold: true }],
    details.vat.map(row => [row.basisPoints / 100 + "%", money(-row.netPence), money(-row.vatPence),
      money(-row.netPence - row.vatPence)]), { ...tableStyle, headFill: colours.soft });
  }
  flow.gap(20).need(80);
  flow.heading(credit ? "Account credit" : "Refund record", { size: 12, rule: false, color: colours.ink });
  flow.para(credit ? "This credit reduces charges on the account. It does not confirm a cash refund."
    : "QuickBooks records this refund. The date it reaches your account depends on the payment provider.",
  { size: 10, color: colours.ink });
  flow.gap(8).para("Account summary in GBP. For the original tax document, please contact our accounts team.",
    { size: 9, color: colours.muted });
  return privatePdf(flow.finish(), (credit ? "credit-note-" : "refund-") + reference);
}
