"use strict";
// The week strip is one keyboard stop. Keep this listener independent of the
// session and the roster so replacing the view never holds old records alive.
document.addEventListener("keydown", event => {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      !["ArrowLeft","ArrowRight","Home","End"].includes(event.key) ||
      !event.target.matches?.("#peopleSchedule .ps-week [data-act='ps-day']")) return;
  const buttons = [...event.target.parentElement.querySelectorAll("button")];
  const index = buttons.indexOf(event.target);
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 :
    (index + (event.key === "ArrowLeft" ? -1 : 1) + buttons.length) % buttons.length;
  event.preventDefault();
  buttons[next].focus();
  buttons[next].click();
});

// Admin owns the weekly overview. The existing rota owns the editors, publication
// review and leave forms so all changes pass through exactly the same checks.
window.AdminPeople = function ({ html, svg, api, put, openSheet, closeSheet, reload, links, active }) {
  const { londonToday, londonNow, addDays, monday, dOf } = SC;
  const fmt = (date, options) => dOf(date).toLocaleDateString("en-GB", { timeZone: "UTC", ...options });
  const weekRange = days => {
    const start = days[0], end = days[6];
    const year = start.slice(0, 4) === end.slice(0, 4) ? undefined : "numeric";
    const month = start.slice(0, 7) === end.slice(0, 7) ? undefined : "long";
    return fmt(start, { day: "numeric", month, year }) + " – " + fmt(end, { day: "numeric", month: "long", year: "numeric" });
  };
  const jump = (service, hash) => {
    const url = new URL(links()[service] || (service === "rota" ? "/rota/" : "/"), location.href);
    if (!["https:", "http:"].includes(url.protocol)) throw new Error("Check the staff workspace address.");
    url.hash = hash;
    return url.href;
  };
  const rota = hash => jump("rota", hash);
  const editShift = s => rota("week/" + s.day + "/shift/" + encodeURIComponent(s.id));
  const shiftCount = n => n + (n === 1 ? " shift" : " shifts");
  const dayLabel = day => fmt(day, {weekday:"long", day:"numeric", month:"short"});
  const avatar = n => html`<span class="ps-avatar" aria-hidden="true">${n.trim().split(/\s+/).slice(0, 2).map(s => s[0]).join("").toUpperCase()}</span>`;
  const status = (label, tone = "") => html`<span class="ps-status ${tone}">${label}</span>`;
  const tabs = page => html`<nav class="ps-tabs" aria-label="People sections">
    <a href="#schedule" aria-current="${page === "schedule" ? "page" : "false"}">Rota</a>
    <a href="#people" aria-current="${page === "people" ? "page" : "false"}">Team</a>
    <a href="${rota("leave-admin")}">Leave</a>
    <button type="button" data-act="ps-training" aria-haspopup="dialog">Training</button>
    <a href="#payment-hub/reconciliation?tool=payroll">Payroll</a>
    ${page !== "schedule" && html`<a href="#sickness" aria-current="${page === "sickness" ? "page" : "false"}">Sickness</a>`}
  </nav>`;

  // Keep only display preferences across refreshes. The roster stays in the current
  // page and is removed with it on sign-out, navigation or a change of account.
  let selected = "", filter = "";
  async function view(read) {
    const today = londonToday(), requested = selected || today;
    const [week, requests, { shiftPresence }] = await Promise.all([
      read("/api/rota/week?start=" + monday(requested)),
      read("/api/rota/requests").catch(() => null),
      import("../shared/shift-presence.js"),
    ]);
    if (!active()) return html``;
    const { days, people, sites, shifts, timeOff, published, changesSincePublish } = week;
    if (days?.length !== 7 || !days.includes(requested) || !Array.isArray(shifts) || !Array.isArray(people)
        || !Array.isArray(sites) || !Array.isArray(timeOff)) throw new Error("Couldn’t verify the selected rota.");
    const now = londonNow(), thisWeek = days.includes(today);
    if (!thisWeek && filter === "working") filter = "";
    const names = new Map(people.map(p => [p.id, p.name]));
    const siteNames = new Map(sites.map(s => [s.id, s.name]));
    const activePeople = new Set();
    const open = shifts.filter(s => !s.userId);
    const settled = published && !changesSincePublish;
    const records = shifts.map(s => {
      const spans = shiftPresence(s, timeOff);
      const working = s.day === today && spans.some(t => t.from <= now && now < t.until);
      if (working) activePeople.add(s.userId);
      const amended = s.actualStart != null && s.actualEnd != null;
      const start = amended ? s.actualStart : s.start, end = amended ? s.actualEnd : s.end;
      const absent = s.userId && (spans.length !== 1 || spans[0].from !== start || spans[0].until !== end);
      return { s, start, end, working, absent };
    }).sort((a, b) => a.s.day.localeCompare(b.s.day) || a.start.localeCompare(b.start) || a.s.site.localeCompare(b.s.site));
    const review = records.filter(r => !r.s.userId || r.absent)
      .sort((a, b) => Number(a.s.day < today) - Number(b.s.day < today));
    const byDay = days.map(day => {
      const daily = records.filter(r => r.s.day === day);
      return {day, daily, gaps:daily.filter(r => !r.s.userId || r.absent).length};
    });
    const row = ({ s, start, end, working, absent }) => {
      const name = s.userId ? names.get(s.userId) || "Assigned shift" : "Open shift";
      const notes = [siteNames.get(s.site) || s.site, start + " – " + end, s.job === "opens" ? "Opens" : s.job === "closes" ? "Closes" : "",
        s.adjusted ? "Amended" : "", absent && working ? "Partial absence" : ""].filter(Boolean);
      const flag = !s.userId ? status("Open", "warn") : working ? status(settled ? "On shift" : "Scheduled", "ok") :
        absent ? status("Check cover", "warn") : s.day < today || s.day === today && end <= now ? status("Ended") : status("Scheduled");
      return html`<a class="ps-row" href="${editShift(s)}" data-ps-state="${!s.userId ? "open" : working ? "working" : "assigned"}">
        ${s.userId ? avatar(name) : html`<span class="ps-avatar ps-open">${svg("user")}</span>`}
        <span class="ps-txt"><b>${name}</b><small>${notes.join(" · ")}</small></span>${flag}</a>`;
    };
    const summary = !published ? "Draft rota" : changesSincePublish ? "Published · " + changesSincePublish + " unsent " +
      (changesSincePublish === 1 ? "change" : "changes") : "Published";
    const leave = requests?.timeOff?.length;
    const nowLabel = settled ? "On shift now" : "Scheduled now";
    const firstMetric = thisWeek ? html`<button type="button" data-act="ps-filter" data-id="working" aria-controls="psDays" aria-pressed="${String(filter === "working")}"><span>${svg("people")}${nowLabel}</span><b>${activePeople.size}</b></button>` :
      html`<a href="${rota("week/" + week.week)}"><span>${svg("cal")}Total shifts</span><b>${shifts.length}</b></a>`;
    const assigned = shifts.length - open.length;
    const assignees = new Set(shifts.map(s => s.userId).filter(Boolean)).size;
    const scheduleURL = rota("week/" + week.week);
    return html`<section id="peopleSchedule" aria-label="People" data-week="${week.week}">
      <header class="ps-intro">
        <div><h1>People</h1><p>${weekRange(days)} · ${summary}</p></div>
        <div class="ps-actions">
          <a class="btn ps-outline" href="${rota("leave/request")}">${svg("cal")}Request leave</a>
          <a id="psAdd" class="btn" href="${rota("week/" + (filter === "working" ? today : requested) + "/add")}">${svg("plus")}Add shift</a>
        </div>
      </header>
      ${tabs("schedule")}
      <div class="ps-metrics">
        ${firstMetric}
        <button type="button" data-act="ps-filter" data-id="open" aria-controls="psDays" aria-pressed="${String(filter === "open")}"><span>${svg("clock")}Open shifts</span><b>${open.length}</b></button>
        <a href="${rota("requests")}"><span>${svg("cal")}Leave requests</span><b class="${leave == null ? "ps-unknown" : ""}">${leave ?? "Unavailable"}</b></a>
      </div>
      <div class="ps-layout">
      <section class="ps-panel" aria-labelledby="psTitle">
        <header><h2 id="psTitle">Weekly rota</h2>
          ${settled ? html`<a class="btn soft" href="${scheduleURL}">${svg("cal")}Open rota</a>` :
            html`<a class="btn soft" href="${rota("week/" + week.week + "/publish")}">${svg("ok")}${published ? "Publish changes" : "Publish rota"}</a>`}
        </header>
        <div class="ps-week" role="group" aria-label="Choose day">${byDay.map(({day, daily, gaps}) => html`
          <button type="button" data-act="ps-day" data-id="${day}" tabindex="${day === requested ? 0 : -1}" aria-controls="psDays"
            aria-label="${dayLabel(day) + ", " + shiftCount(daily.length) + (gaps ? ", " + gaps + " to check" : "")}"
            aria-pressed="${String(requested === day && !filter)}" aria-current="${day === today ? "date" : "false"}">
            <span>${fmt(day, { weekday: "short" })}</span><b>${Number(day.slice(-2))}</b>
            <small>${shiftCount(daily.length)}</small>${gaps > 0 && html`<i></i>`}
          </button>`)}</div>
        <div id="psDays" data-filter="${filter}">
          <div class="ps-filter-bar">
            <strong class="ps-show-open">Open shifts</strong>
            <strong class="ps-show-working">${nowLabel}</strong>
            <button type="button" data-act="ps-clear">Clear filter ${svg("x")}</button>
          </div>
          <div aria-live="polite" aria-atomic="false">
          ${!open.length && html`<p class="ps-empty ps-show-open">No open shifts on this rota.</p>`}
          ${!activePeople.size && html`<p class="ps-empty ps-show-working">No one scheduled right now.</p>`}
          ${byDay.map(({day, daily}) => {
            const visible = filter ? daily.some(r => filter === "open" ? !r.s.userId : r.working) : day === requested;
            return html`<section data-ps-day="${day}" class="ps-day ${visible ? "" : "ps-hide"}" aria-label="${dayLabel(day)}">
              <h3>${dayLabel(day)}<small>${shiftCount(daily.length)}</small></h3>
              ${daily.length ? daily.map(row) : html`<p class="ps-empty">No shifts for ${dayLabel(day)}.
                <a href="${rota("week/" + day + "/add")}">${svg("plus")}Add shift</a></p>`}
            </section>`;
          })}
          </div>
        </div>
        <div class="ps-controls">
          <button class="btn soft" type="button" data-act="ps-week" data-id="back" aria-label="Previous week">${svg("chev")}Previous</button>
          <button class="btn soft" type="button" data-act="ps-week" data-id="now">Today</button>
          <button class="btn soft" type="button" data-act="ps-week" data-id="next" aria-label="Next week">Next${svg("chev")}</button>
        </div>
      </section>
      <aside class="ps-panel ps-summary" aria-label="Weekly staffing">
        <h2>${thisWeek ? "This week" : "Week summary"}</h2>
        ${shifts.length ? html`<p class="ps-assigned"><b>${assigned} of ${shifts.length}</b> shifts assigned</p>
          <progress max="${shifts.length}" value="${assigned}" aria-label="Shifts assigned"></progress>
          <p class="ps-total">${assignees} team ${assignees === 1 ? "member" : "members"} · ${open.length} open</p>` :
          html`<p class="ps-empty">No shifts planned for this rota.</p>`}
        ${review.length > 0 && html`<h3>Check cover ${status(review.length, "warn")}</h3>
          ${review.slice(0, 3).map(({s,start,end}) => html`<a class="ps-gap" href="${editShift(s)}">
            <span class="ps-txt"><b>${fmt(s.day,{weekday:"short",day:"numeric"})} · ${start} – ${end}</b>
            <small>${siteNames.get(s.site) || s.site} · ${s.userId ? "Absence" : "Open shift"}</small></span>${svg("chev")}
          </a>`)}
          ${review.length > 3 && html`<a class="ps-extra" href="${scheduleURL}">See all in rota ${svg("external")}</a>`}`}
        <nav class="ps-links" aria-label="Rota tools">
          ${!settled && html`<a href="${scheduleURL}">Full rota${svg("external")}</a>`}
          <a href="${rota("requests")}">Review requests${svg("external")}</a>
          <a href="${rota("hours")}">Hours${svg("external")}</a>
          <a href="#sickness">Sickness${svg("chev")}</a>
        </nav>
      </aside>
      </div>
    </section>`;
  }

  async function training() {
    openSheet(html`<header class="account-sheet-header"><h2 id="sheetTitle">Team training</h2>
      <button type="button" class="btn soft" data-sheet="close" aria-label="Close">${svg("x")}</button></header>
      <div class="ps-training" id="psTraining" aria-busy="true" aria-live="polite"><p>Loading training records…</p></div>`,
      (name, btn) => {
        if (name === "person") {
          const next = "#people?person=" + encodeURIComponent(btn.dataset.id);
          closeSheet();
          if (location.hash !== next) location.hash = next;
        }
      });
    const body = document.getElementById("psTraining");
    try {
      const { people, topics } = await api("GET", "/api/admin/people");
      if (!body.isConnected || !active()) return;
      const rows = people.filter(p => p.active).map(p => ({
        p, completed: topics.filter(topic => p.training.topics.includes(topic)).length,
      })).sort((a, b) => a.completed - b.completed || Number(!!a.p.training.signedAt) - Number(!!b.p.training.signedAt) || a.p.name.localeCompare(b.p.name));
      const outstanding = rows.filter(r => r.completed < topics.length || !r.p.training.signedAt).length;
      put(body, html`<p>${outstanding} of ${rows.length} active staff have incomplete or unsigned training records.</p>
        <a class="btn soft" href="${jump("diary","staff")}">Kitchen Diary records${svg("external")}</a>
        ${rows.length > 0 && html`<div class="ps-training-filters">
          <label class="search">${svg("search")}<input type="search" placeholder="Search team" aria-label="Search team" autocomplete="off"></label>
          <label><input type="checkbox">Needs attention</label>
        </div>`}
        <p class="ps-match" role="status" hidden></p>
        ${rows.map(({p, completed}) => html`<button class="ps-row" type="button" data-sheet="person" data-id="${p.id}" data-complete="${String(completed === topics.length && !!p.training.signedAt)}">
          ${avatar(p.name)}<span class="ps-txt"><b>${p.name}</b><small>${completed} of ${topics.length} topics</small></span>
          ${completed < topics.length ? status("Incomplete", "warn") : p.training.signedAt ? status("Signed", "ok") : status("Unsigned", "warn")}
        </button>`)}`);
      body.removeAttribute("aria-live");
      const controls = body.querySelector(".ps-training-filters");
      if (!controls) body.querySelector("p").textContent = "No active staff to review.";
      else controls.addEventListener("input", () => {
        const query = controls.querySelector("input[type=search]").value.trim().toLowerCase();
        const pending = controls.querySelector("input[type=checkbox]").checked;
        let count = 0;
        for (const entry of body.querySelectorAll(".ps-row")) {
          entry.hidden = (pending && entry.dataset.complete === "true") || !entry.querySelector("b").textContent.toLowerCase().includes(query);
          if (!entry.hidden) count++;
        }
        const matches = body.querySelector(".ps-match");
        matches.hidden = !query && !pending;
        matches.textContent = count ? count + (count === 1 ? " matching record" : " matching records") : "No matching training records.";
      });
    } catch {
      if (body.isConnected && active()) {
        put(body, html`<p>Couldn’t load training records.</p><button type="button" class="btn soft">Try again</button>`);
        body.querySelector("button").addEventListener("click", training, {once:true});
      }
    } finally { body.setAttribute("aria-busy", "false"); }
  }

  async function action(name, id) {
    if (!active()) return;
    if (name === "ps-training") return training();
    const root = document.getElementById("peopleSchedule");
    if (!root || root.closest('[aria-busy="true"]')) return;
    const today = londonToday();
    if (name === "ps-week") {
      selected = id === "now" ? "" : addDays(selected || today, id === "back" ? -7 : 7);
      filter = "";
      return reload();
    }
    const days = [...root.querySelectorAll("[data-ps-day]")];
    if (name === "ps-filter" && ["open", "working"].includes(id)) {
      filter = filter === id ? "" : id;
    } else if (name === "ps-clear") {
      filter = "";
    } else if (name === "ps-day" && days.some(d => d.dataset.psDay === id)) {
      selected = id === today ? "" : id;
      filter = "";
    } else return;
    const date = selected || today;
    if (!days.some(d => d.dataset.psDay === date)) return reload();
    days.forEach(d => d.classList.toggle("ps-hide", filter ? !d.querySelector('[data-ps-state="' + filter + '"]') : d.dataset.psDay !== date));
    root.querySelectorAll("[data-act='ps-day'],[data-act='ps-filter']").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.id === (filter || date))));
    for (const b of root.querySelectorAll("[data-act='ps-day']")) b.tabIndex = b.dataset.id === date ? 0 : -1;
    root.querySelector("#psDays").dataset.filter = filter;
    root.querySelector("#psAdd").href = rota("week/" + (filter === "working" ? today : date) + "/add");
    if (name === "ps-clear") root.querySelector(".ps-week [tabindex='0']").focus();
  }
  return { tabs, view, action };
};
