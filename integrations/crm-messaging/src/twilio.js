import { occasionsFor, purposeOf, readJson, throttled } from "./protocol.js";

const accountPattern = /^AC[0-9a-f]{32}$/i;
const keyPattern = /^SK[0-9a-f]{32}$/i;
const servicePattern = /^MG[0-9a-f]{32}$/i;
const contentPattern = /^HX[0-9a-f]{32}$/i;
const messagePattern = /^(?:SM|MM)[0-9a-f]{32}$/i;
const vars = {
  sms: "TWILIO_SMS_SERVICE_SID",
  rcs: "TWILIO_RCS_SERVICE_SID",
  whatsapp: "TWILIO_WHATSAPP_SERVICE_SID",
};
const isSecret = value => typeof value === "string" && /^[\x21-\x7e]{20,128}$/.test(value);

function credentials(env) {
  if (!accountPattern.test(env.TWILIO_ACCOUNT_SID ?? "") ||
      !keyPattern.test(env.TWILIO_API_KEY_SID ?? "") || !isSecret(env.TWILIO_API_KEY_SECRET)) return;
  return {
    account: env.TWILIO_ACCOUNT_SID,
    authorization: "Basic " + btoa(env.TWILIO_API_KEY_SID + ":" + env.TWILIO_API_KEY_SECRET),
  };
}

// Operators map each enabled occasion to its own reviewed Content Template.
// Variable positions are 1-indexed and must match the approved placeholders.
function contentTemplates(env, channel) {
  const allowed = occasionsFor(channel);
  const source = channel === "rcs" ? env.TWILIO_RCS_TEMPLATES : env.TWILIO_WHATSAPP_TEMPLATES;
  if (typeof source !== "string" || source.length > 6000) return new Map();
  let map;
  try { map = JSON.parse(source); } catch { return new Map(); }
  if (!map || typeof map !== "object" || Array.isArray(map)) return new Map();
  const supported = ["subject", "body", "unsubscribeUrl", "unsubscribePath"];
  return new Map(allowed.flatMap(item => {
    const entry = Object.hasOwn(map, item.id) ? map[item.id] : null;
    if (!entry || typeof entry !== "object" || Object.keys(entry).some(key => !["sid", "variables"].includes(key)) ||
        typeof entry.sid !== "string" || !contentPattern.test(entry.sid) || !Array.isArray(entry.variables) ||
        entry.variables.length < 1 || entry.variables.length > 3 ||
        !entry.variables.every(name => supported.includes(name)) || new Set(entry.variables).size !== entry.variables.length ||
        !entry.variables.includes("body")) return [];
    const optOut = entry.variables.filter(name => name.startsWith("unsubscribe")).length;
    if (optOut !== (purposeOf(item) === "marketing" ? 1 : 0)) return [];
    return [[item.id, entry]];
  }));
}

export function twilioConfig(env, channel) {
  if (!Object.hasOwn(vars, channel)) return;
  const auth = credentials(env), service = env[vars[channel]];
  const optOut = String(env.TWILIO_ADVANCED_OPT_OUT_CHANNELS ?? "").split(",").map(value => value.trim());
  if (!auth || !servicePattern.test(service ?? "") || !optOut.includes(channel)) return;
  // SMS uses an SMS-only service. RCS and WhatsApp additionally pin the To channel below.
  if (channel === "sms" && [env.TWILIO_RCS_SERVICE_SID, env.TWILIO_WHATSAPP_SERVICE_SID].includes(service)) return;
  const templates = channel === "sms" ? null : contentTemplates(env, channel);
  if (templates && !templates.size) return;
  return { ...auth, service, templates };
}
const singleLine = value => value.replace(/\s+/g, " ").trim();
const templateVariables = (item, entry) => {
  const unsubscribeLine = item.unsubscribeUrl ? "\n\nUnsubscribe: " + item.unsubscribeUrl : "";
  const body = unsubscribeLine && item.text.endsWith(unsubscribeLine) ? item.text.slice(0, -unsubscribeLine.length) : item.text;
  const url = item.unsubscribeUrl ? new URL(item.unsubscribeUrl) : null;
  const values = {
    subject: singleLine(item.subject),
    body: singleLine(body),
    unsubscribeUrl: item.unsubscribeUrl,
    unsubscribePath: url ? url.pathname.slice(1) + url.search : undefined,
  };
  const variables = entry.variables.map(name => values[name]);
  if (variables.some(value => !value || value.length > 1600)) return;
  return Object.fromEntries(variables.map((value, i) => [String(i + 1), value]));
};

export function prepareTwilio(env, item) {
  const config = twilioConfig(env, item.channel);
  if (!config) return { status: 403 };
  const { channel, purpose, destination, text, unsubscribeUrl } = item;
  const recipient = channel === "sms" ? destination : channel + ":" + destination;
  const form = new URLSearchParams({ To: recipient, MessagingServiceSid: config.service });
  if (channel === "sms") {
    if (purpose === "marketing" && (!unsubscribeUrl || !text.includes(unsubscribeUrl))) return { status: 422 };
    form.set("Body", text);
  } else {
    const template = config.templates.get(item.occasion);
    if (!template) return { status: 403 };
    const variables = templateVariables(item, template);
    if (!variables) return { status: 422 };
    form.set("ContentSid", template.sid);
    form.set("ContentVariables", JSON.stringify(variables));
  }
  return { url: `https://api.twilio.com/2010-04-01/Accounts/${config.account}/Messages.json`,
    authorization: config.authorization, form };
}

export async function sendTwilio(request, fetcher = fetch) {
  try {
    const result = await fetcher(request.url, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(7500),
      headers: { authorization: request.authorization, "content-type": "application/x-www-form-urlencoded" },
      body: request.form,
    });
    if (!result.ok) {
      await result.body?.cancel().catch(() => {});
      if ([401, 403].includes(result.status)) return { state: "rejected", status: 403 };
      if (result.status === 429) return throttled(result);
      if ([400, 404, 410, 413, 422].includes(result.status)) return { state: "rejected", status: 422 };
      return { state: "unknown" };
    }
    const data = await readJson(result, 16384);
    if (!data || typeof data.sid !== "string" || !messagePattern.test(data.sid)) return { state: "unknown" };
    if (["failed", "undelivered", "canceled"].includes(data.status)) return { state: "rejected", status: 422 };
    return { state: "accepted", providerId: data.sid };
  } catch { return { state: "unknown" }; }
}
