// The directory contains navigation metadata only. Private settings are read when their page opens.
window.AdminSettings = function ({html, svg, getAccount, getLinks, getLocked, nativeDetail, summaryText}) {
  const groups = [
    ["Personal", [
      ["account", "My account", "user", "blue", "Sign-in details, password and passkeys", "login security credentials face id touch id"],
      ["display", "Display & privacy", "shield", "indigo", "Financial figures on this device", "hide sales money balances screen privacy keyboard"],
    ]],
    ["Team & locations", [
      ["sites", "Sites & schedules", "house", "green", "Diary setup, rota settings and site Slack connections", "café locations opening hours copy checks staffing slack alerts kitchen"],
      ["access", "Staff access", "people", "indigo", "Roles and access to wholesale orders", "permissions staff members employees manager accounts"],
      ["notifications", "Staff notifications", "mail", "blue", "Rota emails and Monday summaries", "resend email test digest reports managers weekly recipients"],
    ]],
    ["Consumer storefront", [
      ["checkout", "Storefront checkout", "bag", "green", "Order availability in the consumer preview", "shop pause resume accept retail test orders"],
      ["appearance", "Storefront appearance", "pen", "indigo", "The theme used across the consumer storefront", "site editor design brand colours colors website draft theme"],
      ["collection", "Café collection", "clock", "orange", "Pickup locations, hours and holiday dates", "cafe pickup schedule opening hours opening times christmas"],
    ]],
    ["Wholesale", [
      ["announcement", "Wholesale announcement", "doc", "orange", "The notice on the wholesale ordering page", "banner announcements message closure christmas dates"],
      ["order-alerts", "Wholesale notifications", "mail", "blue", "Order emails, customer confirmations and Slack", "notifications slack dispatch order emails recipients delivery health"],
      ["roasting", "Roast planning", "coffee", "orange", "Batch size, roasted yield and sales history", "roastery roast plan insights green coffee weight QuickBooks product mapping history cutoff"],
      ["invoices", "Invoicing", "doc", "indigo", "Invoice details, VAT, numbering and automation", "tax issuer invoice settings payment terms quickbooks numbering auto email dispatch"],
      ["quickbooks", "QuickBooks", "db", "green", "Accounting connection, environment and mappings", "oauth app credentials sandbox live accounting credentials Intuit"],
    ]],
    ["Delivery", [
      ["royal-mail", "Royal Mail", "bag", "orange", "Postage booking, credentials and parcel tracking", "click drop account api label shipping carrier collection"],
      ["carrier-checks", "Carrier setup checks", "ok", "green", "Connection checks and delivery evidence", "royal mail test diagnostics tracking setup references"],
      ["bike-courier", "Bike courier", "external", "green", "WhatsApp connection, courier details and templates", "local delivery meta phone sender collection hours"],
    ]],
    ["Customer relationships", [
      ["crm", "Customers", "people", "indigo", "Customer sources, channels and contact permissions", "crm settings email sms rcs whatsapp mobile push campaigns toggles switches marketing"],
    ]],
    ["System", [
      ["security", "Security", "lock", "orange", "Sign-ins, account lockouts and sessions", "reset pins sign everyone out protections"],
      ["data", "Backups & exports", "db", "blue", "Backups, payroll hours and data downloads", "csv shifts records archive export database"],
    ]],
  ];
  const topics = new Map(groups.flatMap(([, list]) => list.map(item => [item[0], item])));
  const normalise = text => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  let query = "", lastTopic = "", railScroll = 0;
  let membersById = new Map();
  const compact = matchMedia("(max-width:759px)");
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
  async function detail(topic, read) {
    if (!topic || topic === "account") return account();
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
        <nav aria-label="Settings categories">${groups.map(([label, list]) => html`<section class="as-group" data-settings-group><h2>${label}</h2><div class="as-rows">${list.map(([id, name, glyph, tint]) => html`<a href="#settings/${id}" class="as-setting" data-setting="${id}" aria-current="${id === topic ? "page" : "false"}"><span class="as-icon" data-tone="${tint}">${svg(glyph)}</span><span>${name}</span>${id === "security" ? html`<span class="badge" data-locked-count hidden></span>` : ""}<span class="as-chevron">${svg("chev")}</span></a>`)}</div></section>`)}</nav>
        <div class="as-empty" hidden><p role="status">No matching settings.</p><button class="btn soft" type="button" data-clear-settings>Clear search</button></div>
      </section>
      <section class="as-detail" aria-label="${title}"><a class="as-back" href="#settings">${svg("chev")}Settings</a>
        ${ownHeading ? "" : html`<header class="as-detail-head"><span class="as-detail-icon as-icon" data-tone="${tone}">${svg(icon)}</span><div><h2 tabindex="-1">${title}</h2><p>${description}</p></div></header>`}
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
    const apply = () => {
      query = input.value;
      const words = normalise(query.trim()).split(/\s+/).filter(Boolean);
      let matches = 0;
      for (const group of root.querySelectorAll("[data-settings-group]")) {
        let count = 0;
        for (const anchor of group.querySelectorAll("[data-setting]")) {
          const item = topics.get(anchor.dataset.setting);
          const searchable = normalise([item[1], item[4], item[5], group.querySelector("h2").textContent].join(" "));
          anchor.hidden = !words.every(word => searchable.includes(word));
          if (!anchor.hidden) count++;
        }
        group.hidden = count === 0;
        matches += count;
      }
      root.querySelector(".as-empty").hidden = matches > 0;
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
