const route = "/api/rota/week/staffing";
const pounds = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" });
const money = pence => pounds.format(pence / 100);
const inputAmount = value => value == null ? "" : (value / 100).toFixed(2);
const toPence = input => input.value === "" ? null : Math.round(Number(input.value) * 100);

export function createStaffingPlan({ ICON, api, btn, ghost, openSheet, closeSheets, shortM, hrs, editOccurrence }) {
  const { el, svgi, addDays, londonToday } = SC;
  const redraw = state => {
    if (!state.view.alive()) return;
    const panel = state.view.panel.querySelector(".prep-staffing");
    if (!panel) return;
    const focused = panel.contains(document.activeElement) ? document.activeElement.dataset.rotaFocus : null;
    panel.replaceChildren(content(state));
    if (focused) panel.querySelector(`[data-rota-focus="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  };

  async function load(state, site) {
    const last = state.staffing?.site === site ? state.staffing.data : null;
    const next = state.staffing = { site, loading: true, data: last };
    redraw(state);
    try {
      const params = new URLSearchParams({ start: state.week, site });
      next.data = await api("GET", `${route}?${params}`, undefined, { optionalDependency: true });
      if (next.data.site !== site || next.data.week !== state.week || !Array.isArray(next.data.rows)) throw new Error();
    } catch {
      next.data = last;
      next.failed = true;
    } finally {
      next.loading = false;
      if (state.staffing === next) redraw(state);
    }
  }

  function editInput(state, site, first, last, initial) {
    const body = el("div", { class: "sbody prep-sales-form" });
    const status = el("p", { class: "smsg", role: "status" });
    const ready = () => state.view.onWeek() && state.staffing?.site === site && body.isConnected;
    let version, request, saving = false;
    const field = (label, options) => {
      const input = el("input", options);
      const group = el("label", { class: "field" }, el("span", { class: "label", text: label }), input);
      return { group, input };
    };
    const date = field("Date", { type: "date", min: first, max: last, value: initial, required: true });
    const sales = field("Actual sales (£)", { type: "number", min: 0, max: 1000000, step: ".01", inputmode: "decimal" });
    const expected = field("Expected sales (£)", { type: "number", min: 0, max: 1000000, step: ".01", inputmode: "decimal" });
    const target = field("Target sales per paid hour (£)", { type: "number", min: ".01", max: 1000000, step: ".01", inputmode: "decimal" });
    const form = el("form", { class: "prep-sales-form" });
    const save = el("button", { class: "btn", type: "submit", text: "Save figures", disabled: true });
    const reload = btn("Load saved figures", () => read(), "btn soft sm", { "data-w": null, hidden: true });
    const note = el("p", { class: "note" });
    const fields = el("div", { class: "prep-sales-form" });
    let today;
    const query = () => `${route}/input?${new URLSearchParams({ site, day: date.input.value })}`;
    async function read() {
      const reading = request = {};
      const historical = date.input.value < today;
      version = undefined;
      save.disabled = true;
      reload.hidden = true;
      fields.hidden = true;
      if (!date.input.value || !date.input.validity.valid) { status.textContent = ""; return; }
      status.textContent = "Loading saved figures…";
      try {
        const values = await api("GET", query(), undefined, { optionalDependency: true });
        if (request !== reading || !ready()) return;
        version = values.version;
        sales.input.value = inputAmount(values.salesPence);
        expected.input.value = inputAmount(values.expectedPence);
        target.input.value = inputAmount(values.targetPerHourPence);
        sales.group.hidden = sales.input.disabled = !historical;
        expected.group.hidden = expected.input.disabled = historical;
        target.group.hidden = target.input.disabled = historical;
        note.textContent = historical ? "Use the shop’s actual sales on a consistent basis. Leave blank to exclude this date."
          : "Leave expected sales blank to use the same weekday’s sales history. Leave the target blank when there’s no sales-per-hour target.";
        fields.hidden = false;
        status.textContent = "";
        save.disabled = false;
      } catch {
        if (request !== reading || !ready()) return;
        status.textContent = "Couldn’t load the saved figures.";
        reload.hidden = false;
      }
    }
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (!ready() || version === undefined || saving || !form.reportValidity()) return;
      const url = query();
      const data = date.input.value < today
        ? { ifVersion: version, salesPence: toPence(sales.input) }
        : { ifVersion: version, expectedPence: toPence(expected.input), targetPerHourPence: toPence(target.input) };
      saving = save.disabled = date.input.disabled = true;
      status.textContent = "Saving figures…";
      try {
        await api("PUT", url, data);
        if (ready()) closeSheets();
        if (state.view.alive() && state.staffing?.site === site) await load(state, site);
      } catch (error) {
        if (!ready()) return;
        status.textContent = error.message || "Couldn’t save these figures. Try again.";
        if (error.status === 409) {
          version = undefined;
          reload.hidden = false;
          reload.focus({ preventScroll: true });
        }
      } finally {
        saving = date.input.disabled = false;
        save.disabled = version === undefined;
      }
    });
    date.input.addEventListener("change", read);
    today = londonToday();
    fields.append(sales.group, expected.group, target.group, note);
    form.append(date.group, fields, status, el("div", { class: "sfoot" }, ghost("Cancel", closeSheets), reload, save));
    const source = state.view.d.sites.find(row => row.id === site);
    body.append(el("p", { class: "note", text: source.name }), form);
    openSheet("Sales and labour inputs", body);
    read();
  }

  function recurringGaps(data) {
    const rows = data.rows.filter(row => row.recurringGaps);
    if (!rows.length) return null;
    return el("div", { class: "prep-demand-content prep-demand-attention" },
      el("h3", { text: "Recurring minimum-cover gaps" }),
      el("ul", { class: "prep-rows" }, ...rows.map(row => {
        const gaps = row.recurringGaps;
        return el("li", {}, el("details", { class: "prep-cover" },
          el("summary", { text: `${shortM(row.day)} · ${gaps.samples.length} of ${gaps.observed} published dates` }),
          el("ul", { class: "prep-observations" }, ...gaps.samples.map(sample => el("li", {
            text: `${shortM(sample.day)} · ${sample.gaps.map(gap => `${gap.from}–${gap.until}`).join(", ")}`,
          })))));
      })));
  }

  function comparison(state, data, site) {
    const caseDate = data.rows[0]?.day ?? data.today;
    const update = day => editInput(state, site, data.firstSalesDay, [data.today, addDays(state.week, 6)].sort()[1], day);
    const metric = (label, value) => el("div", {}, el("dt", { text: label }), el("dd", { text: value }));
    const details = row => {
      const source = row.source === "manual" ? "Entered estimate" : row.source === "history" ? "From recorded sales" : "";
      const evidence = row.historicalSales.length ? el("details", { class: "prep-cover" },
        el("summary", { text: `Sales history · ${row.historicalSales.length} dates` }),
        el("ul", { class: "prep-observations" }, ...row.historicalSales.map(item =>
          el("li", { text: `${shortM(item.day)} · ${money(item.salesPence)}` })))) : null;
      const min = row.availableHours.min, max = row.availableHours.max;
      const available = min === max ? hrs(min) : `${hrs(min)}–${hrs(max)}`;
      const sameHours = row.assignedHours === min;
      const delta = row.hoursDifference;
      const difference = delta && (delta.min > 0 ? `${hrs(delta.min)}h ${delta.min !== delta.max ? "or more " : ""}over`
        : delta.max < 0 ? `${hrs(Math.abs(delta.max))}h ${delta.min !== delta.max ? "or more " : ""}under` : "");
      return el("li", { class: "prep-demand-day" },
        el("div", { class: "prep-demand-head" }, el("b", { text: shortM(row.day) }),
          btn("Edit figures", () => update(row.day), "btn ghost sm", {
            "aria-label": `Edit figures for ${shortM(row.day)}`, "data-rota-focus": `staffing-edit:${row.day}`, "data-w": null,
          })),
        el("dl", { class: "prep-sales-values" },
          metric("Expected sales", row.expectedSalesPence === null ? "Unavailable" : money(row.expectedSalesPence)),
          metric(sameHours ? "Assigned and available" : "Available after absence", `${available}h`),
          sameHours ? null : metric("Assigned", `${hrs(row.assignedHours)}h`),
          row.salesPerHourPence === null ? null : metric("Sales per paid hour", money(row.salesPerHourPence)),
          row.staffingHours === null ? null : metric("Sales-based allowance", `${hrs(row.staffingHours)}h`)),
        source ? el("span", { class: "prep-meta", text: source }) : null,
        row.staffingHours === null ? null : el("span", { class: "prep-meta", text: `Target ${money(row.targetPerHourPence)}/h${difference ? ` · ${difference}` : ""}` }),
        evidence);
    };
    return el("div", { class: "prep-demand-content" },
      el("div", { class: "prep-demand-head" }, el("h3", { text: "Sales and paid hours" }),
        btn("Enter sales figures", () => update(caseDate), "btn soft sm", { "data-rota-focus": "staffing-input", "data-w": null })),
      el("details", { class: "prep-cover" }, el("summary", { text: "How the figures are calculated" }),
        el("p", { class: "note", text: "The forecast uses the median of three or four matching weekdays. Available paid hours account for approved absence. A range means break times are unknown. Cover gaps use the current opening hours and minimum." })),
      data.rows.length ? el("ul", { class: "prep-rows" }, ...data.rows.map(details))
        : el("p", { class: "note", text: "No open planning dates for this site this week." }));
  }

  function cover(state, data) {
    if (!data.absences.length) return null;
    return el("div", { class: "prep-demand-content prep-demand-attention" },
      el("h3", { text: "Cover for approved absence" }),
      el("ul", { class: "prep-rows" }, ...data.absences.map(shift => {
        const current = state.view.d.shifts.find(row => row.id === shift.id);
        return el("li", {},
          el("b", { text: `${shortM(shift.day)} · ${shift.start}–${shift.end}` }),
          el("span", { class: "prep-meta", text: `${shift.assigned} · ${shift.wholeShift ? "Full shift" : "Part of shift"}` }),
          shift.candidates.length ? el("ol", { class: "prep-observations" }, ...shift.candidates.map(candidate => el("li", {},
            el("b", { text: candidate.name }), el("span", { class: "prep-meta", text: `${hrs(candidate.hoursIfGiven)}h if assigned${candidate.overtimeIfGiven > 0 ? ` · ${hrs(candidate.overtimeIfGiven)}h overtime` : ""}${candidate.contractMax == null ? " · Contract limit unset" : ""}${candidate.training === "confirmed" ? " · Training recorded" : candidate.training === "unknown" ? " · Training unverified" : ""}` }))))
            : el("span", { class: "prep-meta", text: "No eligible cover found." }),
          current ? btn(shift.wholeShift ? "Review shift" : "Review absence on rota", () => editOccurrence(current, state.view.d),
            "btn ghost sm", { "data-rota-focus": `staffing-cover:${shift.id}:${shift.start}`, "data-w": null }) : null);
      })));
  }

  function content(state) {
    const sites = state.view.d.sites.filter(site => site.inUse);
    const site = state.staffing?.site ?? sites[0]?.id;
    if (!site) return "";
    const data = state.staffing?.data;
    const chooser = el("select", { "aria-label": "Staffing plan site", "data-rota-focus": "staffing-site",
      onchange: event => load(state, event.currentTarget.value) },
    ...sites.map(row => el("option", { value: row.id, selected: row.id === site, text: row.name })));
    return el("details", { class: "prep-group prep-demand", open: state.staffingOpen, ontoggle: event => {
      if (!event.currentTarget.isConnected) return;
      state.staffingOpen = event.currentTarget.open;
      if (state.staffingOpen && !state.staffing) load(state, site);
    }},
    el("summary", { "data-rota-focus": "staffing-plan" }, el("span", { text: "Sales, staffing and absence cover" }),
      el("span", { class: "prep-arrow", "aria-hidden": "true" }, svgi(ICON.chevR))),
    el("div", { class: "prep-demand-content" }, el("label", { class: "field" }, el("span", { class: "label", text: "Site" }), chooser),
      state.staffing?.loading ? el("p", { class: "note", role: "status", text: "Checking staffing…" }) : null,
      state.staffing?.failed ? el("div", {},
        el("p", { class: "note", role: "status", text: "Couldn’t check staffing." }),
        btn("Retry staffing plan", () => load(state, site), "btn soft sm", { "data-rota-focus": "staffing-retry", "data-w": null })) : null),
    data ? recurringGaps(data) : null, data ? cover(state, data) : null, data ? comparison(state, data, site) : null);
  }

  return { content, refresh: state => {
    if (state.staffingOpen && state.staffing?.site) load(state, state.staffing.site);
  } };
}
