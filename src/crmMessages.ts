import { esc } from "./email/templates";
import { crmHeroAlt, messageTemplates, type MessageChannel, type MessageCopy, type MessageOccasion, type MessageValues } from "./crmMessageContent";
import { siteLinks, siteOrigins } from "./staging";

export interface CrmMessageContext {
  firstName?: string;
  businessName?: string;
  locationName?: string;
  productName?: string;
  productVariant?: string;
  basketConfirmed?: boolean;
  orderReference?: string;
  dispatchConfirmed?: boolean;
  dispatchCarrier?: string;
  invoiceReference?: string;
  invoiceBalancePence?: number;
  invoiceDueDate?: string;
  carrierQueryRecorded?: boolean;
  subject?: string;
  body?: string;
  links?: {
    shop?: string;
    coffeeFinder?: string;
    product?: string;
    basket?: string;
    brewGuide?: string;
    account?: string;
    order?: string;
    wholesaleAccount?: string;
    invoice?: string;
    contact?: string;
    unsubscribe?: string;
    mediaBase?: string;
  };
}

export const crmChannels: { id: MessageChannel; label: string }[] = [
  { id: "email", label: "Email" },
  { id: "sms", label: "SMS" },
  { id: "rcs", label: "RCS" },
  { id: "whatsapp", label: "WhatsApp" },
  { id: "push", label: "Mobile push" },
];

export const crmOccasions: MessageOccasion[] = messageTemplates.map(({id, label, group, channels, marketing, description}) =>
  ({ id, label, group, channels: [...channels], marketing, description }));

const BRAND = "Strangers Coffee Company";
const { publicShop: RETAIL, shop: RETAIL_PREVIEW, wholesale: WHOLESALE } = siteLinks;
const ADMIN = siteOrigins.admin;
const MEDIA_PATH = "/admin/crm-media/";
const MEDIA = ADMIN + MEDIA_PATH;
const LOGO = MEDIA + "mark.png";
const retailOrigins = new Set([RETAIL, RETAIL.replace("https://", "https://www."), RETAIL_PREVIEW].map(link => new URL(link).origin));

const FOREST = "#103b2c", INK = "#123d2d", TEXT = "#314639", MUTED = "#506254";
const PAPER = "#fdf8e9", BASE = "#f4f2e7", LINE = "#dcded2";
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif";

const singleLine = (value: unknown, max: number) => typeof value === "string"
  ? value.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max).trimEnd() : "";
const multiLine = (value: unknown, max: number) => typeof value === "string"
  ? value.replace(/\r\n?/g, "\n").replace(/[^\S\n]+/g, " ").replace(/[\p{Cf}\u0000-\u0009\u000b-\u001f\u007f-\u009f]/gu, "").trim().slice(0, max).trimEnd() : "";

function checkedUrl(value: unknown, allow: (url: URL) => boolean): string | undefined {
  if (typeof value !== "string" || !value || value.length > 2048 || /[\p{Cc}\p{Cf}]/u.test(value)) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port && allow(url)) return url.href;
  } catch { /* An invalid destination has the same safe fallback as an absent one. */ }
}

const publicPath = (url: URL) => !/^\/(?:api|admin|orders|rota|crm)(?:\/|$)/i.test(decodeURIComponent(url.pathname));
const retailLink = (value?: string) => checkedUrl(value, url => retailOrigins.has(url.origin) && publicPath(url));
const wholesaleLink = (value?: string) => checkedUrl(value, url => url.origin === siteOrigins.wholesale && publicPath(url));
const trackingLink = (value?: string) => checkedUrl(value, url =>
  (url.origin === "https://www.royalmail.com" && /^\/track-your-item\/?$/.test(url.pathname)) ||
  (url.origin === "https://www.parcelforce.com" && /^\/track-trace\/?$/.test(url.pathname)));

function formatDueDate(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d$/.test(value)) return "";
  const date = new Date(value + "T12:00:00Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) return "";
  return new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone: "UTC" }).format(date);
}

function facts(context: CrmMessageContext): MessageValues {
  const links = context.links ?? {};
  const balance = context.invoiceBalancePence;
  const carrier = singleLine(context.dispatchCarrier, 30).toLowerCase();
  return {
    firstName: singleLine(context.firstName, 60),
    businessName: singleLine(context.businessName, 100),
    locationName: singleLine(context.locationName, 100),
    productName: singleLine(context.productName, 100),
    productVariant: singleLine(context.productVariant, 100),
    basketConfirmed: context.basketConfirmed === true,
    orderReference: singleLine(context.orderReference, 80),
    dispatchConfirmed: context.dispatchConfirmed === true,
    dispatchCarrier: ["royal mail", "royal-mail"].includes(carrier) ? "Royal Mail" : carrier === "parcelforce" ? "Parcelforce" : "",
    invoiceReference: singleLine(context.invoiceReference, 80),
    invoiceBalance: typeof balance === "number" && Number.isSafeInteger(balance) && balance > 0
      ? new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" }).format(balance / 100) : "",
    invoiceDueDate: formatDueDate(context.invoiceDueDate),
    carrierQueryRecorded: context.carrierQueryRecorded === true,
    links: {
      shop: retailLink(links.shop) ?? RETAIL + "/coffee",
      coffeeFinder: retailLink(links.coffeeFinder),
      product: retailLink(links.product),
      basket: retailLink(links.basket),
      brewGuide: retailLink(links.brewGuide) ?? RETAIL + "/brewguides",
      account: retailLink(links.account),
      order: retailLink(links.order) ?? trackingLink(links.order),
      wholesaleAccount: wholesaleLink(links.wholesaleAccount) ?? WHOLESALE + "/",
      invoice: wholesaleLink(links.invoice),
      contact: retailLink(links.contact),
    },
  };
}

function recipeRow() {
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#ebefe1" style="margin:0 0 20px;background:#ebefe1;border-radius:10px;">
<tr>${[["Coffee", "15 g"], ["Water", "250 g"], ["Bloom", "30 sec"]].map(([label, value], i) =>
    `<td width="33%" style="padding:11px 9px;color:${INK};font-family:${FONT};font-size:15px;line-height:1.35;${i ? "border-left:1px solid #c4d0b9;" : ""}">
<span style="color:${MUTED};font-size:12px;">${label}</span><br><strong>${value}</strong></td>`).join("")}</tr></table>`;
}

function email(copy: MessageCopy, media: string, unsubscribe?: string): string {
  const photo = copy.hero ? `<tr><td bgcolor="${BASE}" style="background:${BASE};color:${TEXT};font-family:${FONT};">
<img src="${esc(media + copy.hero + ".jpg")}" alt="${esc(crmHeroAlt[copy.hero])}" width="600" height="214" style="display:block;width:100%;max-width:600px;height:auto;border:0;font-size:14px;"></td></tr>` : "";
  const button = copy.action ? `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:22px 0 0;"><tr>
<td bgcolor="${FOREST}" style="background:${FOREST};border-radius:25px;mso-padding-alt:13px 20px;">
<a href="${esc(copy.action.url)}" style="display:inline-block;padding:13px 20px;color:${PAPER};font-family:${FONT};font-size:15px;font-weight:bold;line-height:20px;text-decoration:none;border-radius:25px;mso-padding-alt:0;">${esc(copy.action.label)}</a>
</td></tr></table>` : "";
  const preference = unsubscribe ? `<br><a href="${esc(unsubscribe)}" style="color:${FOREST};text-decoration:underline;">Unsubscribe</a>` : "";
  const paragraphs = copy.paragraphs.map(p => `<p style="margin:0 0 13px;color:${TEXT};font-size:16px;line-height:1.6;overflow-wrap:break-word;">${esc(p).replace(/\n/g, "<br>")}</p>`).join("");
  return `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(copy.subject)}</title></head>
<body style="margin:0;padding:0;background:${BASE};color:${TEXT};font-family:${FONT};">
<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;">${esc(copy.preheader)}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="${BASE}" style="background:${BASE};"><tr><td align="center" style="padding:18px 10px;">
<!--[if mso]><table role="presentation" cellspacing="0" cellpadding="0" width="600"><tr><td><![endif]-->
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" bgcolor="#fffcf5" style="max-width:600px;background:#fffcf5;border:1px solid ${LINE};">
<tr><td bgcolor="${FOREST}" style="padding:15px 22px;background:${FOREST};color:${PAPER};">
<table role="presentation" cellspacing="0" cellpadding="0"><tr>
<td width="38" style="padding-right:10px;"><img src="${LOGO}" alt="" width="28" height="28" style="display:block;width:28px;height:28px;border-radius:5px;border:0;"></td>
<td style="font-family:${FONT};font-size:17px;font-weight:bold;line-height:1.3;color:${PAPER};">${BRAND}</td>
</tr></table></td></tr>
${photo}
<tr><td style="padding:26px 22px 29px;font-family:${FONT};">
<h1 style="margin:0 0 18px;color:${INK};font-family:${copy.hero ? "Georgia,'Times New Roman',serif" : FONT};font-size:${copy.hero ? 32 : 25}px;font-weight:${copy.hero ? "normal" : "bold"};line-height:1.13;overflow-wrap:break-word;">${esc(copy.headline)}</h1>
${copy.recipe ? recipeRow() : ""}${paragraphs}${button}
</td></tr>
<tr><td bgcolor="${BASE}" style="padding:15px 22px;border-top:1px solid ${LINE};background:${BASE};color:${MUTED};font-family:${FONT};font-size:13px;line-height:1.65;">Roasted in Norwich · ${BRAND}${preference}</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`;
}

// Suggested campaign copy is editable, before the renderer adds branding, actions and opt-out links.
export function crmDraftSuggestion(channel: MessageChannel) {
  const copy = messageTemplates.find(template => template.id === "general")!.copy(facts({}));
  if (channel === "push") return { subject: copy.push!.title, body: copy.push!.body };
  return { subject: copy.subject, body: channel === "email" ? copy.paragraphs.join("\n\n") : copy[channel]! };
}

function emailText(copy: MessageCopy, unsubscribe?: string): string {
  return [copy.headline, ...copy.paragraphs, ...(copy.action ? [`${copy.action.label}: ${copy.action.url}`] : []),
    `Roasted in Norwich · ${BRAND}`, ...(unsubscribe ? [`Unsubscribe: ${unsubscribe}`] : [])].join("\n\n");
}

export function renderCrmMessage(occasion: string, channel: string, context: CrmMessageContext): { subject: string; text: string; html?: string } {
  const template = messageTemplates.find(item => item.id === occasion);
  if (!template || !template.channels.some(id => channel === id)) throw new RangeError("Unknown CRM occasion or unsupported channel.");
  const copy = template.copy(facts(context));
  const subject = singleLine(context.subject, 160);
  const body = multiLine(context.body, 6000);
  const unsubscribe = template.marketing ? checkedUrl(context.links?.unsubscribe, url =>
    url.origin === ADMIN && url.pathname === "/crm/unsubscribe" && !!url.search && !url.hash) : undefined;

  if (channel === "email") {
    if (subject) copy.subject = copy.headline = subject;
    if (body) {
      copy.paragraphs = body.split(/\n\s*\n/);
      copy.preheader = singleLine(body, 150);
      copy.recipe = false;
    }
    const media = checkedUrl(context.links?.mediaBase, url => url.origin === ADMIN && url.pathname === MEDIA_PATH && !url.search && !url.hash) ?? MEDIA;
    return { subject: copy.subject, text: emailText(copy, unsubscribe), html: email(copy, media, unsubscribe) };
  }
  if (channel === "push") return { subject: subject || copy.push!.title, text: body || copy.push!.body };

  const transport = channel as "sms" | "rcs" | "whatsapp";
  const content = body || copy[transport]!;
  const branded = channel === "sms" && !content.startsWith("Strangers Coffee:") ? "Strangers Coffee: " + content : content;
  const text = [branded, ...(copy.action ? [copy.action.url] : []),
    ...(unsubscribe ? [`Unsubscribe: ${unsubscribe}`] : [])].join("\n\n");
  return { subject: subject || copy.subject, text };
}

// Sample records are supplied only for the explicit Admin example. Delivery calls use verified live context.
const samples: Record<string, CrmMessageContext> = {
  "second-order": { firstName: "Samira", productName: "Brazil Fazenda Bom Jesus", productVariant: "250 g · whole bean",
    links: { product: RETAIL + "/coffee/p/brazil-fazenda-bom-jesus-natural" } },
  refill: { firstName: "Daisy", productName: "House Espresso", productVariant: "250 g · whole bean",
    links: { product: RETAIL + "/coffee/p/house-blend" } },
  welcome: { firstName: "Ruby" },
  winback: { firstName: "Amelia" },
  basket: { firstName: "Emma", basketConfirmed: true, productName: "Brazil Fazenda Bom Jesus", links: { basket: RETAIL + "/cart" } },
  vip: { firstName: "Hannah", productName: "Ethiopia Rocko Mountain", links: { product: RETAIL + "/coffee/p/ethiopia-rocko-mountain-natural" } },
  general: { firstName: "Priya" },
  "brew-guide": { firstName: "Theo", productName: "Brazil Fazenda Bom Jesus" },
  dispatch: { firstName: "Maya", orderReference: "SC-DE000003", dispatchConfirmed: true, dispatchCarrier: "Royal Mail",
    links: { account: RETAIL_PREVIEW + "/account/" } },
  "wholesale-reorder": { firstName: "Alex", businessName: "Blackbird Kitchen", locationName: "the Norwich café",
    productName: "Twin Peaks Blend", productVariant: "six 1 kg bags" },
  invoice: { businessName: "Blackbird Kitchen", invoiceReference: "WS-INV-DEMO-004", invoiceBalancePence: 24000,
    invoiceDueDate: "2026-11-28" },
  "care-follow-up": { firstName: "Rowan", carrierQueryRecorded: true },
};

export function crmExampleContext(occasion: string): CrmMessageContext {
  if (!Object.hasOwn(samples, occasion)) throw new RangeError("Unknown CRM occasion.");
  const sample = samples[occasion];
  const unsubscribe = crmOccasions.find(item => item.id === occasion)?.marketing
    ? ADMIN + "/crm/unsubscribe?preview=1" : undefined;
  return { ...sample, links: { ...sample.links, unsubscribe } };
}
