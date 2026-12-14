import { createStaffingPlan } from "./staffing-plan.js";
import { dailyRest, hoursFromMinutes, paidMinutes, REST_MINS } from "./staffing.js";

// The Week view owns the rota. This panel reviews additions and only writes on Add to draft.
export function createWeekPreparation({ R, ICON, DAY_NAMES, api, get, readWeek, render, btn, ghost,
  openSheet, closeSheets, refreshAfterSheet, rememberFocus, longD, shortM, hrs, plural, jobWord, editOccurrence }) {
  const { el, svgi, kids, londonToday, addDays, dow, reveal } = SC;
  const prepareUrl = "/api/rota/week/prepare";
  const routinesUrl = "/api/rota/routines";
  const staffing = createStaffingPlan({ ICON, api, btn, ghost, openSheet, closeSheets, shortM, hrs, editOccurrence });
  let review;
  const adding = new Set();
  const account = () => R.auth?.user;
  const boardVersion = d => JSON.stringify([d.publishedAt, d.sites, d.people, d.timeOff, d.shifts.map(s => [s.id, s.updatedAt])]);

  function mount(d, isCurrent) {
    if (account()?.role !== "admin") { review = undefined; return null; }
    const owner = account().id;
    const id = `${owner}:${d.week}`;
    if (review?.id !== id) review = { id, week: d.week, phase: "idle", expanded: false, source: "routines", replacements: new Set(), groups: new Map() };
    const state = review;
    if (state.phase === "ready" && state.boardVersion !== boardVersion(d)) {
      state.phase = "refresh";
      state.message = "The rota changed. Refresh the review before saving this draft.";
    }
    const panel = el("section", { id: "prepare-week", class: "glass prep-review", "aria-labelledby": "prepare-week-title" });
    const trigger = btn("Prepare week", () => toggle(state), "btn soft prep-trigger", {
      "aria-controls": panel.id, "data-rota-focus": "prepare-week", "data-w": null,
    });
    const onWeek = () => review === state && account()?.id === owner && account()?.role === "admin" && R.tab === "week" && R.week === d.week;
    state.view = { panel, trigger, d, onWeek, alive: () => onWeek() && isCurrent() && panel.isConnected };
    draw(state);
    return { panel, trigger };
  }

  function toggle(state) {
    if (!state.view.alive()) return;
    state.expanded = !state.expanded;
    if (!state.expanded) { draw(state); return; }
    if (state.phase === "idle") load(state);
    else draw(state);
    state.view.panel.querySelector("h2").focus({ preventScroll: true });
    reveal(state.view.panel);
  }

  async function load(state, syncBoard = false) {
    if (!state.view.alive() || state.phase === "loading" || adding.has(state.id)) return;
    const { week, source, replacements } = state;
    const params = new URLSearchParams({ start: week, source });
    if (replacements.size) params.set("replace", [...replacements].join(","));
    const needsReview = state.phase === "refresh";
    const version = boardVersion(state.view.d);
    const focusInside = state.view.panel.contains(document.activeElement);
    state.phase = "loading";
    state.message = "";
    state.signals = undefined;
    state.refreshRequested = false;
    draw(state);
    if (focusInside) state.view.panel.querySelector("h2")?.focus({ preventScroll: true });
    try {
      const [preview, loadedWeek] = await Promise.all([
        get(`${prepareUrl}?${params}`),
        syncBoard ? readWeek(week) : null,
      ]);
      if (preview.week !== week || preview.source !== source || !Array.isArray(preview.slots)) throw new Error("Couldn’t load the review for this week.");
      state.boardVersion = loadedWeek ? boardVersion(loadedWeek) : version;
      if (state.refreshRequested || (!loadedWeek && state.boardVersion !== boardVersion(state.view.d))) {
        state.phase = "refresh";
        state.message = "The rota changed while this review was loading. Refresh the review before adding shifts.";
        return;
      }
      state.preview = preview;
      state.phase = "ready";
      state.picks = new Map();
      state.groups.clear();
      if (needsReview) state.message = "Review refreshed. Check the latest shifts and cover before adding.";
      if (state.view.alive() && loadedWeek) await render({ loadedWeek, preserveOverlay: true });
      loadSignals(state);
      staffing.refresh(state);
    } catch (error) {
      state.phase = error.status === 409 || syncBoard ? "refresh" : "failed";
      state.message = error.message || "Couldn’t load the review.";
    } finally {
      if (state.view.alive()) {
        const focusError = focusInside && document.activeElement.id === "prepare-week-title" && state.phase !== "ready";
        draw(state);
        if (focusError) focusNotice(state);
      }
    }
  }

  function changeReview(state, { source = state.source, replacements = state.replacements } = {}, trigger) {
    if (!state.view.alive() || state.phase === "loading" || adding.has(state.id)) return;
    const switching = source !== state.source;
    const start = () => {
      state.source = source;
      state.replacements = replacements;
      state.picks = new Map();
      load(state);
    };
    if (!state.picks?.size && (!switching || !state.replacements.size)) { start(); return; }
    const body = el("div", { class: "sbody" },
      el("p", { class: "note", text: switching ? "Switching source clears the cover and replacement choices in this review."
        : "Changing replacements clears the current cover choices so you can pick from the updated candidates." }),
      el("div", { class: "sfoot" },
        ghost("Keep reviewing", closeSheets),
        btn(switching ? "Switch source" : "Review replacements", () => { closeSheets(); start(); })));
    openSheet(switching ? "Switch preparation source?" : "Update replacement review?", body, { trigger });
  }

  async function apply(state) {
    if (!state.view.alive() || state.phase !== "ready" || adding.has(state.id)) return;
    const { token, published } = state.preview;
    if (!token || published) return;
    const { week } = state;
    adding.add(state.id);
    state.phase = "saving";
    const panel = state.view.panel;
    const focusedInReview = () => document.activeElement === document.body || state.view.panel.contains(document.activeElement);
    draw(state);
    let saved = false;
    try {
      const result = await api("POST", prepareUrl, { week, token, source: state.source, replacements: [...state.replacements],
        assignments: Object.fromEntries(state.picks) });
      state.phase = "saved";
      const changes = [result.added || !result.replaced ? `${plural(result.added, "shift")} added to the draft` : "",
        result.replaced ? `${plural(result.replaced, "shift")} replaced` : "", result.open ? `${result.open} left open` : ""].filter(Boolean);
      state.message = changes.join(" · ") + ".";
      state.replacements = new Set();
      state.picks = new Map();
      saved = true;
    } catch (error) {
      state.phase = "refresh";
      state.message = error.status === 409 ? (error.message || "This week changed while you were reviewing it.")
        : error.status ? error.message : "Couldn’t confirm the draft was saved. Refresh the review before trying again.";
    } finally {
      adding.delete(state.id);
      const current = review;
      if (saved && current?.id === state.id && current.view.onWeek()) {
        // The review may have been closed or replaced while the save was in flight.
        if (current !== state) { current.phase = "saved"; current.message = state.message; }
        const moveFocus = current === state && state.expanded && panel.isConnected && focusedInReview();
        await render({ preserveOverlay: true });
        if (moveFocus && state.view.alive() && document.activeElement === document.body) focusNotice(state);
      } else if (state.view.alive()) {
        const moveFocus = state.expanded && focusedInReview();
        draw(state);
        if (moveFocus) focusNotice(state);
      } else if (current?.id === state.id && current.view.alive()) {
        current.phase = "refresh";
        current.message = state.message;
        draw(current);
      }
    }
  }

  function focusNotice(state) {
    state.view.panel.querySelector("[data-prep-notice]")?.focus({ preventScroll: true });
  }

  async function loadSignals(state) {
    const request = state.signals = {};
    try {
      const result = await api("GET", `/api/rota/week/planning-signals?start=${encodeURIComponent(state.week)}`, undefined, { optionalDependency: true });
      if (!Array.isArray(result.signals)) throw new Error("Couldn’t load recorded hours.");
      request.rows = result.signals;
    } catch {
      request.failed = true;
    }
    if (state.signals !== request || !state.view.alive()) return;
    state.view.panel.querySelector(".prep-signals")?.replaceChildren(signalContent(state));
  }

  function signalContent(state) {
    const signals = state.signals;
    if (signals?.failed) return el("div", { class: "prep-signals-footer" },
      el("p", { class: "note", text: "Couldn’t load recorded hours." }),
      btn("Retry recorded hours", () => loadSignals(state), "btn soft sm", { "data-w": null }));
    if (!signals?.rows) return "";
    if (!signals.rows.length) return el("p", { class: "note prep-signal-empty", text: "No recurring overruns found in recent recorded hours." });
    const rows = signals.rows.map(signal => {
      const dates = signal.recent.map(observation => el("span", { class: "prep-meta",
        text: `${shortM(observation.day)} · ${hrs(observation.plannedHours)}h planned · ${hrs(observation.workedHours)}h recorded` }));
      return el("li", {}, el("b", { text: `${signal.siteName} · ${shortM(signal.day)}` }),
        el("span", { class: "prep-meta", text: `Ran over on ${signal.overrunCount} of ${signal.observedCount} observed dates · typically ${hrs(signal.typicalExtraHours)}h extra` }), ...dates);
    });
    return disclosure(state, "signals", "Planned and recorded hours", signals.rows.length,
      el("div", { class: "prep-signal-content" },
        el("p", { class: "note", text: "Based on shifts with recorded hours. This can cover only part of the site’s rota." }),
        el("ul", { class: "prep-rows" }, ...rows)),
      { tone: "attention" });
  }

  function draw(state) {
    const { panel, trigger, d } = state.view;
    trigger.setAttribute("aria-expanded", String(state.expanded));
    panel.hidden = !state.expanded;
    if (!state.expanded) { panel.replaceChildren(); return; }
    const restore = rememberFocus(panel);
    const saving = adding.has(state.id);
    const head = el("header", { class: "prep-head" },
      el("h2", { id: "prepare-week-title", tabindex: "-1", "data-rota-focus": "prepare-title", text: "Prepare week" }),
      ghost("Routines", () => openRoutines(state, d), { class: "btn ghost sm", "aria-haspopup": "dialog",
        "data-rota-focus": "prepare-routines", disabled: saving, "data-w": null }));
    const sourceControl = el("div", { class: "prep-sources", role: "group", "aria-label": "Preparation source" },
      ...[["routines", "Saved routines"], ["published", "Last published week"]].map(([source, label]) =>
        btn(label, e => changeReview(state, { source, replacements: new Set() }, e.currentTarget), "btn soft", {
          "aria-pressed": String(state.source === source), "data-rota-focus": `prep-source:${source}`, "data-w": null,
          disabled: saving || state.phase === "loading" || source === state.source,
        })));
    let body;
    if (saving || state.phase === "loading") {
      body = el("p", { class: "note", role: "status", text: saving ? "Adding shifts to the draft…" : "Checking the week…" });
    } else if (state.phase === "failed" || state.phase === "refresh") {
      const refresh = state.phase === "refresh";
      body = el("div", { class: "prep-notice" }, notice(state.message, true),
        state.picks?.size || state.replacements.size ? el("p", { class: "note", text: "A fresh review clears your pending choices." }) : null,
        btn(refresh ? "Refresh review" : "Try again", () => {
          if (refresh) state.replacements = new Set();
          return load(state, refresh);
        }, "btn soft", { "data-w": null }));
    } else if (state.phase === "saved") {
      body = el("div", { class: "prep-notice" }, notice(state.message),
        btn("Review again", () => load(state), "btn soft", { "data-w": null }));
    } else if (state.phase === "ready") {
      body = previewBody(state);
    }
    panel.replaceChildren(head, sourceControl, body || "");
    restore();
  }

  const notice = (text, error = false) => el("p", { class: error ? "smsg" : "note", role: error ? "alert" : "status",
    tabindex: "-1", "data-prep-notice": "", text });

  function disclosure(state, key, title, count, children, { open = false, tone = "" } = {}) {
    return keepDisclosure(state, key, el("details", { class: `prep-group ${tone}`, open: state.groups.get(key) ?? open },
      el("summary", { "data-rota-focus": `prep-group:${key}` }, el("h3", { text: title }), el("span", { class: "prep-count" }, count),
        el("span", { class: "prep-arrow", "aria-hidden": "true" }, svgi(ICON.chevR))), children));
  }

  function keepDisclosure(state, key, details) {
    details.addEventListener("toggle", () => { if (details.isConnected) state.groups.set(key, details.open); });
    return details;
  }

  function coverConflict(slot, other) {
    if (slot.day === other.day) return slot.start < other.end && other.start < slot.end ? "Overlaps another cover choice" : "";
    const [left, right] = slot.day < other.day ? [slot, other] : [other, slot];
    if (addDays(left.day, 1) !== right.day) return "";
    return dailyRest(left.end, right.day, right.start) < REST_MINS ? "Less than 11h rest between cover choices" : "";
  }

  function previewBody(state) {
    const { preview, picks } = state;
    const openSlots = preview.slots.filter(s => s.kind === "open");
    const ready = preview.slots.filter(s => s.kind === "ready");
    const kept = preview.slots.filter(s => s.kind === "kept" && !s.skippedOccurrence);
    const skipped = preview.slots.filter(s => s.kind === "skipped" || s.skippedOccurrence);
    const coverage = preview.coverage || [];
    const coverageCount = preview.coverageCount ?? coverage.length;
    const total = openSlots.length + ready.length;
    const replacements = preview.slots.filter(s => s.replacement?.selected);
    const adding = total - replacements.length;
    const openCount = document.createTextNode("");
    const addSummary = el("p", { class: "note", role: "status" });
    const candidateRows = [];
    const coverLabels = [];

    function updateChoices() {
      const remaining = openSlots.length - picks.size;
      openCount.data = remaining === openSlots.length ? String(remaining) : `${remaining} of ${openSlots.length}`;
      addSummary.textContent = [adding ? `${plural(adding, "shift")} to add` : "",
        replacements.length ? `${plural(replacements.length, "shift")} to replace` : "",
        remaining ? plural(remaining, "open shift") : ""].filter(Boolean).join(" · ");
      for (const { slot, input, detail, candidate } of candidateRows) {
        const others = openSlots.filter(other => other !== slot && picks.get(other.key) === candidate.userId);
        const conflict = others.map(other => coverConflict(slot, other)).find(Boolean);
        input.disabled = Boolean(conflict);
        const extra = others.reduce((sum, other) => sum + paidMinutes(other), 0);
        // Rounding whole paid minutes to two decimal places keeps enough precision to recover them.
        const before = Math.round(candidate.hoursBefore * 60) + extra;
        const after = before + paidMinutes(slot);
        const hoursBefore = hoursFromMinutes(before);
        const projected = hoursFromMinutes(after);
        const overtime = candidate.contractMax == null ? 0 : hoursFromMinutes(Math.max(0, after - candidate.contractMax * 60));
        detail.textContent = conflict || `${hrs(hoursBefore)}h → ${hrs(projected)}h this week${overtime > 0 ? ` · ${hrs(overtime)}h overtime` : ""}${candidate.primarySite ? " · Usual site" : ""}${candidate.contractMax == null ? " · Contract limit unset" : ""}${candidate.training === "confirmed" ? " · Training recorded" : candidate.training === "unknown" ? " · Training unverified" : ""}`;
      }
      for (const { slot, label: action, status } of coverLabels) {
        const chosen = slot.candidates.find(candidate => candidate.userId === picks.get(slot.key));
        action.textContent = chosen ? "Change cover" : "Choose cover";
        status.textContent = chosen ? `${chosen.name} selected` : "Open shift";
      }
    }

    function coverPicker(slot) {
      if (!slot.candidates?.length) return el("span", { class: "prep-meta", text: "No eligible cover found" });
      const action = el("span");
      const status = el("span", { class: "prep-pick-status" });
      const key = `cover:${slot.key}`;
      coverLabels.push({ slot, label: action, status });
      const radio = candidate => {
        const input = el("input", { type: "radio", name: `prepare-cover-${slot.key}`, value: candidate?.userId || "",
          "data-rota-focus": `${key}:${candidate?.userId || "open"}`,
          checked: candidate ? picks.get(slot.key) === candidate.userId : !picks.has(slot.key), onchange: () => {
            if (candidate) picks.set(slot.key, candidate.userId);
            else picks.delete(slot.key);
            updateChoices();
          } });
        const detail = candidate ? el("small", { class: "prep-meta" }) : null;
        if (candidate) candidateRows.push({ slot, input, detail, candidate });
        return el("label", { class: "prep-choice" }, input,
          el("span", {}, el("b", { text: candidate?.name || "Leave open" }), detail));
      };
      return keepDisclosure(state, key, el("details", { class: "prep-cover", open: state.groups.get(key) },
        el("summary", { "data-rota-focus": key }, action, status, el("span", { class: "prep-arrow", "aria-hidden": "true" }, svgi(ICON.chevR))),
        el("fieldset", {}, el("legend", { class: "vh", text: `Cover for ${slot.siteName}, ${longD(slot.day)} ${slot.start}–${slot.end}` }),
          ...slot.candidates.map(radio), radio())));
    }

    function replacementControl(slot) {
      const change = slot.replacement;
      if (!change) return null;
      const line = shift => [`${shortM(shift.day)} · ${shift.siteName}`, `${shift.start}–${shift.end}`,
        shift.name || "Open shift", jobWord(shift.job), shift.breakMins ? `${shift.breakMins} min break` : "",
        shift.note].filter(Boolean).join(" · ");
      const key = `replace:${slot.key}`;
      const body = el("div", { class: "prep-replacement-body" },
        el("p", { class: "prep-meta" }, el("b", { text: "Current shift" }), el("span", { text: line(change.before) })),
        el("p", { class: "prep-meta" }, el("b", { text: "Source shift" }), el("span", { text: line(change.after) })),
        change.pendingRequests ? el("p", { class: "note", text: `Replacing this shift will cancel ${plural(change.pendingRequests, "pending request")}.` }) : null,
        btn(change.selected ? "Keep existing shift" : "Review this replacement", e => {
          const selected = new Set(state.replacements);
          if (change.selected) selected.delete(slot.key); else selected.add(slot.key);
          changeReview(state, { replacements: selected }, e.currentTarget);
        }, "btn soft sm", { "data-w": null, "data-rota-focus": `${key}:choose` }));
      return keepDisclosure(state, key, el("details", { class: "prep-cover", open: state.groups.get(key) ?? change.selected },
        el("summary", { "data-rota-focus": key }, change.selected ? "Replacement selected" : "Compare replacement",
          el("span", { class: "prep-arrow", "aria-hidden": "true" }, svgi(ICON.chevR))), body));
    }

    const row = (slot, extra) => el("li", {},
      el("b", { text: `${slot.siteName} · ${shortM(slot.day)}` }),
      el("span", { class: "prep-meta", text: [slot.start + "–" + slot.end, jobWord(slot.job),
        slot.breakMins == null ? null : slot.breakMins ? `${slot.breakMins} min break` : "No unpaid break",
        slot.kind === "open" ? null : slot.name].filter(Boolean).join(" · ") }),
      slot.note ? el("span", { class: "prep-meta", text: slot.note }) : null,
      slot.reason ? el("span", { class: "prep-meta", text: slot.reason }) : null, replacementControl(slot), extra);
    const rows = (items, tail) => el("ul", { class: "prep-rows" }, ...items.map(item => row(item, tail?.(item))));
    const publication = preview.publishedSource;
    const publicationDay = publication && new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(publication.publishedAt));
    const publishedSource = preview.source === "published" ? el("div", { class: "prep-source-info" },
      publication ? el("b", { text: `Week of ${shortM(publication.week)} · published ${shortM(publicationDay)}` })
        : el("p", { class: "note", text: "There’s no earlier published week to use." }),
      publication && !publication.available ? el("p", { class: "note", text: "This publication is older and has no saved plan. Choose Saved routines to prepare this week." }) : null) : null;
    const body = el("div", { class: "prep-content" },
      state.message ? notice(state.message) : null,
      publishedSource,
      el("p", { class: "note", text: `${preview.published ? "Published" : "Draft"} ${shortM(preview.week)}–${shortM(addDays(preview.week, 6))} · ${plural(preview.existingCount, "existing shift")}` }),
      openSlots.length ? disclosure(state, "needs-cover", "Needs cover", openCount, rows(openSlots, coverPicker), { open: true, tone: "attention" }) : null,
      coverage.length ? disclosure(state, "coverage", "Cover gaps before choosing cover", coverageCount,
        el("div", { class: "prep-signal-content" }, el("p", { class: "note", text: "Includes staff on the rota and in shifts ready to add." }),
          coverageCount > coverage.length ? el("p", { class: "note", text: `Showing ${coverage.length} of ${coverageCount} gaps.` }) : null,
          el("ul", { class: "prep-rows" }, ...coverage.map(gap => el("li", {}, el("b", { text: `${gap.siteName} · ${shortM(gap.day)}` }),
            el("span", { class: "prep-meta", text: gap.message }))))), { tone: "attention" }) : null,
      ready.length ? disclosure(state, "ready", replacements.length ? "Ready for the draft" : "Ready to add", ready.length, rows(ready),
        { open: !openSlots.length || ready.some(s => s.replacement?.selected) }) : null,
      kept.length ? disclosure(state, "kept", "Already on the rota", kept.length, rows(kept)) : null,
      skipped.length ? disclosure(state, "skipped", "Closed or skipped", skipped.length, rows(skipped)) : null,
      el("div", { class: "prep-signals" }, signalContent(state)),
      el("div", { class: "prep-staffing" }, staffing.content(state)),
      preview.published ? el("p", { class: "note", text: "This week is published. Choose a draft week to prepare shifts." })
        : total ? el("footer", { class: "prep-add" }, addSummary, btn(replacements.length ? "Apply to draft" : "Add to draft", () => apply(state), "btn", { disabled: !preview.token }))
          : el("p", { class: "note", text: preview.slots.length || preview.source === "published" ? "There are no new shifts to add." : "No routines are due this week. Open Routines to review recurring shifts." }));
    updateChoices();
    return body;
  }

  function openRoutines(state, d, source) {
    if (!state.view.alive()) return;
    const body = el("div", { class: "sbody prep-routines" });
    const current = () => state.view.onWeek() && body.isConnected && !body.closest("[hidden]");
    const url = `${routinesUrl}?week=${encodeURIComponent(d.week)}`;
    const nextDay = (from, weekday) => addDays(from, (weekday - dow(from) + 7) % 7);
    const name = routine => [routine.name || "Open shift", routine.siteName].filter(Boolean).join(" · ");
    const shiftDetails = routine => [DAY_NAMES[routine.day], `${routine.start}–${routine.end}`, jobWord(routine.job),
      routine.breakMins ? `${routine.breakMins} min unpaid break` : "No unpaid break"].filter(Boolean).join(" · ");
    const cadence = value => value === 2 ? "Fortnightly" : "Weekly";
    const history = suggestion => `${suggestion.evidenceCount} of ${suggestion.comparableCount} comparable published weeks`;
    let data;
    let busy = false;

    function routinesChanged() {
      if (!state.view.onWeek()) return;
      if (state.phase === "loading") state.refreshRequested = true;
      if (state.phase !== "ready") return;
      state.phase = "refresh";
      state.message = "Routines changed. Refresh the review to see the updated proposal.";
      refreshAfterSheet();
    }

    async function loadRoutines(initialSource) {
      body.replaceChildren(el("p", { class: "note", role: "status", text: "Loading routines…" }));
      try {
        data = await get(url);
        if (!current()) return;
        if (initialSource) edit(data.suggestions.find(item => item.sourceShiftId === initialSource.sourceShiftId) ?? initialSource);
        else list();
      } catch (error) {
        if (current()) body.replaceChildren(notice(error.message, true), btn("Try again", () => loadRoutines(initialSource), "btn soft", { "data-w": null }));
      }
    }

    function list(focusKey, message) {
      function group(title, contents, emptyMessage) {
        return el("section", { class: "prep-routine-group" }, el("h3", { text: title }),
          contents.length ? el("ul", { class: "prep-routine-list" }, ...contents) : el("p", { class: "note", text: emptyMessage }));
      }
      function card(routine, detail, action, feedback) {
        return el("li", {}, el("div", { class: "prep-routine-head" },
          el("div", {}, el("b", { text: name(routine) }), el("span", { class: "prep-meta", text: shiftDetails(routine) })), action),
          detail, feedback);
      }
      const saved = data.routines.map(routine => {
        const key = `routine:${routine.id}`;
        const msg = el("p", { class: "smsg", role: "alert" });
        const ended = routine.endsOn && routine.endsOn < londonToday();
        const shift = d.shifts.find(shift => d.shiftRoutines?.[shift.id]?.routineId === routine.id);
        const action = ended ? null : btn(routine.enabled ? "Pause" : "Enable", async () => {
          if (busy || !current()) return;
          busy = true;
          msg.textContent = "";
          try {
            const result = await api("PATCH", `${routinesUrl}/${encodeURIComponent(routine.id)}`, { enabled: !routine.enabled, ifVersion: routine.version });
            routinesChanged();
            data.routines = data.routines.map(item => item.id === routine.id ? result.routine : item);
            if (current()) list(key, result.routine.enabled ? "Routine enabled." : "Routine paused.");
          } catch (error) {
            if (!current()) return;
            if (error.status === 409) {
              await loadRoutines();
              if (current()) body.prepend(notice(error.message, true));
            } else msg.textContent = error.message;
          } finally { busy = false; }
        }, "btn soft sm", { "data-rota-focus": key });
        return card(routine, el("div", { class: "stack" },
          el("p", { class: "prep-meta", text: [ended ? "Ended" : routine.enabled ? "Enabled" : "Paused",
            cadence(routine.repeatEvery), `Starts ${shortM(routine.startsOn)}`, routine.endsOn && `Ends ${shortM(routine.endsOn)}`].filter(Boolean).join(" · ") }),
          shift ? ghost("Open shift this week", () => editOccurrence(shift, d), { class: "linkbtn", "data-w": null }) : null), action, msg);
      });
      const suggested = data.suggestions.map(suggestion => card(suggestion,
        el("p", { class: "prep-meta", text: `${history(suggestion)} · ${suggestion.evidenceDates.map(shortM).join(", ")}` }),
        btn("Make routine", () => edit(suggestion), "btn soft sm", { "data-rota-focus": `suggestion:${suggestion.sourceShiftId}` })));
      body.replaceChildren(...kids(message ? notice(message) : null,
        group("Evidence from recent rota weeks", suggested, "No matching shifts to suggest from recent published weeks."),
        group("Saved routines", saved, "No routines saved yet."),
        data.routinesTruncated ? el("p", { class: "note", text: "Showing the first 200 saved routines." }) : null));
      if (focusKey) body.querySelector(`[data-rota-focus="${CSS.escape(focusKey)}"]`)?.focus();
    }

    function edit(suggestion) {
      if (busy || !current()) return;
      const today = londonToday();
      const firstDate = nextDay(d.week > today ? d.week : today, suggestion.day);
      const startsOn = el("input", { id: "routine-start", type: "date", min: today, value: firstDate, required: true });
      const endsOn = el("input", { id: "routine-end", type: "date", min: firstDate });
      const repeatEvery = el("select", { id: "routine-repeat" }, el("option", { value: "1", text: "Weekly" }),
        el("option", { value: "2", text: "Fortnightly" }));
      const next = el("p", { class: "note", role: "status" });
      const msg = el("p", { class: "smsg", role: "alert" });
      const field = (input, text) => el("div", { class: "field" }, el("label", { class: "label", for: input.id, text }), input);
      const updateNext = () => {
        const date = startsOn.validity.valid ? nextDay(startsOn.value, suggestion.day) : null;
        endsOn.min = date || today;
        next.textContent = date ? `First shift ${longD(date)}` : "";
      };
      startsOn.addEventListener("input", updateNext);
      updateNext();
      const submit = el("button", { type: "submit", class: "btn", "data-w": "", text: "Save routine" });
      const back = ghost("Back to routines", () => list(`suggestion:${suggestion.sourceShiftId}`), { "data-w": null });
      const form = el("form", { class: "prep-routine-form", onsubmit: async event => {
        event.preventDefault();
        if (busy || !current()) return;
        busy = true;
        for (const control of [submit, back]) control.disabled = true;
        msg.textContent = "";
        try {
          const { routine } = await api("POST", routinesUrl, { sourceShiftId: suggestion.sourceShiftId, ifSourceUpdatedAt: suggestion.sourceUpdatedAt, startsOn: startsOn.value,
            repeatEvery: Number(repeatEvery.value), endsOn: endsOn.value || null });
          routinesChanged();
          if (!current()) return;
          const saved = data.routines.findIndex(item => item.id === routine.id);
          if (saved === -1) data.routines.unshift(routine);
          else data.routines[saved] = routine;
          const templateFields = ["userId", "site", "day", "start", "end", "breakMins", "job"];
          data.suggestions = data.suggestions.filter(item => templateFields.some(field => item[field] !== routine[field]));
          list(`routine:${routine.id}`, !routine.enabled ? "This routine is saved and paused." : saved === -1 ? "Routine saved." : "This routine is already saved.");
        } catch (error) {
          if (!current()) return;
          if (error.status === 409) {
            await loadRoutines();
            if (current()) body.prepend(notice(error.message, true));
          } else msg.textContent = error.message;
        } finally {
          busy = false;
          for (const control of [submit, back]) control.disabled = false;
        }
      } }, el("h3", { tabindex: "-1", text: "Make a routine" }), el("div", { class: "prep-routine-source" },
        el("b", { text: name(suggestion) }), el("p", { class: "note", text: shiftDetails(suggestion) }),
        el("p", { class: "note", text: suggestion.evidenceCount ? history(suggestion) : `From the assigned shift on ${longD(suggestion.sourceDate)}` })),
      el("div", { class: "sfields" }, field(repeatEvery, "Repeats"), field(startsOn, "Start date"), field(endsOn, "End date (optional)")),
      next, msg, el("div", { class: "sfoot" }, back, submit));
      body.replaceChildren(form);
      form.querySelector("h3").focus();
    }

    openSheet("Routines", body);
    loadRoutines(source);
  }

  function makeRoutine(shift, d) {
    if (review?.week !== d.week || !shift.userId || !shift.updatedAt) return;
    openRoutines(review, d, {
      ...shift, day: dow(shift.day), siteName: d.sites.find(site => site.id === shift.site)?.name || shift.site,
      name: d.people.find(person => person.id === shift.userId)?.name, sourceDate: shift.day,
      sourceShiftId: shift.id, sourceUpdatedAt: shift.updatedAt,
    });
  }

  return { mount, makeRoutine, clear() { review = undefined; } };
}
