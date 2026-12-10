const planHref = week => `#week/${week}/fortnight`;
const dateFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "UTC", year: "numeric", month: "short", day: "numeric",
});
const shortDateFormat = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", month: "short", day: "numeric" });
const dateRange = (from, to, formatter = dateFormat) =>
  formatter.formatRange(new Date(from + "T12:00:00Z"), new Date(to + "T12:00:00Z"));

export function coverRange(problem) {
  if (problem.from && problem.until) return [problem.from, problem.until];
  return problem.message.match(/(\d{2}:\d{2})–(\d{2}:\d{2})$/)?.slice(1);
}

export function linkedCover(range, week, isCurrent) {
  if (!/^(\d{2}:\d{2})-(\d{2}:\d{2})$/.test(range || "")) return null;
  const { el } = SC;
  const [from, until] = range.split("-");
  return {
    matches: problem => problem.kind === "short_cover" && coverRange(problem)?.join("-") === range,
    back: /^\d{4}-\d{2}-\d{2}$/.test(week || "") ? ["Two-week plan", planHref(week).slice(1)] : null,
    show: (alert = el("p", { class: "panel", role: "status", text: `The cover gap at ${from}–${until} has changed. See the latest rota below.` })) => {
      alert.classList.add("linked-cover");
      alert.tabIndex = -1;
      focusOnEntry(alert, isCurrent);
      return alert;
    },
  };
}

function focusOnEntry(node, isCurrent, atTop = false) {
  requestAnimationFrame(() => {
    if (!isCurrent() || !node.isConnected || document.activeElement !== document.body) return;
    if (atTop) window.scrollTo({ top: 0 });
    node.focus({ preventScroll: atTop });
  });
}

export function createFortnight({ ICON, api, go, render, setHead, btn, shortM, longD, weekNav, plural }) {
  const { $, el, svgi, addDays } = SC;
  const chevron = () => el("span", { class: "fortnight-chevron" }, svgi(ICON.chevR));
  const list = rows => el("ul", { class: "fortnight-list", role: "list" }, ...rows.map(row => el("li", {}, row)));

  function section(id, heading, rows, empty) {
    const remaining = rows.length - 3;
    return el("section", { class: "panel fortnight-panel", "aria-labelledby": id },
      el("h2", { id, text: heading }),
      rows.length ? list(rows.slice(0, 3)) : el("p", { class: "note", text: empty }),
      remaining > 0 ? el("details", { class: "fortnight-more" },
        el("summary", { text: `See ${remaining} more` }), list(rows.slice(3))) : null);
  }

  const trigger = week => el("a", { class: "btn soft", href: planHref(week), "data-rota-focus": "fortnight" }, "Plan two weeks");

  function plan(data) {
    const weekDates = data.week.slice(0, 4) === data.end.slice(0, 4) ? shortDateFormat : dateFormat;
    const weeks = data.weeks.map(({ start, end, published }) =>
      el("a", { class: "fortnight-week", href: `#week/${start}` },
        el("span", { class: "fortnight-week-status wstatus " + (published ? "pub" : "draft"), text: published ? "Published" : "Unpublished" }),
        el("strong", { text: dateRange(start, end, weekDates) }), chevron()));
    const gaps = data.gaps.map(({ site, siteName, day, from, until, minPeople }) =>
      el("a", { class: "fortnight-row fortnight-gap", href: `#day/${site}/${day}/${from}-${until}/${data.week}`,
        "aria-label": `${siteName}, ${longD(day)}, ${from} to ${until}, minimum ${plural(minPeople, "person", "people")}` },
      el("span", { class: "fortnight-row-main" }, el("strong", { text: siteName }),
        el("span", { class: "fortnight-row-note", text: shortM(day) })),
      el("span", { class: "fortnight-time", text: `${from}–${until}` }), chevron()));
    const leave = data.leave.map(({ name, from, to, fromTime, toTime }) =>
      el("div", { class: "fortnight-row fortnight-leave" },
        el("span", { class: "fortnight-row-main" }, el("strong", { text: name }),
          el("span", { class: "fortnight-row-note", text: from === to ? shortM(from) : dateRange(from, to) })),
        fromTime && toTime ? el("span", { class: "fortnight-time", text: `${fromTime}–${toTime}` }) : null));
    return [
      el("section", { class: "fortnight-status", "aria-labelledby": "fortnight-publication" },
        el("h2", { id: "fortnight-publication", class: "vh", text: "Publication status" }), ...weeks),
      el("div", { class: "fortnight-columns" },
        section("fortnight-gaps", "Earliest cover gaps", gaps, "No upcoming cover gaps in these two weeks."),
        section("fortnight-leave", "Upcoming leave", leave, "No upcoming approved leave in these two weeks.")),
    ];
  }

  async function view(week, isCurrent) {
    setHead("week", "Two-week plan", dateRange(week, addDays(week, 13)), {
      back: ["Week", `week/${week}`],
      actions: weekNav(week, next => go(planHref(next).slice(1))),
    });
    const container = el("div", { class: "fortnight-view stack", role: "region", "aria-label": "Two-week plan" });
    try {
      const data = await api("GET", "/api/rota/week/fortnight?start=" + week, undefined, { optionalDependency: true });
      if (!isCurrent()) return [];
      container.append(...plan(data));
    } catch (error) {
      if (!isCurrent()) return [];
      container.append(el("div", { class: "empty load-error", role: "alert" },
        el("p", { text: "Couldn’t load the two-week plan. Try again or return to Week." }),
        btn("Try again", () => render(), "btn ghost sm", { "data-w": null })));
    }
    focusOnEntry($("#pageTitle"), isCurrent, true);
    return container;
  }
  return { trigger, view };
}
