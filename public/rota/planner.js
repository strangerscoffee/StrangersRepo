// Week planning, shift editing and the day view. Loaded on demand by the rota shell.
import { moveImpact } from "./move-impact.js";
import { createWeekPreparation } from "./prepare-week.js";
import { coverBands, hoursFromMinutes, paidMinutes, shiftPresence, sumWorkedMinutes } from "./staffing.js";
import { coverRange, createFortnight, linkedCover } from "./fortnight.js";

export default function createPlanner({
    R, ICON, DAYS, DAY_NAMES, HUE, ROLE, SITE_TONE, wide, replaceRoute, workspaceTarget, inAdmin, notifyAdmin,
    api, get, act, go, render, setHead, toast, openSheet, closeSheets, cancelLink, rememberFocus, refreshAfterSheet, refreshPage, sheetContext,
    avatar, btn, ghost, label, empty, seg, dayStrip, twoTap, openDays, hueStyle,
    fmt, short, shortM, longD, weekLabel, weekNav, first, plural, joinAnd,
    amendWhy, effE, effS, shownSpan, span, notWorked, jobWord, hhmm, mins, hrs,
    hoursOn, hoursBar, contractLabel, loadWeek, readWeek
}) {
  const { $, el, svgi, initials, addDays, dow, londonToday, monday } = SC;
  const AMEND_REASONS = ["Late", "Left early", "Went home sick", "Off sick", "Stayed late", "Break corrected"];
  const preparation = createWeekPreparation({ R, ICON, DAY_NAMES, api, get, readWeek, render, btn, ghost,
    openSheet, closeSheets, refreshAfterSheet, rememberFocus, longD, shortM, hrs, plural, jobWord, editOccurrence: openShift });
  const fortnight = createFortnight({ ICON, api, go, render, setHead, btn, shortM, longD, weekNav, plural });

  const personOf = (d, id) => d.people.find((p) => p.id === id);
  const nameOf = (d, id) => (id ? personOf(d, id)?.name || "Someone" : null);
  const errorsIn = (d) => d.problems.filter((p) => p.severity === "error");
  const clashIds = (d) => new Set(d.problems.filter((p) => p.kind === "clash" || p.kind === "time_off").flatMap((p) => p.shiftIds));

  // "Mon, Tue and Thu".
  // Runs of three or more days read as a range: "Mon–Sat", "Mon, Wed–Fri and Sun".
  const dayList = (days) => {
    const ds = [...new Set(days)].sort(), parts = [];
    for (let i = 0; i < ds.length;) {
      let j = i;
      while (j + 1 < ds.length && ds[j + 1] === addDays(ds[j], 1)) j++;
      const w = (x) => fmt(x, { weekday: "short" });
      if (j - i >= 2) parts.push(`${w(ds[i])}–${w(ds[j])}`); else for (let k = i; k <= j; k++) parts.push(w(ds[k]));
      i = j + 1;
    }
    return parts.length > 1 ? parts.slice(0, -1).join(", ") + " and " + parts[parts.length - 1] : parts[0] || "";
  };

  // The week's problems, grouped so repeats read as one line: open shifts together, each site's missing openers,
  // closers and short cover across its days, and everyone's overtime and short hours. Each group has its fix.
  function problemGroups(d) {
    const out = [];
    const open = d.problems.filter((p) => p.kind === "open_shift");
    if (open.length) {
      const s = d.shifts.find((x) => x.id === open[0].shiftIds?.[0]);
      out.push({ sev: "error", text: open.length === 1 ? open[0].message : `${plural(open.length, "open shift")} to fill`,
        sub: open.length === 1 ? (s ? "Fill shows who could take it, best fit first" : "") : dayList(open.map((p) => p.day)), act: "Fill", go: () => focusProblem(d, open[0]) });
    }
    for (const p of d.problems) if (["clash", "time_off", "closed", "inactive"].includes(p.kind)) out.push({ sev: "error", text: p.message, act: "Fix", go: () => focusProblem(d, p) });
    const perSite = (kind) => {
      const by = {};
      for (const p of d.problems) if (p.kind === kind) (by[p.site] ||= []).push(p);
      return Object.entries(by).map(([site, ps]) => ({ site: d.sites.find((x) => x.id === site), ps }));
    };
    for (const { site, ps } of perSite("short_cover")) {
      out.push({ sev: "warn", text: `${site.name} drops below ${plural(site.minPeople, "person", "people")} at times on ${dayList(ps.map((p) => p.day))}`, sub: ps[0].message + (ps.length > 1 ? `, and ${plural(ps.length - 1, "more gap")}` : ""),
        act: "See", go: () => go(`day/${site.id}/${ps[0].day}`) });
    }
    const rows = personRows(d);
    const over = rows.filter((r) => r.ot > 0).sort((a, b) => b.ot - a.ot);
    if (over.length) out.push({ sev: "warn", text: `Overtime: ${over.map((r) => `${first(r.p.name)} +${hrs(r.ot)}h`).join(", ")}`, sub: over.length === 1 ? `Over their ${hrs(over[0].p.contractMax)}h maximum` : "Over their contracted maximum",
      act: "See", go: () => focusPerson(over[0].p.id) });
    for (const p of d.problems) if (p.kind === "rest") out.push({ sev: "warn", text: p.message, act: "See", go: () => focusProblem(d, p) });
    const shortH = rows.filter((r) => r.short > 0 && d.problems.some((p) => p.kind === "under_contract" && p.userId === r.p.id));
    if (shortH.length) out.push({ sev: "info", text: `${joinAnd(shortH.map((r) => `${first(r.p.name)} ${hrs(r.short)}h`))} short of their minimum hours`, act: "See", go: () => focusPerson(shortH[0].p.id) });
    for (const p of d.problems) if (["break", "availability", "seven_days"].includes(p.kind)) out.push({ sev: "info", text: p.message, act: "See", go: () => focusProblem(d, p) });
    return out;
  }

  function problemPanel(d) {
    const groups = problemGroups(d);
    if (!groups.length) return d.shifts.length
      ? el("p", { class: "note okline" }, svgi(ICON.check), " No problems found this week.")
      : el("p", { class: "note", text: "No shifts planned for this week." });
    const checks = groups.filter(g => g.sev !== "info");
    const notes = groups.filter(g => g.sev === "info");
    const settled = d.published && !d.changesSincePublish;
    const panel = (items, heading, isNotes, primary) => {
      const count = severity => items.filter(g => g.sev === severity).length;
      const state = isNotes ? "notesOpen" : "probsOpen";
      const open = R[state] ?? (!isNotes && !settled && wide.matches);
      const details = el("details", { class: "glass rota-checks" + (primary ? " probs" : ""), open,
        "data-sc-disclosure-restored": open ? "" : null },
        el("summary", {}, el("span", { class: "pt", text: heading }),
          el("span", { class: "counts" }, count("error") ? el("span", { class: "cnt bad", text: `${count("error")} must fix` }) : null,
            count("warn") ? el("span", { class: "cnt warn", text: `${count("warn")} to check` }) : null,
            isNotes ? el("span", { class: "cnt info", text: plural(items.length, "note") }) : null),
          el("span", { class: "chev" }, svgi(ICON.chevR))),
        el("div", { class: "pgroups", role: "list" }, ...items.map((g) => el("div", { class: "prob " + (g.sev === "error" ? "bad" : g.sev === "warn" ? "warn" : "info"), role: "listitem" },
          el("span", { class: "vh", text: (g.sev === "error" ? "Must fix" : g.sev === "warn" ? "Check" : "Note") + ": " }),
          el("span", { class: "tx" }, g.text, g.sub ? el("span", { text: g.sub }) : null),
          g.go ? btn(g.act, g.go, g.sev === "error" ? "btn sm" : "btn sm soft") : null))));
      details.addEventListener("toggle", () => {
        if (!details.open) details.removeAttribute("data-sc-disclosure-restored");
        if (details.isConnected) R[state] = details.open;
      });
      return details;
    };
    const review = checks.length && panel(checks, settled ? "This week’s checks" : "Before you publish", false, true);
    const advice = notes.length && panel(notes, "Planning advice", true, !review);
    return review && advice ? el("div", { class: "week-checks" }, review, advice) : review || advice;
  }

  // Highlight one person's shifts in the planner (tap again, or tap the same person, to clear).
  function focusPerson(id) {
    R.focusPerson = R.focusPerson === id ? null : id;
    if (R.view !== "site") { R.view = "site"; try { localStorage.setItem("rota.view", "site"); } catch (e) {} render(); return; }
    rerenderWeekBody();
    const p = R.focusPerson && R.weekData && personOf(R.weekData, R.focusPerson);
    if (p) toast(`${first(p.name)}'s shifts highlighted`);
  }

  function focusProblem(d, p) {
    const s = p.shiftIds?.length ? d.shifts.find((x) => x.id === p.shiftIds[p.kind === "clash" ? 1 : 0]) || d.shifts.find((x) => x.id === p.shiftIds[0]) : null;
    if (p.kind === "overtime" || p.kind === "under_contract") { R.view = "person"; render(); return; }
    if ((p.kind === "clash" || p.kind === "short_cover") && p.site && p.day) { go(`day/${p.site}/${p.day}`); return; }
    if (s) openShift(s, d);
    else if (p.site && p.day) go(`day/${p.site}/${p.day}`);
  }

  function shiftCard(d, s, { clash, ro, showSite, showName = true, compact } = {}) {
    const nm = nameOf(d, s.userId);
    const h = s.userId ? personOf(d, s.userId)?.hue ?? HUE.id[s.userId] : null;
    const tinted = h != null && !showSite; // by site: each person's colour; by person, the row already says who
    const why = amendWhy(s);
    const cls = "shc" + (tinted ? " pc" : "") + (!s.userId ? " open" : "") + (clash ? " clash" : "") + (s.overtime > 0 ? " ot" : "") + (s.adjusted ? " amended" : "") + (why && !clash && why.key !== "amended" ? " why-" + why.key : "") + (notWorked(s) ? " gone" : "") + (showSite ? " tone-" + (SITE_TONE[s.site] || "") : "");
    const site = d.sites.find((x) => x.id === s.site);
    const ot = s.overtime > 0;
    const tag = !s.userId ? [jobWord(s.job), "Fill"].filter(Boolean).join(" · ") : clash ? "Clash" : [jobWord(s.job), why ? why.text : ""].filter(Boolean).join(" · ");
    const aria = `${notWorked(s) ? `didn't work, planned ${s.start} to ${s.end}` : `${effS(s)} to ${effE(s)}${s.adjusted ? ` (amended, planned ${s.start} to ${s.end})` : ""}`}, ${nm || "open shift"}${s.job ? ", " + s.job : ""}${clash ? ", clash" : why ? ", " + why.text.toLowerCase() : ""}${ot ? `, ${hrs(s.overtime)} hours overtime` : ""}${showSite ? ", " + site.name : ""}`;
    const dim = R.focusPerson && s.userId !== R.focusPerson ? " dim" : "";
    const card = (kids, compactClass = "") => {
      const attrs = { class: cls + compactClass + dim, style: hueStyle(tinted ? h : null), "aria-label": aria };
      if (ro) return el("div", attrs, ...kids);
      return el("button", { ...attrs, type: "button", draggable: "true", "data-shift-id": s.id,
        "data-rota-focus": "shift:" + s.id, onclick: e => { e.stopPropagation(); openShift(s, d); } }, ...kids);
    };
    if (compact) {
      // The planner grid: the time on one line, then the name with one small tag (Fill, Clash, Overtime, Opens…).
      const small = !s.userId ? "Fill" : clash ? "Clash" : why && why.key !== "amended" ? why.small : ot ? "Overtime" : why ? why.small : jobWord(s.job);
      const who = el("span", { class: "w" }, tinted ? el("span", { class: "pci", "aria-hidden": "true", text: initials(nm) }) : null,
        el("span", { class: "nm", text: showSite && !showName ? site.name : nm ? first(nm) : "Open" }), small ? el("small", { class: ot && s.userId && !clash && !(why && why.key !== "amended") ? "o" : "", text: small }) : null);
      // By site, who it is comes first (the times are often all the same); by person, the time does.
      const k = tinted ? [who, el("b", { class: "tm", text: shownSpan(s) })] : [el("b", { class: "tm", text: shownSpan(s) }), who];
      return card(k, " cmp");
    }
    const kids = [el("b", { class: "tm", text: shownSpan(s) }),
      showName ? el("span", { class: "nm" }, tinted ? el("span", { class: "pci", "aria-hidden": "true", text: initials(nm) }) : null, nm ? first(nm) : "Open shift") : null,
      showSite ? el("span", { class: "nm", text: site.name }) : null,
      tag ? el("span", { class: "jb", text: tag }) : null,
      ot ? el("span", { class: "otag", text: `Overtime ${hrs(s.overtime)}h` }) : null];
    return card(kids);
  }

  const peoplePresent = (shifts, timeOff) => new Set(shifts.filter(s => shiftPresence(s, timeOff).length).map(s => s.userId)).size;

  function coverBar(d, site, day, add) {
    const shifts = d.shifts.filter(s => s.site === site.id && s.day === day);
    const { opensAt, closesAt } = hoursOn(site, d.days.indexOf(day));
    const bands = site.minPeople ? coverBands(shifts, opensAt, closesAt, { timeOff: d.timeOff }) : [];
    const min = bands.length ? site.minPeople : 0;
    const count = min ? Math.min(...bands.map(band => band.people)) : peoplePresent(shifts, d.timeOff);
    const label = min ? `Lowest cover ${opensAt}–${closesAt} is ${plural(count, "person", "people")}, minimum ${min}`
      : `${plural(count, "person", "people")} on`;
    return el("div", { class: "cover" + (min && count < min ? " short" : "") },
      el("span", { class: "num", title: label, "aria-label": label, text: min ? `${count}/${min} cover` : `${count} on` }),
      min ? el("span", { class: "cb", "aria-hidden": "true" }, el("i", { style: `width:${Math.min(100, (count / min) * 100)}%` })) : null,
      add || null);
  }
  const siteHours = (site) => (site.opensAt && site.closesAt ? `${site.opensAt}–${site.closesAt}` : "");

  // Keep real row elements in the accessibility tree. Grid tracks are shared in CSS.
  const gridRow = (...cells) => el("div", { role: "row" }, ...cells);

  function setupLink(sites) {
    const url = new URL(inAdmin ? window.parent.location.href : R.links.diary, location.origin);
    if (inAdmin) {
      url.hash = "settings/sites" + (sites.length === 1 ? "?site=" + encodeURIComponent(sites[0].id) : "");
    } else {
      if (sites.length === 1) url.searchParams.set("site", sites[0].id);
      url.hash = "setup";
    }
    return el("a", { class: "btn sm soft", href: url.href, target: workspaceTarget }, inAdmin ? "Open site settings" : "Set up in the diary");
  }
  function siteGrid(d, ro) {
    const clashes = clashIds(d);
    const today = londonToday();
    const td = (day) => (day === today ? " td" : "");
    const used = d.sites.filter((s) => s.inUse), unused = d.sites.filter((s) => !s.inUse);
    const g = el("div", { class: "rgrid sgrid", role: "table", "aria-label": "Shifts by site and day" });
    g.append(gridRow(el("div", { class: "gh corner", role: "columnheader", text: "Site" }),
      ...d.days.map((day) => el("div", { class: "gh" + (day === today ? " now td" : ""), role: "columnheader" }, el("b", { text: short(day) }), el("span", { text: day === today ? "Today" : "\u00a0" })))));
    for (const site of used) {
      const row = gridRow(el("div", { class: "gsite", role: "rowheader" },
        el("b", {}, el("i", { class: "sq tone-" + (SITE_TONE[site.id] || ""), "aria-hidden": "true" }), site.name),
        siteHours(site) ? el("span", { text: siteHours(site) }) : null,
        el("span", { text: site.adHoc ? "Used as needed" : openDays(site.open.map((o, i) => o || !!site.closedWhy[i])) }),
        site.minPeople && !site.adHoc ? el("span", { text: `Min ${site.minPeople} on shift` }) : null));
      g.append(row);
      d.days.forEach((day, i) => {
        if (!site.open[i]) {
          const here = d.shifts.filter((s) => s.site === site.id && s.day === day);
          row.append(el("div", { role: "cell", class: "gcell closed" + td(day) }, el("span", { class: "cl", text: site.closedWhy[i] ? `Closed: ${site.closedWhy[i]}` : "Closed" }), ...here.map((s) => shiftCard(d, s, { clash: true, ro, compact: true }))));
          return;
        }
        const list = d.shifts.filter((s) => s.site === site.id && s.day === day).sort((a, b) => effS(a).localeCompare(effS(b)));
        const add = ro ? null : el("button", { type: "button", class: "gadd", "data-w": "", "aria-label": `Add shift at ${site.name} on ${longD(day)}`, onclick: () => newShift(d, site.id, day) }, svgi(ICON.plus));
        const cell = el("div", { role: "cell", ...(!ro && { "data-move-day": day, "data-move-site": site.id }), class: "gcell" + td(day) + (ro ? "" : " addable") + (!list.length ? " empty-cell" : ""), onclick: ro ? null : (e) => { if (e.target === cell) newShift(d, site.id, day); } },
          ro ? null : coverBar(d, site, day, add),
          ...list.map((s) => shiftCard(d, s, { clash: clashes.has(s.id), ro, compact: true })));
        row.append(cell);
      });
    }
    g.append(gridRow(el("div", { class: "gsite gtot", role: "rowheader" }, el("span", { text: "People on" })),
      ...d.days.map((day) => el("div", { role: "cell", class: "gtot" + td(day), text: plural(peoplePresent(d.shifts.filter(s => s.day === day), d.timeOff), "person", "people") }))));
    if (unused.length && !ro) {
      g.append(gridRow(el("div", { class: "gfoot", role: "cell", "aria-colspan": d.days.length + 1 }, el("span", { text: `${joinAnd(unused.map((s) => s.name))} ${unused.length === 1 ? "isn't" : "aren't"} set up in the diary yet, so ${unused.length === 1 ? "it can't" : "they can't"} have shifts.` }),
        setupLink(unused))));
    }
    return el("div", { class: "glass gridcard" }, el("div", { class: "gridwrap", tabindex: 0, role: "region", "aria-label": "Shifts by site" }, g));
  }

  function personRows(d) {
    return d.people.map((p) => {
      const mine = d.shifts.filter((s) => s.userId === p.id);
      const minutes = sumWorkedMinutes(mine);
      const h = hoursFromMinutes(minutes);
      const ot = p.contractMax != null ? hoursFromMinutes(Math.max(0, minutes - p.contractMax * 60)) : 0;
      const short = p.contractMin != null ? hoursFromMinutes(Math.max(0, p.contractMin * 60 - minutes)) : 0;
      return { p, mine, h, ot, short, over: ot > 0 };
    });
  }
  const offWord = (d, p, day) => {
    if (d.timeOff.some((t) => t.userId === p.id && t.from <= day && t.to >= day)) return ["Holiday", "hol"];
    if (p.pattern?.[DAYS[dow(day)]] === "off") return ["Can't work", "cant"];
    return ["Off", ""];
  };
  const hoursText = (h, p, ot, short) => `${hrs(h)}${contractLabel(p) ? " of " + contractLabel(p) : ""}h`;

  function personGrid(d) {
    const clashes = clashIds(d);
    const g = el("div", { class: "rgrid pgrid", role: "table", "aria-label": "Shifts by person and day" });
    g.append(gridRow(el("div", { class: "gh corner", role: "columnheader", text: "Person" }),
      el("div", { class: "gh", role: "columnheader", text: "Hours" }),
      ...d.days.map(day => el("div", { class: "gh", role: "columnheader" }, el("b", { text: short(day) })))));
    for (const { p, mine, h, ot, short } of personRows(d)) {
      const row = gridRow(el("div", { class: "gperson", role: "rowheader" }, avatar(p.name), el("span", { class: "t" }, el("b", { text: p.name }), el("span", { class: "s", text: ROLE[p.role] || "" }))),
        el("div", { role: "cell", class: "ghours" + (ot ? " over" : "") }, el("b", {}, hrs(h), contractLabel(p) ? [" / ", el("span", { class: "contract-range", text: contractLabel(p) + "h" })] : "h"),
          ot ? el("span", { class: "otag", text: `${hrs(ot)}h overtime` }) : short ? el("span", { class: "shortx", text: `${hrs(short)}h short` }) : null, hoursBar(h, p)));
      g.append(row);
      d.days.forEach((day) => {
        const target = { "data-move-day": day, "data-move-person": p.id };
        const list = mine.filter((s) => s.day === day);
        if (list.length) { row.append(el("div", { class: "gcell", role: "cell", ...target }, ...list.map((s) => shiftCard(d, s, { clash: clashes.has(s.id), showSite: true, showName: false, compact: true })))); return; }
        const [w, c] = offWord(d, p, day);
        row.append(el("div", { role: "cell", class: "off-slot" },
          el("button", { type: "button", class: "gcell offcell " + c, ...target, "data-w": "",
            "aria-label": `${p.name}, ${longD(day)}: ${w}. Add a shift`,
            onclick: () => newShift(d, p.sites?.[0] || firstOpenSite(d, day), day, p.id) }, w)));
      });
    }
    // Open shifts, so they're not lost in this view.
    const open = d.shifts.filter((s) => !s.userId);
    if (open.length) {
      const row = gridRow(el("div", { class: "gperson", role: "rowheader" }, el("span", { class: "t" }, el("b", { text: "Open shifts" }), el("span", { class: "s", text: plural(open.length, "to fill", "to fill") }))), el("div", { role: "cell", class: "ghours" }));
      g.append(row);
      d.days.forEach((day) => row.append(el("div", { class: "gcell", role: "cell", "data-move-day": day, "data-move-person": "" }, ...open.filter((s) => s.day === day).map((s) => shiftCard(d, s, { showSite: true, showName: false, compact: true })))));
    }
    return el("div", { class: "glass gridcard" }, el("div", { class: "gridwrap", tabindex: 0, role: "region", "aria-label": "Shifts by person" }, g));
  }
  const firstOpenSite = (d, day) => (d.sites.find((s) => s.open[d.days.indexOf(day)]) || d.sites[0]).id;

  // Phones: one day at a time.
  function dayMarks(d) {
    return d.days.map((day) => {
      const ps = d.problems.filter((p) => p.day === day);
      return ps.some((p) => p.severity === "error") ? "bad" : ps.some((p) => p.severity === "warn") ? "part" : d.shifts.some((s) => s.day === day) ? "ok" : "";
    });
  }
  function phoneDay(d, ro) {
    const content = el("div", { class: "stack", "data-rota-day-content": "" });
    const strip = dayStrip(d.days, R.pday, (index) => {
      if (index === R.pday) return;
      R.pday = index;
      if (inAdmin && !ro) notifyAdmin("admin-rota-route");
      for (const [i, button] of [...strip.children].entries()) {
        button.classList.toggle("today", i === index);
        button.setAttribute("aria-pressed", String(i === index));
      }
      content.replaceChildren(...phoneDayContent(d, ro));
      SC.reveal(content);
    }, ro ? [] : dayMarks(d));
    if (!ro) d.days.forEach((day, i) => { strip.children[i].dataset.moveDay = day; });
    strip.dataset.scSlider = ro ? "rota-everyone-day" : "rota-planner-day";
    content.replaceChildren(...phoneDayContent(d, ro));
    return [strip, content];
  }

  function phoneDayContent(d, ro) {
    const day = d.days[R.pday], i = R.pday;
    const clashes = clashIds(d);
    const out = [];
    if (R.view === "person" && !ro) {
      const open = d.shifts.filter(s => s.day === day && !s.userId).sort((a, b) => effS(a).localeCompare(effS(b)));
      if (open.length) out.push(el("section", { class: "panel sitecard", "aria-labelledby": "phone-open-shifts" },
        el("div", { class: "scardh" }, el("b", { id: "phone-open-shifts", text: "Open shifts" })),
        el("div", { class: "shlist" }, ...open.map(s => shiftCard(d, s, { clash: clashes.has(s.id), showSite: true, showName: false })))));
      const rows = personRows(d).map(({ p, mine, h, ot, short }) => {
        const list = mine.filter((s) => s.day === day);
        const [w] = offWord(d, p, day);
        return el("div", { class: "lrow prow" }, avatar(p.name),
          el("span", { class: "t" }, el("b", { text: p.name }), el("span", { class: "s" + (ot ? " overtx" : ""), text: `${hoursText(h, p)} this week${ot ? ` · ${hrs(ot)}h overtime` : short ? ` · ${hrs(short)}h short` : ""}` }), hoursBar(h, p)),
          list.length ? el("span", { class: "pshifts" }, ...list.map((s) => shiftCard(d, s, { clash: clashes.has(s.id), showSite: true, showName: false })))
            : el("button", { type: "button", class: "btn ghost sm", "data-w": "", onclick: () => newShift(d, p.sites?.[0] || firstOpenSite(d, day), day, p.id) }, w === "Off" ? "Add" : w));
      });
      out.push(el("div", { class: "list glass" }, ...rows));
      return out;
    }
    for (const site of d.sites) {
      if (!site.inUse) continue;
      const editable = !ro && site.open[i];
      const head = el("div", { class: "scardh" },
        el("div", { class: "scard-site" }, el("b", { text: site.name }), editable ? coverBar(d, site, day) : null),
        editable ? el("div", { class: "scardr" },
          el("button", { type: "button", class: "btn ghost sm", onclick: () => go(`day/${site.id}/${day}`) }, "Day view"),
          el("button", { type: "button", class: "btn soft sm addshift", "data-w": "", "aria-label": `Add shift at ${site.name} on ${longD(day)}`,
            onclick: () => newShift(d, site.id, day) }, svgi(ICON.plus), "Add shift")) : null);
      if (!site.open[i]) {
        out.push(el("section", { class: "panel sitecard" }, head, el("p", { class: "note", text: site.closedWhy[i] ? `Closed: ${site.closedWhy[i]}` : "Closed" }),
          ...d.shifts.filter((s) => s.site === site.id && s.day === day).map((s) => shiftCard(d, s, { clash: true, ro }))));
        continue;
      }
      const list = d.shifts.filter((s) => s.site === site.id && s.day === day).sort((a, b) => effS(a).localeCompare(effS(b)));
      out.push(el("section", { class: "panel sitecard", ...(!ro && { "data-move-day": day, "data-move-site": site.id }) }, head,
        list.length ? el("div", { class: "shlist" }, ...list.map((s) => shiftCard(d, s, { clash: clashes.has(s.id), ro }))) : el("p", { class: "note", text: "No shifts yet." })));
    }
    const unused = d.sites.filter((x) => !x.inUse);
    if (unused.length && !ro) out.push(el("div", { class: "site-setup-note" }, el("p", { class: "note", text: `${joinAnd(unused.map((x) => x.name))} ${unused.length === 1 ? "isn't" : "aren't"} set up in the diary yet, so ${unused.length === 1 ? "it can't" : "they can't"} have shifts.` }), setupLink(unused)));
    if (!ro && R.view !== "person") out.push(peoplePanel(d));
    return out;
  }

  // Everyone's hours this week against their contract, with what to know (holiday, days they can't work,
  // one site only). Tapping someone highlights their shifts.
  function peoplePanel(d) {
    const rows = personRows(d).sort((a, b) => b.ot - a.ot || b.h - a.h);
    const list = el("div", { class: "plist" });
    const status = el("p", { class: "pfoot people-search-status", role: "status", hidden: true });
    const search = el("input", { type: "search", value: R.peopleQuery || "", placeholder: "Find a person", "aria-label": "Find a person", "data-rota-focus": "week-people-search" });
    const heading = el("h2", { tabindex: -1 }, "People this week", el("span", { text: "Hours / contract" }));
    const highlighted = R.focusPerson && personOf(d, R.focusPerson);
    const clear = highlighted ? el("div", { class: "people-active" }, el("strong", { text: `${highlighted.name} highlighted` }),
      btn("Clear highlight", () => {
        focusPerson(highlighted.id);
        weekBody?.querySelector(".people h2")?.focus({ preventScroll: true });
      }, "btn ghost sm", { "data-w": null })) : null;
    const box = el("section", { class: "glass people", "aria-label": "People this week" },
      heading, clear, el("div", { class: "people-search" }, search), status, list);
    for (const { p, h, ot, short: sh } of rows) {
      const hol = d.days.filter((day) => d.timeOff.some((t) => t.userId === p.id && t.from <= day && t.to >= day));
      const cant = d.days.filter((day) => p.pattern?.[DAYS[dow(day)]] === "off" && !hol.includes(day));
      const meta = [contractLabel(p) ? contractLabel(p) + "h" : "No contract set",
        hol.length ? `Holiday ${dayList(hol)}` : "", cant.length ? `Can't work ${dayList(cant)}` : "",
        p.sites?.length === 1 ? `${d.sites.find((x) => x.id === p.sites[0])?.name || p.sites[0]} only` : ""].filter(Boolean);
      const flag = ot ? el("b", { class: "o", text: `Overtime ${hrs(ot)}h` }) : sh && contractLabel(p) ? el("b", { class: "s", text: `${hrs(sh)}h short` }) : null;
      list.append(el("button", { type: "button", class: "pr", "data-rota-focus": "week-person:" + p.id, "aria-pressed": String(R.focusPerson === p.id), onclick: () => focusPerson(p.id) },
        avatar(p.name), el("span", { class: "top" }, el("span", { class: "n", text: p.name }), el("span", { class: "h" + (ot ? " o" : sh ? " s" : ""), text: `${hrs(h)}h` })),
        hoursBar(h, p), el("span", { class: "meta" }, flag, flag ? " · " : null, meta.join(" · "))));
    }
    function filterPeople() {
      const query = (R.peopleQuery || "").trim().toLocaleLowerCase();
      let shown = 0;
      [...list.children].forEach((row, i) => {
        row.hidden = !rows[i].p.name.toLocaleLowerCase().includes(query);
        if (!row.hidden) shown++;
      });
      status.hidden = !query;
      status.textContent = shown ? plural(shown, "person", "people") + " found" : "No matching people";
    }
    search.addEventListener("input", () => { R.peopleQuery = search.value; filterPeople(); });
    filterPeople();
    box.append(el("p", { class: "pfoot", text: "Select someone to highlight their shifts. The tick on each bar is their minimum." }));
    return box;
  }

  async function moveOnBoard(d, shift, site, day, undo = false, routine) {
    if (R.savingShiftMove || !Number.isSafeInteger(shift.updatedAt)) return;
    R.savingShiftMove = true;
    const account = R.auth, hash = location.hash;
    const sameContext = sheetContext(), selectedDay = R.pday;
    const onWeek = () => account === R.auth && R.tab === "week" && R.week === d.week && location.hash === hash;
    toast(undo ? "Moving shift back…" : "Moving shift…");
    try {
      const { shift: saved } = await api("PATCH", "/api/rota/shifts/" + shift.id, { site, day, ifUpdatedAt: shift.updatedAt, ...routine });
      if (!saved || !Number.isSafeInteger(saved.updatedAt)) throw new Error("Couldn’t confirm the shift move. Check the rota before trying again.");
      const visible = R.weekData;
      if (account === R.auth && visible?.week === d.week) visible._at = 0;
      if (!onWeek()) return;
      const current = visible?.shifts.find(s => s.id === saved.id);
      if (visible?.week === d.week && current && current.updatedAt <= saved.updatedAt) {
        if (sameContext() && R.pday === selectedDay) R.pday = visible.days.indexOf(saved.day);
        await render({ preserveOverlay: true, loadedWeek: {
          ...visible, shifts: visible.shifts.map(s => s.id === saved.id ? saved : s),
        } });
      }
      if (!onWeek()) return;
      const siteName = d.sites.find(s => s.id === saved.site).name;
      toast(undo ? "Shift moved back" : `Moved to ${siteName} · ${short(saved.day)}`,
        undo || routine?.routineScope === "future" ? null : ["Undo", () => {
          if (onWeek()) return moveOnBoard(d, saved, shift.site, shift.day, true);
        }]);
    } catch (err) {
      if (routine) throw err;
      if (onWeek()) toast(err.message);
    } finally {
      R.savingShiftMove = false;
      if (onWeek()) void refreshPage({ quiet: true });
    }
  }

  function showMoveImpact(node, impact, compact = false) {
    node.replaceChildren();
    node.hidden = !impact;
    if (!impact) return;
    const warnings = impact.warnings || [], gains = impact.gains || [];
    const problem = impact.blocked || impact.error || warnings[0];
    node.classList.toggle("attention", Boolean(problem));
    if (compact && !problem && !gains.length) { node.hidden = true; return; }
    const lines = compact ? [problem || gains[0]] : [impact.blocked || impact.error || impact.pending, ...warnings, ...gains].filter(Boolean);
    node.append(svgi(problem ? ICON.warn : impact.pending ? ICON.avail : ICON.check),
      el("div", {}, ...(lines.length ? lines : ["No new warnings for cover or overtime."]).map(text => el("p", { text })),
        compact && warnings.length ? el("small", { text: "Drop to review this move" }) : null));
  }

  function reviewBoardMove(d, shift, to, impact, trigger) {
    const preview = el("div", { class: "move-impact" });
    showMoveImpact(preview, impact);
    const location = (site, day) => d.sites.find(s => s.id === site).name + " · " + longD(day);
    const row = (name, value) => el("div", { class: "kv" }, el("span", { text: name }), el("b", { text: value }));
    const summary = el("div", { class: "kvs" }, row("Shift", (nameOf(d, shift.userId) || "Open shift") + " · " + span(shift)),
      row("From", location(shift.site, shift.day)), row("To", location(to.site, to.day)));
    if (d.shiftRoutines?.[shift.id]) {
      reviewRecurringChange(d, shift, "edit", { site: to.site, day: to.day }, "Move shift",
        async (routine, current) => { await moveOnBoard(d, shift, to.site, to.day, false, routine); if (current()) closeSheets(); },
        { trigger, summary: el("div", { class: "stack" }, summary, preview) });
      return;
    }
    openSheet("Review shift move", el("div", { class: "stack" }, summary,
      preview, btn("Move shift", () => { closeSheets(); return moveOnBoard(d, shift, to.site, to.day); })),
      { left: cancelLink(), trigger });
  }

  // Native dragging keeps the browser's drag image, edge scrolling and Escape behaviour.
  // Keep the source inside this board. A drop from another window or app has no shift to move.
  function enableShiftMoves(board, d) {
    let source, shift, target, impact;
    const preview = el("div", { class: "move-impact drag-impact", role: "status", "aria-atomic": "true", hidden: true });
    function highlight(to) {
      if (target === (to?.cell || null)) return;
      target?.classList.remove("shift-drop-target");
      target = to?.cell || null;
      target?.classList.add("shift-drop-target");
      impact = target ? moveImpact(d, d, shift, { site: to.site, day: to.day }) : null;
      showMoveImpact(preview, impact, true);
      if (target && !preview.isConnected) board.append(preview);
    }
    function clear() {
      highlight(null);
      preview.remove();
      source?.classList.remove("shift-dragging");
      source = shift = null;
    }
    function destination(event) {
      if (!source?.isConnected || !shift || !board.isConnected || R.weekData !== d || R.savingShiftMove) return null;
      const cell = event.target.closest?.("[data-move-day]");
      if (!cell || !board.contains(cell)) return null;
      const { moveDay: day, moveSite: site = shift.site, movePerson } = cell.dataset;
      if (movePerson !== undefined && movePerson !== (shift.userId || "")) return null;
      if (site === shift.site && day === shift.day) return null;
      return d.sites.find(s => s.id === site)?.open[d.days.indexOf(day)] ? { cell, site, day } : null;
    }
    board.addEventListener("dragstart", e => {
      clear();
      source = e.target.closest("button[data-shift-id]");
      shift = source && d.shifts.find(s => s.id === source.dataset.shiftId);
      if (!shift || R.savingShiftMove || !e.dataTransfer || R.weekData !== d) { e.preventDefault(); clear(); return; }
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("application/x-strangers-rota-shift", "move");
      source.classList.add("shift-dragging");
    });
    board.addEventListener("dragover", e => {
      const to = destination(e);
      highlight(to);
      if (to) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; }
    });
    board.addEventListener("dragleave", e => { if (!target?.contains(e.relatedTarget)) highlight(null); });
    board.addEventListener("dragend", clear);
    board.addEventListener("drop", e => {
      const to = destination(e), original = shift, trigger = source;
      highlight(to);
      const review = impact;
      clear();
      if (!to || e.dataTransfer.getData("application/x-strangers-rota-shift") !== "move") return;
      e.preventDefault();
      if (review?.blocked) { toast(review.blocked); return; }
      if (d.shiftRoutines?.[original.id] || review?.warnings?.length) reviewBoardMove(d, original, to, review, trigger);
      else moveOnBoard(d, original, to.site, to.day);
    });
  }

  let weekBody = null;
  function rerenderWeekBody() {
    if (!weekBody || !R.weekData) return;
    const restore = rememberFocus(weekBody);
    weekBody.replaceChildren(...weekBodyKids(R.weekData));
    restore();
  }
  function weekBodyKids(d) {
    if (!wide.matches) return phoneDay(d, false);
    const legend = el("div", { class: "legend rlegend" }, el("span", { class: "lg" }, el("i", { class: "sw" }), "Shift"), el("span", { class: "lg" }, el("i", { class: "sw open" }), "Open shift"),
      el("span", { class: "lg" }, el("i", { class: "sw clash" }), "Clash"), el("span", { class: "lg" }, el("i", { class: "sw ot" }), "Overtime"), el("span", { class: "lg" }, el("i", { class: "sw sick" }), "Off sick"), el("span", { text: R.view === "person" ? "Drag a shift to another day in the same row, or open it to edit." : "Drag a shift to another day or site, or open it to edit." }));
    if (R.view === "person") return [personGrid(d), legend];
    return [el("div", { class: "split" }, el("div", { class: "stack" }, siteGrid(d, false), legend), peoplePanel(d))];
  }

  async function renderWeek([day, mode, shiftId, ...extra], isCurrent, loaded, onMount) {
    if (mode === "fortnight" && /^\d{4}-\d{2}-\d{2}$/.test(day || "")) {
      R.week = monday(day);
      return fortnight.view(R.week, isCurrent);
    }
    // #week/<date> (from the admin section) opens that week; the address then goes back to #week.
    if (/^\d{4}-\d{2}-\d{2}$/.test(day || "")) {
      R.week = monday(day);
      if (inAdmin) R.pday = dow(day);
      try { replaceRoute("week"); } catch (e) { /* ignore */ }
    }
    const editorContext = sheetContext();
    const d = await loadWeek(R.week, true, isCurrent, loaded);
    if (!isCurrent()) return [];
    R.weekData = d;
    if (R.focusWeek !== d.week) { R.focusPerson = null; R.peopleQuery = ""; R.probsOpen = R.notesOpen = undefined; R.focusWeek = d.week; }
    if (R.focusPerson && !personOf(d, R.focusPerson)) R.focusPerson = null;
    const total = hoursFromMinutes(sumWorkedMinutes(d.shifts));
    const people = new Set(d.shifts.filter((s) => s.userId).map((s) => s.userId)).size;
    const settled = d.published && !d.changesSincePublish;
    const status = !d.published ? ["draft", "Draft"] : settled ? ["pub", "Published"] : ["chg", `Published · ${plural(d.changesSincePublish, "change")} not sent`];
    setHead("week", weekLabel(d.week), `${hrs(total)} hours · ${plural(d.shifts.length, "shift")} · ${plural(people, "person", "people")}${d.publishedAt ? ` · published ${fmt(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London" }).format(new Date(d.publishedAt)), { weekday: "short", day: "numeric", month: "short" })}` : ""}`, {
      actions: weekNav(d.week, (w) => { R.week = w; render(); }),
    });
    // "n changes not sent" opens the list of what changed (in the publish sheet).
    $("#pageTitle").append(" ", status[0] === "chg" && d.changes
      ? el("button", { type: "button", class: "wstatus chg", "data-w": "", title: "See what's changed", onclick: (e) => publishSheet(d, e.currentTarget) }, status[1])
      : el("span", { class: "wstatus " + status[0], text: status[1] }));
    if (d.days.includes(day) && (mode === "add" || mode === "shift")) R.pday = d.days.indexOf(day);
    else if (R.pday > 6) R.pday = 0;
    const pub = settled ? btn("Up to date", null, "btn ghost pubbtn", { disabled: true, title: "Nothing to send: everyone has the latest" })
      : el("button", { type: "button", class: "btn pubbtn", "data-w": "", onclick: (e) => publishSheet(d, e.currentTarget) }, svgi(ICON.send), d.published ? `Publish ${plural(d.changesSincePublish, "change")}` : "Publish week");
    const today = londonToday();
    const clear = !d.published && d.shifts.some(s => s.day > today && !s.adjusted)
      ? btn("Clear rota", (e) => clearWeekSheet(d.week, e.currentTarget), "btn ghost danger")
      : null;
    // Both views use the same authorised week. Switch the board in the click
    // event, so the next pointer-down always belongs to the newly selected grid.
    const viewOptions = [["site", "By site"], ["person", "By person"]];
    const viewControl = seg(viewOptions, R.view, view => {
      if (view === R.view) return;
      R.view = view;
      try { localStorage.setItem("rota.view", view); } catch {}
      viewOptions.forEach(([value], i) => viewControl.children[i].setAttribute("aria-pressed", String(value === view)));
      rerenderWeekBody();
      SC.reveal(weekBody, { offset: 0 });
    }, "View");
    const prep = preparation.mount(d, isCurrent);
    const toolbar = el("div", { class: "rtool", role: "group", "aria-label": "Week planning" }, viewControl,
      el("div", { class: "rota-week-actions" }, fortnight.trigger(d.week), prep?.trigger, clear, pub));
    weekBody = el("div", { class: "stack" }, ...weekBodyKids(d));
    enableShiftMoves(weekBody, d);
    // Admin links select the existing authorised editor once, after its week is mounted.
    // The URL never contains shift details or bypasses a review or confirmation.
    if (d.days.includes(day) && !extra.length && (mode === "shift" ? shiftId : !shiftId && ["add", "publish"].includes(mode))) {
      onMount(() => {
        if (!isCurrent() || !editorContext() || R.auth?.user.role !== "admin" || R.offline ||
            location.hash !== "#week" || !toolbar.isConnected || !$("#sheet").hidden) return;
        if (mode === "add" && d.sites.length) return newShift(d, firstOpenSite(d, day), day);
        if (mode === "publish") return settled ? toast("This rota is already up to date.") : publishSheet(d, pub);
        const shift = d.shifts.find(s => s.id === shiftId && s.day === day);
        if (shift) openShift(shift, d);
        else toast("This shift is no longer on that day. Check the current rota.");
      });
    }
    if (!prep) return [toolbar, problemPanel(d), weekBody];
    return [toolbar, el("div", { class: "prep-stage" }, el("div", { class: "prep-layout" },
      prep.panel, el("div", { class: "prep-board stack" }, problemPanel(d), weekBody)))];
  }

  // What's changed since the week was published (d.changes from src/rota/changes.ts, admins only).
  function changeList(d) {
    if (!d.published || !d.changes) return null;
    const sn = (id) => d.sites.find((x) => x.id === id)?.name || id;
    const who = (n) => n || "Open shift";
    const at = (c) => `${shortM(c.day)} · ${sn(c.site)} ${c.start}–${c.end}`;
    const OFF = { annual: "holiday", unpaid: "unpaid leave", sick: "off sick", unauthorised: "unauthorised absence" };
    const offText = (c) => `${OFF[c.type] || "time off"} ${c.to && c.to !== c.day ? `${shortM(c.day)} – ${shortM(c.to)}` : shortM(c.day)}`;
    const wasText = (c) => {
      const w = c.was, parts = [];
      if (c.what.includes("person")) parts.push(`was ${who(w.name)}`);
      const where = [c.what.includes("day") ? shortM(w.day) : "", c.what.includes("site") ? sn(w.site) : "", c.what.includes("time") ? `${w.start}–${w.end}` : ""].filter(Boolean).join(" ");
      if (where) parts.push(`was ${where}`);
      for (const [k, t] of [["break", "break changed"], ["job", "opens/closes changed"], ["note", "note changed"]]) if (c.what.includes(k)) parts.push(t);
      return parts.join(" · ");
    };
    const row = (c) => {
      const [tag, cls, title, sub] =
        c.kind === "added" ? ["Added", "add", who(c.name), at(c)]
        : c.kind === "removed" ? ["Removed", "del", who(c.name), at(c)]
        : c.kind === "changed" ? ["Changed", "chg", who(c.name), at(c) + " · " + wasText(c)]
        : c.kind === "off-added" ? ["Time off", "off", c.name, `${offText(c)} approved since publishing`]
        : ["Time off", "off", c.name, `${offText(c)} cancelled since publishing`];
      return el("div", { class: "lrow chgrow" }, el("span", { class: "chgtag " + cls, text: tag }), el("span", { class: "t" }, el("b", { text: title }), el("span", { class: "s", text: sub })));
    };
    return el("section", { class: "chglist", "aria-label": "What's changed" },
      el("div", { class: "label", text: d.changes.length ? `What's changed · ${d.changes.length}` : "What's changed" }),
      d.changes.length ? el("div", { class: "list glass" }, ...d.changes.map(row)) : el("p", { class: "note", text: "No shifts have changed since it was published." }),
      d.changesBasis === "emailed" ? el("p", { class: "note", text: "Compared with the shifts last queued for email (people, days, sites and times). From the next time you publish, breaks, notes, open shifts and time off are compared too." }) : null);
  }

  function weekReviewSheet(title, route, params, draw, trigger) {
    const panel = el("div", { class: "sbody week-review" });
    const sheet = openSheet(title, panel, { left: cancelLink(), trigger });
    const user = R.auth?.user;
    const stillOpen = () => panel.isConnected && !sheet.hidden && R.auth?.user === user;
    const message = (text, role = "status") => el("p", { class: "note", role, text });
    async function review(notice) {
      panel.replaceChildren(message("Loading the review…"));
      sheet.querySelector("#sheetTitle").textContent = title;
      try {
        const fresh = await get(route + "?" + new URLSearchParams(params));
        if (!stillOpen()) return;
        const controls = (label, extra, success, cls = "btn") => {
          const error = el("p", { class: "smsg", role: "alert" });
          return [error, el("div", { class: "sfoot" }, ghost("Not yet", closeSheets), btn(label, async () => {
            try {
              const saved = await api("POST", route, { ...params, ...extra(), token: fresh.token });
              if (!stillOpen()) { refreshAfterSheet(); return; }
              closeSheets(); toast(success(saved)); render();
            } catch (err) {
              if (!stillOpen()) return;
              if (err.code === "review_changed" || err.code === "review_required") showRetry(err.message);
              else error.textContent = err.message;
            }
          }, cls))];
        };
        const shown = draw(fresh, controls);
        sheet.querySelector("#sheetTitle").textContent = shown.title;
        panel.replaceChildren(...(notice ? [message(notice)] : []), ...shown.body.filter(Boolean));
        if (notice) {
          const announcement = panel.firstElementChild;
          announcement.tabIndex = -1;
          announcement.focus({ preventScroll: true });
        }
      } catch (err) {
        if (stillOpen()) showRetry(err.message);
      }
    }
    function showRetry(text) {
      const retry = btn("Review latest", () => review("Review updated. Check these details before confirming."));
      panel.replaceChildren(message(text, "alert"), el("div", { class: "sfoot" }, ghost("Close", closeSheets), retry));
      retry.focus({ preventScroll: true });
    }
    return review();
  }

  function reviewShifts(title, shifts, { open = false } = {}) {
    if (!shifts.length) return null;
    return el("details", { class: "chglist", open },
      el("summary", { class: "label", text: title }),
      el("div", { class: "list glass" }, ...shifts.map(s => el("div", { class: "lrow" }, el("span", { class: "t" },
        el("b", { text: s.name || "Open shift" }),
        el("span", { class: "s", text: [shortM(s.day), s.siteName, `${s.start}–${s.end}`,
          s.breakMins ? `${s.breakMins} min break` : "", s.job ? jobWord(s.job) : ""].filter(Boolean).join(" · ") }),
        s.note ? el("span", { class: "s", text: s.note }) : null)))));
  }

  function publishSheet(d, trigger) {
    const titleOf = d => d.published ? `Publish ${plural(d.changesSincePublish, "change")}?`
      : `Publish the ${weekLabel(d.week).replace(/^W/, "w")}?`;
    return weekReviewSheet(titleOf(d), "/api/rota/week/publish", { week: d.week }, ({ data, email }, controls) => {
      const groups = problemGroups(data);
      const errs = groups.filter(g => g.sev === "error").length, warns = groups.filter(g => g.sev === "warn").length;
      const total = hoursFromMinutes(sumWorkedMinutes(data.shifts));
      const people = new Set(data.shifts.filter(s => s.userId).map(s => s.userId)).size;
      const kv = (k, v, cls) => el("div", { class: "kv" }, el("span", { text: k }), el("span", { class: cls || "", text: v }));
      const still = [errs ? plural(errs, "problem") : "", warns ? plural(warns, "warning") : ""].filter(Boolean).join(" · ");
      const emailBox = el("input", { type: "checkbox", id: "pubEmail", "data-w": "", disabled: !email.people && !email.open });
      emailBox.checked = !!(email.people || email.open);
      const parts = [email.people ? `${plural(email.people, "person", "people")} to email` : "No shift emails to send"];
      if (email.open) parts.push(`${plural(email.open, "person", "people")} to be told about open shifts`);
      if (email.noAddress.length) parts.push(`no email address: ${email.noAddress.join(", ")}`);
      const emailRow = email.ready ? el("label", { class: "lrow pubemail", for: "pubEmail" },
        emailBox, el("span", { class: "t" }, el("b", { text: data.published ? "Email the people whose shifts changed" : "Email everyone on this week's rota" }),
          el("span", { class: "s", text: parts.join(" · ") }))) : null;
      const shifts = data.shifts.map(s => ({ ...s, name: nameOf(data, s.userId), siteName: data.sites.find(site => site.id === s.site)?.name || s.site }));
      return { title: titleOf(data), body: [
        data.published ? el("p", { class: "note", text: "Everyone on the rota sees the updated week straight away." }) : null,
        changeList(data),
        el("div", { class: "kvs" }, kv("Shifts", `${shifts.length} · ${hrs(total)} hours`), kv("People who'll see it", String(people)),
          kv("Still to check", still || "Nothing", errs ? "bad" : warns ? "warn" : "ok")),
        reviewShifts(plural(shifts.length, "shift"), shifts, { open: !data.published && shifts.length <= 5 }),
        data.timeOff.length ? el("details", { class: "chglist" }, el("summary", { class: "label", text: "Approved time off" }),
          el("div", { class: "list glass" }, ...data.timeOff.map(t => el("div", { class: "lrow", text:
            [nameOf(data, t.userId), shortM(t.from), t.to !== t.from ? shortM(t.to) : "", t.fromTime && t.toTime ? `${t.fromTime}–${t.toTime}` : ""].filter(Boolean).join(" · "),
          })))) : null,
        errs ? el("p", { class: "note", text: "You can publish with problems. Open shifts go to Open shifts for eligible staff to pick up." }) : null,
        emailRow,
        ...controls(data.published ? "Publish changes" : "Publish", () => ({ email: email.ready && emailBox.checked }),
          r => r.emailed ? `Published. ${plural(r.emailed, "email")} queued.` : "Published. Staff can see this week now."),
      ] };
    }, trigger);
  }

  function clearWeekSheet(week, trigger) {
    return weekReviewSheet("Clear rota", "/api/rota/week/clear", { week }, (review, controls) => {
      const removed = plural(review.removing.length, "future shift");
      const confirm = `Clear ${removed}`;
      return { title: `${confirm}?`, body: [
        el("p", { class: "note", text: "Today’s shifts, earlier shifts and recorded work will stay on the rota." }),
        review.pendingRequests ? el("p", { class: "note", text: `${plural(review.pendingRequests, "pending request")} on these shifts will be cancelled.` }) : null,
        reviewShifts(`${removed} to remove`, review.removing, { open: true }),
        ...controls(confirm, () => ({}), r => `Cleared ${plural(r.cleared, "future shift")}.`, "btn danger"),
      ] };
    }, trigger);
  }

  /* ---------- the shift sheet ---------- */

  function shiftMutation(week, ownsSheet) {
    const account = R.auth, hash = location.hash;
    const signedIn = () => account === R.auth;
    const current = () => signedIn() && hash === location.hash && ownsSheet();
    const refresh = (day) => {
      if (!signedIn()) return;
      if (R.weekData) R.weekData._at = 0;
      if (hash === location.hash || (R.tab === "week" && (R.week === week || (day && R.week === monday(day))))) refreshAfterSheet();
    };
    const finish = (message, { day, undo, onClose } = {}) => {
      if (!signedIn()) return;
      if (current()) { closeSheets(); onClose?.(); }
      toast(message, undo);
      refresh(day);
    };
    return { signedIn, current, refresh, finish };
  }

  function pauseEditor(editor) {
    const controls = [...editor.querySelectorAll("input:enabled, select:enabled, button:enabled")];
    controls.forEach(control => { control.disabled = true; });
    editor.setAttribute("aria-busy", "true");
    return () => {
      editor.removeAttribute("aria-busy");
      controls.forEach(control => { control.disabled = false; });
    };
  }

  function reviewRecurringChange(d, shift, action, fields, confirmText, save, { back, trigger, summary } = {}) {
    const occurrence = d.shiftRoutines[shift.id];
    const account = R.auth, hash = location.hash;
    const message = el("p", { class: "smsg", role: "alert" });
    const effect = el("div", { class: "stack", role: "status", "aria-live": "polite" });
    const one = el("input", { type: "radio", name: "routine-scope", value: "one", checked: true });
    const future = el("input", { type: "radio", name: "routine-scope", value: "future" });
    const controls = el("fieldset", { class: "routine-scope" },
      el("legend", { class: "label", text: "Which shifts?" }),
      el("label", { class: "routine-choice" }, one, "This shift only"),
      occurrence.future ? el("label", { class: "routine-choice" }, future, "This and future shifts") : null);
    let review, request = 0;
    const confirm = el("button", { type: "button", class: action === "skip" ? "btn ghost danger" : "btn", disabled: true, text: confirmText, onclick: async () => {
      if (!review || !current() || controls.disabled) return;
      message.textContent = "";
      try {
        confirm.disabled = true;
        controls.disabled = true;
        await save({ routineScope: review.scope, routineToken: review.token,
          ...(review.conflicts?.length ? { confirmConflicts: true } : {}) }, current);
      } catch (error) {
        if (!current()) return;
        message.textContent = error.message;
        if (error.status === 409 || error.status === 404) {
          review = undefined;
          effect.replaceChildren(ghost("Refresh review", load, { "data-w": null }), ghost("Reload rota", () => {
            closeSheets();
            if (R.weekData) R.weekData._at = 0;
            render();
          }, { "data-w": null }));
        }
      } finally {
        controls.disabled = false;
        confirm.disabled = !review;
      }
    } });
    const body = el("div", { class: "sbody stack" }, summary, el("p", { class: "note", text: occurrence.originalDay !== shift.day
      ? `This shift is linked to the routine occurrence from ${longD(occurrence.originalDay)}.`
      : `Recurring shift for ${longD(occurrence.originalDay)}.` }), controls, effect, message, el("div", { class: "sfoot" }, confirm));
    const current = () => account === R.auth && hash === location.hash && body.isConnected && !body.closest("[hidden],[inert]");
    async function load() {
      const sequence = ++request;
      const scope = future.checked ? "future" : "one";
      review = undefined;
      confirm.disabled = true;
      confirm.textContent = confirmText;
      message.textContent = "";
      effect.replaceChildren(el("p", { class: "note", text: "Checking which shifts will change…" }));
      try {
        const result = await api("POST", "/api/rota/shifts/" + shift.id + "/routine-review",
          { ...fields, action, ifUpdatedAt: shift.updatedAt, routineScope: scope });
        if (!current() || request !== sequence) return;
        review = result;
        const next = result.template;
        const person = next && (nameOf(d, next.userId) || "Open shift");
        const conflicts = result.conflicts || [];
        const conflictRows = conflicts.map(c => {
          const date = fmt(c.day, { weekday: "long", day: "numeric", month: "short", year: "numeric" });
          const overlaps = c.overlapping.map(other => el("span", { class: "s",
            text: `Overlaps another shift at ${other.siteName}, ${other.start}–${other.end}` }));
          return el("li", { class: "lrow" }, el("span", { class: "t" },
            el("time", { datetime: c.day }, el("b", { text: date })),
            el("span", { class: "s", text: `${nameOf(d, c.userId)} · ${c.siteName} · ${c.start}–${c.end}` }),
            c.timeOff ? el("span", { class: "s", text: "Overlaps approved time off" }) : null, ...overlaps));
        });
        effect.replaceChildren(...SC.kids(
          el("p", { class: "note", text: scope === "one"
            ? action === "skip" ? "Prepare week will keep this occurrence off the rota." : "Prepare week will keep these saved details for this occurrence."
            : action === "skip" ? "This ends the routine from this occurrence onward."
              : `Repeats ${next.repeatEvery === 2 ? "every two weeks" : "every week"} from ${longD(next.day)} at ${next.siteName}, ${next.start}–${next.end}, ${person}.` }),
          result.additionalDrafts ? el("p", { class: "note", text: `${plural(result.additionalDrafts, "other saved draft shift")} will be ${action === "skip" ? "removed" : "updated"}.` }) : null,
          result.preserved ? el("p", { class: "note", text: `${plural(result.preserved, "other saved shift")} will stay as scheduled. This includes exceptions, recorded hours and published weeks.` }) : null,
          result.published ? el("p", { class: "note", text: "The selected shift affects a published week. Review the week’s changes before publishing again." }) : null,
          conflictRows.length ? el("section", { class: "stack" },
            el("h3", { class: "label", text: "Conflicts after saving" }),
            el("ul", { class: "list glass routine-conflicts", role: "list" }, ...conflictRows)) : null));
        confirm.textContent = conflicts.length ? "Save with conflicts" : confirmText;
        confirm.disabled = false;
      } catch (error) {
        if (current() && request === sequence) {
          message.textContent = error.message;
          effect.replaceChildren(...SC.kids(error.status === 409 || error.status === 404 ? ghost("Reload rota", () => {
            closeSheets();
            if (R.weekData) R.weekData._at = 0;
            render();
          }, { "data-w": null }) : error.code === "unavailable" ? ghost("Retry check", load, { "data-w": null }) : null));
        }
      }
    }
    controls.addEventListener("change", load);
    openSheet(action === "skip" ? "Skip recurring shift" : "Change recurring shift", body, {
      left: back ? el("button", { type: "button", class: "linkbtn", "aria-label": "Back to shift", onclick: back }, "Back") : cancelLink(), trigger,
    });
    load();
  }

  function newShift(d, site, day, userId) {
    const s = d.sites.find((x) => x.id === site) || {};
    const h = s.id ? hoursOn(s, d.days.indexOf(day)) : {};
    openShift({ id: null, site, day, start: h.opensAt || "08:00", end: h.closesAt || "16:00", breakMins: 30, job: "", userId: userId || null, note: "" }, d);
  }

  function shiftFields(d, s) {
    const f = {};
    f.site = el("select", { id: "f_site" }, ...d.sites.filter((x) => x.inUse).map((x) => el("option", { value: x.id }, x.name)));
    f.site.value = s.site;
    f.day = el("input", { type: "date", id: "f_day", value: s.day });
    f.start = el("input", { type: "time", id: "f_start", value: s.start, step: 300 });
    f.end = el("input", { type: "time", id: "f_end", value: s.end, step: 300 });
    f.breakMins = el("input", { type: "number", id: "f_break", value: String(s.breakMins), min: 0, max: 180, step: 5, inputmode: "numeric" });
    let job = s.job;
    f.jobBox = el("div");
    const drawJob = () => f.jobBox.replaceChildren(seg([["", "No job"], ["opens", "Opens"], ["closes", "Closes"]], job, (v) => { job = v; drawJob(); }, "Job"));
    drawJob();
    f.job = () => job;
    f.note = el("input", { type: "text", id: "f_note", value: s.note, maxlength: 500, placeholder: "e.g. Training with Priya" });
    const fld = (id, t, input) => el("div", { class: "field", "data-destination": id === "f_site" || id === "f_day" ? "" : null },
      el("label", { class: "label", for: id, text: t }), input);
    f.box = el("div", { class: "sfields" },
      fld("f_site", "Site", f.site), fld("f_day", "Day", f.day), fld("f_start", "Starts", f.start), fld("f_end", "Ends", f.end),
      fld("f_break", "Unpaid break (minutes)", f.breakMins), el("div", { class: "field wide" }, el("span", { class: "label", text: "Job" }), f.jobBox),
      el("div", { class: "field wide" }, el("label", { class: "label", for: "f_note", text: "Note" }), f.note));
    f.values = () => ({ site: f.site.value, day: f.day.value, start: f.start.value, end: f.end.value, breakMins: Number(f.breakMins.value || 0), job: f.job(), note: f.note.value.trim() });
    return f;
  }

  async function openShift(s, d) {
    const isNew = !s.id;
    const occurrence = !isNew && d.shiftRoutines?.[s.id];
    const f = shiftFields(d, s);
    const msg = el("p", { class: "smsg", role: "alert" });
    const who = el("div", { class: "who" });
    const foot = el("div", { class: "sfoot" });
    const preview = el("div", { class: "move-impact", role: "status", "aria-atomic": "true", hidden: true });
    let pick = isNew ? s.userId : null;
    let changing = isNew || !s.userId;
    let moving = false;
    let creating = false;
    let requestKey, priorCreate, duplicateKey;
    let otherWeek, previewTimer;
    let offer, assign, previewOpen, assignmentName;
    let readingSuggestions = false, footerPress;
    const account = R.auth;
    const sheetOpen = () => account === R.auth && f.box.isConnected && !f.box.closest("[hidden],[inert]");

    foot.addEventListener("pointerdown", event => {
      if (!readingSuggestions || !event.isPrimary || event.button !== 0 || !event.target.closest("button:enabled")) return;
      const pointer = event.pointerId;
      const listeners = new AbortController();
      const gesture = new Promise(resolve => {
        const finish = () => {
          observer.disconnect();
          listeners.abort();
          // Allow the browser to dispatch the native click before suggestions can move the footer.
          setTimeout(() => {
            if (footerPress === gesture) footerPress = null;
            resolve();
          }, 0);
        };
        const release = event => { if (event.pointerId === pointer) finish(); };
        const observer = new MutationObserver(() => { if (!sheetOpen()) finish(); });
        observer.observe(foot.closest("#sheet"), { childList: true, attributes: true, attributeFilter: ["hidden"] });
        const options = { capture: true, signal: listeners.signal };
        window.addEventListener("pointerup", release, options);
        window.addEventListener("pointercancel", release, options);
        window.addEventListener("dragend", finish, options);
        window.addEventListener("blur", finish, { signal: listeners.signal });
      });
      footerPress = gesture;
    });

    function checkMove(userId) {
      if (isNew || (f.day.value === s.day && f.site.value === s.site)) return null;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(f.day.value)) return { blocked: "Choose a valid destination date." };
      const week = monday(f.day.value);
      if (week === d.week) return moveImpact(d, d, s, { ...f.values(), userId });
      if (otherWeek?.week !== week) {
        clearTimeout(previewTimer);
        const request = otherWeek = { week };
        const current = () => request === otherWeek && sheetOpen();
        previewTimer = setTimeout(async () => {
          if (!current()) return;
          try { request.data = await readWeek(week); }
          catch { request.error = "Couldn’t check the destination week."; }
          if (current()) drawFoot();
        }, 150);
      }
      if (otherWeek.error) return { error: otherWeek.error };
      if (!otherWeek.data) return { pending: "Checking cover and overtime for the destination week…" };
      return moveImpact(d, otherWeek.data, s, { ...f.values(), userId });
    }

    async function createShift(button) {
      if (creating || !sheetOpen() || R.offline) return;
      creating = true;
      const body = { ...f.values(), userId: pick };
      const hadFocus = document.activeElement === button;
      const resume = pauseEditor(editor);
      button.textContent = "Adding shift…";
      msg.textContent = "";
      let created;
      try {
        requestKey ??= crypto.randomUUID();
        const { shift } = await api("POST", "/api/rota/shifts", { ...body, requestKey });
        if (!shift?.id) throw new Error("Couldn’t confirm the new shift. Try again to check whether it was saved.");
        created = shift;
      } catch (error) {
        if (sheetOpen()) {
          msg.textContent = error.message;
          if (error.code === "shift_already_created" || error.code === "shift_create_removed") {
            priorCreate = error.shift ?? null;
            if (R.weekData) R.weekData._at = 0;
          }
        }
      } finally {
        creating = false;
        resume();
        if (!created && sheetOpen()) {
          drawFoot();
          if (hadFocus && document.activeElement === document.body) foot.firstElementChild.focus({ preventScroll: true });
        }
      }
      if (!created || account !== R.auth) return;
      const currentEditor = sheetOpen();
      if (currentEditor) closeSheets();
      if (R.weekData) R.weekData._at = 0;
      toast("Shift added", ["Undo", async () => {
        if (account !== R.auth) return;
        await act(() => api("DELETE", "/api/rota/shifts/" + created.id + "?ifUpdatedAt=" + created.updatedAt));
        if (account === R.auth) render({ preserveOverlay: true });
      }]);
      if (currentEditor || (R.tab === "week" && R.week === monday(created.day))) render({ preserveOverlay: true });
    }

    async function checkCreateConnection(button) {
      try { await readWeek(d.week); }
      catch (error) { if (sheetOpen()) msg.textContent = error.message; return; }
      if (!sheetOpen()) return;
      const restoreFocus = document.activeElement === button || document.activeElement === document.body;
      msg.textContent = "";
      drawFoot();
      if (restoreFocus) foot.firstElementChild.focus({ preventScroll: true });
    }

    async function reviewCreatedShift() {
      try {
        const fresh = await readWeek(monday(priorCreate.day));
        if (!sheetOpen()) return;
        const shift = fresh.shifts.find(row => row.id === priorCreate.id);
        if (!shift) throw new Error("Check the rota for the latest details of the saved shift.");
        openShift(shift, fresh);
      } catch (error) {
        if (sheetOpen()) msg.textContent = error.message;
      }
    }

    async function save(extra = {}, okText) {
      if (editor.hasAttribute("aria-busy")) return;
      msg.textContent = "";
      const body = { ...f.values(), ...extra };
      const impact = checkMove(Object.hasOwn(extra, "userId") ? extra.userId : s.userId);
      if (impact?.pending || impact?.error || impact?.blocked) { drawFoot(); return; }
      const write = async (routine, ownsSheet) => {
        const mutation = shiftMutation(d.week, ownsSheet);
        const before = { site: s.site, day: s.day, start: s.start, end: s.end, breakMins: s.breakMins, job: s.job, note: s.note, userId: s.userId };
        // Sent with the version this sheet opened, so a change someone else made meanwhile isn't overwritten.
        const r = await api("PATCH", "/api/rota/shifts/" + s.id, { ...body, ifUpdatedAt: s.updatedAt, ...routine });
        if (r.shift?.id !== s.id || !Number.isSafeInteger(r.shift.updatedAt)) throw new Error("Couldn’t confirm the shift save. Try again to check whether it was saved.");
        const undo = routine?.routineScope === "future" ? null : ["Undo", async () => {
          if (!mutation.signedIn()) return;
          await act(() => api("PATCH", "/api/rota/shifts/" + s.id, { ...before, ifUpdatedAt: r.shift.updatedAt }));
          mutation.refresh(r.shift.day);
        }];
        mutation.finish(okText || "Shift saved", { day: r.shift.day, undo, onClose: () => {
          if (moving && R.tab === "week") { R.week = monday(r.shift.day); R.pday = dow(r.shift.day); }
        } });
        return r;
      };
      if (occurrence) {
        const summary = impact && el("div", { class: "move-impact" });
        if (summary) showMoveImpact(summary, impact);
        reviewRecurringChange(d, s, "edit", body, moving ? "Move shift" : "Save changes", write, { back: openEditor, summary });
        return;
      }
      const mutation = shiftMutation(d.week, sheetOpen);
      const focusedAction = [...foot.children].indexOf(document.activeElement);
      const resume = pauseEditor(editor);
      try {
        return await write(undefined, mutation.current);
      } catch (e) {
        if (!mutation.current()) return;
        msg.textContent = e.message;
        // Someone else changed it: show the shift as it is now (the sheet reopens with it).
        if (e.code === "conflict" && e.shift) {
          if (R.weekData) R.weekData._at = 0;
          try {
            const fresh = await readWeek(monday(e.shift.day));
            if (mutation.current()) {
              const shift = fresh.shifts.find(row => row.id === s.id);
              if (shift) openShift(shift, fresh);
              else { closeSheets(); render(); }
              toast(e.message);
            }
          } catch { if (mutation.current()) msg.textContent = e.message + " Reopen the rota for the latest cover."; }
        }
        return null;
      } finally {
        resume();
        if (mutation.current()) {
          drawFoot();
          if (focusedAction >= 0 && document.activeElement === document.body) foot.children[focusedAction]?.focus({ preventScroll: true });
        }
      }
    }

    async function drawWho() {
      who.replaceChildren();
      if (!changing && s.userId) {
        who.append(label("Who"), el("div", { class: "list glass" }, el("div", { class: "lrow" }, avatar(nameOf(d, s.userId)),
          el("span", { class: "t" }, el("b", { text: nameOf(d, s.userId) })), ghost("Change person", () => { changing = true; drawWho(); drawFoot(); }, { class: "btn ghost sm" }))));
        return;
      }
      if (isNew) {
        const sel = el("select", { id: "f_person" }, el("option", { value: "" }, "Open shift (fill it later)"), ...d.people.map((p) => el("option", { value: p.id }, p.name)));
        sel.value = pick || "";
        sel.onchange = () => { pick = sel.value || null; drawFoot(); };
        who.append(el("div", { class: "field" }, el("label", { class: "label", for: "f_person", text: "Who" }), sel),
          el("p", { class: "note", text: "Save it as an open shift to see who's free, best fit first." }));
        return;
      }
      who.append(label("Who can do it"), el("div", { class: "list glass" }, empty("Checking who's free…")));
      let r, error;
      readingSuggestions = true;
      try { r = await get("/api/rota/suggest?shift=" + s.id); } catch (e) { error = e; }
      while (footerPress) await footerPress;
      readingSuggestions = false;
      if (!sheetOpen()) return;
      if (error) { who.lastChild.replaceChildren(empty(error.message)); return; }
      const rows = r.candidates.map((c) => {
        const flag = c.flags[0];
        const pill = c.best ? el("span", { class: "pill ok", text: "Best fit" })
          : flag ? el("span", { class: "pill " + (flag.severity === "error" ? "bad" : flag.severity === "warn" ? "warn" : ""), text: { clash: "Clash", time_off: "Time off", overtime: "Overtime", rest: "Short rest", availability: "Availability", break: "Break", seven_days: "7 days", closed: "Closed" }[flag.kind] || "Check" }) : null;
        const sub = flag ? flag.message : `${c.primarySite ? "Based here · " : ""}Free · would be ${hoursText(c.hoursIfGiven, c)}`;
        const row = el("button", { type: "button", class: "lrow cand" + (c.selectable ? "" : " dim"), disabled: !c.selectable, role: "radio", "aria-checked": "false",
          onclick: () => {
            if (editor.hasAttribute("aria-busy")) return;
            pick = c.userId;
            for (const x of who.querySelectorAll(".cand")) x.setAttribute("aria-checked", String(x === row));
            drawFoot(c.name);
          } },
          avatar(c.name), el("span", { class: "t" }, el("b", { text: c.name }), el("span", { class: "s", text: sub + (c.flags.length > 1 ? ` (+${c.flags.length - 1} more)` : "") })), pill, c.selectable ? el("span", { class: "radio", "aria-hidden": "true" }) : null);
        if (c.best && !pick) { pick = c.userId; row.setAttribute("aria-checked", "true"); }
        return row;
      });
      who.lastChild.replaceChildren(...(rows.length ? rows : [empty("No one else has an account yet.")]));
      who.lastChild.setAttribute("role", "radiogroup");
      who.append(el("p", { class: "note", text: "Checks hours, other shifts, time off and when people can work." }));
      const best = r.candidates.find((c) => c.userId === pick);
      drawFoot(best?.name);
    }

    function drawFoot(pickName) {
      if (editor.hasAttribute("aria-busy")) return;
      if (isNew) {
        if (creating) return;
        if (priorCreate !== undefined) {
          foot.replaceChildren(priorCreate
            ? btn("Review saved shift", reviewCreatedShift, "btn", { "data-w": null })
            : ghost("Close", closeSheets, { "data-w": null }));
          return;
        }
        foot.replaceChildren(R.offline
          ? btn("Check connection", event => checkCreateConnection(event.currentTarget), "btn", { "data-w": null })
          : btn(pick ? "Add shift" : "Add open shift", event => createShift(event.currentTarget)));
        return;
      }
      const impact = checkMove(moving || !changing ? s.userId : pick);
      showMoveImpact(preview, impact);
      if (impact?.error) preview.append(el("button", { type: "button", class: "linkbtn", text: "Retry check",
        onclick: () => { otherWeek = null; drawFoot(); } }));
      const unavailable = Boolean(impact?.pending || impact?.error || impact?.blocked);
      if (moving) {
        foot.replaceChildren(btn("Move shift", () => save({}, "Shift moved"), "btn", { "data-w": null, disabled: !impact || unavailable }));
        return;
      }
      if (changing || !s.userId) {
        assignmentName = pickName || (pick ? nameOf(d, pick) : null);
        previewOpen = impact && pick != null;
        const openAction = s.userId ? "Make it open" : "Offer to everyone";
        // Suggestions can finish while a keyboard or pointer activation is in progress.
        offer ??= ghost("", () => {
          if (!previewOpen) return save({ userId: null }, s.userId ? "Shift is open now" : "Left open. Staff who could take it see it once the week is published.");
          pick = null;
          who.querySelector('[aria-checked="true"]')?.setAttribute("aria-checked", "false");
          drawFoot();
          offer.focus();
        }, { "data-w": null });
        assign ??= btn("", () => pick && save({ userId: pick }, `Given to ${first(assignmentName)}`), "btn", { "data-w": null });
        offer.textContent = previewOpen ? "Preview as open shift" : openAction;
        offer.disabled = unavailable || Boolean(offer.dataset.busy);
        assign.textContent = assignmentName ? `Give to ${first(assignmentName)}` : "Choose someone";
        assign.disabled = !pick || unavailable || Boolean(assign.dataset.busy);
        if (offer.parentNode !== foot) foot.replaceChildren(offer, assign);
      } else {
        foot.replaceChildren(btn("Save changes", () => save(), "btn", { "data-w": null, disabled: unavailable }));
      }
    }

    for (const field of [f.site, f.day, f.start, f.end, f.breakMins]) field.addEventListener("input", () => { if (!isNew) drawFoot(); });
    const origin = !isNew && el("div", { class: "move-origin" },
      el("span", { class: "label", text: "Moving from" }),
      el("b", { text: (d.sites.find(site => site.id === s.site)?.name || s.site) + " · " + longD(s.day) }),
      el("span", { text: shownSpan(s) }),
      el("button", { type: "button", class: "linkbtn", "aria-expanded": "false", text: "Edit shift details", onclick: e => {
        const expanded = f.box.classList.toggle("show-details");
        e.currentTarget.setAttribute("aria-expanded", String(expanded));
        e.currentTarget.textContent = expanded ? "Hide shift details" : "Edit shift details";
      } }));
    const tools = isNew ? null : el("div", { class: "row stools" },
      ghost("Move shift…", () => { moving = true; editor.classList.add("moving-shift"); drawFoot(); f.site.focus(); }, { class: "btn ghost sm" }),
      R.tab === "week" && personOf(d, s.userId) && s.updatedAt
        ? ghost("Make a routine", () => preparation.makeRoutine(s, d), { class: "btn ghost sm", "aria-haspopup": "dialog", "data-w": null }) : null,
      ghost("Duplicate", async () => {
        if (editor.hasAttribute("aria-busy")) return;
        const mutation = shiftMutation(d.week, sheetOpen);
        const resume = pauseEditor(editor);
        msg.textContent = "";
        try {
          duplicateKey ??= crypto.randomUUID();
          const { shift } = await api("POST", "/api/rota/shifts", { ...f.values(), userId: null, requestKey: duplicateKey });
          if (!shift?.id) throw new Error("Couldn’t confirm the duplicate. Try again to check whether it was saved.");
          if (!mutation.signedIn()) return;
          toast("Duplicated as an open shift. Change its day or person.");
          if (mutation.current()) {
            const fresh = await readWeek(monday(shift.day));
            if (mutation.current()) openShift(shift, fresh);
          }
          mutation.refresh(shift.day);
        } catch (e) {
          if (mutation.current()) msg.textContent = e.message;
        } finally { resume(); }
      }, { class: "btn ghost sm", "data-w": null }),
      ghost("Day view", () => { closeSheets(); go(`day/${s.site}/${s.day}`); }, { class: "btn ghost sm" }),
      occurrence ? ghost("Skip shift…", () => reviewRecurringChange(d, s, "skip", {}, "Skip shift", async (routine, current) => {
        const mutation = shiftMutation(d.week, current);
        const query = new URLSearchParams({ ifUpdatedAt: s.updatedAt, ...routine });
        await api("DELETE", "/api/rota/shifts/" + s.id + "?" + query);
        mutation.finish(routine.routineScope === "future" ? "Routine ended" : "Shift skipped");
      }, { back: openEditor }), { class: "btn ghost sm danger" }) : twoTap("Delete", "Delete this shift?", async () => {
        const mutation = shiftMutation(d.week, sheetOpen);
        const resume = pauseEditor(editor);
        try {
          await api("DELETE", "/api/rota/shifts/" + s.id + "?ifUpdatedAt=" + s.updatedAt);
          mutation.finish("Shift deleted", { undo: ["Undo", async () => {
            if (!mutation.signedIn()) return;
            await act(() => api("POST", "/api/rota/shifts", { site: s.site, day: s.day, start: s.start, end: s.end, breakMins: s.breakMins, job: s.job, userId: s.userId, note: s.note }));
            mutation.refresh();
          }] });
        } catch (e) {
          if (mutation.current()) msg.textContent = e.message;
        } finally { resume(); }
      }, "btn ghost sm danger"));

    // On the day (or after): amend when they actually started and finished.
    const onDay = !isNew && s.userId && s.day <= londonToday()
      ? el("div", { class: "stack amendbox" }, label("On the day"), el("div", { class: "list glass" }, amendRow(d, s, { sheetOpen })))
      : null;
    const title = isNew ? "New shift" : !s.userId ? "Open shift" : `${first(nameOf(d, s.userId))}'s shift`;
    const editor = el("div", { class: "shift-editor" },
      el("div", { class: "sbody shift-fields" }, onDay, origin, f.box, who, tools),
      el("div", { class: "shift-actions" }, preview, msg, foot));
    function openEditor() { openSheet(title, editor, { left: cancelLink() }); }
    openEditor();
    drawFoot();
    drawWho();
  }

  /* ---------- day view (admins) ---------- */

  async function renderDay([site, day, range, planWeek], isCurrent) {
    if (!site || !/^\d{4}-\d{2}-\d{2}$/.test(day || "")) { go("week"); return []; }
    const d = await loadWeek(monday(day), true, isCurrent);
    if (!isCurrent()) return [];
    R.week = d.week;
    const s = d.sites.find((x) => x.id === site);
    if (!s) { go("week"); return []; }
    const i = d.days.indexOf(day);
    const list = d.shifts.filter((x) => x.site === site && x.day === day).sort((a, b) => a.start.localeCompare(b.start));
    const people = peoplePresent(list, d.timeOff);
    const oh = hoursOn(s, i);
    const opening = !s.inUse ? "not set up in Diary" : !s.open[i] ? "closed" : oh.opensAt && oh.closesAt ? `open ${oh.opensAt}–${oh.closesAt}` : "open";
    const gap = linkedCover(range, planWeek, isCurrent);
    setHead("day", longD(day), `${s.name} · ${opening} · ${plural(people, "person", "people")}`, { back: gap?.back || ["Week", "week"] });
    const strip = dayStrip(d.days, i, (k) => go(`day/${site}/${d.days[k]}`));
    const sites = d.sites.filter((x) => x.inUse || x.id === site);
    const sitePick = sites.length > 1 ? seg(sites.map((x) => [x.id, x.name]), site, (v) => { if (v !== site) go(`day/${v}/${day}`); }, "Site") : null;
    if (!s.inUse) return [sitePick, strip, gap?.show(), el("section", { class: "panel day-closed" },
      el("h2", { text: `${s.name} needs setting up` }), el("p", { class: "note", text: "Set up this site in the Kitchen Diary before planning shifts here." }),
      setupLink([s]))];
    if (!s.open[i]) return [sitePick, strip, gap?.show(), el("section", { class: "panel day-closed" }, el("h2", { text: `${s.name} is closed` }),
      el("p", { class: "note", text: s.closedWhy[i] || `Closed on ${DAY_NAMES[dow(day)]}s.` }))];

    // The timeline: from opening (or the earliest shift) to closing (or the latest).
    const starts = list.flatMap((x) => [mins(x.start), mins(effS(x))]), ends = list.flatMap((x) => [mins(x.end), mins(effE(x))]);
    let a = Math.min(oh.opensAt ? mins(oh.opensAt) : 24 * 60, ...starts, 23 * 60), b = Math.max(oh.closesAt ? mins(oh.closesAt) : 0, ...ends, 60);
    if (!list.length && !oh.opensAt) { a = 7 * 60; b = 18 * 60; }
    a = Math.floor(a / 60) * 60; b = Math.ceil(b / 60) * 60; if (b <= a) b = a + 60;
    const pos = (m) => ((m - a) / (b - a)) * 100;
    const clashes = clashIds(d);
    const axis = el("div", { class: "tl-axis", "aria-hidden": "true" });
    for (let h = a; h <= b; h += 60) if ((h / 60) % (b - a > 9 * 60 ? 3 : 1) === 0) axis.append(el("span", { style: `left:${pos(h)}%`, text: String(h / 60).padStart(2, "0") }));
    const rows = list.map((x) => {
      const nm = nameOf(d, x.userId);
      const other = x.userId ? d.shifts.filter((o) => o.userId === x.userId && o.day === day && o.id !== x.id) : [];
      const xs = mins(effS(x)), xe = Math.max(mins(effE(x)), xs + 1);
      const status = [x.job && jobWord(x.job), amendWhy(x)?.small, x.overtime > 0 && "Overtime", clashes.has(x.id) && "Clash"].filter(Boolean);
      const text = [shownSpan(x), ...status].join(" · ");
      const who = el("span", { class: "tl-who", "aria-hidden": "true" }, el("span", { class: "tl-name", text: nm || "Open shift" }),
        el("span", { class: "tl-time", text: shownSpan(x) }), status.length ? el("span", { class: "tl-status", text: status.join(" · ") }) : null);
      return el("div", { class: "tl-row" }, who,
        el("div", { class: "tl-track" },
          ...other.map((o) => el("span", { class: "tl-bar ghost", style: `left:${pos(Math.max(a, mins(o.start)))}%;width:${pos(Math.min(b, mins(o.end))) - pos(Math.max(a, mins(o.start)))}%` }, `At ${d.sites.find((z) => z.id === o.site).name} till ${o.end}`)),
          // Amended: the plan stays as an outline behind what was worked.
          x.adjusted ? el("span", { class: "tl-plan", "aria-hidden": "true", style: `left:${pos(mins(x.start))}%;width:${pos(mins(x.end)) - pos(mins(x.start))}%` }) : null,
          el("button", { type: "button", class: "tl-hit", title: text,
            onclick: () => openShift(x, d), "aria-label": `${nm || "Open shift"}, ${span(x)}${x.adjusted ? `, amended from ${x.start} to ${x.end}` : ""}${status.length ? `, ${status.join(", ")}` : ""}` },
            el("span", { class: "tl-bar" + (!x.userId ? " open" : "") + (clashes.has(x.id) ? " clash" : "") + (x.overtime > 0 ? " ot" : "") + (x.adjusted ? " amended" : "") + (amendWhy(x)?.key === "sick" && !clashes.has(x.id) ? " why-sick" : ""),
              "aria-hidden": "true", style: `left:${pos(xs)}%;width:${pos(xe) - pos(xs)}%` }, el("span", { class: "tl-bar-label", text })))));
    });
    rows.push(el("button", { type: "button", class: "btn soft tl-add", "data-w": "", "aria-label": `Add shift at ${s.name} on ${longD(day)}`, onclick: () => newShift(d, site, day) }, svgi(ICON.plus), "Add shift"));
    // Opening and closing bound the minimum, and actual presence sets the other boundaries.
    const bars = el("div", { class: "tl-bars" });
    const bands = coverBands(list, hhmm(a), hhmm(b), { timeOff: d.timeOff, boundaries: [oh.opensAt, oh.closesAt] });
    const max = Math.max(1, s.minPeople, ...bands.map(band => band.people));
    for (const { from, until, people } of bands) {
      const low = oh.opensAt && oh.closesAt && from >= oh.opensAt && until <= oh.closesAt && people < s.minPeople;
      const height = Math.max(8, (people / max) * 100);
      const width = pos(mins(until)) - pos(mins(from));
      const label = `${from}–${until}, ${plural(people, "person", "people")}${low ? `, below minimum of ${s.minPeople}` : ""}`;
      bars.append(el("span", {
        class: "tl-h" + (low ? " low" : "") + (height < 25 ? " short-bar" : ""),
        style: `left:${pos(mins(from))}%;width:${width}%;height:${height}%`, title: label, role: "img", "aria-label": label,
      }, width >= 5 ? el("i", { "aria-hidden": "true", text: String(people) }) : null));
    }
    const coverNote = s.adHoc ? `${s.name} is used as needed and has no minimum cover.`
      : !oh.opensAt || !oh.closesAt ? "Set opening hours and minimum cover in Rota settings to check cover."
      : s.minPeople ? `Red bars mark times below the minimum of ${plural(s.minPeople, "person", "people")} from ${oh.opensAt} to ${oh.closesAt}.`
      : "No minimum cover is set for this site.";
    const tl = el("section", { class: "panel timeline", style: `--timeline-hour:${pos(a + 60)}%`, "aria-label": "Shift timeline" }, axis, ...rows,
      el("div", { class: "tl-row" }, el("span", { class: "tl-name", text: "People on shift" }), bars),
      el("p", { class: "note", text: coverNote }));

    // On the day: a slider per person to amend when they started and finished (sent home sick, stayed late).
    const staffed = list.filter((x) => x.userId);
    const amend = day <= londonToday() && staffed.length
      ? el("section", { class: "stack amendbox", "data-day-amendments": "" }, label("Amend hours on the day"), el("div", { class: "list glass" }, ...staffed.map((x) => amendRow(d, x))),
        el("p", { class: "note", text: "Slide when someone actually started or finished and say why: late, left early, went home sick, off sick, stayed late, or type another reason. The planned shift is kept; hours, overtime and cover use the amended times." }))
      : null;

    // Problems for this day, with a one-tap fix where there's an obvious one.
    const probs = d.problems.filter((p) => p.day === day && (!p.site || p.site === site || p.shiftIds.some((id) => list.some((x) => x.id === id))));
    const alerts = [];
    let selectedAlert;
    for (const p of probs) {
      const fixes = [];
      const sh = list.find((x) => p.shiftIds.includes(x.id));
      if (p.kind === "open_shift" && sh) fixes.push(btn("Fill", () => openShift(sh, d)));
      if (p.kind === "clash" && sh && (d.shiftRoutines?.[sh.id] || sh.adjusted || !Number.isSafeInteger(sh.updatedAt))) {
        // The shortcut needs a reviewed version and cannot restore actual hours lost by reassignment.
        fixes.push(btn("Review shift", () => openShift(sh, d)));
      } else if (p.kind === "clash" && sh) {
        const fixBtn = btn("Finding who's free…", null, "btn", { disabled: true });
        fixes.push(fixBtn);
        get("/api/rota/suggest?shift=" + sh.id).then((r) => {
          const best = r.candidates.find((c) => c.best);
          if (!best) { fixBtn.textContent = "Change person"; fixBtn.disabled = false; fixBtn.onclick = () => openShift(sh, d); return; }
          fixBtn.textContent = `Give the ${sh.job === "closes" ? "close" : sh.job === "opens" ? "open" : "shift"} to ${first(best.name)}`; fixBtn.disabled = false;
          fixBtn.onclick = async () => {
            fixBtn.disabled = true;
            const url = "/api/rota/shifts/" + sh.id;
            const saved = await act(() => api("PATCH", url, { userId: best.userId, ifUpdatedAt: sh.updatedAt }));
            if (saved?.shift) {
              toast(`Given to ${first(best.name)}`, Number.isSafeInteger(saved.shift.updatedAt) ? ["Undo", async () => {
                await act(() => api("PATCH", url, { userId: sh.userId, note: sh.note, ifUpdatedAt: saved.shift.updatedAt }));
                render();
              }] : undefined);
            }
            render();
          };
        }).catch(() => { fixBtn.textContent = "Change person"; fixBtn.disabled = false; fixBtn.onclick = () => openShift(sh, d); });
      }
      if (p.kind === "short_cover") {
        const times = coverRange(p);
        if (times) fixes.push(btn("Add a shift then", () => openShift({ id: null, site, day, start: times[0], end: times[1], breakMins: 0, job: "", userId: null, note: "" }, d)));
      }
      const selected = gap?.matches(p);
      const alert = el("div", { class: "alert rp " + p.severity, role: "note" }, el("span", { class: "ic" }, svgi(ICON.warn)),
        el("span", { class: "t" }, el("b", { text: selected ? "Cover gap" : p.severity === "error" ? "Problem" : p.severity === "warn" ? "Check" : "Note" }), el("span", { text: p.message })), ...fixes);
      if (selected) selectedAlert = alert;
      else alerts.push(alert);
    }
    return [sitePick, strip, gap?.show(selectedAlert), tl, amend, ...alerts];
  }

  // One person's shift with start and finish sliders, in 5-minute steps, and a time box beside each for any exact
  // minute: the start can go back to midnight or later (came in late), the finish earlier (went home) or later
  // (stayed on) up to 23:59. The slider is the quick way; a typed time outside its reach stretches it.
  function amendRow(d, x, { sheetOpen } = {}) {
    const nm = nameOf(d, x.userId) || "Someone";
    const ps = mins(x.start), pe = mins(x.end);
    let st = mins(effS(x)), en = mins(effE(x)), brk = x.adjusted ? x.actualBreakMins : x.breakMins;
    const id = "am_" + x.id;
    const LAST = 23 * 60 + 59;
    const startR = el("input", { type: "range", id: id + "_s", min: Math.min(st, Math.max(0, ps - 180)), max: Math.max(st, pe), step: 5, value: st, "aria-label": `${first(nm)} started at` });
    const endR = el("input", { type: "range", id: id + "_e", min: Math.min(en, ps), max: LAST, step: 5, value: en, "aria-label": `${first(nm)} finished at` });
    // Plain 24-hour boxes (a browser's own time box can show AM/PM): "22:00", "2200", "22.00" or "22" all work.
    const timeBox = (label) => el("input", { type: "text", class: "amtime", inputmode: "numeric", autocomplete: "off", maxlength: 5, placeholder: "HH:MM", "aria-label": label });
    const sOut = timeBox(`${first(nm)} started at, time`), eOut = timeBox(`${first(nm)} finished at, time`);
    const brkIn = el("input", { type: "number", min: 0, max: 180, step: 5, value: String(brk), inputmode: "numeric", "aria-label": `${first(nm)}'s unpaid break in minutes` });
    // Why: Late by default; the usual reasons, or Other to type one.
    // A note that starts with a listed reason picks it ("Off sick (self-certified)", "Went home sick at 14:30") and
    // keeps its full wording while that reason stays chosen.
    const oldNote = String(x.adjustNote || "").trim();
    const known = AMEND_REASONS.find((r) => oldNote.toLowerCase().startsWith(r.toLowerCase())) || (/^came in late/i.test(oldNote) ? "Late" : null);
    const reasonSel = el("select", { "aria-label": `Why ${first(nm)}'s hours changed` },
      ...AMEND_REASONS.map((r) => el("option", { value: r, text: r })), el("option", { value: "other", text: "Other…" }));
    reasonSel.value = x.adjustNote ? known || "other" : "Late";
    let picked = !!x.adjustNote; // once someone chooses, the sliders stop suggesting a reason
    const why = el("input", { type: "text", maxlength: 200, value: known ? "" : x.adjustNote || "", placeholder: "Type the reason", "aria-label": `Other reason ${first(nm)}'s hours changed` });
    const reason = () => (reasonSel.value === "other" ? why.value.trim() : reasonSel.value === known ? oldNote : reasonSel.value);
    const sum = el("span", { class: "amsum", "aria-live": "polite" });
    const save = btn("Save", null, "btn sm", { "data-w": null });
    const reset = x.adjusted ? ghost("As planned", () => writeActual({ clear: true }, `${first(nm)}'s shift is back to ${x.start}–${x.end}`),
      { class: "btn ghost sm", "data-w": null }) : null;
    const quick = el("label", { class: "amwhy" }, el("span", { text: "Why" }), reasonSel);
    const actualBreak = () => {
      if (brkIn.validity.badInput || brkIn.value === "") return null;
      const minutes = brkIn.valueAsNumber;
      // The spinner steps by five; actual hours accept any whole minute.
      return Number.isInteger(minutes) && minutes >= 0 && minutes <= 180 ? minutes : null;
    };
    const breakTooLong = (minutes) => minutes > en - st;
    const changed = (minutes) => st !== mins(effS(x)) || en !== mins(effE(x)) || minutes !== brk || reason() !== (x.adjustNote || "");
    const matchesPlan = (minutes) => st === ps && en === pe && minutes === x.breakMins;
    async function writeActual(fields, confirmation) {
      const editor = row.closest(".shift-editor") || row;
      if (editor.hasAttribute("aria-busy")) return;
      const mutation = shiftMutation(d.week, sheetOpen || (() => row.isConnected));
      const resume = pauseEditor(editor);
      try {
        await api("PUT", `/api/rota/shifts/${x.id}/actual`, { ifUpdatedAt: x.updatedAt, ...fields });
        if (!mutation.signedIn()) return;
        if (sheetOpen) mutation.finish(confirmation);
        else {
          for (const field of row.querySelectorAll("[data-dirty]")) field.removeAttribute("data-dirty");
          if (mutation.current()) toast(confirmation);
          mutation.refresh(x.day);
        }
      } catch (e) {
        if (mutation.current()) toast(e.message);
      } finally { resume(); }
    }
    // A typed time: any minute of the day. It stretches its slider when it's outside the slider's reach.
    // The times themselves are kept in st and en, so a typed minute that isn't on the slider's 5-minute steps stays exact.
    // While typing (whole false) only a finished time counts, "18:00" or "1800", so the "1" or "180" on the way
    // to it changes nothing; leaving the box also takes "930" and "18".
    const typed = (box, whole) => {
      const v = box.value.trim();
      const m = /^(\d{1,2})[:.](\d{2})$/.exec(v) || (/^\d{4}$/.test(v) || (whole && /^\d{3}$/.test(v)) ? [v, v.slice(0, -2), v.slice(-2)] : whole && /^\d{1,2}$/.test(v) ? [v, v, "00"] : null);
      if (!m) return null;
      const h = Number(m[1]), mi = Number(m[2]);
      return h < 24 && mi < 60 ? h * 60 + mi : null;
    };
    const place = (slider, v) => {
      if (v < Number(slider.min)) slider.min = String(v);
      if (v > Number(slider.max)) slider.max = String(v);
      slider.value = String(v);
    };
    function draw(from) {
      if (from === startR) st = Number(startR.value);
      // The finish slider moves in 5-minute steps; its far end is 23:59.
      if (from === endR) en = Number(endR.value) > Number(endR.max) - 5 ? Number(endR.max) : Number(endR.value);
      // A slider stops at the other time; it never moves the other one. A typed time never moves the other either:
      // a finish before the start is shown as a problem until one of them is changed.
      if (en < st && from === endR) { en = st; endR.value = String(en); }
      if (en < st && from === startR) { st = en; startR.value = String(st); }
      if (from !== startR) place(startR, st);
      if (from !== endR) place(endR, Math.max(en, st));
      if (from !== sOut) sOut.value = hhmm(st);
      if (from !== eOut) eOut.value = hhmm(en);
      if (en < st) {
        (from === sOut ? sOut : eOut).setAttribute("aria-invalid", "true");
        sum.textContent = "They can’t finish before they start";
        sum.className = "amsum";
        save.disabled = true;
        return;
      }
      for (const box of [sOut, eOut]) if (box !== from) box.removeAttribute("aria-invalid");
      const minutes = actualBreak();
      const breakOnly = st === ps && en === pe && minutes !== null && !breakTooLong(minutes) && minutes !== x.breakMins;
      if (!picked) reasonSel.value = en === st ? "Off sick" : st > ps ? "Late" : en < pe ? "Left early" : en > pe ? "Stayed late" : breakOnly ? "Break corrected" : "Late";
      why.hidden = reasonSel.value !== "other";
      if (minutes === null || breakTooLong(minutes)) {
        brkIn.setAttribute("aria-invalid", "true");
        sum.textContent = minutes === null ? "Enter a whole number from 0 to 180 minutes." : "Break can’t be longer than time worked";
        sum.className = "amsum";
        save.disabled = true;
        return;
      }
      brkIn.removeAttribute("aria-invalid");
      const actualPaid = Math.max(0, en - st - minutes);
      const paid = hoursFromMinutes(actualPaid);
      const diff = (actualPaid - paidMinutes(x)) / 60;
      sum.textContent = `${hrs(paid)}h paid` + (diff ? ` (${diff > 0 ? "+" : "−"}${hrs(Math.abs(diff))}h on the plan)` : "") + (en === st ? " · didn't work" : "");
      sum.className = "amsum" + (diff > 0 ? " up" : diff < 0 ? " down" : "");
      save.disabled = !changed(minutes) || (matchesPlan(minutes) && !x.adjusted);
    }
    startR.oninput = () => draw(startR); endR.oninput = () => draw(endR); brkIn.oninput = () => draw(); why.oninput = () => draw();
    // While typing, a time counts once it's whole; leaving the box tidies it, or puts back the last good time.
    sOut.oninput = () => { const v = typed(sOut, false); sOut.toggleAttribute("aria-invalid", v == null && sOut.value.trim().length >= 5); if (v != null) { st = v; draw(sOut); } };
    eOut.oninput = () => { const v = typed(eOut, false); eOut.toggleAttribute("aria-invalid", v == null && eOut.value.trim().length >= 5); if (v != null) { en = v; draw(eOut); } };
    sOut.onchange = () => { const v = typed(sOut, true); if (v != null) st = v; sOut.removeAttribute("aria-invalid"); draw(); };
    eOut.onchange = () => { const v = typed(eOut, true); if (v != null) en = v; eOut.removeAttribute("aria-invalid"); draw(); };
    reasonSel.onchange = () => { picked = true; draw(); if (reasonSel.value === "other") why.focus(); };
    save.onclick = async () => {
      const minutes = actualBreak();
      if (minutes === null || breakTooLong(minutes) || en < st) return;
      if (matchesPlan(minutes)) return writeActual({ clear: true }, "Back to the plan");
      if (reasonSel.value === "other" && !why.value.trim()) { why.focus(); toast("Type the reason, or choose one from the list."); return; }
      await writeActual({ start: hhmm(st), end: hhmm(en), breakMins: minutes, note: reason() }, `${first(nm)}: ${hhmm(st)}–${hhmm(en)} saved`);
    };
    draw();
    const row = el("div", { class: "lrow amrow", "data-amend-shift": x.id, "data-amend-person": x.userId },
      el("div", { class: "amhead" }, avatar(nm), el("span", { class: "t" }, el("b", { text: nm }),
        el("span", { class: "s", text: `Planned ${x.start}–${x.end}${x.adjusted ? ` · amended${x.adjustNote ? ": " + x.adjustNote : ""}` : ""}` })), sum),
      el("div", { class: "amslide" }, el("label", { for: startR.id, text: "Started" }), startR, sOut),
      el("div", { class: "amslide" }, el("label", { for: endR.id, text: "Finished" }), endR, eOut),
      el("div", { class: "amfoot" }, el("label", { class: "chours" }, el("span", { text: "Break" }), brkIn, el("span", { text: "min" })), quick, why, el("span", { class: "row" }, reset, save)));
    return row;
  }

  return { week: renderWeek, day: renderDay, siteGrid, phoneDay, clear() { weekBody = null; preparation.clear(); } };
}
