// The directory contains navigation metadata only. Private settings are read when their page opens.
window.AdminSettings = function ({html, svg, getAccount, getLinks, getLocked, nativeDetail, summaryText, groups}) {
  const topics = new Map(groups.flatMap(([, list]) => list.map(item => [item[0], item])));
  const normalise = text => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  let query = "", lastTopic = "", railScroll = 0;
  let membersById = new Map();
  const compact = matchMedia("(max-width:759px)");
  const versionMarker = document.querySelector('meta[name="sc-version"]')?.content || "";
  const releaseMarker = document.querySelector('meta[name="sc-release"]')?.content || "";
  const versionParts = /^(\d{4})\.(\d{2})\.(\d{2})\.(\d{2})(\d{2})$/.exec(versionMarker);
  let version = "";
  if (versionParts) {
    const [, year, month, day, hours, minutes] = versionParts;
    const iso = `${year}-${month}-${day}T${hours}:${minutes}:00.000Z`;
    const date = new Date(iso);
    if (Number.isFinite(+date) && date.toISOString() === iso) version = versionMarker;
  }
  const build = /^[0-9a-f]{40}$/i.test(releaseMarker) ? releaseMarker.slice(0, 8).toLowerCase() : "";
  const versionSummary = version ? "Version " + version : build ? "Build " + build : "Version unavailable";
  const action = (label, name, id = "") => html`<button class="btn sm soft" type="button" data-act="${name}" data-id="${id}">${label}</button>`;
  const row = (label, detail, control) => html`<div class="as-row"><span class="as-row-label"><b>${label}</b>${detail ? html`<span>${detail}</span>` : ""}</span>${control ? html`<span class="as-row-actions">${control}</span>` : ""}</div>`;
  const card = (title, body) => html`<section class="group glass as-card"><h3>${title}</h3>${body}</section>`;
  function account() {
    const me = getAccount();
    const signin = new URL("/signin", new URL(getLinks().diary, location.origin));
    const passkeys = new URL(signin);
    passkeys.searchParams.set("next", location.origin + location.pathname + "#settings/account");
    passkeys.hash = "passkeys";
    signin.hash = "change";
    return html`${card("Signed-in account", row(me.name, "Administrator"))}
      ${card("Sign-in methods", html`<a class="item as-link" href="${signin.href}"><span class="tx"><b>Change password</b></span>${svg("chev")}</a>
      <a class="item as-link" href="${passkeys.href}"><span class="tx"><b>Passkeys</b><span>Manage sign-in on your devices</span></span>${svg("chev")}</a>`)}`;
  }
  function about() {
    return html`<article class="group glass as-card as-about">
      <header><span class="brandmark" aria-hidden="true"></span><h3>Strangers Coffee Admin</h3></header>
      <footer aria-label="Version information">
        ${version || build ? html`<dl>
          ${version ? html`<div><dt>Version</dt><dd>${version}</dd></div>` : ""}
          ${build ? html`<div><dt>Build</dt><dd>${build}</dd></div>` : ""}
        </dl>` : html`<p>Version unavailable</p>`}
      </footer>
    </article>`;
  }
  async function detail(topic, read) {
    if (!topic || topic === "account") return account();
    if (topic === "about") return about();
    if (topic === "access" || topic === "notifications") {
      const {people, emailReady} = await read("/api/admin/settings/team");
      membersById = new Map(people.map(member => [member.id, member]));
      const members = topic === "access" ? people : people.filter(member => member.role !== "staff");
      const directory = card(topic === "access" ? "People" : "Monday summaries", members.length ? members.map(person =>
        row(person.name, topic === "access" ? (person.role[0].toUpperCase() + person.role.slice(1)) : summaryText(person),
          topic === "access" ? html`${action("Edit account", "settings-edit-person", person.id)} ${action("Wholesale access", "order-access", person.id)}` : action("Change", "summary", person.id))) : row("No eligible people", ""));
      if (topic === "access") return directory;
      return html`${card("Rota emails", row(emailReady ? "Email delivery is configured" : "Email delivery needs setup",
        `${people.filter(member => member.hasEmail).length} of ${people.length} active accounts have an email address.`,
        emailReady ? html`${action("Test email", "testemail")} ${action("Test weekly summary", "weeklytest")}` : ""))}${directory}`;
    }
    return nativeDetail(topic, read, {row, card, action});
  }
  const known = value => topics.has(value) ? value : "";
  async function view(value, read) {
    const topic = known(value);
    const [, title, icon, tone, description] = topics.get(topic || "account");
    let content, failed = false;
    try {
      content = await detail(topic, read);
    } catch (error) {
      failed = true;
      content = html`<div class="group glass as-card" role="alert">${row("Setting unavailable", error.message, action("Try again", "settings-retry"))}</div>`;
    }
    const ownHeading = ["sites","security","data","crm"].includes(topic) && !failed;
    return html`<div class="admin-settings" data-setting-page="${topic}" data-detail="${topic ? "open" : "closed"}">
      <section class="as-index" aria-label="Settings directory">
        <header class="as-index-head"><h1 tabindex="-1">Settings</h1></header>
        <label class="as-search">${svg("search")}<input id="adminSettingsSearch" type="search" aria-label="Search settings" placeholder="Search settings" value="${query}" maxlength="100"></label>
        <nav aria-label="Settings categories">${groups.map(([label, list]) => html`<section class="as-group" data-settings-group><h2>${label}</h2><div class="as-rows">${list.map(([id, name, glyph, tint]) => html`<a href="#settings/${id}" class="as-setting" data-setting="${id}" aria-current="${id === topic ? "page" : "false"}"><span class="as-icon" data-tone="${tint}">${svg(glyph)}</span>${id === "about" ? html`<span class="as-setting-about">${name}<small>${versionSummary}</small></span>` : html`<span>${name}</span>`}${id === "security" ? html`<span class="badge" data-locked-count hidden></span>` : ""}<span class="as-chevron">${svg("chev")}</span></a>`)}</div></section>`)}</nav>
        <p class="as-search-status" role="status"></p>
        <div class="as-empty" hidden><button class="btn soft" type="button" data-clear-settings>Clear search</button></div>
      </section>
      <section class="as-detail" aria-label="${title}"><a class="as-back" href="#settings">${svg("chev")}Settings</a>
        ${ownHeading ? "" : html`<header class="as-detail-head"><span class="as-detail-icon as-icon" data-tone="${tone}">${svg(icon)}</span><div><h2 tabindex="-1">${title}</h2>${topic === "about" ? "" : html`<p>${description}</p>`}</div></header>`}
        <div class="as-content">${content}</div>
      </section></div>`;
  }
  function navigating(topic) {
    const root = document.querySelector(".admin-settings");
    if (!root) return false;
    const index = root.querySelector(".as-index");
    if (index.getClientRects().length) railScroll = index.querySelector("nav").scrollTop;
    const selected = root.querySelector('[data-setting][aria-current="page"]');
    if (selected) lastTopic = selected.dataset.setting;
    root.dataset.detail = topic ? "open" : "closed";
    for (const anchor of index.querySelectorAll("[data-setting]")) anchor.setAttribute("aria-current", anchor.dataset.setting === topic ? "page" : "false");
    const pane = root.querySelector(".as-detail");
    pane.setAttribute("aria-label", topics.get(known(topic) || "account")[1]);
    pane.querySelector(".as-detail-head")?.remove();
    pane.querySelector(".as-content").replaceChildren(SC.skeleton({label:"Loading settings…", rows:3}));
    pane.setAttribute("aria-busy", "true");
    return true;
  }
  function updateSecurity() {
    const badge = document.querySelector("[data-locked-count]");
    if (!badge) return;
    const count = getLocked();
    badge.hidden = !count;
    badge.textContent = count ? String(count) : "";
    badge.setAttribute("aria-label", count === 1 ? "1 account locked" : count + " accounts locked");
  }
  function mounted(focus, movedFocus) {
    const root = document.querySelector(".admin-settings");
    if (!root) return;
    updateSecurity();
    const input = root.querySelector("#adminSettingsSearch");
    const nav = root.querySelector(".as-index nav");
    const status = root.querySelector(".as-search-status");
    const apply = () => {
      query = input.value;
      const words = normalise(query.trim()).split(/\s+/).filter(Boolean);
      let matches = 0;
      for (const group of root.querySelectorAll("[data-settings-group]")) {
        let count = 0;
        for (const anchor of group.querySelectorAll("[data-setting]")) {
          const item = topics.get(anchor.dataset.setting);
          const searchable = normalise([item[1], item[4], item[5], anchor.dataset.setting === "about" ? versionSummary : "", group.querySelector("h2").textContent].join(" "));
          anchor.hidden = !words.every(word => searchable.includes(word));
          if (!anchor.hidden) count++;
        }
        group.hidden = count === 0;
        matches += count;
      }
      root.querySelector(".as-empty").hidden = matches > 0;
      status.textContent = !words.length ? "" : matches === 0 ? "No matching settings." : `${matches} ${matches === 1 ? "setting" : "settings"} found.`;
    };
    apply();
    nav.scrollTop = railScroll;
    function filterFromStart() {
      apply();
      railScroll = 0;
      nav.scrollTop = 0;
    }
    input.addEventListener("input", filterFromStart);
    root.querySelector("[data-clear-settings]").addEventListener("click", () => {
      input.value = "";
      filterFromStart();
      input.focus();
    });
    input.addEventListener("keydown", event => {
      if (event.key === "ArrowDown") {
        const first = root.querySelector("a[data-setting]:not([hidden])");
        if (first) { event.preventDefault(); first.focus(); }
      }
    });
    nav.addEventListener("keydown", event => {
      if (!["ArrowDown", "ArrowUp"].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const links = [...nav.querySelectorAll("a[data-setting]:not([hidden])")];
      const index = links.indexOf(event.target);
      if (index === -1) return;
      const next = event.key === "ArrowDown" ? links[index + 1] : links[index - 1] || input;
      if (next) { event.preventDefault(); next.focus(); }
    });
    // The directory stays interactive while a detail loads. Honour a later keyboard destination.
    if (movedFocus?.isConnected) return;
    if (movedFocus?.closest(".as-index")) {
      const target = movedFocus.id === input.id ? input : movedFocus.dataset.setting
        ? nav.querySelector(`[data-setting="${CSS.escape(movedFocus.dataset.setting)}"]`)
        : movedFocus.hasAttribute("data-clear-settings") ? root.querySelector("[data-clear-settings]") : null;
      if (target?.getClientRects().length) {
        target.focus({preventScroll:true});
        if (target === input) input.setSelectionRange(movedFocus.selectionStart, movedFocus.selectionEnd, movedFocus.selectionDirection);
        return;
      }
    }
    if (focus) {
      const detail = root.dataset.detail === "open";
      const previous = !detail && compact.matches && lastTopic && root.querySelector(`[data-setting="${lastTopic}"]:not([hidden])`);
      const dest = previous || (detail ? root.querySelector(".as-detail-head h2, .as-content .pagehead h1") || root.querySelector(".as-detail") : root.querySelector(".as-index-head h1"));
      if (previous) previous.scrollIntoView({block:"nearest"});
      if (dest) {
        if (!previous) dest.tabIndex = -1;
        dest.focus({preventScroll:true});
      }
    }
  }
  function searchFor(text) {
    query = text;
    lastTopic = "";
    railScroll = 0;
  }
  return {view, navigating, mounted, updateSecurity, known, searchFor, person: id => membersById.get(id), title: id => topics.get(id)?.[1], clear: () => { searchFor(""); membersById.clear(); }};
};
