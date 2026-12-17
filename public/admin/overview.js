// Daily Admin overview. Data and navigation use the existing authenticated shell.
window.AdminOverview = function ({ html, svg, openSheet, closeSheet, put, getData, links, shortcuts, saveShortcuts, getUser, getPreferences }) {
  const gbp = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
  const figuresHidden = () => document.documentElement.hasAttribute("data-hide-figures");
  const balance = pence => figuresHidden() ? "Hidden" : gbp.format(pence / 100);
  // QuickBooks errors and customer task notes can contain amounts in prose.
  // Withhold the whole field rather than trying to parse a truncated amount.
  const shield = text => /[£€$]|\bGBP\b/i.test(text) ? "Figures hidden" : text;
  const privateNotice = notice => ({ ...notice, title: shield(notice.title), detail: shield(notice.detail), eyebrow: shield(notice.eyebrow) });
  const kg = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 });
  const time = value => new Date(value).toLocaleTimeString("en-GB", { timeZone: "Europe/London", hour: "2-digit", minute: "2-digit" });
  const date = (value, options) => new Date(value).toLocaleDateString("en-GB", { timeZone: "Europe/London", ...options });
  const shortDay = value => date(value + "T12:00:00Z", { day: "numeric", month: "short" });
  const count = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
  const arrow = () => html`<span class="ov-arrow" aria-hidden="true">${svg("chev")}</span>`;
  const badge = (label, tone) => html`<span class="pill ov-pill ${tone || ""}">${label}</span>`;
  const wholesale = id => ({ act: "overview-wholesale", id });
  const diarySite = id => ({ act: "overview-site", id });
  const leaveManagement = { href: "#schedule/leave-admin" };

  function link(a, className, content, id) {
    const identity = id ? html`id="${id}"` : "";
    return a.href
      ? html`<a ${identity} class="${className}" href="${a.href}">${content}</a>`
      : html`<button ${identity} class="${className}" type="button" data-act="${a.act || "go"}" data-id="${a.id || a.go || ""}" ${a.controls ? html`aria-controls="${a.controls}"` : ""}>${content}</button>`;
  }

  function row({ title, detail, action, icon, tone, status, value, total, dismiss, id, className = "" }) {
    const content = html`
      ${total != null ? html`<span class="ov-count num ${tone || ""}">${total}</span>` : icon ? html`<span class="ov-row-icon ${tone || ""}" aria-hidden="true">${svg(icon)}</span>` : ""}
      <span class="ov-copy"><b>${title}</b>${detail ? html`<small>${detail}</small>` : ""}</span>
      ${value != null ? html`<strong class="ov-value num">${value}</strong>` : ""}
      ${status ? badge(status, tone) : ""}
      ${arrow()}`;
    const button = link(action, "ov-row " + className, content, id);
    return dismiss ? html`<div class="ov-notice">${button}<div class="ov-dismiss"><button class="btn soft icononly" type="button" data-act="dismiss" data-id="${dismiss}" aria-label="Dismiss ${title}">${svg("x")}</button></div></div>` : button;
  }

  const hubs = { orders: "Orders", roasting: "Roastery", people: "People", customers: "Customers", other: "Operations" };
  const urgent = item => item.priority === 0 || item.tone === "bad";
  let selectedHub = "";
  const preferences = () => getPreferences?.() || { hide: [], schedule: true, focus: "" };

  function hubFor({ action }) {
    const { href = "", act, id } = action;
    if (href.startsWith("#payment-hub") || href.startsWith("#crm") || href === "#wholesale/invoices") return "customers";
    if (act === "overview-wholesale") return ["invoices", "invoice-review", "pending-applications"].includes(id) ? "customers" : "orders";
    if (act === "overview-site" && id === "roastery") return "roasting";
    if (href.startsWith("#schedule") || act === "overview-approvals") return "people";
    return "other";
  }

  function metrics({ daily: x }) {
    const { orders, invoices, onShift, sources: sources = { orders: true, invoices: true } } = x;
    const { focus, hide } = preferences();
    const money = sources.invoices && Number.isSafeInteger(invoices.outstandingPence);
    const shiftDetail = !onShift ? (x.thisWeekPublished ? "Rota unavailable" : "Rota unpublished")
      : onShift.people ? "Rota · " + count(onShift.sites, "location")
      : x.shiftStarts?.length ? "Next start at " + x.shiftStarts[0].at : "No one scheduled now";
    const cards = [
      ["orders", "parcel", "Orders to fulfil", sources.orders ? orders.toPrepare + orders.ready : null,
        orders.ready + " ready to dispatch", wholesale("all")],
      ["roasting", "coffee", "Coffee to pack", sources.orders ? kg.format(orders.grams / 1000) + " kg" : null,
        count(orders.toPrepare, "order") + " to prepare", { href: "#roasting" }],
      ["people", "people", "On shift", onShift?.people, shiftDetail, { href: "#schedule" }],
      ["customers", "wallet", "Outstanding", money ? balance(invoices.outstandingPence) : null,
        count(invoices.overdueCount, "overdue invoice") + (invoices.reviewCount ? " · " + invoices.reviewCount + " to check" : ""), { href: "#payment-hub/invoices" }],
    ].filter(([key]) => !hide?.includes(key)).sort(([a], [b]) => Number(b === focus) - Number(a === focus));
    if (!cards.length) return "";
    return html`<div class="ov-metrics ov-cards-${cards.length}" role="group" aria-label="Today’s queues">
      ${cards.map(([key, icon, label, value, detail, action]) => link(action, "ov-metric ov-" + key, html`
        <span class="ov-metric-label"><span class="ov-symbol">${svg(icon)}</span>${label}${arrow()}</span>
        <strong class="num ${String(value).length > 11 ? "ov-long" : String(value).length > 9 ? "ov-wide" : ""}">${value ?? "—"}</strong>
        <small>${value != null || key === "people" ? detail : "Totals unavailable"}</small>`, "ov-card-" + key))}
    </div>`;
  }

  function greeting(x, priorities) {
    const hour = Number(time(x.asOf).slice(0, 2));
    const name = getUser?.()?.name?.trim().split(/\s+/)[0];
    const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
    const size = new Set(priorities.map(p => p.hub)).size;
    return html`<header class="ov-heading">
      <div>
        <p class="ov-date">${svg("cal")}${date(x.asOf, { weekday: "long", day: "numeric", month: "long", year: "numeric" })}</p>
        <h1 aria-label="Today">${greeting}${name ? ", " + name : ""}</h1>
        ${priorities.length ? html`<button id="ov-jump" class="ov-summary" type="button" aria-controls="ov-priority-content">
          <span>You have <b>${count(priorities.length, "priority", "priorities")}</b> ${size > 1 ? "across " + size + " hubs" : "today"}.</span>${arrow()}
        </button>` : html`<p class="ov-summary">Last checked at ${time(x.asOf)}.</p>`}
      </div>
      <img src="/admin/norwich-morning.svg" alt="" width="720" height="190" fetchpriority="high">
    </header>`;
  }

  function schedule(x, timedSites) {
    if (preferences().schedule === false) return "";
    const events = [
      ...timedSites.map(site => ({
        at: site.dueAt, title: site.name, detail: site.status, action: diarySite(site.id), id: "ov-next-" + site.id, tone: "diary",
      })),
      ...(x.shiftStarts || []).map(slot => ({
        at: slot.at, title: count(slot.starts, "shift") + " starting", detail: "Team rota", action: { href: "#schedule" }, tone: "shift",
      })),
    ].sort((a, b) => a.at.localeCompare(b.at));
    const event = ({ at, title, detail, action, id, tone }) => link(action, "ov-slot ov-" + tone, html`
      <time>${at}</time><span class="ov-track" aria-hidden="true"></span>
      <span class="ov-copy"><b>${title}</b><small>${detail}</small></span>${arrow()}`, id);
    return html`<section class="ov-section ov-schedule ov-surface glass" aria-labelledby="ov-schedule-title">
      <header><h2 id="ov-schedule-title">Today’s schedule</h2><a class="ov-shortcut" href="#schedule" aria-label="Open rota">${svg("cal")}Rota</a></header>
      ${!x.thisWeekPublished ? html`<p class="ov-empty">This week’s rota is unpublished. Draft shifts aren’t shown here.</p>`
        : events.length ? "" : html`<p class="ov-empty">No more shift starts or diary deadlines scheduled today.</p>`}
      ${events.length ? html`<div class="ov-timeline">${events.slice(0, 5).map(event)}</div>` : ""}
      ${events.length > 5 ? html`<details class="ov-more" data-preserve-open="overview-schedule">
        <summary><span>Show ${count(events.length - 5, "more event")}</span><span>Show fewer events</span>${arrow()}</summary>
        <div class="ov-timeline">${events.slice(5).map(event)}</div>
      </details>` : ""}
    </section>`;
  }

  function shortcutLinks({pages, selected}) {
    return html`${selected.map(id => pages.get(id)).filter(Boolean).map(page => html`
      <a class="btn soft" href="${page.href || page.route}">${svg(page.icon)}<span>${page.title}</span></a>`)}`;
  }

  function editShortcuts(opener) {
    const model = shortcuts();
    const {groups, pages, selected, limit} = model;
    openSheet(html`<form class="sheetform ov-picker">
      <header><h2 id="sheetTitle">My shortcuts</h2>
        <p>Choose up to ${limit} pages for Today and Search on this device. They appear in the order you choose them.</p>
      </header>
      <div class="sheetform-body">
        ${groups.map(([title, ids]) => html`<section><h3>${title}</h3><div class="ov-choices">
          ${ids.map(id => pages.get(id)).filter(Boolean).map(page => html`<label>
            <input type="checkbox" value="${page.id}">${svg(page.icon)}<span>${page.title}</span><b aria-hidden="true"></b>
          </label>`)}
        </div></section>`)}
      </div>
      <footer class="sheetform-actions">
        <p role="status"></p><p role="alert" hidden></p>
        <div class="row"><button type="button" class="btn soft" data-sheet="close">Cancel</button>
          <button type="submit" class="btn">Save shortcuts</button></div>
      </footer>
    </form>`, action => {
      if (action !== "submit") return;
      try { saveShortcuts(selected); }
      catch {
        const message = form.querySelector("[role=alert]");
        message.textContent = "Couldn’t save shortcuts. Check that this browser allows site storage.";
        message.hidden = false;
        return;
      }
      const bar = document.getElementById("ov-shortcuts");
      if (bar) {
        put(bar, shortcutLinks(model));
        bar.hidden = !selected.length;
      }
      closeSheet();
    }, opener);
    const form = document.querySelector("#sheet .ov-picker");
    function sync() {
      for (const box of form.querySelectorAll("input")) {
        const index = selected.indexOf(box.value);
        box.checked = index !== -1;
        box.disabled = index === -1 && selected.length >= limit;
        box.parentElement.querySelector("b").textContent = box.checked ? index + 1 : "";
      }
      form.querySelector("[role=status]").textContent = selected.length + " of " + limit + " selected" +
        (selected.length === limit ? " · Untick one to choose another." : "");
    }
    form.addEventListener("change", ({ target }) => {
      if (target.checked) selected.push(target.value);
      else selected.splice(selected.indexOf(target.value), 1);
      sync();
    });
    sync();
  }

  function overviewModel(d) {
    const x = d.daily, l = links();
    const hidden = figuresHidden();
    const attention = hidden ? d.attention.map(privateNotice) : d.attention;
    const available = x.sources || { orders: true, approvals: true, invoices: true, staffHandovers: true };
    const overdueCount = x.invoices.overdueCount;
    const paymentChecks = x.invoices.reviewCount;
    const extraClaims = Math.max(0, ...attention.filter(notice => String(notice.id || "").startsWith("extra:")).map(notice => notice.claims || 0));
    const pendingApprovals = x.leave.annual + x.leave.other + x.shiftRequests + x.pendingAccounts + (x.orders.standingRequests || 0) + extraClaims;
    const amount = (source, value) => available[source] ? value : "—";
    const approvalAt = x.approvalDates || {};
    const todayAt = Date.parse(d.today + "T00:00:00Z");
    const paymentReview = {
      title: "Invoice balances need review", detail: count(paymentChecks, "payment check"),
      action: wholesale("invoice-review"), icon: "doc", tone: "warn", priority: 2,
    };
    const shiftRequests = {
      title: "Shift requests", icon: "people", value: amount("approvals", x.shiftRequests),
      action: { href: "#schedule/requests" },
    };
    const timedSites = x.sites.filter(site => !site.done && !site.closed && !site.overdue && site.dueAt)
      .sort((a, b) => a.dueAt.localeCompare(b.dueAt));
    const closures = attention.filter(notice => notice.dismiss?.startsWith("closed:")).map(notice => {
      const id = notice.dismiss.split(":")[1];
      return { ...notice, action: x.sites.some(site => site.id === id) ? diarySite(id) : notice.action };
    });
    // Cover alerts still use the staff app's site/day URL. Keep the same shift
    // context in People for both the Today card and its notification.
    const alerts = x.alerts.map(item => {
      const notice = hidden ? privateNotice(item) : item;
      const target = notice.action.href;
      if (!target?.startsWith(l.rota + "#day/")) return notice;
      const day = target.slice(l.rota.length + 1);
      const href = /^day\/[\w-]+\/\d{4}-\d{2}-\d{2}$/.test(day) ? "#schedule/" + day : "#schedule";
      return {...notice, action:{...notice.action, href}};
    });
    const operationalNotices = [
      ...alerts,
      ...closures,
      ...attention.filter(notice => notice.action.href === "#payment-hub" || notice.action.href?.startsWith("#payment-hub?tool=automatic") || notice.action.href === "#wholesale/invoices" || notice.action.href?.startsWith("#crm/customers/")),
    ];
    // Leave deadlines and accrual reviews belong with the routine requests. Scheduled rota publication is in Next up.
    const peopleNotices = attention.filter(notice => notice.action.href === l.rota + "#leave-admin" || notice.action.href === leaveManagement.href)
      .map(notice => ({...notice, action:leaveManagement}));
    // New sickness forms sit with the people reviews, each with its own dismiss (src/rota/sickness.ts).
    const sicknessNotices = attention.filter(notice => notice.dismiss?.startsWith("sickness:"));
    // Extra hours claims waiting for an admin (src/rota/extraHours.ts), until each is approved or declined.
    const extraNotices = attention.filter(notice => String(notice.id || "").startsWith("extra:"));
    const backgroundNotices = attention.filter(notice => !notice.dismiss?.startsWith("closed:") && !notice.dismiss?.startsWith("sickness:") &&
      (notice.dismiss || notice.icon === "user" || notice.icon === "lock" || notice.action.go === "sites" || notice.action.href?.startsWith("#settings/sites?")));
    const due = [
      x.orders.late > 0 && {
        title: "Late dispatch", detail: ["Oldest due " + shortDay(x.orders.oldestLateDay), "Open orders past their dispatch date"].join(" · "),
        total: x.orders.late, status: "Overdue", tone: "bad", priority: 0, at: Date.parse(x.orders.oldestLateDay), action: wholesale("late-dispatch"), id: "ov-late-dispatch",
      },
      ...[
        ["orders", "Order queues", wholesale("all")],
        ["approvals", "Approval queues", { act: "overview-approvals", controls: "ov-reviews" }],
        ["invoices", "Invoice balances", wholesale("invoices")],
        ["staffHandovers", "Staff handovers", wholesale("staff-handovers")],
      ].filter(([key]) => !available[key]).map(([key, title, action]) => ({
        id: "ov-unavailable-" + key, title, detail: "Saved records could not be loaded.", status: "Unavailable", tone: "warn", priority: 3, icon: "warn", action,
      })),
      x.orders.staffHandovers > 0 && {
        title: "Review staff handover", detail: `Wholesale · ${count(x.orders.staffHandovers, "order")} handed over by staff`,
        total: x.orders.staffHandovers, status: "Review", tone: "acc", priority: 2, action: wholesale("staff-handovers"), id: "ov-staff-handovers",
      },
      x.orders.standingRequests > 0 && {
        title: "Standing order requests", detail: "Choose a dispatch day or decline the request",
        total: x.orders.standingRequests, status: "Review", tone: "acc", priority: 3, at: approvalAt.oldestStanding, action: wholesale("standing-requests"), id: "ov-standing-requests",
      },
      x.orders.prepareToday > 0 && {
        title: "Prepare for dispatch", detail: "Wholesale · Due to dispatch today",
        total: x.orders.prepareToday, status: "Today", tone: "acc", priority: 1, at: todayAt, action: wholesale("due-prepare"),
      },
      x.orders.readyToday > 0 && {
        title: "Dispatch today’s orders", detail: "Wholesale · Packed and ready",
        total: x.orders.readyToday, status: "Ready", tone: "ok", priority: 1, at: todayAt, action: wholesale("due-ready"), id: "ov-due-ready",
      },
      paymentChecks > 0 && { ...paymentReview, status: "Review", id: "ov-attention-payment-review" },
      overdueCount > 0 && {
        title: "Overdue invoices", total: overdueCount, detail: hidden ? "Balance hidden" : balance(x.invoices.overduePence) + " outstanding",
        status: "Overdue", tone: "warn", priority: 2, action: { href: "#payment-hub/invoices?queue=overdue" }, id: "ov-overdue-invoices",
      },
      x.leave.annual + x.leave.other > 0 && {
        title: "Time off requests", detail: "Review holiday and other absences", total: x.leave.annual + x.leave.other,
        priority: 3, at: approvalAt.oldestAbsence, status: "Approval", tone: "acc", action: leaveManagement,
      },
      x.shiftRequests > 0 && {
        ...shiftRequests, value: undefined, total: x.shiftRequests, priority: 3, at: approvalAt.oldestShiftRequest, status: "Approval", tone: "acc",
      },
      ...extraNotices.map(notice => ({ ...notice, id: "ov-" + notice.id.replace(":", "-"), priority: 3, status: "Approval", tone: "acc" })),
      x.pendingAccounts > 0 && {
        title: "Wholesale applications", detail: "Review new customer account requests", total: x.pendingAccounts,
        priority: 3, at: approvalAt.oldestApplication, status: "Approval", tone: "acc", action: wholesale("pending-applications"),
      },
    ].filter(Boolean);

    const priorityRows = [...operationalNotices.map(notice => ({
      ...notice,
      detail: [notice.status === "In progress" ? "" : notice.eyebrow, notice.detail].filter(Boolean).join(" · "),
      status: notice.status || (notice.tone === "bad" ? "Urgent" : notice.dismiss ? "Closed" : notice.action.act === "overview-site" ? "Overdue" : "Review"),
      priority: notice.priority ?? (notice.tone === "bad" ? 0 : 2),
    })), ...due].sort((a, b) => a.priority - b.priority || Number(!!b.assigned) - Number(!!a.assigned) ||
      (a.at ?? Infinity) - (b.at ?? Infinity) || a.title.localeCompare(b.title));
    const focus = preferences().focus;
    for (const item of priorityRows) item.hub = hubFor(item);
    // Urgent work always precedes personal preferences. Stable sort preserves
    // assignment and deadline ordering within each group.
    if (focus) priorityRows.sort((a, b) => Number(urgent(b)) - Number(urgent(a)) ||
      Number(!urgent(b) && b.hub === focus) - Number(!urgent(a) && a.hub === focus));
    return { available, overdueCount, pendingApprovals, amount, shiftRequests, timedSites, peopleNotices, sicknessNotices, extraNotices, backgroundNotices, priorityRows };
  }

  function priorities(d) {
    return d?.daily ? overviewModel(d).priorityRows : [];
  }

  function reviewQueues(x, available, shiftRequests, extraNotices = []) {
    const requests = [
      { title: "Holiday requests", icon: "cal", value: x.leave.annual, action: leaveManagement },
      shiftRequests,
      { title: "Other absence requests", icon: "cal", value: x.leave.other, action: leaveManagement },
      { title: "Wholesale applications", icon: "people", value: x.pendingAccounts, action: { act: "wh-pending" } },
      { title: "Standing order requests", icon: "coffee", value: x.orders.standingRequests || 0, action: wholesale("standing-requests") },
      { title: "Extra hours claims", icon: "clock", value: Math.max(0, ...extraNotices.map(notice => notice.claims || 0)), action: { href: "#schedule/requests" } },
    ];
    if (!available) return html`<p class="ov-empty">Counts are unavailable. Open a queue to check its requests.</p>
      ${requests.map(request => row({ ...request, value: "—" }))}`;
    const active = requests.filter(request => request.value > 0);
    if (active.length) return active.map(row);
    return html`<details class="ov-inactive" data-preserve-open="overview-empty-approvals">
      <summary><span>No pending requests</span><b>View queues</b>${arrow()}</summary>
      ${requests.map(row)}
    </details>`;
  }

  function priorityContent(list, all) {
    const hiddenUrgent = selectedHub ? all.filter(item => item.hub !== selectedHub && urgent(item)).length : 0;
    const context = selectedHub ? html`<div class="ov-filter-context">
      <span role="status">${list.length} of ${all.length} priorities${hiddenUrgent ? html`<b>${hiddenUrgent} urgent in other hubs</b>` : ""}</span>
      <button id="ov-show-all" type="button" aria-controls="ov-priority-content">Show all</button>
    </div>` : "";
    const visible = Math.max(6, list.findLastIndex(item => item.priority === 0 || item.tone === "bad") + 1);
    if (!list.length) return html`${context}<p class="ov-empty"><span class="ov-row-icon ok" aria-hidden="true">${svg("ok")}</span>
      ${selectedHub ? "No priorities for " + hubs[selectedHub] + "." : "Nothing needs attention right now."}</p>`;
    return html`${context}<div class="ov-alerts">${list.slice(0, visible).map(row)}</div>
      ${list.length > visible ? html`<details class="ov-more" data-preserve-open="overview-priorities">
        <summary><span>Show ${count(list.length - visible, "more item")}</span><span>Show fewer items</span>${arrow()}</summary>
        <div class="ov-priorities-extra">${list.slice(visible).map(row)}</div>
      </details>` : ""}`;
  }

  function filterRows(list) {
    return selectedHub ? list.filter(item => item.hub === selectedHub) : list;
  }

  function applyFilter(hub) {
    selectedHub = hub;
    const all = priorities(getData());
    const rows = filterRows(all);
    document.getElementById("ov-priority-count").textContent = rows.length;
    put(document.getElementById("ov-priority-content"), priorityContent(rows, all));
  }
  document.addEventListener("change", ({ target }) => {
    if (target.id === "ov-hub") applyFilter(target.value);
  });
  document.addEventListener("click", ({ target }) => {
    if (!target.closest("#ov-jump, #ov-show-all")) return;
    const filter = document.getElementById("ov-hub");
    if (selectedHub) {
      filter.value = "";
      applyFilter("");
    }
    filter.closest("section").scrollIntoView({ block: "start" });
    filter.focus({ preventScroll: true });
  });
  window.addEventListener("sc:session-locked", () => { selectedHub = ""; });

  function view(d) {
    const pins = shortcuts();
    const x = d.daily;
    const { available, overdueCount, pendingApprovals, amount, shiftRequests, timedSites, peopleNotices, sicknessNotices, extraNotices, backgroundNotices, priorityRows } = overviewModel(d);
    const shown = filterRows(priorityRows);
    const roast = x.roast?.next;
    const roastDetail = roast
      ? [kg.format(roast.grams / 1000) + " kg to prepare for " + (roast.day === d.today ? "today" : shortDay(roast.day)), count(roast.orders, "order")].join(" · ")
      : x.roast?.available ? "No dated orders to prepare in the next seven days" : "Saved preparation totals could not be loaded";

    const oldest = x.orders.oldestAt
      ? `Oldest order ${date(x.orders.oldestAt, { day: "numeric", month: "short" })}`
      : "No outstanding customer orders";

    return html`<div class="admin-overview">
      ${greeting(x, priorityRows)}
      <p id="ov-refresh-error" role="alert"></p>
      ${metrics(d)}
      <div class="ov-grid">
        <div class="ov-side ov-priority">
          <section class="ov-section ov-today ov-surface glass" aria-labelledby="ov-today-title">
            <header><h2 id="ov-today-title">Needs attention <span id="ov-priority-count" aria-live="polite">${shown.length}</span></h2>
              <select id="ov-hub" aria-label="Filter priorities by hub" aria-controls="ov-priority-content">
                <option value="">All hubs</option>
                ${Object.entries(hubs).map(([key, label]) => html`<option value="${key}" ${selectedHub === key ? "selected" : ""}>${label}</option>`)}
              </select>
            </header>
            <div id="ov-priority-content">${priorityContent(shown, priorityRows)}</div>
          </section>
          <div class="ov-heading-actions">
            <button class="btn soft" type="button" data-act="overview-refresh" id="ov-refresh">${svg("refresh")}Refresh</button>
            <button class="btn soft" type="button" data-act="overview-shortcuts" aria-haspopup="dialog">${svg("star")}Shortcuts</button>
            <button class="btn" type="button" data-act="overview-wholesale" data-id="all" aria-label="Open order queue">${svg("parcel")}Order queue</button>
          </div>
          <nav id="ov-shortcuts" aria-label="My shortcuts" ${pins.selected.length ? "" : html`hidden`}>${shortcutLinks(pins)}</nav>
          <section class="ov-section ov-work ov-surface glass" aria-labelledby="ov-work-title">
            <header><h2 id="ov-work-title">Wholesale queues</h2>
              <a class="ov-shortcut" href="#roasting">${svg("roasting")}Roastery</a>
            </header>
            <div class="ov-fulfilment">
              ${row({
                title: "Orders to prepare", detail: available.orders ? `${kg.format(x.orders.grams / 1000)} kg · ${oldest}` : "Order totals unavailable",
                action: wholesale("prepare"), total: amount("orders", x.orders.toPrepare),
              })}
              ${row({
                title: "Ready to dispatch", detail: !available.orders ? "Order totals unavailable" : x.orders.ready ? "Prepared and awaiting fulfilment" : "No orders awaiting dispatch",
                action: wholesale("ready"), total: amount("orders", x.orders.ready),
              })}
            </div>
            <div class="ov-queue-links">
              ${row({ id: "ov-count-ready", title: "Ready to dispatch today", total: amount("orders", x.orders.readyToday), action: wholesale("due-ready") })}
              ${row({ id: "ov-count-invoices", title: "Overdue invoices", total: amount("invoices", overdueCount),
                detail: available.invoices ? balance(x.invoices.overduePence) : "Invoice totals unavailable", action: wholesale("invoices") })}
              ${row({ id: "ov-count-requests", title: "Pending approvals", total: amount("approvals", pendingApprovals),
                action: { act: "overview-approvals", controls: "ov-reviews" } })}
            </div>
          </section>
        </div>
        <div class="ov-side ov-context">
          ${schedule(x, timedSites)}
          <section id="ov-reviews" class="ov-section ov-reviews ov-surface glass" aria-labelledby="ov-review-title">
            <header><h2 id="ov-review-title" tabindex="-1">Awaiting review</h2><span>${available.approvals ? count(pendingApprovals, "request") : "Unavailable"}</span></header>
            ${reviewQueues(x, available.approvals, shiftRequests, extraNotices)}
            ${peopleNotices.map(notice => row({ ...notice, status: "Review" }))}
            ${sicknessNotices.map(notice => row({ ...notice, status: "New" }))}
          </section>
          <section class="ov-section ov-planning ov-surface glass" aria-labelledby="ov-coming-title">
            <header><h2 id="ov-coming-title">Next up</h2></header>
            ${!x.thisWeekPublished ? row({ title: "Publish this week’s rota", action: { href: `#schedule/week/${d.week}` }, icon: "warn", tone: "warn" }) : ""}
            ${row({
              title: "Next week’s rota",
              detail: `Week of ${shortDay(x.nextWeek.week)} · ${count(x.nextWeek.shifts, "shift")}${x.nextWeek.open ? ` · ${x.nextWeek.open} unassigned` : ""}`,
              icon: "cal", status: x.nextWeek.published ? "Published" : "Draft", tone: x.nextWeek.published ? "ok" : "",
              action: { href: `#schedule/week/${x.nextWeek.week}` },
            })}
            ${row({
              title: "Dispatch roast plan", detail: roastDetail, id: "ov-roast-plan",
              icon: "coffee", status: x.roast && !x.roast.available ? "Unavailable" : "", action: { act: "overview-roast" },
            })}
            ${x.annualLeaveMonday ? row({
              title: count(x.annualLeaveMonday, "person", "people") + " on annual leave Monday",
              icon: "people", action: leaveManagement,
            }) : ""}
          </section>
          <section class="ov-section ov-sites ov-surface glass" aria-labelledby="ov-sites-title">
            <header><h2 id="ov-sites-title">Site diary checks</h2>
              ${x.sites.length ? html`<span>${x.sites.filter(s => s.done).length} signed off</span>` : ""}
            </header>
            ${x.sites.length ? x.sites.map(s => row({
              title: s.name, status: s.label, tone: s.done ? "ok" : s.overdue ? "warn" : "",
              action: diarySite(s.id), className: "ov-site-row", id: `ov-diary-${s.id}`,
            })) : html`<p class="ov-empty">No diary sites are set up. <button class="link" type="button" data-go="sites">Open Sites</button></p>`}
          </section>
        </div>
      </div>

      <details class="ov-system ov-surface glass" id="overview-system" data-preserve-open="overview-system">
        <summary><span>System &amp; accounts</span><span class="ov-summary-asof">As of ${time(x.asOf)}</span>${arrow()}</summary>
        <div class="ov-system-content">
          <section class="ov-system-group" aria-labelledby="ov-backups">
            <h2 id="ov-backups">${svg("db")}Backups</h2>
            <p>${d.stats.backup ? `Last backup ${date(d.stats.backup.at, { day: "numeric", month: "short" })}, ${time(d.stats.backup.at)}` : "No backups yet"}</p>
            <div class="ov-background-actions">
              <a class="btn soft" href="#system-health">System health</a>
              <button class="btn soft" type="button" data-go="data">Backups &amp; exports</button>
            </div>
          </section>
          <section class="ov-system-group" aria-labelledby="ov-accounts">
            <h2 id="ov-accounts">${svg("people")}Accounts</h2>
            <p>${count(d.stats.people.active, "active account")} · ${d.stats.people.notSignedIn} yet to sign in</p>
            <div class="ov-background-actions">
              <button class="btn soft" type="button" data-go="people">Team</button>
              <button class="btn soft" type="button" data-go="sites">Site setup</button>
            </div>
          </section>
          <section class="ov-system-group" aria-labelledby="rem">
            <h2 id="rem">${svg("mail")}Rota emails</h2>
            <p>${d.emails.ready ? `${d.emails.sentToday} accepted by Resend in the last day.` : "Email delivery is not configured."}
              ${count(d.emails.withAddress, "email address", "email addresses")} on file across ${count(d.emails.active, "active account")}.</p>
            <div class="ov-background-actions"><a class="btn soft" href="#settings/notifications">Staff notification settings</a></div>
          </section>
          ${backgroundNotices.length ? html`<section class="ov-background-notices" aria-labelledby="ov-notices"><h2 id="ov-notices">${svg("bell")}Notices</h2>
            ${backgroundNotices.map(notice => html`<div class="item has-action">
              <span class="ov-row-icon ${notice.tone}" aria-hidden="true">${svg(notice.icon)}</span>
              <span class="tx"><b>${notice.title}</b><span>${notice.detail}</span></span>
              <span class="end">${link(notice.action, "btn sm soft", notice.action.label)}
              ${notice.dismiss ? html`<button class="btn soft icononly" type="button" data-act="dismiss" data-id="${notice.dismiss}" aria-label="Dismiss ${notice.title}">${svg("x")}</button>` : ""}</span>
            </div>`)}
          </section>` : ""}
        </div>
      </details>
    </div>`;
  }

  function site(id) {
    const s = getData()?.daily.sites.find(row => row.id === id);
    if (!s) return;
    const target = new URL(links().diary, location.origin);
    target.searchParams.set("site", s.id);
    target.hash = "day";
    const detail = s.done ? "The daily diary has been signed off." : s.closed ? s.status : s.dueAt
      ? `${s.overdue ? "Overdue since" : "Due at"} ${s.dueAt}, from this site’s saved hours.`
      : "No deadline is configured for the remaining checks.";
    openSheet(html`<div class="ov-site-sheet">
      <header><div><h2 id="sheetTitle">${s.name} diary</h2><p>${s.status}</p></div><button class="btn soft icononly" type="button" data-sheet="close" aria-label="Close">${svg("x")}</button></header>
      <p>${detail}</p>
      <a class="btn" href="${target.href}">Open diary</a>
    </div>`);
  }

  return { view, site, editShortcuts, priorities };
};
