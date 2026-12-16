"use strict";
// Search and return positions live only in this Admin session. No contact data in hashes.
window.AdminCrmIntelligence = function ({
  content, tools, fetchData, current, enabled, refreshFeatureAfterError, icon, profileUrl, link, button,
  formatMoney, formatCount, sub, card, date, badge, arrow, normalLinkClick, previous, remember,
}) {
  const { el, skeleton } = window.SC;
  const labels = { all: "All accounts", risk: "At risk", growing: "Growing", steady: "Steady",
    reorder: "Late reorders", tasks: "With tasks", baseline: "No baseline", inactive: "No orders", incomplete: "Incomplete" };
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
    sub("Late reorders are estimates for active accounts. We use the average gap between the last four distinct order days, allowing at least two days or a quarter of the usual gap before flagging a delay."),
    sub("We skip irregular patterns, open orders and recurring runs. Check each location and any contact holds before following up."),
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
  const sales = el("section",{class:"crm-card ci-sales",hidden:true,"aria-labelledby":"ciSalesTitle"});
  const csv = button([icon("dl"),"Export CSV"], exportSales, {hidden:true,class:"btn soft ci-export"});
  tools.querySelector(".ci-export")?.remove();
  tools.append(csv);
  const history = enabled("account.ledger") ? historyPanel() : null;
  root.append(summary);
  if (history) root.append(history);
  root.append(sales, el("header",{}, el("div",{},pageTitle,period),refresh), shell);
  content.replaceChildren(root);
  let state = { page:previous?.page || 1, segment:previous?.segment || "all", q:input.value };
  let span = previous?.span || 12, displayed = [];
  if (state.segment === "tasks" && !enabled("account.tasks")) state.segment = "all";
  function search(segment) { load({page:1,q:input.value.trim(),segment:segment || "all"}); }

  // Draw only confirmed, complete weeks. A missing price is a gap in the
  // curve, not a week of zero sales. The table and download expose the
  // priced subtotal and the separate count of missing prices.
  function salesChart(points, endDay) {
    const graph = el("div",{class:"ci-plot"});
    const svg = (tag, attrs, ...children) => {
      const node = document.createElementNS("http://www.w3.org/2000/svg",tag);
      for (const [key,value] of Object.entries(attrs)) node.setAttribute(key,value);
      node.append(...children);
      return node;
    };
    const amounts = points.map(p => p.missing ? null : p.pricedPence);
    const peak = Math.max(100,...amounts);
    const step = 10 ** Math.floor(Math.log10(peak / 3));
    const interval = Math.ceil(peak / 3 / step) * step;
    const scale = new Intl.NumberFormat("en-GB",{style:"currency",currency:"GBP",notation:"compact",maximumFractionDigits:2});
    const ticks = [3,2,1,0].map(i=>el("span",{},scale.format(i*interval/100)));
    // Retain a slot per week, even where a narrow viewport omits a label.
    const labels = points.map((p,i)=>el("span",{},el("span",{},day.format(stamp(p.day)))));
    const gradient = svg("linearGradient",{id:"ciArea",x1:0,y1:0,x2:0,y2:1},
      svg("stop",{offset:0,"stop-color":"currentColor","stop-opacity":".22"}),
      svg("stop",{offset:1,"stop-color":"currentColor","stop-opacity":"0"}));
    const plot = svg("svg",{viewBox:"0 0 500 150",preserveAspectRatio:"none","aria-hidden":"true"},svg("defs",{},gradient));
    for (const y of [0,50,100,150]) plot.append(svg("path",{d:"M0 "+y+"h500",class:"ci-gridline"}));
    let line = "", startX = 0;
    amounts.forEach((amount,i) => {
      if (amount === null) return;
      const x = i * 500 / (amounts.length-1), y = 150-50*amount/interval;
      if (!line) {
        startX = x;
        line = "M"+x+" "+y;
      } else {
        const mid = x - 250/(amounts.length-1);
        line += " C"+mid+" "+(150-50*amounts[i-1]/interval)+" "+mid+" "+y+" "+x+" "+y;
      }
      if (amounts[i+1] == null) {
        if (startX !== x) plot.append(svg("path",{d:line+" V150 H"+startX+" Z",fill:"url(#ciArea)"}),
          svg("path",{d:line,class:"ci-line"}));
        plot.append(svg("path",{d:"M"+x+" "+y+"h0",class:"ci-dot"}));
        line = "";
      }
    });
    // One native range control is a single tab stop, even for 12 weeks on a narrow phone.
    const last = points.length-1;
    const slider = el("input",{class:"ci-scrubber",type:"range",min:0,max:last,step:1,value:last,
      "aria-label":"Inspect weekly sales"});
    const cursor = el("span",{class:"ci-cursor","aria-hidden":"true"});
    const tip = el("span",{class:"ci-tooltip","aria-hidden":"true"});
    const canvas = el("div",{class:"ci-canvas"},plot,cursor,tip,slider);
    function inspect() {
      const index = slider.valueAsNumber;
      const point = points[index];
      const amount = amounts[index];
      const period = range(point.day,points[index+1]?.day || endDay);
      const value = point.missing ? "Incomplete" : fmt(amount);
      const orders = formatCount(point.orders)+(point.orders===1 ? " order" : " orders");
      slider.setAttribute("aria-valuetext",[period,value,orders].join(", "));
      canvas.style.setProperty("--ci-x",100*index/last+"%");
      canvas.style.setProperty("--ci-y",amount===null ? "0%" : (100-100*amount/(3*interval))+"%");
      cursor.classList.toggle("ci-no-price",amount===null);
      tip.classList.toggle("ci-below",amount!==null && amount>1.5*interval);
      tip.replaceChildren(el("strong",{},period),el("span",{},value+" · "+orders));
    }
    slider.addEventListener("input",inspect);
    slider.addEventListener("pointermove",event=>{
      if (event.pointerType!=="mouse" || event.buttons || slider.matches(":focus-visible")) return;
      const bounds = slider.getBoundingClientRect();
      const i = Math.round((event.clientX-bounds.left)*last/bounds.width);
      if (i!==slider.valueAsNumber) { slider.value=String(i); inspect(); }
    });
    inspect();
    graph.append(el("div",{class:"ci-scale","aria-hidden":"true"},ticks),canvas,
      el("div",{class:"ci-labels ci-labels-"+points.length,"aria-hidden":"true"},labels));
    return graph;
  }

  function exportSales() {
    if (!current() || !displayed.length || csv.disabled || document.documentElement.hasAttribute("data-hide-figures")) return;
    const rows = displayed.map(p=>{
      const unknown = p.pricedPence===null || (p.orders>0 && p.orders===p.missing);
      return [p.day,p.orders,p.missing,unknown?"":(p.pricedPence/100).toFixed(2)].join(",");
    });
    const url = URL.createObjectURL(new Blob([["Week commencing,Orders,Missing prices,Priced subtotal GBP",...rows].join("\r\n")],{type:"text/csv;charset=utf-8"}));
    el("a",{href:url,download:"wholesale-sales-"+displayed[0].day+".csv"}).click();
    setTimeout(()=>URL.revokeObjectURL(url),2000);
  }

  function drawSales(data) {
    const {sales:series,days,segment,filtered,q} = data;
    displayed = [];
    csv.hidden = sales.hidden = !data.ready || !filtered || !Array.isArray(series) || series.length !== 12;
    if (sales.hidden) return sales.replaceChildren();
    const picker = el("select",{"aria-label":"Sales period"},[4,6,12].map(n=>el("option",{value:n},"Last "+n+" weeks")));
    picker.value = String(span);
    const body = el("div",{class:"ci-sales-body"});
    const heading = el("h2",{id:"ciSalesTitle"},"Sales overview");
    sales.replaceChildren(el("header",{},heading,picker),body);
    function update() {
      displayed = series.slice(-span);
      const total = rows => {
        const value = rows.reduce((sum,p)=>sum+p.pricedPence,0);
        return rows.some(p=>p.pricedPence===null)||!Number.isSafeInteger(value) ? null : value;
      };
      const previous = series.slice(-span*2,-span);
      const missing = displayed.reduce((n,p)=>n+p.missing,0);
      const orders = displayed.reduce((n,p)=>n+p.orders,0);
      const subtotal = missing && orders===missing ? null : total(displayed);
      const diff = !missing && previous.length===span && previous.every(p=>!p.missing) && change(total(previous),subtotal);
      const stat = (name,value) => el("div",{},el("dt",{},name),el("dd",{},value));
      const scope = labels[segment]+(q?" matching “"+q+"”":"")+" · "+range(displayed[0].day,days[12]);
      const details = el("details",{class:"ci-sales-weeks"},el("summary",{},"Weekly values",arrow()),
        el("dl",{},displayed.map((p,i)=>stat(range(p.day,days[13-span+i]),p.missing?"Incomplete":fmt(p.pricedPence)))));
      body.replaceChildren(el("div",{class:"ci-total"},el("strong",{},fmt(subtotal)),
        diff ? badge(diff, diff.startsWith("-")?"warn":"ok") : null,
        diff ? el("small",{},"vs previous "+span+" weeks") : null),
        el("p",{class:"crm-sub"},scope),
        ...(missing ? [sub("Priced orders only. "+formatCount(missing)+(missing===1?" order has":" orders have")+" no recorded price.")] : []),
        salesChart(displayed,days[12]),
        el("dl",{class:"ci-split"},stat("Orders",formatCount(orders)),stat("Avg. order",orders>missing&&subtotal!==null?formatMoney(subtotal/(orders-missing)):"—"),
          stat("Accounts",formatCount(filtered))), details);
    }
    picker.onchange = () => {span=Number(picker.value);update();};
    update();
  }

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

  // No product costs are stored in order totals. Calculate a scenario only when
  // every cost is explicit, including zero. Keep inputs out of requests and storage.
  function contributionCalculator(netPence) {
    const fields = ["Product", "Packing", "Delivery"].map(name => {
      const input = el("input",{type:"text",inputmode:"decimal",autocomplete:"off",maxlength:13,placeholder:"£"});
      input.addEventListener("input",calculate);
      return el("label",{},name+" (£)", input);
    });
    const result = el("div",{class:"ci-estimate",role:"status"});
    function calculate() {
      const costs = fields.map(field => {
        const input = field.querySelector("input");
        const value = input.value.trim();
        const valid = /^\d{1,10}(?:\.\d{1,2})?$/.test(value);
        input.setAttribute("aria-invalid",String(!!value && !valid));
        if (!valid) return null;
        const [whole, fraction = ""] = value.split(".");
        return Number(whole)*100 + Number(fraction.padEnd(2,"0"));
      });
      if (costs.includes(null)) {
        return result.replaceChildren(sub(fields.some(field=>field.querySelector("[aria-invalid=true]"))
          ? "Use positive amounts or zero with up to two decimal places."
          : "Enter all three costs, including any zeros, to estimate contribution."));
      }
      const contribution = netPence - costs.reduce((a,b)=>a+b,0);
      result.replaceChildren(el("span",{},"Estimated contribution"),el("strong",{},fmt(contribution)),
        badge(formatCount(100*contribution/netPence)+"%",contribution<0?"warn":"ok"));
    }
    calculate();
    return el("div",{class:"ci-costs"},sub("Enter total direct costs for these invoices, excluding VAT. Estimates are before overheads. Entries stay on this device and clear when you close this estimate."),
      el("div",{class:"ci-inputs"},fields),result);
  }

  // The cash register, reviewed sales documents and site orders can describe
  // the same transaction. Each chart owns its source, period and coverage.
  const historyDay = value => date(stamp(value));
  const kg = new Intl.NumberFormat("en-GB",{ maximumFractionDigits:3 });
  const weight = grams => kg.format(grams / 1000) + " kg";
  const quantity = (n, name) => formatCount(n) + " " + name + (n === 1 ? "" : "s");
  const fact = (label, value) => el("div",{},el("dt",{},label),el("dd",{},value));
  function rankedRow(label, detail, value, ratio) {
    const fill = el("span");
    fill.style.width = Math.min(100, 100 * ratio) + "%";
    return el("li",{},el("div",{},el("strong",{},label),el("b",{class:"num"},value)),
      el("small",{},detail),el("div",{class:"ci-track","aria-hidden":"true"},fill));
  }
  function ranking(rows, title) {
    const list = items => el("ol",{class:"ci-ranking","aria-label":title},items);
    return el("div",{},list(rows.slice(0,5)),rows.length > 5 ?
      el("details",{class:"ci-show-more"},el("summary",{},"Show "+(rows.length-5)+" more",arrow()),list(rows.slice(5))) : null);
  }
  function cashSummary(data, account) {
    const receiptLink = link("Receipt sync","#payment-hub/payments?tool=receipt-sync");
    if (!data) return el("div",{class:"ci-empty"},sub("Live QuickBooks payments are unavailable."),receiptLink);
    if (data.status === "unconfirmed") return sub("A verified QuickBooks customer link is needed to show payments for this account.");
    const partial = data.status !== "complete";
    const showGap = data.medianGapDays !== null && data.gapCount >= 2;
    const result = el("div",{class:"ci-history-result"});
    if (partial) {
      result.append(el("div",{class:"ci-coverage"},el("strong",{}, data.status === "stale" ? "Refresh needed" : "Partial history"),
        sub(data.syncPending ? "Receipt sync is incomplete or out of date. Only verified receipts are included." :
          "Only confirmed cash is included.",data.reviewCount ? " "+quantity(data.reviewCount,"receipt")+" in review." : "")));
    }
    if (!Number.isSafeInteger(data.receivedPence)) {
      result.append(sub("No verified total is available."),receiptLink);
      return result;
    }
    result.append(el("div",{class:"ci-history-total"},el("strong",{class:"num"},fmt(data.receivedPence)),
      sub(quantity(data.count,"receipt"),data.from ? [" · ",historyDay(data.from)," – ",historyDay(data.to)] : "")));
    if (data.count) {
      result.append(el("dl",{class:"ci-history-stats"},fact("Average receipt",fmt(Math.round(data.receivedPence/data.count))),
        showGap ? fact("Typical gap",quantity(data.medianGapDays,"day")) : fact("Last receipt",historyDay(data.lastDay))));
      const max = Math.max(...data.years.map(y=>y.receivedPence));
      result.append(ranking([...data.years].sort((a,b)=>b.year-a.year).map(y =>
        rankedRow(String(y.year),quantity(y.count,"receipt"),fmt(y.receivedPence),y.receivedPence/max)),"Cash by calendar year"));
    }
    const info = el("details",{class:"ci-source-note"},el("summary",{},"About these payments",arrow()),
      sub(account ? "Payments from verified QuickBooks customers linked to this account." :
        "All external QuickBooks payments, including customers without a wholesale account. Directory filters do not apply."),
      sub("Each QuickBooks payment counts once, including unapplied money. Sales receipts, internal shops, non-cash entries and voids are excluded."),
      showGap ? sub("Typical gap is the median interval between payment dates for the same QuickBooks customer, across ",
        quantity(data.gapCount,"interval"),". It does not measure how long invoices took to settle.") : null,
      data.asOf ? sub("Last check ",date(data.asOf,true)) : null,receiptLink);
    result.append(info);
    return result;
  }
  function annualCoffee(data, books) {
    const peak = Math.max(...data.years.map(y=>y.grams));
    const rows = [...data.years].sort((a,b)=>b.year-a.year).map(y => {
      if (!y.mappedDocuments) return rankedRow(String(y.year),"No mapped coffee lines","Unknown",0);
      const detail = [quantity(y.bags,"bag")];
      if (books) detail.push(fmt(y.netPence)+" ex VAT");
      if (y.unmappedDocuments) detail.push("Partial mix");
      return rankedRow(String(y.year),detail.join(" · "),weight(y.grams),y.grams/peak);
    });
    return el("details",{class:"ci-source-note"},el("summary",{},"Coffee by year",arrow()),
      ranking(rows,"Coffee weight by calendar year"));
  }
  function coffeeSummary(data, books) {
    if (!data) return el("div",{class:"ci-empty"},sub(books ?
      "No reviewed QuickBooks sales history is available for this period. Choose website orders or check the history settings." :
      "Website orders are unavailable."),books ? link("Review sales history","#payment-hub/reconciliation?tool=accounting") : null);
    const doc = books ? "sales document" : "order";
    const result = el("div",{class:"ci-history-result"});
    if (data.unmappedDocuments || data.undatedDocuments) {
      result.append(el("div",{class:"ci-coverage"},el("strong",{},"Partial coffee mix"),
        data.unmappedDocuments ? sub(quantity(data.unmappedDocuments,doc)," with unrecognised or missing lines. Only mapped coffee counts.") : null,
        data.undatedDocuments ? sub(quantity(data.undatedDocuments,"order")," without a usable date excluded.") : null));
    }
    if (data.mappedDocuments) {
      result.append(el("div",{class:"ci-history-total"},el("strong",{class:"num"},weight(data.grams)),
        sub(quantity(data.bags,"bag")," · ",quantity(data.productCount,"coffee")),
        sub(books ? "Reviewed " : "Ordered ",historyDay(data.from)," – ",historyDay(data.to))),
        el("dl",{class:"ci-history-stats"},fact(books ? "Mapped documents" : "Coffee orders",formatCount(data.mappedDocuments)),
          fact(books ? "Coffee value ex VAT" : "Average per order",books ? fmt(data.netPence) : weight(data.grams/data.mappedDocuments))),
        ranking(data.products.map(p => rankedRow(p.name,
          [formatCount(100*p.grams/data.grams)+"% · "+quantity(p.bags,"bag")+" · Last ",historyDay(p.lastDay)],
          weight(p.grams), p.grams/data.grams)),"Coffee mix by weight"));
      if (data.productCount > data.products.length) result.append(sub("Showing the top "+data.products.length+" coffees by weight. Totals include all mapped coffees."));
      if (data.years.length > 1) result.append(annualCoffee(data,books));
    } else {
      result.append(sub(data.documents ? "No recognised coffee lines in this period." : "No qualifying purchases in this period."));
    }
    result.append(el("details",{class:"ci-source-note"},el("summary",{},"About this coffee mix",arrow()),
      books ? sub("Positive lines from verified invoices and sales receipts with exact coffee and pack links. Line values exclude VAT and are before invoice discounts. ",
        data.adjustments === 1 ? "One credit or refund excluded." : formatCount(data.adjustments)+" credits and refunds excluded.") :
        sub("Dispatched external wholesale orders, grouped by the date placed. We use the quantities and weights recorded on each order."),
      sub("The same purchase can appear in both sources. Their weights are shown separately."),
      data.publishedAt ? sub("History published ",date(data.publishedAt)) : null));
    return result;
  }

  function historyPanel(account, name) {
    const body = el("div",{class:"ci-history-grid"});
    const panel = el("details",{class:"ci-history"+(account ? " ci-account-history" : " crm-card")},
      el("summary",{},el("span",{},el("strong",{},"Payment & coffee history"),el("small",{},name || "All external customers"," · All years")),arrow()),body);
    let version = 0;
    const hidden = () => document.documentElement.hasAttribute("data-hide-figures");
    function reset() {
      version++;
      body.replaceChildren();
    }
    panel.addEventListener("toggle", () => {
      reset();
      if (!panel.open || hidden()) return;
      const run = version;
      function valid() {
        if (run!==version || !current() || !panel.open || !panel.isConnected) return false;
        if (!hidden()) return true;
        panel.open = false;
        return false;
      }
      function section(label) {
        const heading = el("h3",{},label);
        const controls = el("div",{class:"ci-history-controls"});
        const output = el("div",{class:"ci-history-output","aria-live":"polite"});
        const wrap = el("section",{class:"ci-history-section","aria-label":label},heading,controls,output);
        body.append(wrap);
        let sequence = 0;
        async function read(source, render, year) {
          const serial = ++sequence;
          const params = new URLSearchParams({history:source});
          if (account) params.set("account",account);
          if (year) params.set("year",year);
          output.setAttribute("aria-busy","true");
          output.replaceChildren(sub("Checking records…"));
          try {
            const {history} = await fetchData("/intelligence?"+params);
            if (serial===sequence && valid()) output.replaceChildren(render(history));
          } catch (error) {
            if (serial===sequence && valid() && !refreshFeatureAfterError(error)) {
              output.replaceChildren(sub("Couldn’t load these records."),button("Retry",()=>read(source,render,year)));
            }
          } finally {
            if (serial===sequence) output.removeAttribute("aria-busy");
          }
        }
        return {controls,read};
      }
      const cash = section("QuickBooks cash received");
      cash.read("payments",data=>cashSummary(data,account));
      const coffee = section("Coffee purchased");
      const source = el("select",{"aria-label":"Coffee source"},el("option",{value:"coffee"},"QuickBooks sales"),
        el("option",{value:"orders"},"Website orders"));
      const year = el("select",{"aria-label":"Coffee year"});
      function loadCoffee() {
        const books = source.value === "coffee";
        const selected = year.value;
        coffee.read(source.value, data => {
          if (!selected) {
            const years = (data?.years || []).map(row=>row.year).sort((a,b)=>b-a);
            year.replaceChildren(el("option",{value:""},"All years"),...years.map(y=>el("option",{value:y},y)));
            year.disabled = !years.length;
          }
          return coffeeSummary(data,books);
        },selected);
      }
      function changeSource() {
        year.replaceChildren(el("option",{value:""},"All years"));
        year.disabled = true;
        loadCoffee();
      }
      source.addEventListener("change",changeSource);
      year.addEventListener("change",loadCoffee);
      coffee.controls.append(source,year);
      changeSource();
    });
    return panel;
  }

  function contributionPanel(id) {
    const body = el("div",{class:"ci-base"});
    const panel = el("details",{class:"ci-contribution"},el("summary",{},"Estimate contribution",arrow()),body);
    let request = 0;
    panel.addEventListener("toggle", async () => {
      const active = ++request;
      if (!panel.open || document.documentElement.hasAttribute("data-hide-figures")) return body.replaceChildren();
      const valid = () => active===request && panel.open && panel.isConnected && current();
      body.replaceChildren(sub("Checking invoices…"));
      try {
        const base = await fetchData("/intelligence?"+new URLSearchParams({contribution:id}));
        if (!valid()) return;
        const { from, until, invoices, netPence, external } = base;
        body.replaceChildren(sub("Invoices issued "+range(from,until)));
        if (external) return body.append(sub("External invoices have no verified net value. Estimate unavailable."));
        if (!invoices) return body.append(sub("No invoices issued in this period."));
        if (!Number.isSafeInteger(netPence)) return body.append(sub("Check invoices with missing totals or outstanding reviews before estimating contribution."));
        if (netPence<=0) return body.append(sub("A positive invoice value is needed to estimate a margin."));
        body.append(el("div",{class:"ci-net"},el("span",{},formatCount(invoices)+(invoices===1?" invoice":" invoices")+" · ex VAT"),
          el("strong",{},fmt(netPence))), contributionCalculator(netPence));
      } catch (error) {
        if (valid() && !refreshFeatureAfterError(error)) body.replaceChildren(sub("Couldn’t check invoices. Close and reopen to try again."));
      }
    });
    return panel;
  }

  function accountRow(account, data, restore) {
    const { id, name, status, segment, tasks, nextDue, recent, previous:prior, orders, recentOrders, latest, timing } = account;
    const percent = change(prior, recent);
    const summary = el("summary", {},
      el("span",{class:"ci-name"},el("strong",{},name),el("small",{},orders === 1 ? "1 order" : formatCount(orders)+" orders",
        tasks ? " · "+tasks+(tasks === 1 ? " task" : " tasks") : null),
        timing?.review ? el("small",{class:"ci-late"},formatCount(timing.lateDays)+" days past estimate") : null),
      el("span",{class:"ci-prior num"},el("span",{class:"ci-accessible"},"Previous six weeks "),fmt(prior)),
      chart(account, data.days),
      el("span",{class:"ci-value"},el("strong",{class:"num"},el("span",{class:"ci-accessible"},"Latest six weeks "),fmt(recent)),
        badge([labels[segment],percent].filter(Boolean).join(" · "),tones[segment])),
      arrow());
    const detail = (label,value) => el("div",{},el("dt",{},label),el("dd",{},value));
    const destination = (title, options = {}) => link(title, profileUrl(id, {from:"intelligence",...options}), {
      onclick:event => { if (normalLinkClick(event)) remember({...state,id,span}); },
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
    const estimate = timing ? el("div",{class:"ci-timing"},
      el("strong",{},"Next order estimated "+day.format(stamp(timing.expected))),
      sub("Usually every "+timing.intervalDays+" days across the account. "+
        (timing.review ? "Review recent contact and planned breaks before following up." : "Based on four recent order days."))) : null;
    const detailBody = el("div",{class:"ci-body"},
      el("dl",{},detail(range(days[0],days[6]),fmt(prior)),detail(range(days[6],days[12]),fmt(recent)),
        Number.isInteger(recentOrders) ? detail("Orders · previous → latest",formatCount(orders-recentOrders)+" → "+formatCount(recentOrders)) : null,
        detail("Last order in period",latest ? date(latest) : "None"),detail("Account",status),
        tasks ? detail("Next task due",nextDue ? date(stamp(nextDue)) : "Unscheduled") : null),
      estimate || sub(explanation),weekly,
      enabled("account.ledger") ? historyPanel(id, name) : null,
      enabled("account.ledger") ? contributionPanel(id) : null,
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
    drawSales(data);
    toolbar.hidden = !data.ready;
    if (!data.ready) {
      summary.replaceChildren();
      notice.replaceChildren();
      results.replaceChildren(sub("Refresh the wholesale source in Data health to populate this view."));
      return;
    }
    if (data.syncError) {
      const warning = sub("The last refresh failed. Showing the last available accounts.");
      if (sales.hidden) period.append(warning);
      else sales.prepend(warning);
    }
    if (counts.reorder === null) period.append(sub("Refresh customer data to restore reorder estimates."));
    const focused = summary.contains(document.activeElement) && document.activeElement.dataset.signal;
    summary.replaceChildren(...["all","risk","growing",counts.reorder==null?"tasks":"reorder"].filter(k=>counts[k] != null).map(k =>
      button([el("span",{},labels[k]),el("strong",{},formatCount(counts[k]))],()=>search(k),
        {class:"ci-metric","aria-pressed":String(k===segment),"data-signal":k})));
    if (focused) [...summary.children].find(control=>control.dataset.signal===focused)?.focus({preventScroll:true});
    filter.replaceChildren(...Object.entries(labels).filter(([k])=>counts[k] != null || k===segment).map(([value,text])=>
      el("option",{value},counts[value]==null?text+" (paused)":text+" ("+formatCount(counts[value])+")")));
    filter.value = segment;
    filter.disabled = false;
    const count = el("span",{tabindex:-1,role:"status"},formatCount(filtered)+(filtered===1 ? " account" : " accounts")+
      (q ? " matching “"+q+"”":"")+" · "+labels[segment]);
    notice.replaceChildren(count,rule);
    if (segment !== "all" || q) notice.append(clear);
    results.replaceChildren();
    const restoreId = restore ? previous?.id : null;
    if (segment==="reorder" && counts.reorder===null) results.append(sub("Reorder estimates are paused until the directory refreshes."));
    else if (!accounts.length) results.append(sub(filtered ? "No more accounts on this page." : "No accounts match these filters."));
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
    if (history) history.open = false;
    refresh.disabled = csv.disabled = true;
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
      csv.hidden = sales.hidden = true;
      displayed = [];
      sales.replaceChildren();
      period.replaceChildren();
    } finally {
      if (mine === sequence && current()) {
        refresh.disabled = csv.disabled = false;
        root.removeAttribute("aria-busy");
      }
    }
  }
  results.replaceChildren(skeleton({rows:4,label:"Loading trends…"}));
  load(state,true);
};
