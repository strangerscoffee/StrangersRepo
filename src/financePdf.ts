// Uses the same small native PDF writer as the diary, without a browser or outside service.
import "../public/pdf.js";
import { wholesaleInvoiceLogo } from "./wholesaleInvoiceLogo.js";
import { financeFonts } from "./financeFonts.ts";

export interface PdfDoc {
  W: number; H: number; pageCount: number;
  text(value: string, x: number, y: number, options?: { size?: number; bold?: boolean; headline?: boolean; color?: string; align?: string }): PdfDoc;
  line(x1: number, y1: number, x2: number, y2: number, options?: { color?: string; lw?: number }): PdfDoc;
  svg(path: string, x: number, y: number, scale: number, options?: { fill?: string }): PdfDoc;
}
export interface PdfFlow {
  doc: PdfDoc; y: number; m: number; width: number;
  need(height: number): boolean;
  gap(height?: number): PdfFlow;
  heading(value: string, options?: Record<string, unknown>): PdfFlow;
  para(value: string, options?: Record<string, unknown>): PdfFlow;
  facts(pairs: (string | null | undefined)[][], options?: Record<string, unknown>): PdfFlow;
  table(columns: Record<string, unknown>[], rows: unknown[][], options?: Record<string, unknown>): PdfFlow;
  finish(): Uint8Array;
}
interface PdfApi {
  create(options: { title: string; author: string; createdAt?: number }): PdfDoc;
  Flow: new (doc: PdfDoc, options: { margin: number; header: (doc: PdfDoc, margin: number, first: boolean) => number; footer: string }) => PdfFlow;
  width(value: string, size: number, bold?: boolean, headline?: boolean): number;
  fit(value: string, width: number, size: number, bold?: boolean): string;
  wrap(value: string, width: number, size: number, bold?: boolean): string[];
}
// Object numbers are local to each PDF. Only the site-owned, precompressed font
// subsets are embedded here. All customer input still goes through the text encoder.
type AddObject = (object: string) => number;
function resources(add: AddObject) {
  function face(style: keyof typeof financeFonts) {
    const font = financeFonts[style];
    // The native writer serialises each character as one byte, including binary streams.
    const bytes = atob(font.data);
    const file = add(`<< /Length1 ${font.length} /Filter /FlateDecode /Length ${bytes.length} >>\nstream\n${bytes}\nendstream`);
    const descriptor = add(`<< /Type /FontDescriptor /FontName /${font.name} /Flags ${style === "display" ? 34 : 32}
      /FontBBox [${font.bbox.join(" ")}] /ItalicAngle 0 /Ascent ${font.ascent} /Descent ${font.descent}
      /CapHeight ${font.capHeight} /StemV ${style === "bold" ? 120 : 80} /FontFile2 ${file} 0 R >>`);
    return add(`<< /Type /Font /Subtype /TrueType /BaseFont /${font.name} /Encoding /WinAnsiEncoding
      /FirstChar 32 /LastChar 255 /Widths [${font.widths.join(" ")}] /FontDescriptor ${descriptor} 0 R >>`);
  }
  return `/Font << /F1 ${face("regular")} 0 R /F2 ${face("bold")} 0 R /F3 ${face("display")} 0 R >>`;
}
const profile = {
  producer: "Strangers Coffee Company",
  regular: financeFonts.regular.widths, bold: financeFonts.bold.widths, display: financeFonts.display.widths, resources,
};
const { DiaryPDF } = globalThis as unknown as { DiaryPDF: { writer(options: typeof profile): PdfApi } };
export const pdf = DiaryPDF.writer(profile);
export const colours = {
  ink: "#222035", muted: "#615F73", violet: "#5B43AC", pale: "#F1EEFC", soft: "#F8F7FC", line: "#DEDCE9",
  green: "#19624E", amber: "#88440D",
};
const currency = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
export const money = (pence: number) => currency.format(pence === 0 ? 0 : pence / 100);

export function privatePdf(bytes: Uint8Array, filename: string): Response {
  const name = filename.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 110);
  return new Response(bytes.buffer as ArrayBuffer, { headers: {
    "content-type": "application/pdf", "content-disposition": `inline; filename="${name}.pdf"`, "cache-control": "private, no-store",
  } });
}

export const calendarDate = (value: string) => {
  const [year, month, day] = value.split("-");
  return `${Number(day)} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(month) - 1]} ${year}`;
};

export function roundedPanel(doc: PdfDoc, x: number, y: number, w: number, h: number, fill: string) {
  const r = Math.min(9, w / 2, h / 2), i = r * (1 - .55228475);
  doc.svg([
    "M", r, 0, "L", w-r, 0, "C", w-i, 0, w, i, w, r,
    "L", w, h-r, "C", w, h-i, w-i, h, w-r, h,
    "L", r, h, "C", i, h, 0, h-i, 0, h-r,
    "L", 0, r, "C", 0, i, i, 0, r, 0, "Z",
  ].join(" "), x, y, 1, { fill });
}

interface FinanceHeader {
  title: string; reference: string; referenceLabel?: string; author: string; createdAt?: number; footer: string; notice?: string; noticeColor?: string;
}

export function financeFlow({ title, reference, referenceLabel, author, createdAt, footer, notice, noticeColor }: FinanceHeader): PdfFlow {
  const doc = pdf.create({ title: title + " - " + reference, author, createdAt });
  return new pdf.Flow(doc, {
    margin: 36, footer,
    header(page, m, first) {
      const center = page.W / 2, right = page.W - m, logoWidth = first ? 46 : 24;
      page.svg(wholesaleInvoiceLogo.path, center - logoWidth / 2, m, logoWidth / wholesaleInvoiceLogo.width, { fill: colours.ink });
      const label = title === "ACCOUNT STATEMENT" ? "Account statement" : title.replace("VAT INVOICE", "VAT invoice").replace("DRAFT - ", "Draft ").replace("VOIDED - ", "Voided ");
      let y = m + logoWidth;
      if (first) {
        page.text(label, center, y + 36, { size: 24, bold: true, color: colours.ink, align: "center" });
        y += 57;
        const prefix = referenceLabel ? referenceLabel + "  " : "";
        const prefixWidth = pdf.width(prefix, 10);
        const size = Math.min(11, (page.W - m * 2 - prefixWidth) / pdf.width(reference, 1, true));
        const start = center - (prefixWidth + pdf.width(reference, size, true)) / 2;
        if (prefix) page.text(prefix.trim(), start, y, { size: 10, color: colours.muted });
        page.text(reference, start + prefixWidth, y, { size, color: colours.violet, bold: true });
      } else {
        // Give the title and reference their own sides of the centred mark.
        page.text(label, m, y - 7, { size: 12, bold: true, color: colours.ink });
        page.text(pdf.fit(reference, center - m - 24, 9, true), right, y - 7,
          { size: 9, color: colours.violet, bold: true, align: "right" });
      }
      if (notice) {
        y += 17;
        page.text(notice, center, y, { size: 9, color: noticeColor ?? colours.amber, bold: true, align: "center" });
      }
      if (!first) page.line(m, y + 9, right, y + 9, { color: colours.line });
      return y + 20;
    },
  });
}

interface SummaryField {
  label: string; value: string; size?: number; color?: string;
}

/** A single highlighted total, followed or preceded by the supporting figures. */
export function summaryStrip(flow: PdfFlow, fields: SummaryField[], featured: "first" | "last") {
  const { doc, m, width } = flow, panel = 161, gap = 16, cell = (width - panel - gap) / (fields.length - 1);
  flow.need(61);
  const y = flow.y;
  const panelX = featured === "first" ? m : m + width - panel;
  const accent = fields[featured === "first" ? 0 : fields.length - 1].color || colours.violet;
  const tint = accent === colours.green ? "#E8F5EF" : accent === colours.amber ? "#FFF2E4" : colours.pale;
  roundedPanel(doc, panelX, y, panel, 60, tint);
  let x = featured === "first" ? m + panel + gap : m;
  fields.forEach(({ label, value, size = 12, color = colours.ink }, i) => {
    const hero = i === (featured === "first" ? 0 : fields.length - 1);
    const left = hero ? panelX + 14 : x;
    const available = hero ? panel - 28 : cell - 12;
    doc.text(label, left, y + 19, { size: 8.6, color: hero ? accent : colours.muted, bold: true });
    doc.text(value, left, y + (hero ? 45 : 42), {
      size: Math.min(hero ? 22 : size, available / pdf.width(value, 1, true)), bold: true, color: hero ? accent : color,
    });
    if (!hero) x += cell;
  });
  flow.gap(60);
}

export const tableStyle = {
  size: 9.25, head: 8.4, pad: 6, headFill: colours.pale, headColor: colours.violet, zebra: null, lineColor: colours.line,
};
