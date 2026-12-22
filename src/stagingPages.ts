// The staging site's own pages and marker (src/staging.ts): the box for the private link, saved emails, scheduled jobs
// and sample data. Plain server-made HTML, with scripts only on the link's page and the sample data page; every value
// goes through esc. Kept free of imports, like src/hosts.ts.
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
[hidden]{display:none!important}
.problem{color:light-dark(#a3221b,#ffa39c);font-weight:600}
input+.problem{margin:6px 0 0}
ul{list-style:none;margin:20px 0;padding:0;border-top:1px solid light-dark(#d5dae2,#2a313d)}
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

export const linkPage = ({ next, release, problem, script }: { next: string; release: string | null; problem?: string; script?: string }) => shell("Staging site", `
<p>This is a private test copy of the Strangers Coffee site, with made-up data.</p>
<p id="opening" role="status" hidden>Opening staging…</p>
<form id="open" method="post" action="/staging/door"><input type="hidden" name="next" value="${esc(next)}">
<p>Open it with your private link, or paste the link here.</p>
<label for="link">Private link</label><input id="link" name="link" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" required${problem ? ' aria-invalid="true" aria-describedby="problem"' : ""}>
${problem ? `<p class="problem" id="problem" role="alert">${esc(problem)}</p>` : ""}
<div><button>Open staging</button></div></form>
${script ? `<script src="${esc(script)}"></script>` : ""}`, release ? `<meta name="sc-release" content="${esc(release)}">` : "");

export const openScript = `// The private link's page: takes the key out of the address bar at once, then sends it.
(() => {
  const form = document.getElementById("open");
  function open() {
    const key = location.hash.slice(1);
    if (!key) return;
    history.replaceState(null, "", location.pathname);
    form.hidden = true;
    document.getElementById("opening").hidden = false;
    form.link.value = key;
    form.submit();
    form.link.value = "";
  }
  addEventListener("hashchange", open);
  open();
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

/* Sample data (src/stagingSeed.ts). The one page here with a script: it asks for one step after another. */

export interface SeedShown { phase: "clearing" | "filling" | "done"; unit: number; total: number; label: string; at: number }

export const dataPage = (seed: SeedShown | null, minimum: number, people: { name: string; username: string; what: string }[], businesses: { name: string; username: string; what: string }[]) => {
  const again = !!seed, part = seed && seed.phase !== "done";
  const accounts = (rows: typeof people) => `<ul>${rows.map(r => `<li><strong>${esc(r.username)}</strong> <small>${esc(r.name)} · ${esc(r.what)}</small></li>`).join("")}</ul>`;
  return shell("Sample data", `
<p>Made-up people, businesses and records, so every page of staging has something to show. None of it is real, and nothing is sent.</p>
${part ? `<p role="status"><strong>The last fill stopped part way.</strong> Continue to finish it, or start again below.</p><p><button type="button" id="continue">Continue</button></p>`
    : seed ? `<p role="status"><strong>Filled ${esc(when(seed.at))}.</strong> Dates are counted from that day, so start again when it feels old.</p>` : ""}
<form id="seed" data-again="${again ? 1 : 0}">
${again ? "<h2>Start again</h2><p>This clears everything on staging, including anything added by hand, and fills it afresh. Accounts made by hand stay, yours included.</p>" : ""}
<label for="password">One password for all the sample people</label>
<input id="password" name="password" type="password" autocomplete="new-password" required minlength="${minimum}" maxlength="128" aria-describedby="rule">
<p id="rule"><small>At least ${minimum} characters. Everyone below, staff and businesses, signs in with it.</small></p>
${again ? '<label class="check"><input id="sure" type="checkbox" required> <span>Clear everything on staging except accounts made by hand</span></label>' : ""}
<div><button id="go">${again ? "Start again" : "Fill with sample data"}</button></div></form>
<div id="working" hidden><p id="now" role="status"></p><progress id="bar" max="1" value="0" aria-label="Progress"></progress><p><small>It takes a minute or two. Keep this page open.</small></p></div>
<p id="problem" class="problem" role="alert" hidden></p><p id="retry" hidden><button type="button">Try again</button></p>
<p id="done" role="status" hidden><strong>Done.</strong> Sign in as any of the people below, with the password you chose.</p>
<h2>Staff</h2>${accounts(people)}<h2>Wholesale businesses</h2>${accounts(businesses)}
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
  function progress(state) {
    $("now").textContent = state.phase === "clearing" ? "Clearing" : state.label;
    $("bar").value = state.phase === "clearing" ? 0 : state.unit / state.total;
  }
  let running = false;
  async function run(first) {
    if (running) return;
    running = true;
    show("problem", false); show("retry", false); show("done", false); show("working", true);
    for (const button of document.querySelectorAll("button")) button.disabled = true;
    try {
      let state = first ? await post(first) : null, missed = 0;
      if (state) show("seed", false);
      while (!state || state.phase !== "done") {
        if (state) progress(state);
        try { state = await post({ action: "step" }); missed = 0; }
        catch (error) {
          // A lost answer, or the step before it still finishing: the next one carries on from what was saved.
          const passing = !error.status || error.code === "seed_busy" || error.status === 503;
          if (!passing || ++missed > 25) throw error;
          await wait(3000);
        }
      }
      if ($("continue")) $("continue").closest("p").hidden = true;
      show("seed", false); show("done", true);
    } catch (error) {
      $("problem").textContent = error.message; show("problem", true);
      show("retry", $("seed").hidden || !first);
    }
    show("working", false);
    for (const button of document.querySelectorAll("button")) button.disabled = false;
    running = false;
  }
  $("seed").addEventListener("submit", event => {
    event.preventDefault();
    const password = $("password").value;
    $("password").value = "";
    run({ action: "start", password, ...($("seed").dataset.again === "1" ? { again: true } : {}) });
  });
  $("retry").addEventListener("click", () => run());
  if ($("continue")) $("continue").addEventListener("click", () => { show("seed", false); run(); });
})();
`;

/* The marker at the top of every page. The page starts below it (space is kept above <body>, whatever the body's own
   padding or layout), so it scrolls away with the page and covers nothing. */

export const stripHtml = (o: { staff: string; rota: string; admin: string; wholesale: string; shop: string }) =>
  `<div id="sc-staging" role="navigation" aria-label="Staging site"><strong>Staging: made-up data, nothing is sent</strong><span>${[
    ["Diary", o.staff + "/"], ["Orders", o.staff + "/orders"], ["Rota", o.rota + "/"], ["Admin", o.admin + "/"],
    ["Wholesale", o.wholesale + "/"], ["Shop", o.shop + "/"], ["Emails", o.staff + "/staging/outbox"],
  ].map(([label, href]) => `<a href="${esc(href)}">${label}</a>`).join("")}</span></div>`;

// Bars the site pins to the top of the screen. They start below the marker and move up as it scrolls away, as they
// would if it were part of the page. A bar pinned with position:sticky does this by itself. Add a new pinned bar here
// (test/staging.e2e.test.mjs fails if one covers the marker).
const pinned = ":is(.appbar, .sidebar, header.top)";

export const stripCss = `/* The staging marker (src/stagingPages.ts). */
#sc-staging { display: none; }
@media not print {
  html { --staging-strip: 34px; padding-top: var(--staging-strip) !important; min-height: calc(100dvh + var(--staging-strip)) !important; box-sizing: border-box !important; }
  #sc-staging { all: initial; box-sizing: border-box; position: absolute; top: 0; left: 0; width: 100%; height: var(--staging-strip); overflow: hidden; display: flex; align-items: center; gap: 14px;
    padding: 0 max(12px, env(safe-area-inset-right)) 0 max(12px, env(safe-area-inset-left)); font: 13px/18px system-ui, -apple-system, "Segoe UI", sans-serif; white-space: nowrap; color: #3a2a00; background: #ffd978; }
  #sc-staging strong { font-weight: 600; }
  #sc-staging span { display: flex; min-width: 0; overflow-x: auto; scrollbar-width: none; }
  #sc-staging a { all: unset; box-sizing: border-box; padding: 5px 7px; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
  #sc-staging a:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; border-radius: 4px; }
  @media (max-width: 767px) {
    html { --staging-strip: calc(52px + env(safe-area-inset-top, 0px)); }
    #sc-staging { flex-direction: column; align-items: stretch; justify-content: flex-end; gap: 0; }
    #sc-staging a { padding: 5px 4px; font-size: 12px; }
    #sc-staging a:first-child { padding-left: 0; }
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
