// The directory contains navigation metadata only. Private settings are read when their page opens.
window.AdminSettings = function ({html, svg, getAccount, getLinks, getLocked, nativeDetail, summaryText, groups}) {
  const topics = new Map(groups.flatMap(([, list]) => list.map(item => [item[0], item])));
  const normalise = text => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  let query = "", lastTopic = "", railScroll = 0;
  let membersById = new Map(), memberQuery = "";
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
    signin.searchParams.set("next", location.origin + location.pathname + "#settings/account");
    const passkeys = new URL(signin);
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
  function teamDirectory(topic, members) {
    const access = topic === "access";
    const title = access ? "People" : "Monday summaries";
    if (!members.length) return card(title, row("No eligible people", ""));
    return card(title, html`<div class="as-team-tools">
      <label class="as-search">${svg("search")}<input type="search" aria-label="Find staff by name or role" aria-controls="asMembers" placeholder="Name or role" value="${memberQuery}" maxlength="100" autocomplete="off"></label>
      <span role="status" class="as-member-count"></span></div>
      <div id="asMembers">${members.map(person =>
        row(person.name, access ? (person.role[0].toUpperCase() + person.role.slice(1)) : summaryText(person),
          access ? html`${action("Edit account", "settings-edit-person", person.id)} ${action("Wholesale access", "order-access", person.id)}` : action("Change", "summary", person.id)))}</div>
      <div class="as-empty" data-no-members hidden><button class="btn soft" type="button" data-clear-members>Clear staff search</button></div>`);
  }
  function mountTeam(root) {
    const search = root.querySelector(".as-team-tools input");
    if (!search) return;
    const list = root.querySelector("#asMembers");
    const rows = [...list.children].map(element => {
      const person = membersById.get(element.querySelector("[data-id]").dataset.id);
      return { element, text: normalise(person.name + " " + person.role) };
    });
    const apply = () => {
      memberQuery = search.value;
      const words = normalise(memberQuery.trim()).split(/\s+/).filter(Boolean);
      let visible = 0;
      for (const { element, text } of rows) {
        element.hidden = !words.every(word => text.includes(word));
        if (!element.hidden) visible++;
      }
      root.querySelector(".as-member-count").textContent = visible ? visible + " of " + rows.length : "No results";
      root.querySelector("[data-no-members]").hidden = visible !== 0;
    };
    search.addEventListener("input", apply);
    search.addEventListener("keydown", event => {
      if (event.key !== "ArrowDown" || event.isComposing) return;
      const first = list.querySelector(".as-row:not([hidden]) button");
      if (first) { event.preventDefault(); first.focus(); }
    });
    root.querySelector("[data-clear-members]").addEventListener("click", () => {
      search.value = "";
      apply();
      search.focus();
    });
    apply();
  }
  async function detail(topic, read) {
    if (!topic || topic === "account") return account();
    if (topic === "about") return about();
    if (topic === "access" || topic === "notifications") {
      const {people, emailReady} = await read("/api/admin/settings/team");
      membersById = new Map(people.map(member => [member.id, member]));
      const members = topic === "access" ? people : people.filter(member => member.role !== "staff");
      const directory = teamDirectory(topic, members);
      if (topic === "access") return directory;
      const delivery = row(emailReady ? "Email delivery is configured" : "Email delivery needs setup",
        `${people.filter(member => member.hasEmail).length} of ${people.length} active accounts have an email address.`,
        emailReady ? html`${action("Test email", "testemail")} ${action("Test weekly summary", "weeklytest")}` : "");
      const health = html`<a class="item as-link" href="#system-health"><span class="tx"><b>System health</b>
        <span>Check for delayed or failed notifications</span></span>${svg("chev")}</a>`;
      return html`${card("Rota emails", html`${delivery}${health}`)}${directory}`;
    }
    return nativeDetail(topic, read, {row, card, action});
  }
  const known = value => topics.has(value) ? value : "";
  const visibleTopic = topic => topic || (compact.matches ? "" : "account");
  function revealInRail(nav, link) {
    if (!link || compact.matches || !link.getClientRects().length) return;
    const rail = nav.getBoundingClientRect(), row = link.getBoundingClientRect();
    if (row.top < rail.top) nav.scrollTop -= rail.top - row.top + 6;
    else if (row.bottom > rail.bottom) nav.scrollTop += row.bottom - rail.bottom + 6;
  }
  compact.addEventListener("change", () => {
    const root = document.querySelector(".admin-settings");
    if (!root) return;
    const nav = root.querySelector(".as-index nav");
    if (root.dataset.detail === "closed") nav.querySelector('[data-setting="account"]').setAttribute("aria-current", compact.matches ? "false" : "page");
    revealInRail(nav, nav.querySelector('[aria-current="page"]'));
  });
  async function view(value, read) {
    const topic = known(value);
    if (topic !== document.querySelector(".admin-settings")?.dataset.settingPage) memberQuery = "";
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
        <header class="as-index-head">
          <h1 tabindex="-1">Settings</h1>
          <label class="as-jump btn soft sm">Jump to${svg("chev")}
            <select aria-label="Jump to settings category" aria-controls="asDirectory">
              <option value="" disabled selected>Choose a category</option>
              ${groups.map(([label, list]) => html`<option value="${list[0][0]}">${label}</option>`)}
            </select>
          </label>
          <button class="btn soft sm" type="button" data-clear-settings hidden>Clear search</button>
        </header>
        <label class="as-search">${svg("search")}<input id="adminSettingsSearch" type="search" aria-label="Search settings" aria-controls="asDirectory" placeholder="Search settings" value="${query}" maxlength="100"></label>
        <p class="as-search-status" role="status"></p>
        <nav id="asDirectory" aria-label="Settings categories">${groups.map(([label, list]) => html`
          <section class="as-group" data-settings-group><h2>${label}</h2><div class="as-rows">
            ${list.map(([id, name, glyph, tint, hint]) => html`
              <a href="#settings/${id}" class="as-setting" data-setting="${id}" aria-current="${id === visibleTopic(topic) ? "page" : "false"}">
                <span class="as-icon" data-tone="${tint}">${svg(glyph)}</span>
                <span class="as-setting-name">${name}${id === "about" ? html`<small>${versionSummary}</small>` : html`<small class="as-hint" id="asHint-${id}" aria-hidden="true">${hint}</small>`}</span>
                ${id === "security" ? html`<span class="badge" data-locked-count hidden></span>` : ""}
                <span class="as-chevron">${svg("chev")}</span>
              </a>`)}
          </div></section>`)}</nav>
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
    for (const anchor of index.querySelectorAll("[data-setting]")) anchor.setAttribute("aria-current", anchor.dataset.setting === visibleTopic(topic) ? "page" : "false");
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
    mountTeam(root);
    const input = root.querySelector("#adminSettingsSearch");
    const nav = root.querySelector(".as-index nav");
    const jump = root.querySelector(".as-jump select");
    const clear = root.querySelector("[data-clear-settings]");
    const status = root.querySelector(".as-search-status");
    const sections = [...nav.querySelectorAll("[data-settings-group]")].map(group => {
      const label = group.querySelector("h2").textContent;
      const rows = [...group.querySelectorAll("[data-setting]")].map(anchor => {
        const [id, title, , , hint, keywords] = topics.get(anchor.dataset.setting);
        const text = normalise([title, hint, keywords, id === "about" ? versionSummary : "", label].join(" "));
        return { anchor, text, description: anchor.querySelector(".as-hint") };
      });
      return { group, rows };
    });
    const apply = () => {
      query = input.value;
      const words = normalise(query.trim()).split(/\s+/).filter(Boolean);
      let matches = 0;
      for (const {group, rows} of sections) {
        let count = 0;
        for (const {anchor, text, description} of rows) {
          anchor.hidden = !words.every(word => text.includes(word));
          if (description && words.length) anchor.setAttribute("aria-describedby", description.id);
          else anchor.removeAttribute("aria-describedby");
          if (!anchor.hidden) count++;
        }
        group.hidden = count === 0;
        matches += count;
      }
      jump.parentElement.hidden = !!query;
      clear.hidden = !query;
      status.textContent = !words.length ? "" : matches === 0 ? "No matching settings." : `${matches} ${matches === 1 ? "setting" : "settings"} found.`;
    };
    apply();
    nav.scrollTop = railScroll;
    if (!movedFocus) revealInRail(nav, nav.querySelector('[aria-current="page"]'));
    jump.addEventListener("change", () => {
      const first = nav.querySelector(`[data-setting="${CSS.escape(jump.value)}"]`);
      jump.value = "";
      if (!first) return;
      first.focus({preventScroll:true});
      first.closest(".as-group").scrollIntoView({ block:"start" });
    });
    function filterFromStart() {
      apply();
      railScroll = 0;
      nav.scrollTop = 0;
      if (!query) revealInRail(nav, nav.querySelector('[aria-current="page"]'));
    }
    input.addEventListener("input", filterFromStart);
    function clearQuery() {
      input.value = "";
      filterFromStart();
      input.focus();
    }
    clear.addEventListener("click", clearQuery);
    root.querySelector(".as-index").addEventListener("keydown", event => {
      if (event.key !== "Escape" || !query || event.isComposing) return;
      event.preventDefault();
      clearQuery();
    });
    input.addEventListener("keydown", event => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key === "Enter" && input.value.trim()) {
        const results = nav.querySelectorAll("a[data-setting]:not([hidden])");
        if (results.length === 1) { event.preventDefault(); results[0].click(); }
      }
      if (event.key === "ArrowDown") {
        const first = root.querySelector("a[data-setting]:not([hidden])");
        if (first) { event.preventDefault(); first.focus(); }
      }
    });
    nav.addEventListener("keydown", event => {
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const links = [...nav.querySelectorAll("a[data-setting]:not([hidden])")];
      const index = links.indexOf(event.target);
      if (index === -1) return;
      const next = {ArrowDown: links[index + 1], ArrowUp: links[index - 1] || input, Home: links[0], End: links.at(-1)};
      event.preventDefault();
      next[event.key]?.focus();
    });
    // The directory stays interactive while a detail loads. Honour a later keyboard destination.
    if (movedFocus?.isConnected) return;
    if (movedFocus?.closest(".as-index")) {
      const target = movedFocus.id === input.id ? input : movedFocus.dataset.setting
        ? nav.querySelector(`[data-setting="${CSS.escape(movedFocus.dataset.setting)}"]`)
        : movedFocus.hasAttribute("data-clear-settings") ? clear : movedFocus.closest(".as-jump") ? jump : null;
      if (target?.getClientRects().length) {
        if (target.dataset.setting) revealInRail(nav, target);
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
  return {view, navigating, mounted, updateSecurity, known, searchFor, person: id => membersById.get(id), title: id => topics.get(id)?.[1], clear: () => { searchFor(""); memberQuery = ""; membersById.clear(); }};
};
