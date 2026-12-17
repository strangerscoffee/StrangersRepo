// Holiday dashboard. Private state lives only in memory and is cleared with the shared session guard.
export default function createLeaveUI(c) {
    const { el, btn, ghost, label, empty, api, get, openSheet, closeSheets, cancelLink, setHead, go, R, mgr, toast, render, fmt, shortM, addDays, monday, londonToday, periodNav, sicknessLink, rememberFocus, refreshAfterSheet, sheetContext } = c;
    const storedReviewView = () => { try { return localStorage.getItem('sc.rota.reviewView'); } catch (e) { return null; } };
    let reviewView = (() => { try { return localStorage.getItem('sc.rota.reviewView') === 'calendar' ? 'calendar' : 'list'; } catch (e) { return 'list'; } })();
    let year = '', yearPicked = false, employee = '', generation = 0, view = '', who = 'all', earlier = false;
    let leaveSheetRead;
    const TYPE = { annual: 'Annual leave', sick: 'Sick leave', unpaid: 'Unpaid leave', unauthorised: 'Unauthorised absence', legacy: 'Unclassified time off' };
    const STAT = { requested: 'Pending', approved: 'Approved', declined: 'Declined', cancelled: 'Cancelled' };
    const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    const SITES = { all: 'All sites', roastery: 'Roastery', cafe: 'Cafe', asg: 'ASG', factory: 'Factory' };
    const field = (name, title, input, wide = false) => el('div', { class: 'field' + (wide ? ' wide' : '') }, el('label', { class: 'label', for: name, text: title }), Object.assign(input, { id: name }));
    const input = (name, value = '', extra = {}) => el('input', { type: 'text', name, value, ...extra });
    const number = (name, value = '', extra = {}) => input(name, value, { type: 'number', min: 0, step: '0.01', ...extra });
    const select = (name, options, value) => el('select', { name, id: name }, ...options.map(([v, t]) => el('option', { value: v, selected: v === value, text: t })));
    const message = () => el('p', { class: 'smsg', role: 'alert' });
    const span = (a, b) => a === b ? shortM(a) : `${shortM(a)} – ${shortM(b)}`;
    const amount = n => new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 }).format(n);
    const chargeText = days => Object.entries(days.reduce((out, d) => { out[d.unit] = (out[d.unit] || 0) + d.amount; return out; }, {})).map(([u, n]) => `${amount(n)} ${n === 1 ? u.replace(/s$/, '') : u}`).join(' · ');
    const note = t => el('p', { class: 'note', text: t });
    const check = (name, text, checked = false) => { const i = input(name, '', { type: 'checkbox', checked }); return { input: i, node: el('label', { class: 'leave-check' }, i, el('span', { text })) }; };
    const errorText = e => e.message || "Couldn't save. Check your connection and try again.";
    // An admin's exception to a blackout or full day: says which days are blocked and why, asks for a reason, then goes ahead.
    function exceptionPanel(e, label, onGo) {
        const why = input('override_reason', '', { maxlength: 300, placeholder: 'e.g. Agreed before the blackout was set' }), msg = message();
        return el('div', { class: 'leave-notice override' }, el('b', { text: 'This holiday falls on a blocked day' }), ...(e.blocked || []).map(d => note(`${shortM(d.day)}: ${d.reasons.join(', ')}`)), note('Staff can’t book these days. As an admin you can make an exception; it’s recorded with your name and reason.'), field('override_reason', 'Reason for the exception', why, true), msg, btn(label, async () => {
            if (!why.value.trim()) { msg.textContent = 'Say why you’re making an exception.'; why.focus(); return; }
            await onGo(why.value.trim(), msg);
        }));
    }
    function clear() { generation++; leaveSheetRead = undefined; year = ''; yearPicked = false; employee = ''; who = 'all'; earlier = false; }
    function dashboard(_args, isCurrent, [data, calendar]) {
        const current = data.balances.find(b => b.from <= londonToday() && b.to >= londonToday());
        const b = yearPicked ? data.balances.find(b => b.from === year) || current : current;
        year = b?.from || '';
        setHead('leave', 'Holidays', b ? `${fmt(b.from, { day: "numeric", month: "short", year: "numeric" })} – ${fmt(b.to, { day: "numeric", month: "short", year: "numeric" })}` : 'Your holiday allowance and team calendar', {
            // These actions navigate or read a new dashboard on click. Neither uses the displayed month or balance.
            actionsKey: `leave:${mgr()}:${data.enabled}`,
            actions: [mgr() ? ghost('Manage leave', () => go('leave-admin')) : null, btn('Request leave', (event) => request(undefined, undefined, event.currentTarget), 'btn', { disabled: !data.enabled, 'data-rota-focus': 'request-leave' })].filter(Boolean)
        });
        const out = [];
        if (!data.enabled)
            out.push(el('section', { class: 'panel' }, el('h2', { text: 'Holiday management is awaiting setup' }), note(mgr() ? 'Set the leave policy and each employee’s allowance before enabling requests.' : 'An admin will set up your leave year, allowance and working pattern.'), mgr() ? btn('Set up holiday management', () => go('leave-admin')) : null));
        if (b) {
            const stats = [[b.to < londonToday() ? 'Unused in this year' : 'Available to book', b.available], ['Used', b.used], ['Booked ahead', b.booked], ['Pending', b.pending]];
            out.push(el('div', { class: 'leave-stats' }, ...stats.map(([t, n]) => el('div', { class: 'stat glass' }, el('span', { text: t }), el('b', { text: amount(n) }), el('small', { text: b.unit })))));
            const years = select('leave_year', data.balances.map(y => [y.from, `${y.from} – ${y.to}`]), b.from);
            years.setAttribute('aria-label', 'Leave year');
            years.dataset.rotaFocus = 'leave-year';
            years.onchange = () => { year = years.value; yearPicked = true; render(); };
            out.push(el('section', { class: 'panel leave-allowance' }, el('div', { class: 'row between' }, el('h2', { text: 'Your allowance' }), years), note(`${amount(b.entitlement)} days entitlement${b.carry ? ` + ${amount(b.carry)} days approved carry-over` : ''}. ${amount(b.remaining)} days remain before pending requests and reserved bank holidays.`), b.bankHolidayReserved ? note(`${amount(b.bankHolidayReserved)} days are reserved for your bank holidays. A confirmed worked bank holiday releases its day to book later.`) : null, b.credits ? note(`${amount(b.credits)} bank-holiday ${b.credits === 1 ? 'day' : 'days'} released to use in lieu. Included in “Available to book”.`) : null, accrualNotes(b), b.note ? note(b.note) : null, b.openingUsed ? note(`Includes ${amount(b.openingUsed)} days previously used, reconciled through ${shortM(b.openingAsOf)}.`) : null));
        }
        else if (data.enabled)
            out.push(el('section', { class: 'panel' }, el('h2', { text: 'Your allowance needs setting up' }), note('Ask an admin to enter your own entitlement and normal working days. No allowance has been assumed.')));
        if (!b && data.balances.length) {
            const past = select('leave_past_year', [['', 'Choose a leave year'], ...data.balances.map(y => [y.from, `${y.from} – ${y.to}`])], '');
            past.setAttribute('aria-label', 'Other leave years');
            past.onchange = () => { year = past.value; yearPicked = !!year; render(); };
            out.push(el('section', { class: 'panel' }, el('h2', { text: 'Other leave years' }), past));
        }
        if (data.takeBy && b && b.from === data.takeBy.year.from)
            out.push(takeByPanel(data.takeBy, data.enabled));
        if (data.legacyCount)
            out.push(note(`${data.legacyCount} existing time-off record${data.legacyCount === 1 ? ' needs' : 's need'} admin reconciliation. Unclassified records are retained on the rota and are not silently deducted from your allowance.`));
        out.push(sicknessLink(), loadedCalendar(calendar, isCurrent));
        out.push(el('section', { class: 'rota-leave-review', 'aria-labelledby': 'your-absence-heading' },
            el('h2', { class: 'rota-section-heading', id: 'your-absence-heading', text: 'Your requests and absences' }), absenceList(data.absences, false)));
        return out;
    }
    // Holiday added for hours above the minimum contract, quarter by quarter, with the workings.
    function accrualNotes(b) {
        const list = (b.accruals || []).filter(a => !a.reversedAt);
        if (!list.length)
            return null;
        return el('details', { class: 'leave-accruals' }, el('summary', { text: `Includes ${amount(b.accrued)} ${b.accrued === 1 ? 'day' : 'days'} added for extra hours worked` }), ...list.map(a => el('div', { class: 'leave-accrual' }, el('b', { text: `${a.label}: +${amount(a.amount)} ${a.amount === 1 ? 'day' : 'days'}` }), el('span', { class: 's', text: `${hours(a.countedHours)} counted − ${hours(a.minimumHours)} minimum = ${hours(a.extraHours)} extra × 12.07% = ${hours(a.accruedHours)} ÷ ${hours(a.dayHours)} average day` }))));
    }
    const hours = n => `${amount(n)} h`;
    const RISK = { done: ['All planned', 'ok'], 'on-track': ['On track', 'ok'], behind: ['Behind', 'warn'], 'at-risk': ['Book soon', 'warn'], 'act-now': ['Book now', 'bad'], ended: ['Year ended', 'muted'] };
    const riskChip = r => el('span', { class: 'leave-risk ' + (RISK[r]?.[1] || 'muted'), text: RISK[r]?.[0] || r });
    const longDate = d => fmt(d, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
    const reminderEmailStatus = {
        queued: 'Email queued', retrying: 'Email retry scheduled', accepted: 'Accepted by Resend',
        failed: 'Email failed', unknown: 'Email acceptance unconfirmed', skipped: 'Email skipped',
        'no address': 'No email address', 'opted out': 'Email preference off', 'email off': 'Email unavailable', yes: 'Email acceptance unconfirmed',
    };
    // Holiday not yet booked against the leave year's deadline, and the reminders this person has had (their own only).
    function takeByPanel(t, enabled) {
        if (t.left <= 0)
            return el('section', { class: 'panel leave-takeby ok' }, el('div', { class: 'row between' }, el('h2', { text: 'All your holiday is planned' }), riskChip('done')), note(`Everything in your allowance is used, booked or requested before ${longDate(t.deadline)}.`));
        return el('section', { class: 'panel leave-takeby ' + (RISK[t.risk]?.[1] || '') }, el('div', { class: 'row between' }, el('h2', { text: `${amount(t.left)} ${t.left === 1 ? 'day' : 'days'} still to book` }), riskChip(t.risk)),
            note(`Your leave year ends on ${longDate(t.deadline)}. Holiday not taken by then is lost, unless the law says it carries over or an admin agrees. ${enabled ? 'Request it here' : 'Ask an admin to book it'}, giving notice of twice as long as the holiday plus a day.`),
            t.nextReminder ? note(`Next reminder: ${t.nextReminder.label.toLowerCase()}, ${fmt(t.nextReminder.on, { day: 'numeric', month: 'long' })}.`) : null,
            t.reminders.length ? el('div', { class: 'leave-reminders' }, ...t.reminders.map(r => el('span', { class: 'leave-tag',
                text: [r.label, new Date(r.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Europe/London' }), reminderEmailStatus[r.emailed]].filter(Boolean).join(' · ') }))) : null);
    }
    function changeMonth(delta) { const d = new Date(R.leaveMonth + 'T12:00:00Z'); d.setUTCMonth(d.getUTCMonth() + delta); R.leaveMonth = d.toISOString().slice(0, 7) + '-01'; render({ animate: true }); }
    const KIND_WORD = { annual: 'holiday', unpaid: 'unpaid leave' };
    const BLACKOUT_REASONS = ['Christmas', 'New Year', 'Bank holiday', 'Peak trading', 'Stocktake', 'Staff training', 'Short-staffed'];
    // Days (who's off, day by day) and People (each stretch of leave once) suit a phone; Month is the grid. The choice is
    // remembered on this device only (a view setting: no leave data is stored).
    const VIEWS = [['days', 'Days'], ['people', 'People'], ['month', 'Month']];
    function viewMode() {
        if (view)
            return view;
        try { const saved = localStorage.getItem('sc.rota.leaveView'); if (VIEWS.some(([v]) => v === saved)) return (view = saved); } catch { }
        return (view = matchMedia('(max-width: 700px)').matches ? 'days' : 'month');
    }
    function setView(v, update) {
        if (v === view) return;
        update(() => {
            view = v;
            try { localStorage.setItem('sc.rota.leaveView', v); } catch { }
        });
    }
    // Whole stretches of leave: each booking once, joined with the same person's next one when they touch.
    function stretches(data, everyone = false) {
        const out = [];
        for (const r of [...(data.runs || [])].sort((a, b) => a.from.localeCompare(b.from))) {
            const prev = out.find(o => o.name === r.name && o.kind === r.kind && o.mine === r.mine && addDays(o.to, 1) >= r.from && o.from <= r.to);
            if (prev) { if (r.to > prev.to) prev.to = r.to; }
            else out.push({ ...r });
        }
        return everyone ? out : out.filter(r => who === 'all' || (who === 'mine' ? r.mine : r.kind === who));
    }
    const countDays = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 864e5) + 1;
    const dayName = (d, long = false) => fmt(d, long ? { weekday: 'short', day: 'numeric', month: 'short' } : { weekday: 'short', day: 'numeric' });
    // "Fri 20 – Sun 22 Nov" (the month once when both days share it), "Sat 28 Nov – Wed 2 Dec" across months.
    const runText = (r, long = false) => r.from === r.to ? `${dayName(r.from, long)} only` : long && r.from.slice(0, 7) === r.to.slice(0, 7) ? `${dayName(r.from)} – ${dayName(r.to, true)}` : `${dayName(r.from, long)} – ${dayName(r.to, long)}`;
    const personAv = (r, big) => el('span', { class: 'leave-av ' + (r.kind === 'unpaid' ? 'unpaid' : 'holiday') + (big ? ' big' : ''), text: initialsOf(r.name), 'aria-hidden': 'true' });
    const initialsOf = n => String(n || '?').split(/\s+/).filter(Boolean).map(w => w[0]).slice(0, 2).join('').toUpperCase();
    const kindPill = r => el('span', { class: 'leave-pill ' + (r.kind === 'unpaid' ? 'unpaid' : 'holiday'), text: r.kind === 'unpaid' ? 'Unpaid' : 'Holiday' });
    const ruleTags = rules => [...(rules?.blackouts || []).map(t => el('span', { class: 'leave-tag blackout', text: t })), rules?.full ? el('span', { class: 'leave-tag full', text: rules.full.limit === 0 ? 'No holiday' : `Full · ${rules.full.off} off, limit ${rules.full.limit}` }) : null];
    // These controls rearrange the current response; only a real data change needs a page render.
    function loadedCalendar(data, isCurrent) {
        const month = R.leaveMonth, auth = R.auth;
        let panel;
        const update = change => {
            if (!panel.isConnected || !isCurrent() || R.leaveMonth !== month || R.auth !== auth) return;
            const restore = rememberFocus(panel.parentElement);
            change();
            const next = calendarView(data, update);
            panel.replaceWith(next);
            panel = next;
            restore();
        };
        return (panel = calendarView(data, update));
    }
    function calendarView(data, update) {
        const mode = viewMode(), today = londonToday(), month = R.leaveMonth, thisMonth = month.slice(0, 7) === today.slice(0, 7);
        const selectMonth = day => { earlier = false; R.leaveMonth = day.slice(0, 7) + '-01'; render(); };
        const nav = periodNav('month', {
            label: fmt(month, { month: 'long', year: 'numeric' }), value: month, select: selectMonth,
            previous: () => { earlier = false; changeMonth(-1); }, next: () => { earlier = false; changeMonth(1); },
            reset: !thisMonth || earlier ? () => selectMonth(today) : null, resetLabel: 'Today',
        });
        const switcher = el('div', { class: 'seg leave-views', role: 'group', 'aria-label': 'How to show leave', 'data-sc-slider': 'rota-leave-view' }, ...VIEWS.map(([v, t]) => el('button', { type: 'button', 'aria-pressed': String(v === mode), text: t, 'data-rota-focus': 'leave-view:' + v, onclick: () => setView(v, update) })));
        const heading = el('div', { class: 'leave-calendar-head' }, el('h2', { text: "Who's off" }), nav);
        if (mode === 'month')
            return monthGrid(data, heading, switcher);
        // From today in this month (earlier days on request), from the 1st in any other; four weeks either way.
        const from = thisMonth && !earlier ? today : month, to = addDays(from, 27) < data.to ? addDays(from, 27) : data.to;
        const runs = stretches(data), chips = el('div', { class: 'leave-chips', role: 'group', 'aria-label': 'Show' }, ...[['all', 'Everyone'], ['annual', 'Holiday'], ['unpaid', 'Unpaid'], ['mine', 'Just me']].map(([v, t]) => el('button', { type: 'button', class: 'leave-chip', 'aria-pressed': String(v === who), text: t, 'data-rota-focus': 'leave-filter:' + v, onclick: () => update(() => { who = v; }) })));
        const body = mode === 'people' ? peopleList(data, runs, from, to) : dayList(data, runs, from, to);
        return el('section', { class: 'panel leave-calendar-panel leave-list-panel' }, heading, switcher, chips, thisMonth && !earlier && today > month ? el('button', { type: 'button', class: 'linkbtn leave-earlier', text: 'Show earlier this month', onclick: () => update(() => { earlier = true; }) }) : null, ...body, note('Approved holiday and unpaid leave. Other absence types, notes and balances are private.'));
    }
    function dayList(data, runs, from, to) {
        const today = londonToday(), out = [], on = d => runs.filter(r => r.from <= d && r.to >= d).sort((a, b) => (b.mine - a.mine) || a.name.localeCompare(b.name));
        // A strip of the first week, with a dot for each person off; tapping a day goes to it.
        const strip = el('div', { class: 'leave-strip' }, ...Array.from({ length: 7 }, (_, i) => addDays(from, i)).map(d => {
            const people = on(d), rules = data.days.find(x => x.day === d);
            return el('button', { type: 'button', class: 'leave-strip-day' + (d === today ? ' today' : '') + (rules?.blocked ? ' blocked' : ''), 'aria-label': `${fmt(d, { weekday: 'short', day: 'numeric', month: 'long' })}: ${people.length ? people.length + ' off' : 'nobody off'}`, onclick: () => { const card = document.getElementById('leave-d-' + d); if (card) card.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' }); else dayDetails(d, dayHolidays(data, d), rules, data.enabled, stretches(data, true)); } }, el('span', { text: fmt(d, { weekday: 'short' }) }), ' ', el('b', { text: String(Number(d.slice(8))) }), el('span', { class: 'dots', 'aria-hidden': 'true' }, ...people.slice(0, 4).map(r => el('i', { class: r.kind === 'unpaid' ? 'unpaid' : 'holiday' }))));
        }));
        out.push(strip);
        if (from === today) {
            const now = on(today), soon = [...new Set(runs.filter(r => r.from <= addDays(today, 6) && r.to >= today).map(r => r.mine ? 'You' : r.name.split(' ')[0]))];
            out.push(el('div', { class: 'leave-summary' }, el('div', {}, el('span', { text: 'Today' }), el('b', { text: now.length ? `${now.length} off` : 'Nobody off' }), el('small', { text: now.length ? now.map(r => r.mine ? 'You' : r.name.split(' ')[0]).join(', ') : 'Everyone is in' })), el('div', {}, el('span', { text: 'Next 7 days' }), el('b', { text: soon.length ? `${soon.length} ${soon.length === 1 ? 'person' : 'people'}` : 'Nobody off' }), el('small', { text: soon.join(', ') || '–' }))));
        }
        let quiet = [], week = '';
        const flush = () => { if (quiet.length) out.push(el('p', { class: 'leave-quiet', text: `${quiet[0] === today ? 'Today' : dayName(quiet[0])}${quiet.length > 1 ? ` – ${dayName(quiet.at(-1))}` : ''} · nobody off` })); quiet = []; };
        for (let d = from; d <= to; d = addDays(d, 1)) {
            const w = monday(d);
            if (w !== week) {
                flush();
                week = w;
                const thisWeek = monday(today), title = w === thisWeek ? 'This week' : w === addDays(thisWeek, 7) ? 'Next week' : `Week of ${fmt(w, { day: 'numeric', month: 'short' })}`;
                out.push(el('div', { class: 'leave-week' }, el('span', { text: title }), el('span', { text: `${fmt(w, { day: 'numeric', month: 'short' })} – ${fmt(addDays(w, 6), { day: 'numeric', month: 'short' })}` })));
            }
            const people = on(d), rules = data.days.find(x => x.day === d);
            if (!people.length && !rules?.blocked && d !== today) { quiet.push(d); continue; }
            flush();
            out.push(el('button', { type: 'button', class: 'leave-daycard' + (d === today ? ' today' : ''), id: 'leave-d-' + d, onclick: () => dayDetails(d, dayHolidays(data, d), rules, data.enabled, stretches(data, true)) },
                el('span', { class: 'leave-date' }, el('small', { text: fmt(d, { weekday: 'short' }) }), el('b', { text: String(Number(d.slice(8))) }), d === today ? el('span', { class: 'leave-today', text: 'Today' }) : null),
                el('span', { class: 'leave-daybody' }, ...ruleTags(rules), people.length ? null : el('span', { class: 'leave-none', text: 'Nobody off' }), ...people.map(r => {
                    const first = r.from === d || d === from, n = countDays(r.from, d), total = countDays(r.from, r.to);
                    return el('span', { class: 'leave-row' + (first ? '' : ' cont') + (r.mine ? ' own' : '') }, personAv(r), el('span', { class: 't' }, el('b', { text: r.mine ? 'You' : r.name }), el('small', { text: first ? (r.from < d ? `since ${dayName(r.from)} · until ${dayName(r.to)}` : runText(r)) : d === r.to ? 'last day' : `day ${n} of ${total}` })), kindPill(r));
                }))));
        }
        flush();
        if (!runs.some(r => r.from <= to && r.to >= from))
            out.push(empty(who === 'mine' ? "You've no holiday or unpaid leave in these four weeks." : 'Nobody is off in these four weeks.'));
        return out;
    }
    function peopleList(data, runs, from, to) {
        const today = londonToday(), list = runs.filter(r => r.from <= to && r.to >= from).sort((a, b) => a.from.localeCompare(b.from) || a.name.localeCompare(b.name)), out = [];
        if (!list.length)
            return [empty(who === 'mine' ? "You've no holiday or unpaid leave in these four weeks." : 'Nobody is off in these four weeks.')];
        let group = '';
        for (const r of list) {
            const start = r.from < from ? from : r.from, g = r.from <= today && r.to >= today ? 'now' : monday(start);
            if (g !== group) {
                group = g;
                const thisWeek = monday(today);
                out.push(el('div', { class: 'leave-week' }, el('span', { text: g === 'now' ? 'Off now' : g === thisWeek ? 'Starting this week' : g === addDays(thisWeek, 7) ? 'Next week' : `Week of ${fmt(g, { day: 'numeric', month: 'short' })}` })));
            }
            const total = countDays(r.from, r.to);
            out.push(el('div', { class: 'leave-person-card' + (r.mine ? ' own' : '') }, personAv(r, true), el('span', { class: 't' }, el('b', { text: r.mine ? 'You' : r.name }), el('small', { text: `${runText(r, true)} · ${total} ${total === 1 ? 'day' : 'days'}${r.from <= today && r.to >= today ? ` · until ${dayName(r.to)}` : ''}` })), kindPill(r)));
        }
        return out;
    }
    const dayHolidays = (data, d) => data.holidays.filter(h => h.day === d);
    function monthGrid(data, heading, switcher) {
        const month = R.leaveMonth;
        const grid = el('div', { class: 'leave-calendar', role: 'group', 'aria-label': 'Holiday calendar' });
        DAYS.forEach(d => grid.append(el('div', { class: 'leave-weekday', text: d.slice(0, 3), 'aria-hidden': 'true' })));
        for (let i = 0; i < 42; i++) {
            const day = addDays(data.from, i), holidays = data.holidays.filter(h => h.day === day), rules = data.days.find(d => d.day === day);
            const closed = rules?.blocked, mine = holidays.some(h => h.mine), outside = day.slice(0, 7) !== month.slice(0, 7);
            const tile = el('button', { type: 'button', class: 'leave-day' + (outside ? ' outside' : '') + (closed ? ' blocked' : '') + (rules?.blackouts?.length ? ' blackout' : '') + (rules?.full ? ' full' : '') + (day === londonToday() ? ' today' : ''), 'data-leave-day': day, 'data-rota-focus': 'leave-day:' + day, 'aria-label': `${fmt(day, { weekday: 'long', day: 'numeric', month: 'long' })}${closed ? `, holiday requests blocked: ${rules.reasons.join(', ')}` : ''}${holidays.length ? ', ' + holidays.map(h => `${h.mine ? 'You' : h.name} on ${KIND_WORD[h.kind] || KIND_WORD.annual}`).join(', ') : ''}`, onclick: () => dayDetails(day, holidays, rules, data.enabled, stretches(data, true)) }, el('b', { text: String(Number(day.slice(8))) }), ...(rules?.blackouts || []).slice(0, 1).map(t => el('span', { class: 'leave-block-label blackout', text: t, title: t })), rules?.full ? el('span', { class: 'leave-block-label full' }, rules.full.limit === 0 ? 'No holiday' : 'Full', rules.full.limit === 0 ? null : el('span', { class: 'n', text: ` (${rules.full.off} off)` })) : null, ...holidays.slice(0, 2).map(h => el('span', { class: 'leave-person ' + (h.kind === 'unpaid' ? 'unpaid' : 'holiday') + (h.mine ? ' own' : ''), text: h.mine ? 'You' : h.name })), holidays.length > 2 ? el('span', { class: 'leave-more', text: `+${holidays.length - 2}` }) : null);
            if (mine)
                tile.dataset.own = '';
            grid.append(tile);
        }
        return el('section', { class: 'panel leave-calendar-panel' }, heading, switcher, note('Approved holiday and unpaid leave. Other absence types, notes and balances are private.'), el('div', { class: 'leave-calendar-scroll', tabindex: 0, role: 'region', 'aria-label': 'Month calendar; scroll horizontally on small screens' }, grid), el('div', { class: 'leave-legend' }, el('span', { class: 'key holiday' }, el('i', { 'aria-hidden': 'true' }), 'Holiday'), el('span', { class: 'key unpaid' }, el('i', { 'aria-hidden': 'true' }), 'Unpaid leave'), el('span', { class: 'key own' }, el('b', { text: 'You' }), ' in bold'), el('span', { class: 'key blackout' }, el('i', { 'aria-hidden': 'true' }), 'Blackout: no holiday'), el('span', { class: 'key full' }, el('i', { 'aria-hidden': 'true' }), 'Full: limit reached')));
    }
    function dayDetails(day, holidays, rules, enabled, runs) {
        // Each person's whole stretch when it's known (the Days and People views pass it).
        const stretch = h => (runs || []).find(r => r.name === h.name && r.kind === h.kind && r.mine === h.mine && r.from <= day && r.to >= day);
        openSheet(fmt(day, { weekday: 'long', day: 'numeric', month: 'long' }), el('div', { class: 'sbody' }, holidays.length ? el('div', { class: 'list glass' }, ...holidays.map(h => el('div', { class: 'lrow' }, el('span', { class: 'leave-dot ' + (h.kind === 'unpaid' ? 'unpaid' : 'holiday'), 'aria-hidden': 'true' }), el('span', { class: 't' }, el('b', { text: h.mine ? 'You' : h.name }), el('span', { class: 's', text: `${h.kind === 'unpaid' ? 'Unpaid leave' : 'Holiday'}${stretch(h) ? ' · ' + runText(stretch(h)) : ''}` }))))) : note('No approved holiday or unpaid leave on this date.'), rules?.blackouts?.length ? el('div', { class: 'leave-notice blackout' }, el('b', { text: 'Blackout: no holiday on this day' }), ...rules.blackouts.map(note)) : null, rules?.full ? el('div', { class: 'leave-notice full' }, el('b', { text: rules.full.limit === 0 ? 'No holiday on this day' : `Full: ${rules.full.off} off, the limit is ${rules.full.limit}${rules.full.site ? ` at the ${SITES[rules.full.site] || rules.full.site}` : ''}` }), note('Holiday requests are closed for this day.')) : null, el('div', { class: 'sfoot' }, btn(rules?.full ? 'Day is full' : rules?.blackouts?.length ? 'No holiday this day' : 'Request leave', (event) => request(day, undefined, event.currentTarget), 'btn', { disabled: !enabled || rules?.blocked || day < londonToday() }))), { left: cancelLink() });
    }
    function absenceList(absences, admin) {
        if (!absences.length)
            return empty('No leave requests or absence records yet.');
        return el('div', { class: 'list glass' }, ...absences.map(t => el('div', { class: 'lrow wraprow leave-record', 'data-absence': t.id }, el('span', { class: 'tile ' + ({ annual: 'blue', sick: 'orange', unpaid: 'grey', unauthorised: 'red', legacy: 'grey' }[t.kind] || 'grey'), text: t.kind === 'annual' ? '↗' : '–', 'aria-hidden': 'true' }), el('span', { class: 't' }, el('b', { text: (admin && t.name ? `${t.name} · ` : '') + (TYPE[t.kind] || 'Time off') }), el('span', { class: 's', text: span(t.from, t.to) + (t.fromTime ? ` · ${t.fromTime}–${t.toTime}` : '') }), t.days.length ? el('span', { class: 's', text: chargeText(t.days) }) : null, t.reason ? el('span', { class: 's', text: t.reason }) : null, t.coveredByOpening ? el('span', { class: 's', text: 'Past days reconciled in opening used balance' }) : null), el('span', { class: 'pill ' + ({ requested: 'warn', approved: 'ok', declined: 'bad' }[t.status] || ''), text: STAT[t.status] || t.status }), admin ? ghost('Review', (event) => review(t, event.currentTarget), { 'data-rota-focus': 'review-absence:' + t.id }) : (!t.coveredByOpening && ['requested', 'approved'].includes(t.status) && ['annual', 'unpaid', 'legacy'].includes(t.kind) && (t.status === 'requested' || t.from >= londonToday()) ? ghost('Cancel', (event) => cancel(t, event.currentTarget), { 'data-rota-focus': 'cancel-leave:' + t.id }) : null))));
    }
    const sheetIsOpen = (content) => content.isConnected && !content.closest('[hidden],[inert]');
    function readForLeaveSheet(path, trigger) {
        const token = generation, origin = location.hash, contextIsCurrent = sheetContext();
        const loading = get(path), read = { loading };
        leaveSheetRead = read;
        const isCurrent = () => leaveSheetRead === read && token === generation && location.hash === origin &&
            contextIsCurrent() && sheetIsOpen(trigger);
        const finish = () => { read.loading = undefined; };
        return { token, origin, loading, isCurrent, finish };
    }
    async function finishLeaveMutation(content, token, origin, confirmation) {
        if (token !== generation) return;
        if (sheetIsOpen(content)) closeSheets();
        if (confirmation) toast(confirmation);
        // Keep the next leave sheet's trigger connected until its data has loaded.
        while (leaveSheetRead?.loading && token === generation && location.hash === origin)
            await leaveSheetRead.loading.catch(() => {});
        if (token === generation && location.hash === origin) refreshAfterSheet();
    }
    function reportDismissedError(error, token) {
        if (token === generation && error.status) toast(errorText(error));
    }
    function cancel(t, trigger) {
        const msg = message(), token = generation, origin = location.hash;
        openSheet('Cancel this leave?', el('div', { class: 'sbody' }, note(`${TYPE[t.kind] || 'Time off'} · ${span(t.from, t.to)}`), note('The booking will be removed from the rota and any reserved holiday allowance will be returned.'), msg, el('div', { class: 'sfoot' }, btn('Cancel leave', async () => { try {
            await api('PATCH', `/api/rota/leave/requests/${t.id}`, { status: 'cancelled', ifVersion: t.version });
            await finishLeaveMutation(msg, token, origin, 'Leave cancelled.');
        }
        catch (e) {
            if (sheetIsOpen(msg)) msg.textContent = errorText(e);
            else reportDismissedError(e, token);
        } }, 'btn danger'))), { left: cancelLink(), trigger });
    }
    async function request(day, uid, trigger) {
        const { token, origin, loading, isCurrent, finish } = readForLeaveSheet(
            '/api/rota/leave/dashboard' + (uid ? '?userId=' + encodeURIComponent(uid) : ''), trigger);
        try {
            const data = await loading;
            if (!isCurrent())
                return;
            const from = input('leave_from', day || addDays(londonToday(), 14), { type: 'date', min: mgr() ? undefined : londonToday() }), to = input('leave_to', from.value, { type: 'date', min: from.value });
            from.onchange = () => { to.min = from.value; if (portion.value === '0.5' || to.value < from.value)
                to.value = from.value; };
            const portion = select('leave_portion', [['1', 'Full days'], ['0.5', 'Half day']], '1');
            const fromTime = input('leave_from_time', '', { type: 'time' }), toTime = input('leave_to_time', '', { type: 'time' });
            const timeFields = el('div', { class: 'sfields wide', hidden: true }, field('leave_from_time', 'Absence starts', fromTime), field('leave_to_time', 'Absence ends', toTime));
            portion.onchange = () => { const half = portion.value === '0.5'; timeFields.hidden = !half; lastDate.hidden = half; firstDate.classList.toggle('wide', half); firstDate.querySelector('label').textContent = half ? 'Day' : 'First day'; if (half) to.value = from.value; };
            const kind = select('leave_kind', data.types.map(t => [t.id, t.label]), 'annual');
            const reason = el('textarea', { name: 'reason', maxlength: 200, rows: 2, placeholder: 'Add a note for the admin…' }), msg = message(), key = crypto.randomUUID();
            const approved = check('leave_approved', 'Record as approved', !!uid);
            const firstDate = field('leave_from', 'First day', from), lastDate = field('leave_to', 'Last day', to);
            const form = el('div', { class: 'sfields leave-request' }, field('leave_kind', 'Absence type', kind, true), field('leave_portion', 'Length', portion, true), firstDate, lastDate, timeFields, field('leave_reason', 'Private note (optional)', reason, true));
            const body = () => ({ ...(uid ? { userId: uid } : {}), kind: kind.value, portion: Number(portion.value), fromTime: portion.value === '0.5' ? fromTime.value : null, toTime: portion.value === '0.5' ? toTime.value : null, from: from.value, to: to.value, reason: reason.value, approved: mgr() && approved.input.checked, requestKey: key, ...(exception ? { overrideBlocked: true, overrideReason: exception } : {}) });
            let pending = null, exception = null, reviewVersion = 0;
            const output = el('div', { 'aria-live': 'polite' }), confirm = btn('Submit request', async () => {
                try {
                    pending = pending || { ...body(), expectedCharges: confirm._charges };
                    form.querySelectorAll('input,select,textarea').forEach(n => n.disabled = true);
                    approved.input.disabled = true;
                    preview.disabled = true;
                    const saved = await api('POST', '/api/rota/leave/requests', pending);
                    if (!saved.absence?.id)
                        throw Object.assign(new Error('The response could not be confirmed.'), { code: 'unavailable' });
                    await finishLeaveMutation(form, token, origin, approved.input.checked && mgr() ? 'Absence recorded.' : 'Request sent for admin approval.');
                }
                catch (e) {
                    if (!sheetIsOpen(form)) {
                        reportDismissedError(e, token);
                        return;
                    }
                    if (e.code === 'unavailable' || !e.status) {
                        msg.textContent = 'The response was not confirmed. Check this same request before changing the dates.';
                        confirm.textContent = 'Check request';
                    }
                    else {
                        pending = null;
                        form.querySelectorAll('input,select,textarea').forEach(n => n.disabled = false);
                        approved.input.disabled = false;
                        preview.disabled = false;
                        msg.textContent = errorText(e);
                        confirm.hidden = true;
                        output.replaceChildren();
                    }
                }
            }, 'btn', { 'data-w': null });
            confirm.hidden = true;
            const preview = btn('Review request', async () => {
                const revision = ++reviewVersion;
                try {
                    msg.textContent = '';
                    const p = await api('POST', '/api/rota/leave/preview', body());
                    if (token !== generation || revision !== reviewVersion || !form.isConnected || document.getElementById('sheet').hidden)
                        return;
                    confirm._charges = p.days;
                    output.replaceChildren(el('div', { class: 'leave-notice' }, el('b', { text: TYPE[p.kind] }), note(span(p.from, p.to)), exception ? note(`Exception to a blocked day: ${exception}`) : null, note(p.days.length ? `${chargeText(p.days)} will be reserved from your allowance.` : 'This absence does not use annual holiday allowance.'), p.shiftConflicts.length ? note(`${p.shiftConflicts.length} assigned shift(s) fall within these dates. Approved absence appears on the rota; an admin must resolve those shifts.`) : null));
                    confirm.hidden = false;
                    confirm.scrollIntoView({ block: 'nearest' });
                }
                catch (e) {
                    if (token !== generation || revision !== reviewVersion || !form.isConnected || document.getElementById('sheet').hidden) return;
                    confirm.hidden = true;
                    output.replaceChildren();
                    if (e.code === 'leave_blocked' && mgr()) {
                        msg.textContent = '';
                        output.replaceChildren(exceptionPanel(e, 'Make an exception', async (text) => { exception = text; preview.click(); }));
                    }
                    else
                        msg.textContent = errorText(e);
                }
            }, 'btn', { 'data-w': null });
            // Who else is off on or around the chosen dates (admins recording for someone; the owner's request, 25 Nov 2026):
            // the same List/Calendar as Review absence, starting on the calendar.
            const teamBox = uid && mgr() ? el('div', { class: 'team-off-box wide' }) : null;
            if (teamBox) form.insertBefore(teamBox, form.lastElementChild);
            let teamVersion = 0, teamTimer = 0;
            const refreshTeam = () => {
                if (!teamBox) return;
                clearTimeout(teamTimer);
                teamTimer = setTimeout(async () => {
                    const v = ++teamVersion, a = from.value, b = portion.value === '0.5' ? from.value : to.value;
                    if (!a || !b || b < a) { teamBox.replaceChildren(); return; }
                    try {
                        const d = await get(`/api/rota/leave/team-off?userId=${encodeURIComponent(uid)}&from=${a}&to=${b}`);
                        if (v !== teamVersion || token !== generation || !teamBox.isConnected) return;
                        teamBox.replaceChildren(el('h3', { class: 'team-off-title', text: 'Who else is off' }),
                            teamOffPanel({ from: a, to: b, teamOff: d.teamOff }, { view: storedReviewView() || 'calendar', chosen: 'the chosen dates', around: 'the chosen dates', word: 'chosen', short: 'Chosen' }));
                    }
                    catch (e) {
                        if (v === teamVersion && teamBox.isConnected) teamBox.replaceChildren(note(errorText(e)));
                    }
                }, 250);
            };
            [from, to, portion].forEach(n => n.addEventListener('change', refreshTeam));
            const invalidateReview = () => { reviewVersion++; confirm.hidden = true; exception = null; output.replaceChildren(); msg.textContent = ''; };
            form.addEventListener('input', invalidateReview);
            form.addEventListener('change', invalidateReview);
            approved.input.onchange = invalidateReview;
            openSheet(uid ? 'Record employee absence' : 'Request leave', el('div', { class: 'sbody leave-request-body' }, form, mgr() ? approved.node : null, note('Your note is private to you and admins. Only configured working days use holiday allowance. For a half day, enter the hours you’ll be away.'), output, msg, el('div', { class: 'sfoot' }, preview, confirm)), { left: cancelLink(), trigger });
            refreshTeam();
        }
        catch (e) {
            if (isCurrent()) toast(errorText(e));
        }
        finally {
            finish();
        }
    }
    async function admin(_args, isCurrent) {
        const token = generation, data = await get('/api/rota/leave/admin');
        if (token !== generation || !isCurrent())
            return [];
        employee = data.people.some(p => p.id === employee) ? employee : data.people[0]?.id || '';
        const person = data.people.find(p => p.id === employee);
        const [own, takeBy, yearEnd] = await Promise.all([employee ? get('/api/rota/leave/dashboard?userId=' + encodeURIComponent(employee)) : null, get('/api/rota/leave/take-by'), get('/api/rota/leave/year-end')]);
        if (token !== generation || !isCurrent())
            return [];
        setHead('leave-admin', 'Holiday management', 'Allowances, requests and absence records', { back: ['Holidays', 'leave'], actions: [ghost('Policy & limits', () => settings(data)), btn('Record absence', (event) => request(undefined, employee, event.currentTarget), 'btn', { disabled: !employee || !data.settings.enabled, 'data-rota-focus': 'record-absence' })] });
        const pick = select('leave_employee', data.people.map(p => [p.id, p.name]), employee);
        pick.setAttribute('aria-label', 'Employee');
        pick.dataset.rotaFocus = 'leave-employee';
        pick.onchange = () => { employee = pick.value; document.querySelectorAll('#page button,#pageAction button').forEach(b => b.disabled = true); render(); };
        const out = [el('section', { class: 'panel' }, el('div', { class: 'row between' }, el('h2', { text: 'Employee allowance' }), pick), note(`${data.setup.filter(p => !p.configured).length} employees need a current leave-year allowance.`), el('div', { class: 'row' }, btn('Set up a leave year', () => allowance(person, undefined, data.settings)), ghost('Start next year for everyone', (event) => nextYearSheet(event.currentTarget)), ghost('Add blackout dates', () => blackout())), ...(own?.balances || []).map(b => el('div', { class: 'leave-year-row' }, el('span', { class: 't' }, el('b', { text: `${b.from} – ${b.to}` }), el('span', { class: 's', text: `${amount(b.available)} days available · ${amount(b.used)} used · ${amount(b.booked)} booked · ${amount(b.pending)} pending${b.bankHolidayReserved ? ` · ${amount(b.bankHolidayReserved)} reserved for bank holidays` : ''}` })), el('div', { class: 'rota-actions' }, ghost('Edit', () => allowance(person, b, data.settings)), b.bankHolidayEligible && data.settings.bankHolidayPolicy === 'credit-worked' ? ghost('Bank holiday worked', () => credit(person, b)) : null, ...(b.accruals || []).filter(a => !a.reversedAt).map(a => ghost(`${a.label} +${amount(a.amount)}`, (event) => reverseAccrual(person, b, a, event.currentTarget), { 'aria-label': `Holiday for extra hours, ${a.label}: take off` }))))))];
        out.push(el('section', { class: 'panel' }, el('div', { class: 'row between' }, el('h2', { text: 'Holiday for extra hours' }), btn('Review a quarter', (event) => accrualSheet(event.currentTarget))), note('Each quarter, hours worked above the minimum contract (contracts under 42 hours) earn holiday at 12.07%. Nothing is added until you approve it.')));
        out.push(...takeByAdmin(takeBy), ...yearEndAdmin(yearEnd));
        const requests = el('section', { class: 'rota-leave-review', 'aria-labelledby': 'pending-absence-heading' },
            el('h2', { class: 'rota-section-heading', id: 'pending-absence-heading', text: `Requests awaiting a decision · ${data.requests.length}` }), absenceList(data.requests, true));
        if (data.requests.length) out.unshift(requests);
        else out.push(requests);
        out.push(label(person ? `${person.name} · absence history` : 'Absence history'), absenceList((own?.absences || []).filter(a => a.status !== 'requested'), true));
        out.push(label('Blackout dates'), data.blocks.length ? el('div', { class: 'list glass' }, ...data.blocks.map(b => el('div', { class: 'lrow wraprow' }, el('span', { class: 't' }, el('b', { text: b.title }), el('span', { class: 's', text: `${span(b.from, b.to)} · ${SITES[b.site || 'all']}` })), el('span', { class: 'row' }, ghost('Edit', () => blackout(b)), ghost('Remove', () => removeBlock(b)))))) : empty('No blackout dates set.'));
        return out;
    }
    // Everyone's holiday left to take this leave year, most urgent first.
    function takeByAdmin(t) {
        const order = ['act-now', 'at-risk', 'behind', 'on-track', 'done', 'ended'];
        const people = (t?.people || []).slice().sort((a, b) => order.indexOf(a.risk) - order.indexOf(b.risk) || b.left - a.left);
        if (!people.length)
            return [];
        return [label('Holiday left to take this year'), el('div', { class: 'list glass leave-takeby-list' }, ...people.map(p => {
            const status = [...new Set(p.reminders.map(r => reminderEmailStatus[r.emailed]).filter(Boolean))].join(' · ');
            const balance = p.left > 0 ? `${amount(p.left)} days to book by ${fmt(p.deadline, { day: 'numeric', month: 'short', year: 'numeric' })} · require by ${fmt(p.cutoff, { day: 'numeric', month: 'short' })}` : `${amount(p.takenOrPlanned)} of ${amount(p.total)} days used or booked`;
            return el('div', { class: 'lrow wraprow' }, el('span', { class: 't' }, el('b', { text: p.name }), el('span', { class: 's', text: balance }),
                status ? el('span', { class: 's', text: status }) : null), riskChip(p.risk));
        })),
            note('“Require by” is the last comfortable day to tell someone to take their holiday: you need to give notice of twice the length of the holiday. Reminders go to staff 6 months (if behind), 3, 2 and 1 month before the year ends; the 1-month one is the formal notice that untaken holiday is lost.')];
    }
    // Leave years that have ended with holiday not taken: carry it over only where the law requires it or you agree.
    function yearEndAdmin(y) {
        const people = y?.people || [];
        if (!people.length)
            return [];
        return [label('Holiday not taken last year'), el('div', { class: 'list glass' }, ...people.map(p => el('div', { class: 'lrow wraprow' }, el('span', { class: 't' }, el('b', { text: p.name }), el('span', { class: 's', text: `${amount(p.left)} days not taken by ${fmt(p.year.to, { day: 'numeric', month: 'short', year: 'numeric' })}${p.next?.carry ? ` · ${amount(p.next.carry)} carried over` : ''}` }), p.missing.length ? el('span', { class: 'leave-tag full', text: 'Email acceptance unconfirmed for one or more reminders' }) : null, p.sickDays >= 5 ? el('span', { class: 'leave-tag full', text: `Off sick ${p.sickDays} days: if that stopped them, it carries over` }) : null), ghost('Carry over', () => carrySheet(p))))),
            note('Untaken holiday is lost at the end of the year unless the law says it carries over (for example long sickness, or the person wasn’t reminded) or you agree to it.')];
    }
    function carrySheet(p) {
        const days = number('carry_days', p.next?.carry || p.left, { max: p.left }), why = input('carry_reason', '', { maxlength: 300, placeholder: 'e.g. Off sick in March; agreed with Sam' }), msg = message();
        openSheet(`${p.name} · carry over`, el('div', { class: 'sbody' }, note(`${amount(p.left)} days weren’t taken in the year to ${fmt(p.year.to, { day: 'numeric', month: 'long', year: 'numeric' })}. Carried-over days are added to the next leave year.`), p.next ? null : note('Set up the next leave year first.'), el('div', { class: 'sfields' }, field('carry_days', 'Days to carry over', days), field('carry_reason', 'Why it carries over', why, true)), msg, el('div', { class: 'sfoot' }, btn('Carry over', async () => { try {
            await api('POST', '/api/rota/leave/carry', { userId: p.userId, year: p.year.from, days: days.value, reason: why.value, ifVersion: p.next?.version ?? 0 });
            closeSheets();
            toast('Holiday carried over.');
            render();
        }
        catch (e) {
            msg.textContent = errorText(e);
        } }, 'btn', { disabled: !p.next }))), { left: cancelLink() });
    }
    // One quarter: everyone's hours counted, their minimum, the extra and the holiday it earns. Approve to add it.
    async function accrualSheet(trigger) {
        const token = generation;
        const visible = node => token === generation && node.isConnected && !node.closest('[hidden],[inert]');
        let data;
        try { data = await get('/api/rota/leave/accrual'); }
        catch (e) { if (visible(trigger)) toast(errorText(e)); return; }
        if (!visible(trigger)) return;
        const options = data.quarters.map(q => [q.from, data.quarters.some(other => other.from !== q.from && other.label === q.label)
            ? `${q.label} (${span(q.from, q.to)})` : q.label]);
        const pick = select('accrual_quarter', options, data.quarter.from);
        const figures = el('div', {}, accrualFigures(data, pick, visible));
        let revision = 0;
        async function loadQuarter() {
            const mine = ++revision;
            const current = () => mine === revision && visible(pick);
            figures.replaceChildren(el('p', { class: 'note', role: 'status', text: 'Loading quarter…' }));
            try {
                const result = await get('/api/rota/leave/accrual?quarter=' + encodeURIComponent(pick.value));
                if (current()) figures.replaceChildren(accrualFigures(result, pick, visible));
            } catch (e) {
                if (!current()) return;
                figures.replaceChildren(el('p', { class: 'smsg', role: 'alert', text: errorText(e) }),
                    ghost('Retry quarter', () => { pick.focus(); return loadQuarter(); }));
            }
        }
        pick.onchange = loadQuarter;
        openSheet('Holiday for extra hours', el('div', { class: 'sbody leave-accrual-body' },
            field('accrual_quarter', 'Quarter', pick, true), figures), { left: cancelLink(), trigger });
    }
    function accrualFigures(data, pick, visible) {
        const WHY = { 'full-time': 'Contract of 42 hours or more', 'no-contract': 'No contract hours set', 'no-hours': 'No hours on the rota' };
        const ticks = [], msg = message();
        const rows = data.people.filter(p => p.status === 'ready' || p.added).sort((a, b) => b.units - a.units).map(p => {
            const tick = p.added || !p.units ? null : input('accrual_' + p.userId, '', { type: 'checkbox', checked: !!p.year, disabled: !p.year, 'aria-label': `Add holiday for ${p.name}` });
            if (tick)
                ticks.push([tick, p]);
            return el('div', { class: 'leave-accrual-row' }, el('div', { class: 'row between' }, el('label', { class: 'leave-check' }, tick, el('b', { text: p.name })), el('b', { class: 'leave-accrual-days', text: p.added ? `Added ${amount(p.added.days)} days` : p.units ? `+${amount(p.units / 100)} days` : 'Nothing extra' })),
                el('span', { class: 's', text: `Contract ${p.contractMin}${p.contractMax !== p.contractMin ? `–${p.contractMax}` : ''} h · counted from ${fmt(p.countedFrom, { day: 'numeric', month: 'short' })}` }),
                el('span', { class: 's', text: `${hours(p.countedHours)} counted (${hours(p.workedHours)} worked${p.sickHours ? ` + ${hours(p.sickHours)} sick` : ''}${p.holidayHours ? ` + ${hours(p.holidayHours)} holiday` : ''}) − ${hours(p.minimumHours)} minimum = ${hours(p.extraHours)} extra` }),
                p.units ? el('span', { class: 's', text: `${hours(p.extraHours)} × 12.07% = ${hours(p.accruedHours)} ÷ ${hours(p.dayHours)} average day = ${amount(p.accruedDays)} days` }) : null,
                !p.year && !p.added && p.units ? el('span', { class: 'leave-tag full', text: `Set up their leave year from ${fmt(data.creditDay, { day: 'numeric', month: 'short', year: 'numeric' })} first` }) : null);
        });
        const others = data.people.filter(p => p.status !== 'ready' && !p.added);
        const add = btn('Add holiday', async () => {
            const chosen = ticks.filter(([t]) => t.checked).map(([, p]) => ({ userId: p.userId, units: p.units }));
            if (!chosen.length) { msg.textContent = 'Tick at least one person.'; return; }
            pick.disabled = true;
            for (const [tick] of ticks) tick.disabled = true;
            try {
                const r = await api('POST', '/api/rota/leave/accrual', { quarter: data.quarter.from, people: chosen, ifVersion: data.version });
                if (!visible(add)) return;
                closeSheets();
                toast(`Holiday added for ${r.added} ${r.added === 1 ? 'person' : 'people'}.`);
                render();
            }
            catch (e) {
                if (!visible(add)) return;
                pick.disabled = false;
                for (const [tick, person] of ticks) tick.disabled = !person.year;
                msg.textContent = errorText(e);
            }
        }, 'btn', { disabled: !ticks.some(([tick]) => !tick.disabled) });
        return el('div', { class: 'sbody' },
            note(`Hours counted: paid hours on published rota weeks (amended hours where shifts changed), planned hours missed through sickness, and an average day for each day of holiday. Unpaid leave isn’t counted. Holiday earned is 12.07% of the hours above the minimum contract, turned into days using each person’s average working day, and goes into the leave year that includes ${fmt(data.creditDay, { day: 'numeric', month: 'short', year: 'numeric' })}.`),
            data.unpublished.length ? el('div', { class: 'leave-notice' }, el('b', { text: 'Some weeks aren’t published' }), note(`Hours in ${data.unpublished.map(w => 'the week of ' + fmt(w, { day: 'numeric', month: 'short' })).join(', ')} aren’t counted until they’re published.`)) : null,
            data.rotaStart && data.rotaStart > data.quarter.from ? note(`The rota starts on ${fmt(data.rotaStart, { day: 'numeric', month: 'short', year: 'numeric' })}: hours before then aren’t on it, so they aren’t counted.`) : null,
            rows.length ? el('div', { class: 'leave-accrual-list' }, ...rows) : empty('Nobody worked above their minimum this quarter.'),
            others.length ? el('details', { class: 'leave-accruals' }, el('summary', { text: `Not included · ${others.length}` }), ...others.map(p => note(`${p.name}: ${WHY[p.status] || p.status}`))) : null,
            msg, el('div', { class: 'sfoot' }, add));
    }
    function reverseAccrual(person, b, a, trigger) {
        const reason = input('accrual_correction', '', { maxlength: 300 }), msg = message();
        const token = generation, origin = location.hash;
        openSheet('Take off holiday for extra hours', el('div', { class: 'sbody' }, note(`${person.name} · ${a.label} · ${amount(a.amount)} days. The record is kept.`), field('accrual_correction', 'Reason', reason, true), msg, el('div', { class: 'sfoot' }, btn('Take it off', async () => { try {
            await api('POST', '/api/rota/leave/accrual/reverse', { userId: person.id, year: b.from, key: a.key, reason: reason.value, ifVersion: b.version });
            await finishLeaveMutation(msg, token, origin, 'Holiday for extra hours taken off.');
        }
        catch (e) {
            if (sheetIsOpen(msg)) msg.textContent = errorText(e);
            else reportDismissedError(e, token);
        } }))), { left: cancelLink(), trigger });
    }
    // "Start next year for everyone" (src/rota/leave/nextYear.ts): copies each person's entitlement, working week and
    // bank-holiday eligibility into the next leave year. Anyone who started part way through this year is proposed at a
    // full year and must be ticked as checked. Two steps: edit, then a summary to confirm; nothing is saved before Create.
    const SHORT_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const weekText = w => { const on = w.map((d, i) => d ? SHORT_DAYS[i] + (d < 1 ? ' ½' : '') : null).filter(Boolean); const full = w.map(d => d === 1); const run = full.slice(0, 5).every(Boolean) && !w[5] && !w[6]; return run ? 'Mon–Fri' : on.join(', ') || 'No working days'; };
    async function nextYearSheet(trigger) {
        const token = generation;
        let data;
        try { data = await get('/api/rota/leave/next-year'); }
        catch (e) { toast(errorText(e)); return; }
        if (token !== generation || !trigger.isConnected || trigger.closest('[hidden]'))
            return;
        const msg = message(), list = v => v.split(',').map(s => s.trim()).filter(Boolean);
        const banks = input('ny_banks', '', { placeholder: 'YYYY-MM-DD, YYYY-MM-DD' });
        const bankMsg = el('p', { class: 'note', role: 'status' });
        const loadBanks = ghost('Load England/Wales bank holidays', async () => { try {
            const r = await api('GET', `/api/rota/leave/bank-holidays?from=${data.from}&to=${data.to}`, undefined, { optionalDependency: true });
            if (!r.holidays.length) { bankMsg.textContent = 'No published dates were found for that year yet. Enter them by hand, or leave blank and add them later.'; return; }
            banks.value = [...new Set([...list(banks.value), ...r.holidays.map(h => h.day)])].sort().join(', ');
            bankMsg.textContent = `${r.holidays.length} government dates added. Check them before you go on.`;
        } catch (e) { bankMsg.textContent = errorText(e); } });
        const ready = data.people.filter(p => p.status === 'ready'), others = data.people.filter(p => p.status !== 'ready');
        const rows = ready.map(p => {
            const id = 'ny_' + p.userId;
            const include = input(id + '_on', '', { type: 'checkbox', checked: true, 'aria-label': `Start next year for ${p.name}` });
            const ent = number(id + '_ent', p.proposed.entitlement, { step: '0.5', max: 366 });
            const reserve = check(id + '_bh', 'Reserve bank holidays in this allowance', p.proposed.reserveBankHolidays);
            const lieu = check(id + '_lieu', 'Day in lieu if they work a bank holiday', p.proposed.bankHolidayEligible);
            const week = p.proposed.weekly.map((d, i) => select(`${id}_w${i}`, [['0', 'Off'], ['0.5', '½ day'], ['1', '1 day']], String(d)));
            week.forEach((w, i) => w.setAttribute('aria-label', `${p.name}: ${DAYS[i]}`));
            const weekSummary = el('span', { class: 's', text: weekText(p.proposed.weekly) });
            week.forEach(w => w.addEventListener('change', () => { weekSummary.textContent = weekText(week.map(x => Number(x.value))); }));
            const checked = p.partYear ? check(id + '_checked', `I've checked ${p.name}'s full-year allowance`) : null;
            const started = p.startDate ? `Started ${longDate(p.startDate)}` : 'Start date not set (Admin → People)';
            const node = el('div', { class: 'ny-person' + (p.partYear ? ' part' : ''), 'data-next-year': p.userId },
                el('div', { class: 'row between' }, el('label', { class: 'leave-check' }, include, el('b', { text: p.name })), el('span', { class: 's ny-start' + (p.startDate ? '' : ' missing'), text: started })),
                el('p', { class: 'note', text: `This year: ${amount(p.source.entitlement)} days · ${weekText(p.source.weekly)}${p.source.bankHolidays ? ' · bank-holiday dates on file' : ''}${p.source.carry ? ` · ${amount(p.source.carry)} carried over (not copied)` : ''}` }),
                p.partYear ? el('div', { class: 'leave-notice ny-part' }, el('b', { text: 'Started part way through this leave year' }),
                    note(`${p.name} started on ${longDate(p.startDate)}, so this year's ${amount(p.source.entitlement)} days covered ${Math.round(p.partYear.share * 100)}% of the year. Scaled up to a full year that's ${amount(p.partYear.scaled)} days${p.partYear.capped ? `, so the full-year most of ${amount(p.partYear.fullYear)} days is proposed` : ', proposed below'}. Check it against their contract and change it if it's different.`), checked.node) : null,
                el('div', { class: 'sfields ny-fields' }, field(id + '_ent', 'Next year’s entitlement in days', ent),
                    el('div', { class: 'field wide' }, el('span', { class: 'label', text: 'Working week (holiday charge each day)' }), el('details', { class: 'ny-week' }, el('summary', {}, weekSummary, el('span', { class: 'ny-change', text: 'Change' })), el('div', { class: 'ny-days' }, ...week.map((w, i) => el('label', {}, el('span', { text: SHORT_DAYS[i] }), w)))))),
                reserve.node, lieu.node);
            include.onchange = () => node.classList.toggle('off', !include.checked);
            return { p, include, ent, reserve, lieu, week, checked, node };
        });
        const otherText = p => p.status === 'exists' ? 'Next year already set up' : p.startsLater ? `Starts ${longDate(p.startDate)}: set up their first year by hand` : 'No allowance this year to start from: set up by hand';
        const edit = el('div', { class: 'ny-edit' },
            note(`Next leave year: ${longDate(data.from)} – ${longDate(data.to)}. Each person's entitlement, working week and bank-holiday setting is copied from this year. Carry-over isn't copied: agree it separately at the year end.`),
            el('section', { class: 'leave-notice' }, el('b', { text: 'Bank holidays next year' }), note('Dates are saved for people with "Reserve bank holidays" ticked. They only reduce available leave if "Day in lieu" is also ticked.'), field('ny_banks', 'Dates', banks, true), loadBanks, bankMsg),
            ready.length ? el('div', { class: 'ny-list' }, ...rows.map(r => r.node)) : note('Nobody has an allowance this year to start from.'),
            others.length ? el('div', { class: 'ny-others' }, label(`Not included · ${others.length}`), el('div', { class: 'list glass' }, ...others.map(p => el('div', { class: 'lrow' }, el('span', { class: 't' }, el('b', { text: p.name }), el('span', { class: 's', text: otherText(p) })))))) : null);
        const summary = el('div', { class: 'ny-summary', hidden: true, tabindex: '-1' });
        let payload = [];
        const create = btn('Create', async () => {
            create.disabled = true;
            try {
                const r = await api('POST', '/api/rota/leave/next-year', { from: data.from, version: data.version, people: payload });
                closeSheets();
                toast(`Next leave year set up for ${r.created} ${r.created === 1 ? 'person' : 'people'}.`);
                render();
            } catch (e) { msg.textContent = errorText(e); create.disabled = false; }
        }, 'btn', { hidden: true });
        const back = ghost('Back to edit', () => { summary.hidden = true; edit.hidden = false; back.hidden = true; create.hidden = true; review.hidden = false; msg.textContent = ''; review.focus(); }, { hidden: true });
        const review = btn('Check and confirm', () => {
            msg.textContent = '';
            const dates = list(banks.value);
            if (dates.some(d => !/^\d{4}-\d{2}-\d{2}$/.test(d) || d < data.from || d > data.to)) { msg.textContent = `Bank holidays must be dates between ${shortM(data.from)} and ${shortM(data.to)}, like ${data.from}.`; banks.focus(); return; }
            const chosen = rows.filter(r => r.include.checked);
            if (!chosen.length) { msg.textContent = 'Tick at least one person.'; return; }
            for (const r of chosen) {
                const v = Number(r.ent.value);
                if (r.ent.value === '' || !(v > 0) || Math.round(v * 100) !== v * 100) { msg.textContent = `Enter ${r.p.name}'s entitlement in days.`; r.ent.focus(); return; }
                if (!r.week.some(w => Number(w.value) > 0)) { msg.textContent = `Give ${r.p.name} at least one working day.`; return; }
                if (r.checked && !r.checked.input.checked) { msg.textContent = `Tick that you've checked ${r.p.name}'s full-year allowance.`; r.checked.input.focus(); return; }
            }
            payload = chosen.map(r => ({ userId: r.p.userId, entitlement: Number(r.ent.value), weekly: r.week.map(w => Number(w.value)), bankHolidayEligible: r.lieu.input.checked, bankHolidays: r.reserve.input.checked ? dates : [], partYearChecked: !!r.checked?.input.checked }));
            const distinctDates = [...new Set(dates)];
            const bankReview = ({ bankHolidays, bankHolidayEligible }) => {
                const count = new Set(bankHolidays).size;
                if (count && !bankHolidayEligible) return `${count} ${count === 1 ? 'date' : 'dates'} will be saved, but no days reserved because day in lieu is off`;
                const reservation = count ? `${count} ${count === 1 ? 'day' : 'days'} reserved for bank holidays` : 'no bank holidays reserved';
                return reservation + (bankHolidayEligible ? ' · days in lieu' : '');
            };
            const changed = r => { const out = [], w = r.week.map(x => Number(x.value)); if (Number(r.ent.value) !== r.p.source.entitlement) out.push(`was ${amount(r.p.source.entitlement)} days`); if (w.join() !== r.p.source.weekly.join()) out.push(`week changed from ${weekText(r.p.source.weekly)}`); if (r.lieu.input.checked !== r.p.source.bankHolidayEligible) out.push(r.lieu.input.checked ? 'now gets days in lieu' : 'no longer gets days in lieu'); return out.join(' · '); };
            summary.replaceChildren(
                el('div', { class: 'leave-notice' }, el('b', { text: `Check before you create ${chosen.length} leave ${chosen.length === 1 ? 'year' : 'years'}` }), note(`${longDate(data.from)} – ${longDate(data.to)}. Nothing has been saved yet.`), note(distinctDates.length ? `${distinctDates.length === 1 ? '1 bank holiday' : `${distinctDates.length} bank holidays`}: ${distinctDates.map(d => shortM(d)).join(', ')}` : 'No bank-holiday dates: none will be reserved. You can add them to each person later.')),
                el('div', { class: 'list glass ny-confirm' }, ...chosen.map((r, i) => el('div', { class: 'lrow' + (r.checked ? ' part' : '') }, el('span', { class: 't' }, el('b', { text: r.p.name }), el('span', { class: 's', text: `${weekText(r.week.map(x => Number(x.value)))} · ${bankReview(payload[i])}` }), changed(r) ? el('span', { class: 's ny-diff', text: changed(r) }) : null, r.checked ? el('span', { class: 's ny-diff', text: 'Full year: started part way through this year, checked' }) : null), el('b', { class: 'leave-accrual-days', text: `${amount(Number(r.ent.value))} days` })))),
                ...(rows.length > chosen.length ? [note(`Not ticked, so left alone: ${rows.filter(r => !r.include.checked).map(r => r.p.name).join(', ')}.`)] : []));
            create.textContent = `Create ${chosen.length} leave ${chosen.length === 1 ? 'year' : 'years'}`;
            edit.hidden = true; summary.hidden = false; review.hidden = true; back.hidden = false; create.hidden = false;
            summary.focus({ preventScroll: true });
            summary.scrollIntoView({ block: 'start' });
        });
        openSheet('Start next year for everyone', el('div', { class: 'sbody' }, edit, summary, msg, el('div', { class: 'sfoot' }, back, review, create)), { left: cancelLink(), trigger });
    }
    function leaveYearStart(policy) { const today = londonToday(), md = policy.yearStart || '04-01'; return (today.slice(5) < md ? Number(today.slice(0, 4)) - 1 : Number(today.slice(0, 4))) + '-' + md; }
    function allowance(person, b, policy) {
        if (!person)
            return;
        const from = input('allow_from', b?.from || leaveYearStart(policy), { type: 'date', disabled: !!b });
        const next = new Date(from.value + 'T12:00:00Z');
        next.setUTCFullYear(next.getUTCFullYear() + 1);
        const to = input('allow_to', b?.to || addDays(next.toISOString().slice(0, 10), -1), { type: 'date', disabled: !!b });
        from.onchange = () => { if (!from.value)
            return; const d = new Date(from.value + 'T12:00:00Z'); d.setUTCFullYear(d.getUTCFullYear() + 1); to.value = addDays(d.toISOString().slice(0, 10), -1); };
        const entitlement = number('entitlement', b?.entitlement ?? ''), carry = number('carry', b?.carry ?? 0), openingUsed = number('openingUsed', b?.openingUsed ?? 0), openingAsOf = input('openingAsOf', b?.openingAsOf || '', { type: 'date', max: londonToday() });
        const weekly = DAYS.map((d, i) => number('weekly_' + i, b?.weekly[i] ?? 0, { max: 1, step: '0.5', 'aria-label': d + ' holiday charge' }));
        const excluded = input('excludedDates', (b?.excludedDates || []).join(', '), { placeholder: 'YYYY-MM-DD, YYYY-MM-DD' }), banks = input('bankHolidays', (b?.bankHolidays || []).join(', '), { placeholder: 'YYYY-MM-DD, YYYY-MM-DD' });
        const eligible = check('bankHolidayEligible', 'Full-time contract eligible for bank-holiday days in lieu', b?.bankHolidayEligible || false);
        const policyNote = el('textarea', { name: 'note', rows: 2, maxlength: 500, value: b?.note || '' }), why = input('changeReason', '', { maxlength: 300, placeholder: 'Required: agreed allowance, exceptional carry-over, or reconciliation' }), msg = message();
        const list = v => v.split(',').map(s => s.trim()).filter(Boolean);
        openSheet(`${person.name} · leave year`, el('div', { class: 'sbody' }, el('div', { class: 'sfields' }, field('allow_from', 'Leave year starts', from), field('allow_to', 'Leave year ends', to), field('allow_entitlement', 'Annual entitlement in days', entitlement), field('allow_carry', 'Admin-approved carry-over in days', carry), field('allow_used', 'Previously used in this year', openingUsed), field('allow_asof', 'Opening balance covers through', openingAsOf)), label('Normal holiday charge by weekday'), note('Set 1 for a normal working day and 0 for a rest day. These are holiday charges, separate from shift availability.'), el('div', { class: 'leave-weekly-fields' }, ...weekly.map((w, i) => field('allow_week_' + i, DAYS[i].slice(0, 3), w))), el('div', { class: 'sfields' }, field('allow_excluded', 'Additional non-working dates (no charge)', excluded, true), eligible.node, field('allow_banks', 'Bank-holiday dates reserved within the inclusive allowance', banks, true), ghost('Load England/Wales bank holidays', async () => { try {
            const data = await api("GET", `/api/rota/leave/bank-holidays?from=${from.value}&to=${to.value}`, undefined, {optionalDependency:true});
            const found = data.holidays.filter(h => !Number(openingUsed.value) || !openingAsOf.value || h.day > openingAsOf.value);
            if (!found.length) {
                msg.textContent = 'No published dates were found for this period. Keep the existing dates or enter them manually.';
                return;
            }
            banks.value = [...new Set([...list(banks.value), ...found.map(h => h.day)])].sort().join(', ');
            msg.textContent = 'Government dates added. Review which apply to this employee’s contract before saving.';
        }
        catch (e) {
            msg.textContent = errorText(e);
        } }), field('allow_note', 'Policy note visible to the employee', policyNote, true), field('allow_reason', 'Reason for this admin change', why, true)), note('Bank-holiday dates reserve days already included in the entitlement. Confirming one was worked releases its day to use later; it does not add the same entitlement twice. Enter only dates that apply to this employee’s contract. Carry-over is entered only after an admin agrees an exception.'), msg, el('div', { class: 'sfoot' }, btn('Save allowance', async () => { try {
            await api('PUT', '/api/rota/leave/allowances', { userId: person.id, from: from.value, to: to.value, unit: 'days', entitlement: entitlement.value, carry: carry.value, openingUsed: openingUsed.value, openingAsOf: openingAsOf.value, weekly: weekly.map(w => w.value), excludedDates: list(excluded.value), bankHolidays: list(banks.value), bankHolidayEligible: eligible.input.checked, note: policyNote.value, changeReason: why.value, ifVersion: b?.version ?? 0 });
            closeSheets();
            toast('Allowance saved.');
            render();
        }
        catch (e) {
            msg.textContent = errorText(e);
        } }))), { left: cancelLink() });
    }
    function settings(data) {
        const p = data.settings, on = check('leave_enabled', 'Enable holiday requests', p.enabled), yearStart = input('yearStart', p.yearStart || '04-01', { pattern: '[0-9]{2}-[0-9]{2}', placeholder: '04-01' });
        const bank = select('bankHolidayPolicy', [['unconfirmed', 'Awaiting contract review'], ['credit-worked', 'Inclusive allowance; release worked bank-holiday days in lieu'], ['included', 'Inclusive allowance; no separate worked-day process']], p.bankHolidayPolicy);
        const limits = Object.keys(SITES).map(key => [key, number('limit_' + key, p.limits[key] ?? '', { step: 1, max: 999 })]), countUnpaid = check('leave_count_unpaid', 'Count unpaid leave towards these limits', !!p.countUnpaid), reminders = check('leave_reminders', 'Remind staff about holiday left to take', p.reminders !== false), msg = message();
        openSheet('Leave policy and limits', el('div', { class: 'sbody' }, on.node, el('div', { class: 'sfields' }, field('leave_year_start', 'Default leave-year start (MM-DD)', yearStart, true), field('leave_bank_policy', 'Bank-holiday policy', bank, true)), note('1 April to 31 March uses 04-01; 6 April to 5 April uses 04-06. Changing the default leaves existing yearly records unchanged.'), label('Maximum employees off on holiday per day'), note('Blank means no limit; 0 blocks new holiday requests. Site rules use each employee’s rota sites. Existing approvals are retained when a limit changes.'), el('div', { class: 'sfields' }, ...limits.map(([key, n]) => field('leave_limit_' + key, SITES[key], n))), countUnpaid.node, note('When ticked, someone on approved unpaid leave takes up a place, so a day can fill up with holiday and unpaid leave together.'), reminders.node, note('Staff are emailed 6 months (if behind), 3, 2 and 1 month before their leave year ends, and admins get a list. The 1-month email is the formal notice that untaken holiday is lost.'), msg, el('div', { class: 'sfoot' }, btn('Save policy', async () => { try {
            await api('PUT', '/api/rota/leave/settings', { enabled: on.input.checked, yearStart: yearStart.value, bankHolidayPolicy: bank.value, limits: Object.fromEntries(limits.map(([k, n]) => [k, n.value === '' ? null : Number(n.value)])), countUnpaid: countUnpaid.input.checked, reminders: reminders.input.checked, ifVersion: data.version });
            closeSheets();
            toast('Policy saved.');
            render();
        }
        catch (e) {
            msg.textContent = errorText(e);
        } }))), { left: cancelLink() });
    }
    // Add a blackout, or edit one (`b`): the same form, filled in, saved with its version.
    function blackout(b) {
        const preset = b ? BLACKOUT_REASONS.includes(b.title) : true;
        const from = input('block_from', b ? b.from : londonToday(), { type: 'date' }), to = input('block_to', b ? b.to : londonToday(), { type: 'date' }), title = input('block_title', b && !preset ? b.title : '', { maxlength: 120, placeholder: 'Type the reason staff will see' }), reason = select('block_reason', BLACKOUT_REASONS.map(r => [r, r]).concat([['custom', 'Custom reason…']]), b ? (preset ? b.title : 'custom') : BLACKOUT_REASONS[0]), titleField = field('block_title', 'Custom reason', title, true), site = select('block_site', Object.entries(SITES), b?.site || 'all'), msg = message();
        titleField.hidden = reason.value !== 'custom';
        reason.onchange = () => { titleField.hidden = reason.value !== 'custom'; if (!titleField.hidden) title.focus(); };
        openSheet(b ? 'Edit holiday blackout' : 'Add holiday blackout', el('div', { class: 'sbody' }, el('div', { class: 'sfields' }, field('block_from', 'First day', from), field('block_to', 'Last day', to), field('block_site', 'Applies to', site, true), field('block_reason', 'Reason shown on the calendar', reason, true), titleField), note('New holiday requests and approvals on these days are refused. Holiday already approved stays booked.'), msg, el('div', { class: 'sfoot' }, b ? ghost('Remove', () => removeBlock(b)) : null, btn(b ? 'Save changes' : 'Add blackout', async () => { try {
            const body = { from: from.value, to: to.value, site: site.value === 'all' ? null : site.value, title: reason.value === 'custom' ? title.value : reason.value };
            if (b)
                await api('PUT', `/api/rota/leave/blocks/${b.id}`, { ...body, ifVersion: b.version });
            else
                await api('POST', '/api/rota/leave/blocks', body);
            closeSheets();
            toast(b ? 'Blackout updated.' : 'Blackout added.');
            render();
        }
        catch (e) {
            msg.textContent = errorText(e);
        } }))), { left: cancelLink() });
    }
    function removeBlock(b) { const msg = message(); openSheet('Remove this blackout?', el('div', { class: 'sbody' }, note(`${b.title} · ${span(b.from, b.to)}`), msg, el('div', { class: 'sfoot' }, btn('Remove blackout', async () => { try {
        await api('DELETE', `/api/rota/leave/blocks/${b.id}`, { ifVersion: b.version });
        closeSheets();
        render();
    }
    catch (e) {
        msg.textContent = errorText(e);
    } }))), { left: cancelLink() }); }
    function credit(person, b) {
        const day = input('credit_day', '', { type: 'date', min: b.from, max: [b.to, londonToday()].sort()[0] }), reason = input('credit_reason', '', { maxlength: 300, placeholder: 'Confirm which bank holiday was worked' }), worked = check('credit_worked', 'I confirm this full-time employee worked the bank holiday'), msg = message();
        openSheet('Release a bank-holiday day in lieu', el('div', { class: 'sbody' }, note(`${person.name}. One day already reserved in the inclusive allowance becomes available to book. Each date can be credited only once.`), note(`Reserved dates: ${(b.reservedDates || []).map(shortM).join(', ') || 'None'}`), ...(b.creditHistory || []).filter(c => !c.reversedAt).map(c => el('div', { class: 'leave-year-row' }, note(`${shortM(c.day)} · day in lieu released`), ghost('Correct', () => reverseCredit(person, b, c)))), el('div', { class: 'sfields' }, field('credit_day', 'Bank holiday worked', day, true), field('credit_reason', 'Admin record', reason, true)), worked.node, msg, el('div', { class: 'sfoot' }, btn('Release one day', async () => { try {
            await api('POST', '/api/rota/leave/credits', { userId: person.id, year: b.from, day: day.value, reason: reason.value, confirmWorked: worked.input.checked, ifVersion: b.version });
            closeSheets();
            toast('Bank-holiday day available to use in lieu.');
            render();
        }
        catch (e) {
            msg.textContent = errorText(e);
        } }))), { left: cancelLink() });
    }
    function reverseCredit(person, b, c) {
        const reason = input('credit_correction', '', { maxlength: 300 }), msg = message();
        openSheet('Correct bank-holiday credit', el('div', { class: 'sbody' }, note(`${person.name} · ${shortM(c.day)}. The audit history is kept and the bank-holiday day will be reserved again.`), field('credit_correction', 'Reason for this correction', reason, true), msg, el('div', { class: 'sfoot' }, btn('Reverse this credit', async () => { try {
            await api('POST', '/api/rota/leave/credits/reverse', { userId: person.id, year: b.from, day: c.day, reason: reason.value, ifVersion: b.version });
            closeSheets();
            toast('Bank-holiday credit corrected.');
            render();
        }
        catch (e) {
            msg.textContent = errorText(e);
        } }))), { left: cancelLink() });
    }
    // Who else is off (admins reviewing an absence; `teamOff` from the server): approved holiday and unpaid leave that
    // overlaps these dates, then bookings within a week either side that don't. Words always beside the colours.
    function teamOffPanel(t, opts = {}) {
        let view = opts.view || reviewView;
        const chosen = opts.chosen || 'these dates', around = opts.around || 'this request';
        const kindWord = o => o.kind === 'unpaid' ? 'Unpaid leave' : 'Holiday';
        const days = n => `${n} day${n === 1 ? '' : 's'}`;
        const row = (o, detail) => el('div', { class: 'lrow team-off-row' }, el('span', { class: 'leave-dot ' + (o.kind === 'unpaid' ? 'unpaid' : 'holiday'), 'aria-hidden': 'true' }), el('span', { class: 't' }, el('b', { text: o.name }), el('span', { class: 's', text: `${kindWord(o)} · ${span(o.from, o.to)}${o.partDay ? ' · part of a day' : ''}` }), el('span', { class: 's team-off-when', text: detail })));
        const same = t.teamOff.filter(o => o.overlaps), near = t.teamOff.filter(o => !o.overlaps);
        const list = el('div', { class: 'team-off-list' },
            el('div', { class: 'leave-notice team-off-group' + (same.length ? ' overlap' : ' clear') },
                el('b', { text: same.length ? `${same.length} ${same.length === 1 ? 'person is' : 'people are'} already off on ${chosen}` : `Nobody else is off on ${chosen}` }),
                same.length ? el('div', { class: 'list' }, ...same.map(o => row(o, o.shared.from === o.shared.to ? `Overlaps on ${shortM(o.shared.from)}` : `Overlaps ${span(o.shared.from, o.shared.to)}`))) : null),
            near.length ? el('div', { class: 'leave-notice team-off-group nearby' },
                el('b', { text: 'Nearby, not overlapping' }),
                note(`Within a week either side of ${around}.`),
                el('div', { class: 'list' }, ...near.map(o => row(o, o.daysBefore != null ? `Back ${days(o.daysBefore)} before this starts` : `Starts ${days(o.daysAfter)} after this ends`)))) : null);
        // List or Calendar (the owner's request, 18 Nov 2026): the same people, either way; the choice is remembered here.
        const cal = teamOffCalendar(t, opts);
        cal.hidden = view !== 'calendar';
        list.hidden = view === 'calendar';
        const buttons = [['list', 'List'], ['calendar', 'Calendar']].map(([v, text]) => el('button', { type: 'button', 'aria-pressed': String(v === view), text, onclick: () => {
            reviewView = view = v;
            try { localStorage.setItem('sc.rota.reviewView', v); } catch (e) { /* a convenience only */ }
            buttons.forEach(b => b.setAttribute('aria-pressed', String(b.textContent.toLowerCase() === v)));
            list.hidden = v === 'calendar'; cal.hidden = v !== 'calendar';
        } }));
        return el('section', { class: 'team-off', 'aria-label': 'Who else is off' },
            el('div', { class: 'seg team-off-switch', role: 'group', 'aria-label': 'Show who else is off as' }, ...buttons), list, cal);
    }
    // A calendar of the request's weeks (a week either side): the requested days outlined, and everyone else's
    // approved holiday and unpaid leave on each day. Tap a day to list who's off.
    function teamOffCalendar(t, opts = {}) {
        const word = opts.word || 'requested', Word = word[0].toUpperCase() + word.slice(1);
        const from = monday(addDays(t.from, -7)), last = addDays(monday(addDays(t.to, 7)), 6);
        const off = d => t.teamOff.filter(o => o.from <= d && o.to >= d);
        const inReq = d => d >= t.from && d <= t.to;
        const mark = clash => el('b', { class: 'tcal-mark', 'aria-hidden': 'true', text: clash ? '!' : '•' });
        const detail = el('div', { class: 'tcal-detail', 'aria-live': 'polite' });
        const show = d => {
            const people = off(d);
            detail.replaceChildren(el('b', { text: fmt(d, { weekday: 'long', day: 'numeric', month: 'long' }) + (inReq(d) ? ` · ${word}` : '') }),
                people.length ? el('div', { class: 'list' }, ...people.map(o => el('div', { class: 'lrow team-off-row' }, el('span', { class: 'leave-dot ' + (o.kind === 'unpaid' ? 'unpaid' : 'holiday'), 'aria-hidden': 'true' }),
                    el('span', { class: 't' }, el('b', { text: o.name }), el('span', { class: 's', text: `${o.kind === 'unpaid' ? 'Unpaid leave' : 'Holiday'} · ${span(o.from, o.to)}${o.partDay ? ' · part of a day' : ''}` })))))
                    : note('Nobody else is off.'));
            cells.forEach(c => c.setAttribute('aria-pressed', String(c.dataset.day === d)));
        };
        const cells = [];
        for (let d = from; d <= last; d = addDays(d, 1)) {
            const people = off(d), req = inReq(d), clash = req && people.length;
            const cell = el('button', { type: 'button', class: 'tcal-day' + (req ? ' req' : '') + (clash ? ' clash' : '') + (d === londonToday() ? ' today' : ''), 'data-day': d,
                'aria-label': `${fmt(d, { weekday: 'long', day: 'numeric', month: 'long' })}${req ? `, ${word}` : ''}: ${people.length ? people.map(o => `${o.name} on ${o.kind === 'unpaid' ? 'unpaid leave' : 'holiday'}`).join(', ') : 'nobody else off'}`,
                onclick: () => show(d) },
                el('span', { class: 'tcal-num' }, el('b', { text: String(Number(d.slice(8))) }), Number(d.slice(8)) === 1 || d === from ? el('small', { text: fmt(d, { month: 'short' }) }) : null),
                req ? el('span', { class: 'tcal-req', text: opts.short || 'Request' }) : null,
                req ? mark(clash) : null,
                ...people.slice(0, 2).map(o => el('span', { class: 'leave-person ' + (o.kind === 'unpaid' ? 'unpaid' : 'holiday'), text: o.name, title: o.name })),
                people.length > 2 ? el('span', { class: 'leave-more', text: `+${people.length - 2}` }) : null);
            cells.push(cell);
        }
        const firstClash = cells.find(c => c.classList.contains('clash'))?.dataset.day;
        show(firstClash || t.from);
        return el('div', { class: 'tcal' },
            el('div', { class: 'tcal-legend', 'aria-hidden': 'true' }, el('span', {}, el('i', { class: 'req' }, mark(false)), Word), el('span', {}, el('i', { class: 'clash' }, mark(true)), `${Word}, others off`), el('span', {}, el('i', { class: 'leave-dot holiday' }), 'Holiday'), el('span', {}, el('i', { class: 'leave-dot unpaid' }), 'Unpaid leave')),
            el('div', { class: 'tcal-grid' }, ...['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(w => el('span', { class: 'tcal-dow', text: w })), ...cells),
            detail);
    }
    async function review(t, trigger, hadFocus = document.activeElement === trigger) {
        const { token, origin, loading, isCurrent, finish } = readForLeaveSheet(
            '/api/rota/leave/requests/' + encodeURIComponent(t.id), trigger);
        try {
            const data = await loading;
            if (!isCurrent())
                return;
            t = { ...t, ...data.absence, balances: data.balances, shiftConflicts: data.shiftConflicts, teamOff: data.teamOff };
        }
        catch (e) {
            if (isCurrent()) {
                toast(errorText(e));
                // Wait for the button's async handler to re-enable it before giving focus back.
                if (hadFocus) requestAnimationFrame(() => {
                    if (isCurrent() && !trigger.disabled && document.activeElement === document.body)
                        trigger.focus({ preventScroll: true });
                });
            }
            return;
        }
        finally {
            finish();
        }
        const covered = check('legacy_opening', 'The historical days are already included in the opening used balance');
        const classification = select('absence_classification', [['', 'Choose original absence type'], ...Object.entries(TYPE).filter(([k]) => k !== 'legacy')], ''), why = input('classify_reason', '', { maxlength: 300, placeholder: 'Why this historical record is being reconciled' }), msg = message();
        const exceptionBox = el('div');
        const action = async (status, overrideReason) => { try {
            await api('PATCH', `/api/rota/leave/requests/${t.id}`, { status, ifVersion: t.version, kind: classification.value || undefined, coveredByOpening: covered.input.checked, ...(overrideReason ? { overrideBlocked: true, overrideReason } : {}) });
            await finishLeaveMutation(msg, token, origin, overrideReason ? 'Absence approved as an exception.' : `Absence ${status}.`);
        }
        catch (e) {
            if (!sheetIsOpen(msg)) return;
            if (e.code === 'leave_blocked' && status === 'approved' && !overrideReason) {
                msg.textContent = '';
                exceptionBox.replaceChildren(exceptionPanel(e, 'Approve anyway', (text) => action('approved', text)));
            }
            else
                msg.textContent = errorText(e);
        } };
        openSheet('Review absence', el('div', { class: 'sbody' }, el('h3', { text: t.name || TYPE[t.kind] }), note(`${TYPE[t.kind]} · ${span(t.from, t.to)}${t.fromTime ? ` · ${t.fromTime}–${t.toTime}` : ''} · ${STAT[t.status]}`), t.days.length ? note(chargeText(t.days)) : null, t.reason ? note(t.reason) : null, t.coveredByOpening ? note('Historical days are included in the opening used balance. If you cancel this record, reconcile the opening used figure separately; it cannot be refunded twice automatically.') : null, ...(t.balances || []).map(b => note(`${b.from} leave year: ${amount(b.available)} days available after pending requests.`)), t.teamOff ? teamOffPanel(t) : null, (t.shiftConflicts || []).length ? el('div', { class: 'leave-notice' }, el('b', { text: 'Assigned shifts need review' }), ...t.shiftConflicts.map(s => note(`${shortM(s.day)} · ${SITES[s.site] || s.site} · ${s.start}–${s.end}`)), note('Approval marks this absence on the rota. Existing assignments are retained for you to resolve.')) : null, t.kind === 'legacy' ? field('absence_classification', 'Classify existing time off', classification, true) : null, t.kind === 'legacy' ? covered.node : null, t.kind === 'legacy' && t.status === 'approved' ? field('classify_reason', 'Reason for reconciliation', why, true) : null, exceptionBox, msg, el('div', { class: 'sfoot' }, t.status === 'requested' ? ghost('Decline', () => action('declined')) : null, t.status === 'requested' ? btn('Approve', () => action('approved')) : null, t.kind === 'legacy' && t.status === 'approved' ? btn('Reconcile record', async () => { try {
            await api('PATCH', `/api/rota/leave/requests/${t.id}/classify`, { kind: classification.value, changeReason: why.value, coveredByOpening: covered.input.checked, ifVersion: t.version });
            await finishLeaveMutation(msg, token, origin);
        }
        catch (e) {
            if (sheetIsOpen(msg)) msg.textContent = errorText(e);
        } }) : null, t.status === 'approved' ? ghost('Cancel absence', () => action('cancelled')) : null, ['requested', 'approved'].includes(t.status) && t.kind !== 'legacy' && !t.coveredByOpening ? ghost('Change dates', (ev) => changeDates(t, ev.currentTarget)) : null)), { left: cancelLink(), trigger });
    }
    // Change the dates of a booked or requested absence (the owner's request, 18 Nov 2026): check the new dates (the
    // charge is worked out again, against the balance, blackouts and limits), then save. The person is emailed.
    function changeDates(t, trigger) {
        const from = input('change_from', t.from, { type: 'date' }), to = input('change_to', t.to, { type: 'date' });
        const portion = select('change_portion', [['1', 'Full days'], ['0.5', 'Half day']], t.fromTime ? '0.5' : '1');
        const fromTime = input('change_from_time', t.fromTime || '', { type: 'time' }), toTime = input('change_to_time', t.toTime || '', { type: 'time' });
        const firstDate = field('change_from', 'First day', from), lastDate = field('change_to', 'Last day', to);
        const timeFields = el('div', { class: 'sfields wide' }, field('change_from_time', 'Absence starts', fromTime), field('change_to_time', 'Absence ends', toTime));
        const layout = () => { const half = portion.value === '0.5'; timeFields.hidden = !half; lastDate.hidden = half; firstDate.classList.toggle('wide', half); firstDate.querySelector('label').textContent = half ? 'Day' : 'First day'; if (half) to.value = from.value; };
        const form = el('div', { class: 'sfields leave-request' }, field('change_portion', 'Length', portion, true), firstDate, lastDate, timeFields);
        const output = el('div', { 'aria-live': 'polite' }), exceptionBox = el('div'), msg = message();
        const fields = [from, to, portion, fromTime, toTime];
        const sheet = document.getElementById('sheet'), token = generation;
        const current = () => token === generation && form.isConnected && !sheet.hidden;
        let reviewed = null, exception = null, revision = 0, saving = false;
        const body = () => ({ portion: Number(portion.value), from: from.value, to: portion.value === '0.5' ? from.value : to.value, fromTime: portion.value === '0.5' ? fromTime.value : null, toTime: portion.value === '0.5' ? toTime.value : null, ...(exception ? { overrideBlocked: true, overrideReason: exception } : {}) });
        const clearReview = () => { reviewed = null; save.hidden = true; output.replaceChildren(); exceptionBox.replaceChildren(); msg.textContent = ''; };
        const reset = () => { revision++; exception = null; clearReview(); };
        const blocked = (e, mine) => {
            msg.textContent = '';
            exceptionBox.replaceChildren(exceptionPanel(e, 'Use these dates anyway', async (text) => {
                if (!current() || mine !== revision || saving) return;
                exception = text;
                await check();
            }));
        };
        const check = async () => {
            if (!current() || saving) return;
            const mine = ++revision, checked = body();
            clearReview();
            try {
                const r = await api('POST', `/api/rota/leave/requests/${t.id}/dates`, { ...checked, preview: true });
                if (!current() || mine !== revision) return;
                if (r.unchanged) { output.replaceChildren(note('Those are the dates it already has.')); return; }
                reviewed = { body: checked, days: r.days };
                output.replaceChildren(el('div', { class: 'leave-notice' }, el('b', { text: `New dates: ${span(r.from, r.to)}${checked.fromTime ? ` · ${checked.fromTime}–${checked.toTime}` : ''}` }),
                    note(t.kind === 'annual' ? (r.days.length ? `Uses ${chargeText(r.days)} (was ${t.days.length ? chargeText(t.days) : 'none'}).` : 'Uses no holiday allowance on these dates.') : `${TYPE[t.kind]}: no holiday allowance used.`),
                    r.shiftConflicts.length ? note(`${r.shiftConflicts.length} assigned ${r.shiftConflicts.length === 1 ? 'shift' : 'shifts'} on these dates will need changing on the rota.`) : null));
                save.hidden = false;
            } catch (e) {
                if (!current() || mine !== revision) return;
                if (e.code === 'leave_blocked' && !checked.overrideBlocked) blocked(e, mine);
                else msg.textContent = errorText(e);
            }
        };
        const checkButton = ghost('Check new dates', check);
        async function saveReviewed() {
            if (!reviewed || saving || !current()) return;
            const checked = reviewed;
            saving = true;
            fields.forEach(n => n.disabled = true);
            checkButton.disabled = true;
            save.setAttribute('aria-disabled', 'true');
            save.setAttribute('aria-busy', 'true');
            msg.textContent = 'Saving the reviewed dates…';
            try {
                await api('POST', `/api/rota/leave/requests/${t.id}/dates`, { ...checked.body, ifVersion: t.version, expectedCharges: checked.days });
                if (!current()) return;
                closeSheets();
                toast(`Dates changed.${t.name ? ` ${t.name.split(' ')[0]} has been told.` : ''}`);
                render();
            } catch (e) {
                if (!current()) return;
                if (e.code === 'leave_blocked' && !checked.body.overrideBlocked) {
                    clearReview();
                    blocked(e, ++revision);
                } else msg.textContent = errorText(e);
            } finally {
                saving = false;
                if (current()) {
                    fields.forEach(n => n.disabled = false);
                    checkButton.disabled = false;
                    save.removeAttribute('aria-disabled');
                    save.removeAttribute('aria-busy');
                }
            }
        }
        const save = btn('Save new dates', () => { void saveReviewed(); }, 'btn', { hidden: true });
        [from, to, portion, fromTime, toTime].forEach(n => { n.addEventListener('input', reset); n.addEventListener('change', reset); });
        portion.addEventListener('change', layout);
        layout();
        openSheet('Change dates', el('div', { class: 'sbody leave-request-body' }, el('h3', { text: t.name || TYPE[t.kind] }), note(`${TYPE[t.kind]} · now ${span(t.from, t.to)}${t.fromTime ? ` · ${t.fromTime}–${t.toTime}` : ''} · ${STAT[t.status]}`), form, output, exceptionBox, msg,
            note(`${t.name ? t.name.split(' ')[0] : 'They'}'ll be emailed the new dates. The old dates stay in the absence's history.`),
            el('div', { class: 'sfoot' }, checkButton, save)), { left: cancelLink(), trigger });
    }
    return { dashboard, admin, request, clear, review };
}
