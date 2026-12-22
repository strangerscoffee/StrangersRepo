// /email/unsubscribe?t=<signed token>: the link at the foot of every rota email, which works without signing in.
// Opening it (GET) only asks, so a mail scanner that follows links can't unsubscribe anyone; the button (POST), or
// a mail app's one-tap unsubscribe (POST "List-Unsubscribe=One-Click", RFC 8058), turns that email off, or all.
import { audit } from "../audit";
import { Env } from "../http";
import { EMAIL_KINDS, isEmailKind, prefsOf, readUnsubscribe } from "./send";
import { FONT, colours, esc, wordmark } from "./blocks";

const LABEL: Record<string, string> = { published: "your shifts when a week is published", changed: "changes to your shifts", requests: "cover, pick-up and time off decisions", open: "open shifts you could take", weekly: "the managers' Monday summary", holiday: "holiday reminders and holiday added for extra hours" };

function page(title: string, body: string, status = 200): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Strangers Coffee - Emails</title></head><body style="margin:0;background:${colours.page};font-family:${FONT};color:${colours.text};">
<main style="max-width:480px;margin:48px auto;padding:0 16px;"><div style="background:${colours.surface};border:1px solid ${colours.line};border-radius:16px;padding:24px;">
${wordmark("ROTA")}
<h1 style="font-size:22px;margin:14px 0 8px;">${esc(title)}</h1>${body}</div></main></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
const button = (label: string, primary: boolean) =>
  `<button type="submit" style="font:inherit;font-weight:700;border:0;border-radius:99px;padding:13px 22px;margin:0 8px 8px 0;cursor:pointer;background:${primary ? colours.accent : colours.accentSoft};color:${primary ? colours.onAccent : colours.accentText};">${esc(label)}</button>`;

export async function handleUnsubscribe(req: Request, env: Env, url: URL): Promise<Response> {
  const form = req.method === "POST" ? await req.formData().catch(() => null) : null;
  const t = url.searchParams.get("t") || (form?.get("t") as string | null);
  const tok = await readUnsubscribe(env, t);
  const user = tok ? await env.DB.prepare("SELECT id, name, email_prefs FROM users WHERE id = ?").bind(tok.u).first<{ id: string; name: string; email_prefs: string }>() : null;
  if (!tok || !user) return page("This link doesn't work", `<p>It may have been copied wrongly. You can choose which emails you get in the rota, under <b>When I can work</b>.</p>`, 400);
  const kind = isEmailKind(tok.k) ? tok.k : null;
  if (req.method === "GET") {
    return page("Stop these emails?", `<p style="line-height:1.5;">${kind ? `Stop emails about <b>${esc(LABEL[kind])}</b>, or all rota emails?` : "Stop all rota emails?"}</p>
<form method="post" action="/email/unsubscribe"><input type="hidden" name="t" value="${esc(t)}">
${kind ? `<input type="hidden" name="only" value="1">${button("Stop these emails", true)}</form><form method="post" action="/email/unsubscribe"><input type="hidden" name="t" value="${esc(t)}">${button("Stop all rota emails", false)}` : button("Stop all rota emails", true)}</form>`);
  }
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  // One-tap unsubscribe from a mail app turns off just that email; the page's buttons say which.
  const oneTap = form?.get("List-Unsubscribe") === "One-Click";
  const only = kind && (oneTap || form?.get("only") === "1");
  const prefs = prefsOf(user.email_prefs);
  if (only) prefs[kind!] = false;
  else for (const k of Object.keys(EMAIL_KINDS) as (keyof typeof EMAIL_KINDS)[]) prefs[k] = false;
  await env.DB.prepare("UPDATE users SET email_prefs = ? WHERE id = ?").bind(JSON.stringify(prefs), user.id).run();
  await audit(env, "email_unsubscribed", user.name, `${user.name} unsubscribed from ${only ? `emails about ${LABEL[kind!]}` : "all rota emails"}`);
  return page("Done", `<p style="line-height:1.5;">You won't get ${only ? `emails about ${esc(LABEL[kind!])}` : "any rota emails"} any more. To turn them back on, open the rota and go to <b>When I can work</b>.</p>`);
}
