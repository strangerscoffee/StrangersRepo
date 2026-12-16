"use strict";
// Lazy Admin view. Release actions use the existing repository workflow.
window.AdminReliability = function ({ html, svg, head, cards, states, time }, data, selected) {
  const { checkedAt, checks, schema, release, incidents, worker } = data;
  const repo = "https://github.com/strangerscoffee/StrangersRepo";
  const open = (label, path) => html`<a class="btn soft" target="_blank" rel="noopener noreferrer" href="${repo}${path}">${label}${svg("chev")}</a>`;
  const tabs = { services: "Services", releases: "Releases", incidents: "Incidents" };
  const tab = key => html`<button type="button" data-act="rel-tab" data-id="${key}" aria-controls="rel-${key}" aria-pressed="${selected === key}">${tabs[key]}</button>`;
  const pill = (text, tone = "mut") => html`<span class="pill ${tone}">${text}</span>`;
  const block = (title, body, badge) => html`<section class="group glass rel-block"><header><h2>${title}</h2>${badge}</header>${body}</section>`;
  const row = (name, value) => html`<div class="rel-line"><span>${name}</span>${value}</div>`;
  function browserTimes() {
    const tab = SC.tabTimings();
    const toggle = html`<div class="rel-actions"><button type="button" class="btn soft" data-act="rel-timing" data-id="${tab ? "stop" : "start"}">
      ${tab ? "Stop and clear timings" : "Start timing"}</button></div>`;
    const title = "Speed in this tab";
    if (tab == null) return block(title, html`<p>Browser privacy settings prevent timing checks.</p>`, pill("Off"));
    if (!tab) return block(title, html`<p>Measure page changes and API response times as you work. These readings stay in this tab until you stop, reload or sign out.</p>${toggle}`, pill("Off"));

    // Keep comparison windows disjoint. One unusually slow request should not
    // be presented as a trend before a window fills.
    const percentile = (values, fraction) => values.slice().sort((a,b) => a-b)[Math.ceil(values.length * fraction)-1];
    const ms = n => n.toLocaleString("en-GB") + " ms";
    const slowLoad = tab.load > 2500;
    let warnings = slowLoad ? 1 : 0;
    const group = (label, values, target, action) => {
      if (!values.length) return row(label, pill("No samples"));
      const latest = values.slice(-20), median = percentile(latest, .5);
      if (latest.length < 20) return row(html`<span class="rel-name">${label}<small>${latest.length} of 20 samples</small></span>`, pill("p50 " + ms(median)));
      const high = percentile(latest, .95), previous = values.length === 40 ? percentile(values.slice(0,20), .95) : null;
      const slower = previous !== null && high > previous * 1.1 && high > target;
      if (high > target) warnings++;
      return html`<details data-preserve-open="rel-${label}"><summary>
        <span class="rel-name">${label}<small>p50 ${ms(median)} · 20 samples</small></span>
        ${pill("p95 " + ms(high), high > target ? "warn" : "ok")}${svg("chev")}</summary>
        <div class="rel-detail"><p>Target ${ms(target)} or less.${previous !== null ? " Previous 20 at p95 " + ms(previous) + "." : ""}</p>
          ${slower && html`<strong>Over 10% slower than the previous 20.</strong>`}
          ${high > target && html`<p>${action}</p>`}</div></details>`;
    };
    const readings = html`
      ${tab.load > 0 && row("Document load", pill(ms(tab.load), slowLoad ? "warn" : "mut"))}
      ${slowLoad && html`<p>Load exceeded 2.5 seconds. Check the connection and compare another device.</p>`}
      ${group("Page changes", tab.page, 100, "Revisit the same page. If API reads are fast, check browser load and page rendering.")}
      ${group("API reads", tab.read, 250, "Compare a second connection. If both are slow, review service health and recent incidents.")}
      ${group("API writes", tab.write, 400, "Check service health and scheduled jobs. Verify the last save before retrying.")}`;
    return block(title, html`${readings}
      <p>Successful foreground checks in this tab. API times end at response headers. p50 is the median. p95 covers 95% of the last 20 samples.</p>
      <p>Use Run checks to update timings.</p>${toggle}`, pill(warnings ? warnings + " above target" : "Timing", warnings ? "warn" : "mut"));
  }

  const priority = { attention: 0, unavailable: 1, stale: 2, unknown: 3, limited: 4, current: 5 };
  const ordered = [...cards].sort(([a], [b]) => priority[checks[a].state] - priority[checks[b].state]);
  const review = ordered.filter(([id]) => priority[checks[id].state] < 3).length;
  // A failed check should never be tucked away under "Remaining jobs".
  const jobPriority = { attention: 0, overdue: 1, stale: 2, missing: 3, skipped: 4, current: 5 };
  const jobs = checks.background.jobs?.slice().sort((a, b) => jobPriority[a.state] - jobPriority[b.state]);
  const pending = jobs?.some(j => j.state !== "missing")
    ? jobs.filter(j => ["attention", "overdue", "stale"].includes(j.state)).length : null;
  const jobStates = {
    attention: ["Failed", "bad"], stale: ["Stale", "warn"], overdue: ["Run missing", "warn"],
    missing: ["No record", "mut"], current: ["Completed", "ok"], skipped: ["Skipped", "mut"],
  };
  const services = block("Service health", ordered.map(([id, name, icon, links]) => {
    const { state, detail, evidence, workers } = checks[id];
    const [label, tone] = states[state];
    return html`<details data-preserve-open="rel-${id}"><summary>
      <span class="ic ${tone}">${svg(icon)}</span>
      <span class="rel-name">${name}<small>${evidence ? time(evidence.at) : "View evidence"}</small></span>
      ${pill(label, tone)}${svg("chev")}</summary>
      <div class="rel-detail"><p>${detail}</p>
        ${evidence && html`<p>${evidence.label} · ${time(evidence.at)}</p>`}
        ${workers?.map(worker => row(worker.label, pill(worker.ready ? worker.version || "Ready" : "Unavailable", worker.ready ? "ok" : "warn")))}
        <div class="rel-actions">${links.map(link => link.href
          ? html`<a class="btn soft" href="${link.href}">${link.label}</a>`
          : html`<button class="btn soft" type="button" data-act="${link.action}">${link.label}</button>`)}</div>
      </div></details>`;
  }), pill(review ? review + " to review" : cards.length + " checks", review ? "warn" : "mut"));
  const jobRows = jobs?.map(job => html`<details data-preserve-open="rel-${job.id}">
    <summary><span class="rel-name">${job.label}</span>${pill(...jobStates[job.state])}${svg("chev")}</summary>
    <div class="rel-detail">${row("Last scheduled", job.scheduledAt ? time(job.scheduledAt) : "No record")}
      ${row("Last success", job.lastSuccess ? time(job.lastSuccess) : "No record")}
      ${row("Last failure", job.lastFailure ? time(job.lastFailure) : "No record")}</div></details>`);
  const visibleJobs = Math.max(4, pending ?? 0);
  const runs = block("Scheduled jobs", jobRows?.length ? html`
    ${jobRows.slice(0, visibleJobs)}
    ${jobRows.length > visibleJobs && html`<details class="rel-more-jobs" data-preserve-open="rel-other-jobs">
      <summary><span class="rel-name">Remaining jobs (${jobRows.length - visibleJobs})</span>${svg("chev")}</summary>
      ${jobRows.slice(visibleJobs)}
    </details>`}`
    : html`<p>Scheduled job records are unavailable.</p>`, jobs ? pill(jobs.length + " jobs") : null);
  const source = release?.source;
  const shell = document.querySelector('meta[name="sc-release"]')?.content;
  const matching = source && shell ? shell === source : null;
  const verified = release?.assets.filter(asset => asset.state === "current").length;
  const identity = !!(release?.version && source);
  const check = (label, value, yes, no) => row(label, value == null ? pill("Unknown") : value ? pill(yes, "ok") : pill(no, "warn"));
  const deployment = block("Deployment checks", html`
    <div class="rel-build"><strong>${release?.version || "Version unavailable"}</strong>
      <small>${source ? "Build " + source.slice(0, 8) : "No verified build ID"}</small></div>
    ${worker && html`<details data-preserve-open="rel-worker"><summary><span class="rel-name">Worker ${worker.id.slice(0,8)}</span>${svg("chev")}</summary>
      <div class="rel-detail"><p>Uploaded ${time(worker.uploadedAt)} UK time</p><p>${worker.id}</p></div></details>`}
    ${check("Release identity", release && identity, "Present", "Incomplete")}
    ${check("Open Admin tab", matching, "Matches", "Reload needed")}
    ${check("Database migrations", schema, "Applied", "Incomplete")}
    ${row("Files verified at build", release?.verifiedFiles ? pill(release.verifiedFiles, "ok") : pill("Unknown"))}
    ${row("App entry files", release ? pill(verified + " / " + release.assets.length, verified === release.assets.length ? "ok" : "warn") : pill("Unknown"))}
    ${matching === false && html`<p role="alert">This tab is on a different build. Save any edits and reload Admin.</p>`}
    <div class="rel-actions" id="rel-view-build"><button class="btn soft" type="button" data-act="rel-tab" data-id="releases">View releases${svg("chev")}</button></div>`);
  const assets = block("App entry files", html`<p>These checks read the packaged JavaScript for each app. Public availability and sign-in need separate checks.</p>
    ${release ? release.assets.map(({ name, id, state }) => row(html`<span class="rel-name">${name}<small>${id?.slice(0, 12)}</small></span>`,
      pill(({ current: "Available", missing: "Missing", invalid: "Invalid response", unavailable: "Unavailable" })[state], state === "current" ? "ok" : "warn")))
      : html`<p>No release manifest could be read.</p>`}`);
  const versions = block("Build history", html`<p>Earlier builds are retained for open tabs. Check the deployment record before choosing a recovery version.</p>
    ${release?.history.length ? release.history.map(item => html`<details data-preserve-open="rel-${item.source}">
      <summary><span class="rel-name">${item.version}<small>Build ${item.source.slice(0, 8)}</small></span>${pill("Retained")}${svg("chev")}</summary>
      <div class="rel-detail"><p>Browser assets · ${item.id}</p><div class="rel-actions">
        ${source && open("Compare changes", "/compare/" + item.source + "..." + source)}
        ${open("View build", "/commit/" + item.source)}</div></div></details>`)
      : html`<p>No earlier builds are recorded in this package.</p>`}`);
  const controls = block("Release workflow", html`<p>Changes ship through the Strangers repository. Check the tests and review the proposed changes there.</p>
    <div class="rel-actions">${open("Test runs", "/actions/workflows/test.yml")}${open("Pull requests", "/pulls")}<a class="btn soft" href="/api/admin/reliability" download="strangers-reliability.json">${svg("dl")}Download fresh checks</a></div>
    <details data-preserve-open="rel-recovery"><summary><span class="rel-name">Recovery steps</span>${svg("chev")}</summary>
    <div class="rel-detail"><ol><li>Record the affected build and incident references.</li>
      <li>Confirm the last working version in the deployment log and compare changes. Check database compatibility before reverting.</li>
      <li>Review a revert through the usual release workflow. Verify the resulting version and recheck the affected services.</li></ol>
      ${source && open("Inspect current build", "/commit/" + source)}</div></details>`);
  const reports = block("Incidents in the last 24 hours", html`
    ${incidents?.reports.length ? html`<p>Latest ${incidents.reports.length} of ${incidents.total} distinct reports. Occurrences include earlier repeats.</p>
      ${incidents.reports.map(item => html`<button type="button" class="rel-incident" data-act="rel-error" data-id="${item.code}">
      <span class="ic warn">${svg("pulse")}</span><span class="rel-name">${item.app} · ${item.code}<small>${item.type} · ${time(item.last)}</small></span>
      ${pill(item.occurrences + "×")}${svg("chev")}</button>`)}`
      : html`<p>${incidents ? "No errors recorded in the last 24 hours." : "Error reports are unavailable. Try running checks again."}</p>`}
    <div class="rel-actions"><button type="button" class="btn soft" data-act="system-health-errors">Open error history${svg("chev")}</button></div>`);
  const metric = (label, count, key, jobs = false) => html`<button type="button" class="group glass" ${jobs && "data-jobs"} data-act="rel-tab" data-id="${key}" aria-controls="rel-${key}"><span>${label}</span>
    ${count == null ? html`<span class="rel-no-data">No data</span>` : html`<strong class="${count > 0 ? "rel-alert-count" : ""}">${count}</strong>`}</button>`;
  const panel = (key, ...children) => html`<div id="rel-${key}" class="rel-pane" ${key !== selected && "hidden"}>${children}</div>`;
  return html`<div class="rel-workspace">
    ${head("Reliability and deployment", "", html`<button type="button" class="btn" data-act="rel-refresh">${svg("refresh")}Run checks</button>`)}
    <p class="rel-asof" role="status">Checked ${time(checkedAt)} UK time</p><p id="rel-error" role="alert"></p>
    <div class="rel-stats">${metric("Service alerts", review, "services")}${metric("Late or failed jobs", pending, "services", true)}${metric("Incidents · 24h", incidents?.total, "incidents")}</div>
    <div role="group" aria-label="Reliability views" class="rel-tabs">${Object.keys(tabs).map(tab)}</div>
    <div class="rel-layout"><div class="rel-content">
      ${panel("services", services, browserTimes(), runs)}
      ${panel("releases", assets, versions)}
      ${panel("incidents", reports)}
    </div><aside class="rel-proof">${deployment}</aside><aside class="rel-tools">${controls}</aside></div>
  </div>`;
};
