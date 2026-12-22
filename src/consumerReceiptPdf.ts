import { colours, financeFlow, money, pdf, roundedPanel, tableStyle } from "./financePdf.ts";
import { receiptSettlement } from "./consumerReceipt.js";

export interface ConsumerReceipt {
  reference: string;
  date: string;
  test: boolean;
  cancelled: boolean;
  cancelledDate: string;
  netPaidPence: number | null;
  shippingLabel: string;
  lines: { name: string; options: string; quantity: number; amount: number }[];
  pricing: { subtotal: number; shipping: number; total: number };
}

const company = "Strangers Coffee Company";

/** Render the approved order snapshot. The caller checks retail session ownership. */
export function consumerReceiptPdf(receipt: ConsumerReceipt): Uint8Array {
  const settlement = receiptSettlement(receipt);
  const flow = financeFlow({
    title: "Order receipt", reference: receipt.reference, referenceLabel: "Order reference", author: company,
    notice: settlement.notice,
    noticeColor: !receipt.cancelled && !receipt.test && receipt.netPaidPence === receipt.pricing.total ? colours.ok : colours.warn,
    footer: company + "  ·  " + receipt.reference,
  });
  const { doc, m, width } = flow;
  const service = receipt.shippingLabel.replace(/\s+/g, " ").trim();
  const collection = service === "Collection";
  const items = receipt.lines.reduce((sum, line) => sum + line.quantity, 0);
  const serviceLines = pdf.wrap(service, width - 240, 11, true);
  const summaryHeight = 43 + serviceLines.length * 14;
  roundedPanel(doc, m, flow.y, width, summaryHeight, colours.sunk);
  function fact(x: number, label: string, values: string[]) {
    doc.text(label, m + x, flow.y + 20, { size: 9, color: colours.quiet });
    values.forEach((value, i) => doc.text(value, m + x, flow.y + 39 + i * 14, { size: 11, bold: true, color: colours.text }));
  }
  if (receipt.date) fact(15, "Order date", [receipt.date]);
  fact(receipt.date ? 147 : 15, "Items", [String(items)]);
  fact(receipt.date ? 225 : 127, collection ? "Method" : "Delivery method", serviceLines);
  flow.gap(summaryHeight + 18);

  // The validated snapshot guarantees that amount is an integer multiple of quantity.
  flow.table([
    { label: "Item", w: "flex" },
    { label: "Qty", w: 46, align: "right" },
    { label: "Unit price", w: 105, align: "right" },
    { label: "Amount", w: 105, align: "right" },
  ], receipt.lines.map(line => [
    { t: line.name, color: colours.text, bold: true, detail: line.options, detailColor: colours.quiet },
    { t: String(line.quantity), color: colours.text },
    { t: money(line.amount / line.quantity), color: colours.quiet },
    { t: money(line.amount), bold: true, color: colours.text },
  ]), { ...tableStyle, size: 10, head: 9, pad: 9 });

  // Keep the complete breakdown and the support contact together on the final page.
  const extra = settlement.adjustments.length * 21;
  flow.gap(18).need(113 + extra);
  const y = flow.y, panelWidth = 249, left = m + width - panelWidth, right = m + width - 16;
  doc.text(receipt.cancelled || settlement.adjustments.length ? "Questions about your order?" : "Thank you for your order.", m, y + 32,
    { size: 22, headline: true, color: colours.text });
  doc.text("Order enquiries", m, y + 59, { size: 10, bold: true, color: colours.text });
  doc.text("sales@strangerscoffee.com", m, y + 76, { size: 10, color: colours.accentText });
  doc.text("Please quote " + receipt.reference, m, y + 93, { size: 9, color: colours.quiet });

  roundedPanel(doc, left, y, panelWidth, 113 + extra, colours.accentSoft);
  const charge = (label: string, value: number, at: number) => {
    doc.text(label, left + 16, y + at, { size: 10, color: colours.quiet });
    doc.text(money(value), right, y + at, { size: 10, align: "right", color: colours.text });
  };
  charge("Subtotal", receipt.pricing.subtotal, 24);
  charge(collection ? "Collection" : "Delivery", receipt.pricing.shipping, 45);
  settlement.adjustments.forEach((row, i) => charge(row.label, row.amount, 66 + i * 21));
  doc.line(left + 16, y + 60 + extra, right, y + 60 + extra, { color: colours.line, lw: .8 });
  doc.text(settlement.label, left + 16, y + 89 + extra, { size: 11, bold: true, color: colours.text });
  const total = money(settlement.total);
  const size = Math.min(20, (panelWidth - 48 - pdf.width(settlement.label, 11, true)) / pdf.width(total, 1, true));
  doc.text(total, right, y + 90 + extra, { size, bold: true, align: "right", color: colours.accentText });
  return flow.finish();
}
