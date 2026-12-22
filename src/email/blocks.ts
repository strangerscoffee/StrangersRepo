// The parts every email is built from, in the shared look. The colours are made by scripts/design/source.mjs.
// Email apps need tables, inline styles and system fonts. An email is always light: each box gives both its fill and
// the colour of its words, so an app that darkens emails changes the two together and they stay readable.
// Links and buttons need double-quoted addresses, which the staging site rewrites (src/staging.ts).
import { emailColours } from "../design/colours";

export const colours = emailColours;
export const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const SIDE = 18, WIDTH = 600;

/** Every changeable word goes through this. The blocks escape plain text themselves; those that take HTML say so. */
export const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export type Tone = "info" | "ok" | "warn" | "bad" | "quiet";
/** The colour of the words, then of the box behind them. Colour never carries the meaning alone. */
export const tones: Record<Tone, readonly [string, string]> = {
  info: [colours.accentText, colours.accentSoft], ok: [colours.ok, colours.okSoft], warn: [colours.warn, colours.warnSoft],
  bad: [colours.bad, colours.badSoft], quiet: [colours.quiet, colours.sunk],
};
const fill = (colour: string) => `bgcolor="${colour}" style="background:${colour};`;
const TABLE = `<table role="presentation" cellpadding="0" cellspacing="0"`;

/** The whole email: `rows` (HTML) in one white card. `title` and `preheader` (the inbox preview) are only for emails that have them. */
export function page(o: { rows: string; title?: string; preheader?: string }): string {
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light">${o.title ? `<title>${esc(o.title)}</title>` : ""}</head>
<body ${fill(colours.page)}margin:0;padding:0;color:${colours.text};">
${o.preheader ? `<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;">${esc(o.preheader)}</div>` : ""}
${TABLE} width="100%" ${fill(colours.page)}"><tr><td align="center" style="padding:20px 8px 32px;">
<!--[if mso]>${TABLE} width="${WIDTH}"><tr><td><![endif]-->
${TABLE} width="100%" ${fill(colours.surface)}max-width:${WIDTH}px;border:1px solid ${colours.line};border-radius:16px;font-family:${FONT};color:${colours.text};text-align:left;">
${o.rows}
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`;
}

/** One full-width part of the card. Takes HTML. */
export const row = (html: string, { top = 14, bottom = 0, size = 15 } = {}) =>
  `<tr><td style="padding:${top}px ${SIDE}px ${bottom}px;font-size:${size}px;line-height:1.5;word-break:break-word;">${html}</td></tr>`;
/** The last part, under a line: who sent it, and how to stop or reply. Takes HTML. */
export const footer = (html: string) =>
  `<tr><td style="border-top:1px solid ${colours.line};padding:14px ${SIDE}px 18px;font-size:12.5px;line-height:1.5;color:${colours.quiet};word-break:break-word;">${html}</td></tr>`;

/** The small capital label above a heading or box. */
export const label = (text: string, colour: string = colours.quiet) =>
  `<div style="font-size:12px;line-height:1.4;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:${colour};">${esc(text)}</div>`;
/** The Strangers name, spaced out, for the staff emails. */
export const wordmark = (small = "") =>
  `<div style="font-weight:800;letter-spacing:.32em;font-size:14px;">STRANGERS${small ? ` <span style="letter-spacing:.18em;font-size:11px;color:${colours.quiet};">${esc(small)}</span>` : ""}</div>`;
export const heading = (text: string, size = 22) =>
  `<h1 style="margin:6px 0 0;font-size:${size}px;line-height:1.25;font-weight:700;color:${colours.text};">${esc(text)}</h1>`;
/** A paragraph under a heading. Takes HTML. */
export const para = (html: string) => `<p style="margin:8px 0 0;font-size:15px;line-height:1.5;">${html}</p>`;
/** Quieter words. Takes HTML. */
export const quiet = (html: string, size = 14) => `<span style="font-size:${size}px;color:${colours.quiet};">${html}</span>`;

/** A button: "main" for the one thing to do, "quiet" for another. `wide` fills its space. */
export function button(href: string, text: string, { kind = "main", wide = false }: { kind?: "main" | "quiet"; wide?: boolean } = {}) {
  const [words, box] = kind === "main" ? [colours.onAccent, colours.accent] : tones.info;
  return `${TABLE}${wide ? ' width="100%"' : ""}><tr><td align="center" ${fill(box)}color:${words};border-radius:99px;mso-padding-alt:13px 22px;">` +
    `<a href="${esc(href)}" style="display:${wide ? "block" : "inline-block"};padding:13px ${wide ? 8 : 22}px;color:${words};font-family:${FONT};font-size:15px;font-weight:700;line-height:20px;text-decoration:none;border-radius:99px;mso-padding-alt:0;">${esc(text)}</a></td></tr></table>`;
}
export const link = (href: string, text: string, colour: string = colours.accentText) =>
  `<a href="${esc(href)}" style="color:${colour};${colour === colours.quiet ? "" : "font-weight:600;"}text-decoration:underline;">${esc(text)}</a>`;

/** A status in a rounded label. */
export const pill = (text: string, tone: Tone) =>
  `<span style="display:inline-block;padding:5px 12px;border-radius:99px;background:${tones[tone][1]};color:${tones[tone][0]};font-size:13px;line-height:1.4;font-weight:700;">${esc(text)}</span>`;
/** A tinted box for something to notice. Takes HTML. */
export const note = (html: string, tone: Tone, top = 0) =>
  `${TABLE} width="100%" style="margin-top:${top}px;"><tr><td ${fill(tones[tone][1])}padding:11px 14px;border-radius:12px;color:${tones[tone][0]};font-size:15px;line-height:1.45;">${html}</td></tr></table>`;

/** A table filling the card's width. Takes rows of HTML. */
export const table = (rows: string, style = "") => `${TABLE} width="100%"${style ? ` style="${style}"` : ""}>${rows}</table>`;
export const cell = `padding:9px 0;border-top:1px solid ${colours.line};vertical-align:top;`;
/** Details with a label in front, such as an address. */
export const details = (pairs: (readonly [string, string])[]) => `${TABLE}>${pairs.map(([name, value]) =>
  `<tr><td style="padding:3px 12px 3px 0;color:${colours.quiet};font-size:14px;line-height:1.45;vertical-align:top;white-space:nowrap;">${esc(name)}</td>` +
  `<td style="padding:3px 0;font-size:14px;line-height:1.45;vertical-align:top;white-space:pre-line;word-break:break-word;">${esc(value)}</td></tr>`).join("")}</table>`;
/** Figures: a label on the left and its amount on the right. */
export const figures = (pairs: (readonly [string, string])[]) => table(pairs.map(([name, value]) =>
  `<tr><td style="${cell}font-size:14px;color:${colours.quiet};">${esc(name)}</td><td align="right" style="${cell}padding-left:12px;font-size:14px;font-weight:700;">${esc(value)}</td></tr>`).join(""));
