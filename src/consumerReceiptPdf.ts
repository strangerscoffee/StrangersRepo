import "../public/pdf.js";

export interface ConsumerReceipt {
  reference: string;
  date: string;
  test: boolean;
  shippingLabel: string;
  lines: { name: string; options: string; quantity: number; amount: number }[];
  pricing: { subtotal: number; shipping: number; total: number };
}

interface PdfText {
  size?: number;
  bold?: boolean;
  color?: string;
  align?: "left" | "right" | "center";
}

interface PdfDoc {
  W: number;
  text(value: string, x: number, y: number, options: PdfText): void;
  line(x1: number, y1: number, x2: number, y2: number, options: { color: string; lw?: number }): void;
  rect(x: number, y: number, width: number, height: number, options: { fill: string }): void;
  svg(path: string, x: number, y: number, scale: number, options: { fill: string }): void;
}

interface PdfFlow {
  y: number;
  m: number;
  width: number;
  need(height: number): boolean;
  gap(height: number): PdfFlow;
  para(value: string, options: PdfText): PdfFlow;
  table(columns: { label: string; w: number | "flex"; align?: "right" }[], rows: string[][], options: {
    size: number; head: number; pad: number; headFill: string; headColor: string; zebra: string; lineColor: string;
  }): PdfFlow;
  finish(): Uint8Array;
}

interface PdfApi {
  create(options: { title: string; author: string }): PdfDoc;
  Flow: new (doc: PdfDoc, options: { margin: number; header: (page: PdfDoc, margin: number, first: boolean) => number; footer: string }) => PdfFlow;
  width(value: string, size: number, bold?: boolean): number;
  wrap(value: string, width: number, size: number, bold?: boolean): string[];
}

const pdf = (globalThis as unknown as { DiaryPDF: PdfApi }).DiaryPDF;
const company = "Strangers Coffee Company";
const colours = { ink: "#112e24", forest: "#103d2e", soft: "#516057", cream: "#f7f3e9", sage: "#e9edda", line: "#d7d7c8" };
const currency = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const money = (pence: number) => currency.format(pence / 100);

/** Render the approved order snapshot. The caller checks retail session ownership. */
export function consumerReceiptPdf(receipt: ConsumerReceipt, logoSvg?: string): Uint8Array {
  const logoPath = logoSvg?.match(/\sd="([MLCZ0-9.,\s-]+)"/)?.[1];
  const doc = pdf.create({ title: `Order receipt ${receipt.reference}`, author: company });
  const flow = new pdf.Flow(doc, {
    margin: 42,
    footer: "Order enquiries · sales@strangerscoffee.com",
    header(page, margin, first) {
      const right = page.W - margin;
      if (logoPath) page.svg(logoPath, margin, margin, (first ? 30 : 25) / 53.12, { fill: colours.forest });
      page.text(company, margin + (logoPath ? (first ? 42 : 35) : 0), margin + (first ? 19 : 15), { size: 12, bold: true, color: colours.forest });
      if (first) {
        page.text("Order receipt", margin, margin + 67, { size: 29, bold: true, color: colours.ink });
      } else {
        page.text("Order receipt", right, margin + 10, { size: 11, bold: true, align: "right", color: colours.ink });
        page.text(receipt.reference, right, margin + 25, { size: 9, align: "right", color: colours.soft });
      }
      const boundary = margin + (first ? 81 : 39);
      page.line(margin, boundary, right, boundary, { color: colours.forest, lw: 1.25 });
      return boundary + 16;
    },
  });

  const metadataTop = flow.y;
  doc.rect(flow.m, metadataTop, flow.width, 50, { fill: colours.cream });
  doc.text("Order number", flow.m + 14, metadataTop + 19, { size: 9, bold: true, color: colours.soft });
  doc.text(receipt.reference, flow.m + 14, metadataTop + 36, { size: 12, bold: true, color: colours.ink });
  if (receipt.date) {
    const dateX = flow.m + flow.width / 2;
    doc.text("Order date", dateX, metadataTop + 19, { size: 9, bold: true, color: colours.soft });
    doc.text(receipt.date, dateX, metadataTop + 36, { size: 12, bold: true, color: colours.ink });
  }
  flow.gap(66);
  if (receipt.test) {
    flow.para("No payment was taken for this test order.", { size: 10, color: colours.soft }).gap(12);
  }

  flow.table([
    { label: "Item", w: "flex" },
    { label: "Qty", w: 46, align: "right" },
    { label: "Amount", w: 100, align: "right" },
  ], receipt.lines.map(line => [[line.name, line.options].filter(Boolean).join("\n"), String(line.quantity), money(line.amount)]), {
    size: 10, head: 9, pad: 8, headFill: colours.sage, headColor: colours.ink, zebra: "#fcfaf4", lineColor: colours.line,
  });

  const totalsWidth = 244;
  const left = flow.m + flow.width - totalsWidth;
  const right = flow.m + flow.width - 12;
  const shipping = money(receipt.pricing.shipping);
  const shippingLines = pdf.wrap(receipt.shippingLabel, right - left - 24 - pdf.width(shipping, 10), 10);
  flow.need(101 + (shippingLines.length - 1) * 14);
  let baseline = flow.y + 26;
  doc.text("Subtotal", left + 12, baseline, { size: 10, color: colours.soft });
  doc.text(money(receipt.pricing.subtotal), right, baseline, { size: 10, align: "right", color: colours.ink });
  baseline += 18;
  doc.text(shipping, right, baseline, { size: 10, align: "right", color: colours.ink });
  for (const label of shippingLines) {
    doc.text(label, left + 12, baseline, { size: 10, color: colours.soft });
    baseline += 14;
  }
  const total = money(receipt.pricing.total);
  const totalSize = Math.min(21, (totalsWidth - 108) / pdf.width(total, 1, true));
  const totalTop = baseline - 1;
  doc.rect(left, totalTop, totalsWidth, 40, { fill: colours.sage });
  doc.text("Order total", left + 12, totalTop + 25, { size: 11, bold: true, color: colours.forest });
  doc.text(total, right, totalTop + 27, { size: totalSize, bold: true, align: "right", color: colours.forest });
  return flow.finish();
}
