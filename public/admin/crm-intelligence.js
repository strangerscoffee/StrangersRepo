"use strict";
// Search and return positions live only in this Admin session. No contact data in hashes.
window.AdminCrmIntelligence = function ({
  content, fetchData, current, enabled, refreshFeatureAfterError, icon, profileUrl, link, button,
  formatMoney, formatCount, sub, card, date, badge, arrow, normalLinkClick, previous, remember,
}) {
  const { el, skeleton } = window.SC;
  const labels = { all: "All accounts", risk: "At risk", growing: "Growing", steady: "Steady",
    tasks: "With tasks", baseline: "No baseline", inactive: "No orders", incomplete: "Incomplete" };
  const tones = { risk: "warn", growing: "ok", steady: "retail", incomplete: "warn" };
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  const stamp = value => Date.parse(value + "T00:00:00Z");
  const range = (from, to) => day.format(stamp(from)) + " – " + day.format(stamp(to) - 1);
  const fmt = value => value === null ? "Unknown" : formatMoney(value);
  const change = (a, b) => {
    if (!a || b === null) return "";
    const diff = 100 * (b - a) / a;
    return (diff > 0 ? "+" : "") + formatCount(diff) + "%";
  };
  const rule = el("details", {class:"ci-guide"}, el("summary", {}, "How trends work", arrow()),
    sub("Dispatched wholesale orders are grouped by the date placed. Each week contains seven complete UK days. Values include delivery where recorded and don’t measure payments received."),
    sub("At risk means order value fell by at least 20%. Growing means it rose by at least 15%. Other comparable accounts are steady."),
    sub("Accounts without an earlier positive total, with no orders or with missing prices are shown separately. A trend alone doesn’t confirm a lost customer."));
  const input = el("input", {type:"search", "aria-label":"Search wholesale accounts", maxlength:100,
    placeholder:"Search accounts", value:previous?.q || "", autocomplete:"off"});
  input.addEventListener("search", () => { if (!input.value && state.q) search(filter.value); });
  const filter = el("select", {"aria-label":"Filter by trend", onchange:() => search(filter.value)});
  const toolbar = el("form", {class:"ci-tools",role:"search",onsubmit:event => {event.preventDefault();search(filter.value);}},
    el("div", {}, input, el("button",{class:"btn soft",type:"submit","aria-label":"Search accounts"}, icon("search"))), filter);
  const root = el("div",{class:"ci-screen"});
  const results = el("div",{class:"ci-results"});
  const clear = button("Clear filters", () => {input.value="";search("all");});
  const summary = el("div",{class:"ci-metrics"});
  const period = el("div",{class:"ci-period"});
  const refresh = button([icon("refresh"), "Refresh"], () => search(filter.value || state.segment));
  const notice = el("div",{class:"ci-notice"});
  const pageTitle = el("h2",{tabindex:-1},"Wholesale order value");
  const cols = el("div",{class:"ci-columns","aria-hidden":true},
    el("span",{},"Account · 12 weeks"),el("span",{},"Previous 6 weeks"),el("span",{},"Weekly value"),el("span",{},"Latest 6 weeks"));
  const shell = el("section", {class:"crm-card ci-list"}, toolbar, notice, results);
  root.append(el("header",{}, el("div",{},pageTitle,period),refresh), summary, shell);
  content.replaceChildren(root);
  let state = { page:previous?.page || 1, segment:previous?.segment || "all", q:input.value };
  if (state.segment === "tasks" && !enabled("account.tasks")) state.segment = "all";
  function search(segment) { load({page:1,q:input.value.trim(),segment:segment || "all"}); }

  function chart(account, days) {
    const amounts = account.weeks;
    const peak = Math.max(1,...amounts);
    const label = amounts.map((amount,i) => range(days[i], days[i+1]) + " " + fmt(amount));
    const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
    svg.setAttribute("class","ci-chart");
    svg.setAttribute("viewBox","0 0 120 36");
    svg.setAttribute("role","img");
    svg.setAttribute("aria-label","Weekly order values. " + label.join(", "));
    amounts.forEach((amount,i) => {
      const height = amount == null ? 3 : Math.max(1.5,amount/peak*34);
      const bar = document.createElementNS(svg.namespaceURI,"rect");
      const attrs = {x:i*10+1,y:35-height,width:7,height,rx:1.5,class:amount === null ? "ci-gap" : amount === 0 ? "ci-zero" : i<6 ? "ci-past" : "ci-now"};
      for (const [k,v] of Object.entries(attrs)) bar.setAttribute(k,v);
      const title = document.createElementNS(svg.namespaceURI,"title");
      title.textContent = label[i];
      bar.append(title);
      svg.append(bar);
    });
    return svg;
  }

  function accountRow(account, data, restore) {
    const { id, name, status, segment, tasks, nextDue, recent, previous:prior, orders, latest } = account;
    const percent = change(prior, recent);
    const summary = el("summary", {},
      el("span",{class:"ci-name"},el("strong",{},name),el("small",{},orders === 1 ? "1 order" : formatCount(orders)+" orders",
        tasks ? " · "+tasks+(tasks === 1 ? " task" : " tasks") : null)),
      el("span",{class:"ci-prior num"},el("span",{class:"ci-accessible"},"Previous six weeks "),fmt(prior)),
      chart(account, data.days),
      el("span",{class:"ci-value"},el("strong",{class:"num"},el("span",{class:"ci-accessible"},"Latest six weeks "),fmt(recent)),
        badge([labels[segment],percent].filter(Boolean).join(" · "),tones[segment])),
      arrow());
    const detail = (label,value) => el("div",{},el("dt",{},label),el("dd",{},value));
    const destination = (title, options = {}) => link(title, profileUrl(id, {from:"intelligence",...options}), {
      onclick:event => { if (normalLinkClick(event)) remember({...state,id}); },
    });
    const explanation = {
      risk: "Check recent orders and any planned breaks before following up.",
      growing: "Check the usual order size and upcoming supply needs.",
      steady: "Ordering is within the usual range for these two periods.",
      baseline: "No positive order total in the earlier period to compare against.",
      inactive: "No dispatched orders placed in these twelve weeks.",
      incomplete: "A reliable comparison needs complete order prices. Check the order records.",
    }[segment];
    const days = data.days;
    const weekly = el("details",{class:"ci-weeks"},el("summary",{},"Weekly breakdown",arrow()),
      el("dl",{},account.weeks.map((amount,i)=>detail(range(days[i],days[i+1]),fmt(amount)))));
    const detailBody = el("div",{class:"ci-body"},
      el("dl",{},detail(range(days[0],days[6]),fmt(prior)),detail(range(days[6],days[12]),fmt(recent)),
        detail("Last order in period",latest ? date(latest) : "None"),detail("Account",status),
        tasks ? detail("Next task due",nextDue ? date(stamp(nextDue)) : "Unscheduled") : null),
      sub(explanation),weekly,
      el("div",{class:"ci-actions"},destination("Open account"),destination("Coffee & orders",{tab:"coffee"}),
        tasks !== null && enabled("account.tasks") ? destination("Add task",{task:"new"}) : null));
    return el("details",{class:"ci-row",name:"account-trend",open:restore},summary,detailBody);
  }

  function render(data, restore, jump) {
    const { counts, accounts, days, page, pageSize, filtered, q, segment } = data;
    state = {q, page, segment};
    period.replaceChildren(sub(range(days[6],days[12]), " compared with ",range(days[0],days[6])),
      sub(data.syncedAt ? ["Directory refreshed ", date(data.syncedAt, true)] : "Directory refresh pending"));
    if (data.syncError || !data.ready) period.append(link("Check customer data", "#crm/health"));
    toolbar.hidden = !data.ready;
    if (!data.ready) {
      summary.replaceChildren();
      notice.replaceChildren();
      results.replaceChildren(sub("Refresh the wholesale source in Data health to populate this view."));
      return;
    }
    if (data.syncError) period.append(sub("The last refresh failed. Showing the last available accounts."));
    summary.replaceChildren(...["all","risk","growing","tasks"].filter(k=>counts[k] !== null).map(k =>
      button([el("span",{},labels[k]),el("strong",{},formatCount(counts[k]))],()=>search(k),
        {class:"ci-metric","aria-pressed":String(k===segment),"data-signal":k})));
    filter.replaceChildren(...Object.entries(labels).filter(([k])=>counts[k] !== null).map(([value,text])=>
      el("option",{value},text+" ("+formatCount(counts[value])+")")));
    filter.value = segment;
    filter.disabled = false;
    const count = el("span",{tabindex:-1,role:"status"},formatCount(filtered)+(filtered===1 ? " account" : " accounts")+
      (q ? " matching “"+q+"”":"")+" · "+labels[segment]);
    notice.replaceChildren(count,rule);
    if (segment !== "all" || q) notice.append(clear);
    results.replaceChildren();
    const restoreId = restore ? previous?.id : null;
    if (!accounts.length) results.append(sub(filtered ? "No more accounts on this page." : "No accounts match these filters."));
    else results.append(cols,...accounts.map(account => accountRow(account,data,restoreId===account.id)));
    if (page>1 || filtered > pageSize) {
      const go = offset => load({...state,page:page+offset},false,true);
      results.append(el("div",{class:"ci-page"},
        button("Previous",()=>go(-1),{disabled:page===1}),sub("Page "+page+" of "+Math.max(1,Math.ceil(filtered/pageSize))),
        button("Next",()=>go(1),{disabled:page*pageSize>=filtered})));
    }
    if (restoreId) {
      const restored = results.querySelector(".ci-row[open] > summary");
      restored?.focus({preventScroll:true});
      restored?.scrollIntoView({block:"nearest"});
    } else if (jump) { count.focus(); count.scrollIntoView({block:"nearest"}); }
  }

  let sequence = 0;
  async function load(query, restore = false, jump = false) {
    const mine = ++sequence;
    root.setAttribute("aria-busy","true");
    refresh.disabled = true;
    if (!filter.options.length) filter.disabled = true;
    try {
      const data = await fetchData("/intelligence?"+new URLSearchParams(query));
      if (!current() || mine !== sequence) return;
      render(data,restore,jump);
    } catch (error) {
      if (!current() || mine !== sequence || refreshFeatureAfterError(error)) return;
      notice.replaceChildren("Couldn’t refresh trends. Try again.",button("Retry",()=>load(query)));
      results.replaceChildren();
      summary.replaceChildren();
      period.replaceChildren();
    } finally {
      if (mine === sequence && current()) {
        refresh.disabled = false;
        root.removeAttribute("aria-busy");
      }
    }
  }
  results.replaceChildren(skeleton({rows:4,label:"Loading trends…"}));
  load(state,true);
};
