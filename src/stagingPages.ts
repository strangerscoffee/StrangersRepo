// The staging site's own pages and marker (src/staging.ts): the sign-in form that opens it, saved emails,
// scheduled jobs and sample data. Plain server-made HTML, with scripts only on the sign-in form (Show) and the sample
// data page; every value goes through esc. Kept free of imports, like src/hosts.ts.
export interface SavedEmail {
  id: string; at: number; from: string; to: string[]; subject: string; replyTo?: string; html?: string; text?: string; attachments: string[];
}
export interface JobRow { id: string; status: string; finished_at: number }

const esc = (value: unknown) => String(value ?? "").replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const when = (at: number) => new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" }).format(at);

const style = `:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:light-dark(#17212f,#f0f3f8);background:light-dark(#f4f6f9,#0b0e13)}
main{max-width:720px;margin:0 auto;padding:28px 20px 48px}
h2{margin:28px 0 8px;font-size:18px;line-height:1.3}
h3{margin:20px 0 8px;font-size:16px}
h1{margin:0 0 8px;font-size:24px;line-height:1.25;overflow-wrap:anywhere}
p{margin:0 0 16px}
a{color:light-dark(#1d4f91,#9cc4ff)}
label{display:block;margin:20px 0 6px;font-weight:600}
input,button{font:inherit;min-height:44px;border-radius:10px;padding:8px 14px}
input{width:100%;max-width:360px;border:1px solid light-dark(#8a94a3,#6b7687);background:light-dark(#fff,#141922);color:inherit}
button{margin:14px 8px 0 0;border:0;font-weight:600;color:light-dark(#fff,#0b0e13);background:light-dark(#1d4f91,#9cc4ff);cursor:pointer}
button:disabled{opacity:.55;cursor:default}
progress{width:100%;max-width:360px;height:12px;accent-color:light-dark(#1d4f91,#9cc4ff)}
.check{display:flex;gap:10px;align-items:flex-start;max-width:46em;font-weight:400}
.check input{flex:none;width:22px;min-height:22px;height:22px;margin:1px 0 0}
.shown{display:flex;max-width:360px;gap:8px}
.shown button{flex:none;margin:0;min-width:72px;color:light-dark(#1d4f91,#9cc4ff);background:light-dark(#e4eaf2,#1f2733)}
[hidden]{display:none!important}
.problem{color:light-dark(#a3221b,#ffa39c);font-weight:600}
.shown+.problem{margin:10px 0 0}
ul{list-style:none;margin:8px 0 20px;padding:0;border-top:1px solid light-dark(#d5dae2,#2a313d)}
li{border-bottom:1px solid light-dark(#d5dae2,#2a313d);padding:12px 0;overflow-wrap:anywhere}
li a{display:block;font-weight:600}
small,dt{color:light-dark(#4b5768,#aab4c3)}
dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 14px;margin:0 0 20px}
dd{margin:0;overflow-wrap:anywhere}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit;margin:0;padding:16px;border-radius:10px;background:light-dark(#fff,#141922)}`;

const shell = (title: string, body: string, head = "") => `<!DOCTYPE html>
<html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow">
${head}<title>${esc(title)} · Strangers staging</title><style>${style}</style></head><body><main><h1>${esc(title)}</h1>${body}</main></body></html>`;

export const noticePage = (title: string, message: string) => shell(title, message ? `<p>${esc(message)}</p>` : "");

export const doorPage = ({ next, release, problem, username = "" }: { next: string; release: string | null; problem?: string; username?: string }) => shell("Strangers staging", `
<p>A private test copy of the Strangers Coffee site, with made-up data. Sign in to open it.</p>
<form method="post" action="/staging/door"><input type="hidden" name="next" value="${esc(next)}">
<label for="username">Username</label><input id="username" name="username" type="text" value="${esc(username)}" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="64" required>
<label for="password">Password</label><div class="shown"><input id="password" name="password" type="password" autocomplete="current-password" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="64" required${problem ? ' aria-invalid="true" aria-describedby="problem"' : ""}>
<button type="button" id="show" aria-controls="password" aria-pressed="false" aria-label="Show password" hidden>Show</button></div>
${problem ? `<p class="problem" id="problem" role="alert">${esc(problem)}</p>` : ""}
<div><button>Sign in</button></div></form>
<script src="/staging/door.js"></script>`, release ? `<meta name="sc-release" content="${esc(release)}">` : "");

export const doorScript = `(() => {
  const password = document.getElementById("password"), show = document.getElementById("show");
  show.hidden = false;
  show.addEventListener("click", () => {
    const on = password.type === "password";
    password.type = on ? "text" : "password";
    show.textContent = on ? "Hide" : "Show";
    show.setAttribute("aria-label", on ? "Hide password" : "Show password");
    show.setAttribute("aria-pressed", String(on));
  });
  password.form.addEventListener("submit", () => {
    // Always sent as a password, so the browser offers to save it.
    password.type = "password";
    // The part of the page asked for (#orders): only the browser knows it, and it keeps it through the redirect.
    password.form.action = "/staging/door" + location.hash;
  });
})();
`;

export const outboxPage = (emails: SavedEmail[]) => shell("Emails", `
<p>Emails staging would have sent. Nothing here was sent to anyone. The newest 200 are listed, and each is kept for 30 days.</p>
${emails.length ? `<ul>${emails.map(m => `<li><a href="/staging/outbox/${esc(m.id)}">${esc(m.subject)}</a><small>To ${esc(m.to.join(", "))} · ${esc(when(m.at))}</small></li>`).join("")}</ul>` : "<p>No emails yet.</p>"}
<p><a href="/staging/jobs">Run the scheduled jobs</a> · <a href="/staging/data">Sample data</a></p>`);

// Links in the text version can be followed, to try sign-in links and invitations.
const linked = (text: string) => text.split(/(https:\/\/[^\s<>"]+)/).map((part, i) => i % 2 ? `<a href="${esc(part)}" rel="noreferrer">${esc(part)}</a>` : esc(part)).join("");

export const messagePage = (m: SavedEmail) => shell(m.subject, `
<dl><dt>To</dt><dd>${esc(m.to.join(", "))}</dd><dt>From</dt><dd>${esc(m.from)}</dd>${m.replyTo ? `<dt>Reply to</dt><dd>${esc(m.replyTo)}</dd>` : ""}
<dt>Saved</dt><dd>${esc(when(m.at))}</dd>${m.attachments.length ? `<dt>Attached</dt><dd>${esc(m.attachments.join(", "))}</dd>` : ""}</dl>
${m.html ? `<p><a href="/staging/outbox/${esc(m.id)}/html" target="_blank" rel="noopener">See it as designed</a></p>` : ""}
<pre>${linked(m.text || "")}</pre><p style="margin-top:20px"><a href="/staging/outbox">All emails</a></p>`);

export const jobsPage = (jobs: Record<string, { label: string }>, at: number, rows: JobRow[]) => shell("Scheduled jobs", `
<p>Staging has no timer. These run the jobs once, now. Emails go to <a href="/staging/outbox">Emails</a>.</p>
${at ? `<p role="status"><strong>Ran ${esc(when(at))}.</strong></p><ul>${rows.map(r => `<li>${esc(r.id)} <small>${esc(r.status === "failure" ? "didn't finish" : r.status === "skipped" ? "nothing to do" : "done")}</small></li>`).join("")}</ul>` : ""}
<form method="post" action="/staging/jobs">${Object.entries(jobs).map(([id, job]) => `<button name="job" value="${esc(id)}">${esc(job.label)}</button>`).join("")}<button name="job" value="">Run all of them</button></form>`);

/* Sample data (src/stagingSeed.ts). Its script asks for one step after another. An empty staging site, or one whose
   filling was cut short, starts by itself and then goes on to the page asked for. */

export interface SeedShown { phase: "clearing" | "filling" | "done"; unit: number; total: number; label: string; at: number; failed?: true }
interface Person { name: string; username: string; what: string }

/** `admin`: staging's own, who can fill it. Everyone else just gets the list of who to sign in as. */
export const dataPage = (seed: SeedShown | null, admin: boolean, next: string, people: Person[], businesses: Person[]) => {
  const filled = seed?.phase === "done";
  const accounts = (rows: Person[]) => `<ul>${rows.map(r => `<li><strong>${esc(r.username)}</strong> <small>${esc(r.name)} · ${esc(r.what)}</small></li>`).join("")}</ul>`;
  const who = `<h2>Who you can sign in as</h2><p>Everyone here has the same password as staging itself. Sign out first, then use one of these usernames.</p>
<h3>Staff</h3>${accounts(people)}<h3>Wholesale businesses</h3>${accounts(businesses)}`;
  if (!admin) return shell("Sample data", `<p>${filled ? "Made-up people, businesses and records. To start it all again, sign in as <strong>strangers</strong>." : "Staging has no sample data yet. Sign in as <strong>strangers</strong> to add it."}</p>${who}`);
  return shell(filled ? "Sample data" : "Getting staging ready", `
<div id="working" data-next="${esc(next)}" data-start="${filled ? "" : seed ? "step" : "start"}"${filled ? " hidden" : ""}><p>Adding made-up people, orders and records. It usually takes less than a minute. Keep this page open: the site opens by itself when it's done.</p>
<p id="now" role="status">Starting</p><progress id="bar" max="1" value="0" aria-label="Progress"></progress></div>
<p id="problem" class="problem" role="alert" hidden></p><p id="retry" hidden><button type="button">Try again</button> <a id="leave" href="${esc(next)}">Open staging as it is</a></p>
${filled ? `<p>Made-up people, businesses and records, so every page of staging has something to show. None of it is real, and nothing is sent.</p>
<p>Filled ${esc(when(seed.at))}. Dates are counted from that day, so start again when it feels old.</p>` : ""}
<form id="again"${filled ? "" : " hidden"}><h2>Start again</h2><p>This clears everything on staging, including anything added by hand, and fills it afresh. The staging login and accounts made by hand stay.</p>
<label class="check"><input type="checkbox" required> <span>Clear everything on staging and fill it again</span></label>
<div><button>Start again</button></div></form>
${who}
<p><a href="/staging/outbox">Emails</a> · <a href="/staging/jobs">Scheduled jobs</a></p>
<script src="/staging/data.js"></script>`);
};

export const dataScript = `// Sample data on staging: one small step after another until the server says it's done.
(() => {
  const $ = id => document.getElementById(id), show = (id, on) => { $(id).hidden = !on; };
  const post = async body => {
    const res = await fetch("/staging/data", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) throw Object.assign(new Error(data && data.message || "Staging didn't answer. Try again."), { code: data && data.code, status: res.status });
    return data;
  };
  const wait = ms => new Promise(done => setTimeout(done, ms));
  let first = null; // what to ask for before the steps
  async function run() {
    show("problem", false); show("retry", false); show("working", true);
    show("again", false);
    let missed = 0;
    try {
      for (;;) {
        try {
          const state = await post(first || { action: "step" });
          first = null; missed = 0;
          if (state.phase === "done") return location.replace($("working").dataset.next + location.hash);
          $("now").textContent = state.phase === "clearing" ? "Clearing" : state.label;
          $("bar").value = state.phase === "clearing" ? 0 : state.unit / state.total;
        } catch (error) {
          // A lost answer, or the step before it still finishing: the next one carries on from what was saved.
          const passing = !error.status || error.code === "seed_busy" || error.status === 503;
          if (!passing || ++missed > 25) throw error;
          await wait(3000);
        }
      }
    } catch (error) {
      $("problem").textContent = error.message;
      show("leave", !!error.status); // with no answer at all there is nothing to open
      show("problem", true); show("retry", true); show("again", true); show("working", false);
    }
  }
  $("retry").addEventListener("click", run);
  $("again").addEventListener("submit", event => { event.preventDefault(); first = { action: "start", again: true }; run(); });
  const start = $("working").dataset.start;
  if (start) { first = start === "start" ? { action: "start" } : null; run(); }
})();
`;

/* The marker at the top of every page. The page starts below it (space is kept above <body>, whatever the body's own
   padding or layout), so it scrolls away with the page and covers nothing. */

/** `site` is staging's address: whole links, so nothing that moves a page's own links changes them. */
export const stripHtml = (site: string) =>
  `<div id="sc-staging" role="navigation" aria-label="Staging site"><strong>Staging: made-up data, nothing is sent</strong><span>${[
    ["Diary", "/"], ["Orders", "/orders"], ["Rota", "/rota/"], ["Admin", "/admin"],
    ["Wholesale", "/wholesale/"], ["Shop", "/shop/"], ["Emails", "/staging/outbox"], ["Logins", "/staging/data"],
  ].map(([label, path]) => `<a href="${esc(site + path)}">${label}</a>`).join("")}</span></div>`;

/** On the ordering site's sign-in, where staging's own username doesn't work. */
export const tradeHint = (site: string) =>
  `<p class="sc-staging-hint">On staging, sign in as <strong>larkspur.hotel</strong> with staging’s password. <a href="${esc(site)}/staging/data">More businesses</a></p>`;

// Bars the site pins to the top of the screen. They start below the marker and move up as it scrolls away, as they
// would if it were part of the page. A bar pinned with position:sticky does this by itself. Add a new pinned bar here
// (test/staging.e2e.test.mjs fails if one covers the marker).
const pinned = ":is(.appbar, .sidebar, header.top)";

export const stripCss = `/* The staging marker (src/stagingPages.ts). */
#sc-staging { display: none; }
.sc-staging-hint { margin: 0 0 20px; padding: 10px 14px; border-radius: 12px; font-size: 14px; line-height: 1.5; color: #3a2a00; background: #ffd978; }
.sc-staging-hint a { color: inherit; text-decoration: underline; text-underline-offset: 2px; }
@media (prefers-color-scheme: dark) { .sc-staging-hint { color: #ffe3a1; background: #3d2e06; } }
@media not print {
  html { --staging-strip: 34px; padding-top: var(--staging-strip) !important; min-height: calc(100dvh + var(--staging-strip)) !important; box-sizing: border-box !important; }
  #sc-staging { all: initial; box-sizing: border-box; position: absolute; top: 0; left: 0; width: 100%; height: var(--staging-strip); overflow: hidden; display: flex; align-items: center; gap: 14px;
    padding: 0 max(12px, env(safe-area-inset-right)) 0 max(12px, env(safe-area-inset-left)); font: 13px/18px system-ui, -apple-system, "Segoe UI", sans-serif; white-space: nowrap; color: #3a2a00; background: #ffd978; }
  body.sc-page > #sc-staging { top: calc(-1 * var(--staging-strip)); } /* measured from <body>, which these pages position */
  #sc-staging strong { font-weight: 600; }
  #sc-staging span { display: flex; min-width: 0; overflow-x: auto; scrollbar-width: none; }
  #sc-staging a { all: unset; box-sizing: border-box; padding: 5px 7px; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
  #sc-staging a:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; border-radius: 4px; }
  @media (max-width: 767px) {
    html { --staging-strip: calc(52px + env(safe-area-inset-top, 0px)); }
    #sc-staging { flex-direction: column; align-items: stretch; justify-content: flex-end; gap: 0; }
    #sc-staging a { padding: 5px 4px; font-size: 12px; }
    #sc-staging a:first-child { padding-left: 0; }
    #sc-staging a:last-child { position: absolute; right: max(8px, env(safe-area-inset-right)); bottom: 25px; padding-bottom: 3px; } /* beside the words, as the row is full */
  }
  @media (prefers-color-scheme: dark) { #sc-staging { color: #ffe3a1; background: #3d2e06; } }
  html body ${pinned} { animation: sc-below-strip linear both !important; animation-timeline: scroll(root) !important; animation-range: 0 var(--staging-strip) !important; animation-composition: add !important; }
  @media (min-width: 1024px) { html body header.top { animation: none !important; } } /* not pinned at this size */
  /* A browser without scroll timelines keeps the bar that much lower instead of letting it cover the marker. */
  @supports not (animation-timeline: scroll()) {
    html body ${pinned} { animation: none !important; margin-top: var(--staging-strip) !important; }
    @media (min-width: 1024px) { html body header.top { margin-top: 0 !important; } }
  }
}
@keyframes sc-below-strip { from { margin-top: var(--staging-strip); } to { margin-top: 0; } }
`;
