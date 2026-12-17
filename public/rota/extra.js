// Claim extra hours (rota #extra): staff claim hours they worked beyond the rota, for an admin to approve. Either longer
// on one of their own shifts (started earlier, finished later, a shorter break), or a shift that wasn't on the rota.
// Up to 31 days back. Nothing changes on the rota or for payroll until an admin approves it (src/rota/extraHours.ts).
// Lists their own claims (waiting, approved, not approved); a waiting claim can be cancelled. Nothing kept in the browser.
export default function createExtraHoursUI(c) {
  const { el, svgi, btn, api, get, setHead, go, toast, fmt, londonToday, me } = c;
  const ICONS = {
    longer: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/><path d="M19 3v4h-4"/>',
    extra: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4M12 13v5M9.5 15.5h5"/>',
    done: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  };
  let data = null, f = null, box = null, owner = null;
  const fresh = () => ({ kind: "", shiftId: "", site: "", day: londonToday(), start: "", end: "", breakMins: 0, reason: "", error: "", sending: false, sent: null });
  const dayText = (d) => d === londonToday() ? "Today" : fmt(d, { weekday: "short", day: "numeric", month: "short" });
  const minsOf = (t) => /^\d\d:\d\d$/.test(t || "") ? Number(t.slice(0, 2)) * 60 + Number(t.slice(3)) : null;
  const paid = (t) => { const s = minsOf(t.start), e = minsOf(t.end); return s == null || e == null || e <= s ? null : Math.max(0, e - s - (Number(t.breakMins) || 0)) / 60; };
  const hm = (h) => { const m = Math.round(Math.abs(h) * 60), hh = Math.floor(m / 60), mm = m % 60; return hh && mm ? `${hh}h ${mm}m` : hh ? `${hh}h` : `${mm}m`; };
  const timesText = (t) => `${t.start}–${t.end}${t.breakMins ? ` · ${t.breakMins} min break` : ""}`;
  const STATUS = { pending: ["Waiting for approval", "wait"], approved: ["Approved", "ok"], declined: ["Not approved", "no"] };
  function clear() { data = null; f = null; box = null; owner = null; }

  async function load() {
    data = await get("/api/rota/extra-hours");
  }

  function claimRow(cl) {
    const [label, tone] = STATUS[cl.status] || [cl.status, "wait"];
    const shown = cl.final || cl.claimed;
    const extra = cl.status === "approved" ? cl.approvedExtra : cl.extraHours;
    return el("div", { class: "xh-claim", "data-claim": cl.id },
      el("div", { class: "xh-claim-main" },
        el("b", { text: `${dayText(cl.day)} · ${cl.siteName}` }),
        el("span", { text: `${cl.kind === "extra" ? "Not on the rota" : cl.planned ? `Rota ${cl.planned.start}–${cl.planned.end}` : "Longer shift"} · worked ${timesText(shown)}` }),
        cl.final && (cl.final.start !== cl.claimed.start || cl.final.end !== cl.claimed.end || cl.final.breakMins !== cl.claimed.breakMins)
          ? el("span", { text: `You claimed ${timesText(cl.claimed)}; approved with the times above.` }) : null,
        el("span", { class: "xh-why", text: cl.reason }),
        cl.decisionNote ? el("span", { class: "xh-note", text: `${cl.status === "declined" ? "Why" : "Note"}: ${cl.decisionNote}` }) : null),
      el("div", { class: "xh-claim-end" },
        el("span", { class: "xh-extra", text: extra > 0 ? `+${hm(extra)}` : "" }),
        el("span", { class: "xh-pill xh-" + tone, text: label }),
        cl.status === "pending" ? btn("Cancel", () => cancel(cl), "btn ghost sm", { "data-w": null, "aria-label": `Cancel the claim for ${dayText(cl.day)}` }) : null));
  }

  async function cancel(cl) {
    try {
      await api("DELETE", "/api/rota/extra-hours/" + encodeURIComponent(cl.id));
      toast("Claim cancelled.");
      await load();
      paint();
    } catch (e) { toast(e.message); }
  }

  function choice(value, title, sub) {
    const on = f.kind === value;
    return el("button", { type: "button", class: "xh-choice" + (on ? " on" : ""), "data-xh-focus": "kind:" + value, "aria-pressed": String(on), onclick: () => {
      if (on) return;
      Object.assign(f, fresh(), { kind: value });
      if (value === "extra") Object.assign(f, { site: data.sites[0]?.id || "", start: "", end: "" });
      paint();
    } }, el("span", { class: "xh-choice-ic", "aria-hidden": "true" }, svgi(ICONS[value])), el("span", {}, el("b", { text: title }), el("span", { text: sub })));
  }

  function shiftPicker() {
    if (!data.shifts.length) return el("p", { class: "xh-muted", text: `No shifts of yours on the published rota in the last ${data.backDays} days. If you worked a shift that wasn't on the rota, choose that instead.` });
    return el("div", { class: "xh-shifts", role: "group", "aria-label": "Which shift?" }, ...data.shifts.map((s) => {
      const on = f.shiftId === s.id;
      return el("button", { type: "button", class: "xh-shift" + (on ? " on" : ""), "data-xh-focus": "shift:" + s.id, "aria-pressed": String(on), disabled: s.claimPending, onclick: () => {
        if (on) return;
        Object.assign(f, { shiftId: s.id, start: s.counted.start, end: s.counted.end, breakMins: s.counted.breakMins, error: "" });
        paint();
        box.querySelector('[data-xh-focus="end"]')?.focus();
      } },
        el("b", { text: `${dayText(s.day)} · ${s.siteName}` }),
        el("span", { text: `${s.counted.start}–${s.counted.end} · ${hm(s.hours)}${s.amended ? " (amended)" : ""}${s.claimPending ? " · claim waiting" : ""}` }));
    }));
  }

  const field = (label, input) => el("label", { class: "xh-field" }, el("span", { text: label }), input);
  const timeInput = (name) => el("input", { type: "time", step: 300, value: f[name], "data-xh-focus": name, required: true, oninput: (e) => { f[name] = e.target.value; summary(); } });

  function summary() {
    const out = box?.querySelector(".xh-sum");
    if (!out) return;
    const shift = data.shifts.find((s) => s.id === f.shiftId);
    const now = paid(f);
    if (now == null) { out.textContent = "Enter when you started and finished."; out.className = "xh-sum"; return; }
    if (f.kind === "longer" && shift) {
      const diff = now - shift.hours;
      out.textContent = diff > 0 ? `${hm(shift.hours)} on the rota → ${hm(now)} worked: +${hm(diff)} extra` : `That's no more than the ${hm(shift.hours)} already on the rota.`;
      out.className = "xh-sum" + (diff > 0 ? " up" : " bad");
    } else {
      out.textContent = `${hm(now)} worked (after the break)`;
      out.className = "xh-sum up";
    }
  }

  function missing() {
    if (!f.kind) return ["kind:longer", "Choose what happened."];
    if (f.kind === "longer" && !f.shiftId) return [data.shifts[0] ? "shift:" + data.shifts[0].id : "kind:extra", "Choose the shift."];
    if (f.kind === "extra" && !f.site) return ["site", "Choose where you worked."];
    if (minsOf(f.start) == null) return ["start", "Enter the time you started."];
    if (minsOf(f.end) == null) return ["end", "Enter the time you finished."];
    if (paid(f) == null) return ["end", "The finish time must be after the start time."];
    if (!f.reason.trim()) return ["reason", "Say why you worked the extra hours."];
    return null;
  }

  async function send(e) {
    e.preventDefault();
    if (!f || f.sending) return;
    const gap = missing();
    if (gap) {
      f.error = gap[1];
      const err = box.querySelector(".xh-err");
      err.textContent = gap[1];
      box.querySelector(`[data-xh-focus="${CSS.escape(gap[0])}"]`)?.focus();
      return;
    }
    const form = f;
    f.sending = true; f.error = "";
    paint();
    f.requestKey ||= crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2);
    const body = { requestKey: f.requestKey, start: f.start, end: f.end, breakMins: Number(f.breakMins) || 0, reason: f.reason.trim(),
      ...(f.kind === "longer" ? { shiftId: f.shiftId } : { site: f.site, day: f.day }) };
    try {
      const r = await api("POST", "/api/rota/extra-hours", body);
      if (f !== form) return;
      f.sent = r.claim;
      await load().catch(() => {});
    } catch (err) { if (f !== form) return; f.error = err.message; }
    finally { form.sending = false; }
    if (!box?.isConnected || f !== form) return;
    paint();
    if (f.sent) { toast("Sent for approval"); box.querySelector("h2")?.focus({ preventScroll: true }); }
  }

  function paint() {
    if (!box || !data) return;
    const focus = box.contains(document.activeElement) && document.activeElement.dataset.xhFocus;
    const mine = el("section", { class: "xh-step glass" }, el("h2", { text: "Your claims" }),
      data.claims.length ? el("div", { class: "xh-claims" }, ...data.claims.map(claimRow))
        : el("p", { class: "xh-muted", text: "No claims yet. Claims you send show here with whether they've been approved." }));
    if (f?.sent) {
      box.replaceChildren(el("div", { class: "xh-done glass" }, el("div", { class: "xh-tick", "aria-hidden": "true" }, svgi(ICONS.done)),
        el("h2", { tabindex: -1, text: "Sent for approval" }),
        el("p", { text: `${hm(f.sent.extraHours)} extra on ${dayText(f.sent.day)}. An admin checks it and can change the times. You'll get an email when it's decided, and it shows below.` }),
        el("div", { class: "xh-actions" }, btn("Claim more hours", () => { f = fresh(); paint(); }, "btn ghost"), btn("Back to my shifts", () => { clear(); go("mine"); }))), mine);
      return;
    }
    const sites = el("select", { "data-xh-focus": "site", onchange: (e) => { f.site = e.target.value; } },
      ...data.sites.map((s) => el("option", { value: s.id, selected: f.site === s.id, text: s.name })));
    const form = el("form", { class: "xh-form", novalidate: true, autocomplete: "off", onsubmit: send },
      el("p", { class: "xh-lead", text: `Worked more than the rota says? Claim it here, up to ${data.backDays} days back. An admin approves it (and can change the times), then it's on the rota and in your hours for payroll.` }),
      el("section", { class: "xh-step glass" }, el("h2", { text: "What happened?" }),
        el("div", { class: "xh-choices" },
          choice("longer", "I worked longer on a shift", "Started earlier, finished later or took a shorter break"),
          choice("extra", "I worked a shift that wasn't on the rota", "A whole extra shift"))),
      f.kind === "longer" ? el("section", { class: "xh-step glass" }, el("h2", { text: "Which shift?" }), shiftPicker()) : null,
      f.kind === "extra" ? el("section", { class: "xh-step glass" }, el("h2", { text: "Where and when?" }),
        el("div", { class: "xh-row" }, field("Where", sites),
          field("Day", el("input", { type: "date", "data-xh-focus": "day", value: f.day, min: data.earliest, max: data.today, onchange: (e) => { f.day = e.target.value; } })))) : null,
      (f.kind === "longer" && f.shiftId) || f.kind === "extra" ? el("section", { class: "xh-step glass" }, el("h2", { text: "Your hours that day" }),
        el("div", { class: "xh-row xh-three" }, field("Started", timeInput("start")), field("Finished", timeInput("end")),
          field("Unpaid break (min)", el("input", { type: "number", min: 0, max: 180, step: 5, inputmode: "numeric", value: String(f.breakMins), "data-xh-focus": "break", oninput: (e) => { f.breakMins = e.target.value === "" ? 0 : Number(e.target.value); summary(); } }))),
        el("p", { class: "xh-sum", role: "status" }),
        field("Why?", el("textarea", { rows: 3, maxlength: 300, "data-xh-focus": "reason", placeholder: "For example: stayed to cover a late delivery", oninput: (e) => { f.reason = e.target.value; } }, f.reason))) : null,
      el("p", { class: "smsg xh-err", role: "alert", text: f.error }),
      f.kind ? el("div", { class: "xh-send" }, el("button", { type: "submit", class: "btn", "data-xh-focus": "submit", "aria-disabled": f.sending ? "true" : null }, f.sending ? "Sending…" : "Send for approval")) : null);
    if (f.sending) form.querySelectorAll("input,select,textarea,button:not([type=submit])").forEach((x) => { x.disabled = true; });
    box.replaceChildren(form, mine);
    summary();
    if (focus) box.querySelector(`[data-xh-focus="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
  }

  async function page(_args, isCurrent) {
    setHead("extra", "Claim extra hours", "For an admin to approve", { back: ["My shifts", "mine"] });
    if (owner !== me().id || f?.sent) clear();
    await load();
    if (!isCurrent()) return [];
    owner = me().id;
    if (!f) f = fresh();
    box = el("div", { class: "xh-page" });
    paint();
    return box;
  }
  return { page, clear };
}
