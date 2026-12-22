// Payroll evidence is shared with Rota. Payment Hub owns approval and the signed export.
(() => {
  "use strict";
  const { el, dOf, svgi, goSignIn } = SC;
  const fmt = (day, options) => dOf(day).toLocaleDateString("en-GB", {timeZone:"UTC", ...options});
  const shortM = day => fmt(day, {weekday:"short", day:"numeric", month:"short"});
  const hrs = number => String(Math.round(number * 100) / 100);
  const plural = (number, one) => number + " " + (number === 1 ? one : one + "s");
  const warn = () => svgi('<path d="M12 4l9 16H3zM12 10v4M12 17h.01"/>');

  const monthName = (month) => fmt(month + "-01", { month: "long" });
  const signed = (n) => (n > 0 ? "+" : "−") + hrs(Math.abs(n));
  // Changes to earlier signed-off months, carried into this month's payroll.
  function adjustmentsPanel(r) {
    const list = r.adjustments || [];
    if (!list.length) return null;
    const months = [...new Set(list.map(a => monthName(a.period)))].join(" and ");
    return el("section", { class: "panel payroll-adjustments", "aria-label": "Adjustments from earlier months" },
      el("h2", { text: `Adjustments from ${months}` }),
      el("p", { class: "note", text: `These changed after ${months} was signed off, so they weren't in that payroll. They're included in this month's payroll CSV (the Adjustment columns).` }),
      el("ul", { class: "payroll-list payroll-adjust-list" }, ...list.map(a => el("li", {},
        el("b", { text: a.name }),
        el("span", { text: a.note }),
        el("span", { class: "s", text: [a.hours ? `${signed(a.hours)}h to pay` : "", a.sickDays ? `${signed(a.sickDays)} sick ${Math.abs(a.sickDays) === 1 ? "day" : "days"}` : "",
          a.holidayDays ? `${signed(a.holidayDays)} holiday ${Math.abs(a.holidayDays) === 1 ? "day" : "days"}` : ""].filter(Boolean).join(" · ") })))));
  }

  function review(r, monthly) {
    const names = { roastery: "Roastery", cafe: "Cafe", asg: "ASG", factory: "Factory", office: "Office" };
    const stats = el("div", { class: "stat3 hstats" }, ...[
      [r.planned, "Planned work"], [r.recorded, "Recorded work"], [r.total, "Work for payroll"],
    ].map(([value, label]) => el("div", { class: "stat glass" }, el("b", { text: hrs(value) + "h" }), el("span", { text: label }))));
    const days = (n) => `${hrs(n)} ${n === 1 ? "day" : "days"}`;
    const away = (p) => [p.holidayDays ? `${days(p.holidayDays)} paid holiday` : "", p.holidayHours ? `${hrs(p.holidayHours)}h paid holiday` : "",
      p.sickDays ? { sick: `${days(p.sickDays)} sick`, list: p.sickDayList || [] } : "", p.unpaidDays ? `${days(p.unpaidDays)} unpaid` : "", p.unauthorisedDays ? `${days(p.unauthorisedDays)} unauthorised` : "", p.otherDays ? `${days(p.otherDays)} other (to check)` : ""].filter(Boolean);
    const { signoff } = r;
    const changed = new Set(signoff.changed);
    const previous = new Map(signoff.previousFigures.map(p => [p.userId, p]));
    const previousText = (p) => {
      const old = previous.get(p.userId);
      if (!old) return "";
      return [
        p.plannedHours !== old.plannedHours ? `${hrs(old.plannedHours)}h planned` : "",
        p.recordedHours !== old.recordedHours ? `${hrs(old.recordedHours)}h recorded` : "",
        p.holidayDays !== old.holidayDays ? `${days(old.holidayDays)} paid holiday` : "",
        p.holidayHours !== old.holidayHours ? `${hrs(old.holidayHours)}h paid holiday` : "",
      ].filter(Boolean).join(" · ");
    };
    const table = el("table", { class: "htable mtable" },
      el("thead", {}, el("tr", {}, el("th", { scope: "col", text: "Person" }), el("th", { scope: "col", class: "n", text: "Hours" }), el("th", { scope: "col", class: "n", text: "Overtime" }), el("th", { scope: "col", text: "Time off" }))),
      el("tbody", {}, ...r.people.map((p) => el("tr", {},
        el("th", { scope: "row" }, el("span", { text: p.name }), p.active ? null : el("span", { class: "s", text: "No longer here" }),
          changed.has(p.userId) ? el("span", { class: "s payroll-warning", text: "Changed since sign-off" }) : null,
          ...(p.adjustments || []).map(a => el("span", { class: "s payroll-adjust", text: `Adjustment from ${monthName(a.period)}: ${[a.hours ? signed(a.hours) + "h" : "", a.sickDays ? signed(a.sickDays) + " sick" : ""].filter(Boolean).join(", ") || "see above"}` })),
          previousText(p) ? el("span", { class: "s", text: "Previously " + previousText(p) }) : null,
          p.missingRecords ? el("span", { class: "s payroll-warning", text: `${plural(p.missingRecords, "shift")} without recorded hours` }) : null,
          p.overtimeReview?.length ? el("span", { class: "s", text: `Provisional overtime · ${p.overtimeReview.map(({ week, reason }) =>
            `week of ${fmt(week, { day: "numeric", month: "short" })} (${reason === "changed_midweek" ? "maximum changed midweek" : "no dated maximum"})`).join("; ")}` }) : null),
        el("td", { class: "n payroll-work" }, el("strong", { text: hrs(p.hours) }),
          el("span", { class: "s", text: `${hrs(p.plannedHours)}h planned` }),
          el("span", { class: "s", text: p.amended ? `${hrs(p.recordedHours)}h recorded` : "— recorded" })),
        el("td", { class: "n payroll-work" + (p.overtime ? " over" : "") }, el("strong", { text: p.overtime ? `+${hrs(p.overtime)}` : "–" }),
          el("span", { class: "s", text: `${hrs(p.basicHours)}h basic` })),
        el("td", { class: "away" }, p.estimatedHolidayDays ? el("span", { class: "payroll-warning", text: `${days(p.estimatedHolidayDays)} holiday estimated` }) : null,
          ...(away(p).length ? away(p).map((t) => typeof t === "string" ? el("span", { text: t }) : el("span", { class: "sickdays" },
          el("span", { text: t.sick }),
          // Each day off sick, for typing into the payroll software.
          el("ul", { class: "sickdates", "aria-label": `Days ${p.name} was off sick` }, ...t.list.map((d) => el("li", { text: fmt(d.date, { weekday: "short", day: "numeric", month: "short" }) + (d.half ? " (half day)" : "") })))))
          : [el("span", { class: "s", text: "–" })]))))),
      el("tfoot", {}, el("tr", {}, el("th", { scope: "row", text: "Total" }), el("td", { class: "n", text: hrs(r.total) }), el("td", { class: "n" + (r.overtime ? " over" : ""), text: r.overtime ? `+${hrs(r.overtime)}` : "–" }),
        el("td", { class: "away" }, ...away({ holidayDays: r.holidayDays, holidayHours: r.holidayHours }).map(text => el("span", { text }))))));
    const notes = [];
    if (r.people.some((p) => p.overtimeReview?.length)) notes.push(el("div", { class: "alert rp warn", role: "note" }, el("span", { class: "ic" }, warn()), el("span", { class: "t" },
      el("b", { text: "Basic and overtime hours to check" }),
      el("span", { text: "Some completed weeks have no dated maximum or one that changed midweek. Check the marked rows before running payroll. Total hours are unchanged." }))));
    if (r.pendingClaims) notes.push(el("div", { class: "alert rp warn", role: "note" }, el("span", { class: "ic" }, warn()), el("span", { class: "t" },
      el("b", { text: `${plural(r.pendingClaims, "extra hours claim")} waiting` }),
      el("span", { text: "Staff have claimed extra hours on days in this period. Approve or decline them in Requests first: they aren't in these figures until approved." }))));
    if (r.draftWeeks.length) notes.push(el("div", { class: "alert rp warn", role: "note" }, el("span", { class: "ic" }, warn()), el("span", { class: "t" }, el("b", { text: `${plural(r.draftWeeks.length, "week")} not published` }),
      el("span", { text: `${r.draftWeeks.length === 1 ? "Week" : "Weeks"} of ${r.draftWeeks.map((w) => fmt(w, { day: "numeric", month: "short" })).join(", ")}: hours as they stand on the rota now.` }))));
    if (r.toCome) notes.push(el("div", { class: "alert rp info", role: "note" }, el("span", { class: "ic" }, warn()), el("span", { class: "t" }, el("b", { text: "This period is still open" }),
      el("span", { text: r.upcoming ? `${plural(r.upcoming, "shift")} still scheduled without recorded hours.` : "Any later additions or updates will reopen a signed review." }))));
    if (r.otherDays) notes.push(el("div", { class: "alert rp warn", role: "note" }, el("span", { class: "ic" }, warn()), el("span", { class: "t" }, el("b", { text: "Time off to check" }),
      el("span", { text: "Some older time off hasn't been marked as holiday, sickness or unpaid yet. It shows as \u201cother\u201d: classify it in Holiday management before running payroll." }))));
    if (r.estimatedHolidayDays) notes.push(el("div", { class: "alert rp warn", role: "note" }, el("span", { class: "ic" }, warn()), el("span", { class: "t" },
      el("b", { text: "Paid holiday to check" }),
      el("span", { text: "Older approved holidays without saved charges use the calendar days in the booking. Check the estimated days before signing off." }))));
    if (r.openShifts) notes.push(el("div", { class: "alert rp warn", role: "note" }, el("span", { class: "ic" }, warn()), el("span", { class: "t" },
      el("b", { text: `${plural(r.openShifts, "unassigned shift")} excluded` }),
      el("span", { class: "payroll-private-value", text: `${hrs(r.openHours)}h of planned work without an assigned person.` }))));
    if (signoff.status === "changed") notes.unshift(el("div", { class: "alert rp warn", role: "status" }, el("span", { class: "ic" }, warn()), el("span", { class: "t" },
      el("b", { text: monthly && r.carriedInto ? `Changed after sign-off: carried into ${monthName(r.carriedInto)}` : "Payroll changed after sign-off" }),
      el("span", { text: monthly && r.carriedInto
        ? `The signed-off figures stay as submitted. The differences below are added to ${monthName(r.carriedInto)}'s payroll as adjustments.`
        : "Review the current figures and sign off again before exporting." }),
      signoff.removed.length ? el("span", { class: "payroll-private-value", text: `Removed from this period: ${signoff.removed.join(", ")}.` }) : null,
      signoff.unassignedChanged ? el("span", { text: "Unassigned shifts changed." }) : null)));
    const missing = r.missing.length ? el("details", { class: "panel payroll-details" },
      el("summary", { text: `${plural(r.missing.length, "shift")} without recorded hours` }),
      el("ul", { class: "payroll-list" }, ...r.missing.map(s => el("li", {},
        el("b", { text: s.name }), el("span", { text: `${shortM(s.day)} · ${names[s.site] || s.site} · ${s.start}–${s.end}` }))))) : null;
    const siteHours = Object.entries(r.siteTotals).filter(([, h]) => h > 0).map(([id, h]) => `${names[id]} ${hrs(h)}h`).join(" · ");
    return [
      ...notes, adjustmentsPanel(r), missing, stats, el("section", { class: "panel tablepanel", tabindex: r.people.length ? 0 : null, "aria-label": monthly ? "Monthly hours by person" : "Weekly payroll by person" }, r.people.length ? table : el("p", { class: "empty", text: "No shifts or time off in this period." })),
      el("p", { class: "note", text: `Work for payroll uses recorded hours and ${hrs(r.estimated)}h of planned hours where no record exists. Work hours exclude unpaid breaks. Paid holiday is separate. Overtime uses each completed week's dated contract where available.${siteHours ? " · " + siteHours : ""}` })
    ].filter(Boolean);
  }

  function signoffActions(r, { query, isCurrent, api, toast, refresh }) {
    const { signoff, month, period } = r;
    const suffix = month || "week-of-" + period;
    const latest = signoff.history[0];
    const summary = signoff.status === "signed" ? "Payroll signed off" : "Payroll sign-off";
    const signedAt = (at) => new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "Europe/London" }).format(at);
    const signature = (item) => `${item.by} · ${signedAt(item.at)}${item.acknowledgedWarnings ? " · warnings reviewed" : ""}`;
    const history = signoff.history.length ? el("details", { class: "payroll-details" },
      el("summary", { text: "Sign-off history" }),
      el("ol", { class: "payroll-list" }, ...signoff.history.map(item => el("li", { text: signature(item) })))) : null;
    const evidence = el("a", { class: "btn ghost", href: query + "&format=shifts", download: `shifts-${suffix}.csv` }, "Every shift (CSV)");
    const actionFocus = "payroll:signoff";
    let submit, warning;

    // A signed-off month that changed later keeps its signed CSV (what was submitted); changes go into the next month.
    const carried = !!month && signoff.status === "changed" && !!latest;
    if (signoff.status === "signed" || carried) {
      const filename = `payroll-hours-${suffix}.csv`;
      const url = `${query}&format=csv&signoff=${latest.id}`;
      submit = el("a", { class: "btn", href: url, download: filename, "data-payroll-focus": actionFocus, onclick: async event => {
        event.preventDefault();
        // A live sign-off update can arrive while this same review is downloading.
        if (!isCurrent() || submit.hasAttribute("aria-busy")) return;
        submit.setAttribute("aria-busy", "true");
        try {
          const response = await fetch(url);
          if (!isCurrent()) return;
          if (response.status === 401) return goSignIn();
          if (!response.ok) {
            const problem = await response.json().catch(() => ({}));
            throw new Error(problem.message || "Couldn't download payroll. Try again.");
          }
          const blob = await response.blob();
          if (!isCurrent()) return;
          const objectUrl = URL.createObjectURL(blob);
          const link = el("a", { href: objectUrl, download: filename });
          document.body.append(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        } catch (error) {
          if (isCurrent()) { toast(error.message); await refresh(); }
        } finally { submit.removeAttribute("aria-busy"); }
      } }, carried ? "Download signed-off payroll CSV" : "Download payroll CSV");
    } else {
      const check = signoff.warnings ? el("input", { type: "checkbox", onchange: () => { submit.disabled = !check.checked; } }) : null;
      if (check) warning = el("label", { class: "payroll-ack" }, check, el("span", { text: r.unconfirmed
        ? "I reviewed the warnings and approve using planned hours where records are missing."
        : "I reviewed the warnings and approve these figures." }));
      submit = el("button", { type: "button", class: "btn", disabled: !!check, "data-payroll-focus": actionFocus, onclick: async () => {
        if (!isCurrent()) return;
        submit.setAttribute("aria-busy", "true");
        submit.disabled = true;
        if (check) check.disabled = true;
        try {
          const updated = await api("POST", "/api/rota/hours/sign-off", { period, version: signoff.version, acknowledgeWarnings: check?.checked === true });
          if (isCurrent()) { toast(updated.signoff.status === "signed" ? "Payroll signed off." : "Payroll changed after sign-off."); await refresh(); }
        } catch (error) {
          if (!isCurrent()) return;
          toast(error.message);
          if (error.status === 409) { await refresh(); return; }
          submit.disabled = false;
          if (check) check.disabled = false;
        } finally { submit.removeAttribute("aria-busy"); }
      } }, "Sign off payroll");
    }
    return el("section", { class: "panel payroll-signoff", "aria-label": "Payroll sign-off" },
      el("h2", { text: carried ? "Payroll signed off" : summary }),
      el("p", { class: signoff.status === "signed" || carried ? "note payroll-private-value" : "note", text: signoff.status === "signed" || carried ? signature(latest) : "Sign off these figures to unlock the payroll CSV." }),
      carried ? el("p", { class: "note", text: `Changes since then are carried into ${monthName(r.carriedInto)}'s payroll.` }) : null,
      warning, el("div", { class: "row hdl" }, submit, evidence), history);
  }

  window.SCPayroll = Object.freeze({review, signoffActions});
})();
