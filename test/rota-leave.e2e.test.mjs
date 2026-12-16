import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { serverTimeIs, startServer, SETUP_CODE } from './harness.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');
let srv, browser, ADMIN, today, yearFrom, yearTo, holiday, bankDay, index = 0;
const cookieOf = r => (r.headers.getSetCookie().find(c => /^sfbb_session=[\w-]/.test(c)) || '').split(';')[0];
async function api(method, path, body, cookie = ADMIN) { const r = await fetch(srv.base + '/api/' + path, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined }); const data = await r.json(); assert.equal(r.status, 200, JSON.stringify(data)); return data; }
const addDays = (d, n) => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
async function user() { const name = 'Holiday Buyer ' + (++index), username = 'holiday.' + index; const u = (await api('POST', 'admin/users', { name, username, role: 'staff', password: 'temporary-holiday-password' })).user; const r = await fetch(srv.base + '/api/auth/change', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'temporary-holiday-password', newPassword: 'personal-holiday-password' }) }); assert.equal(r.status, 200); return { ...u, cookie: cookieOf(r) }; }
async function context(viewport, colorScheme, cookie, hasTouch = false) { const c = await browser.newContext({ viewport, colorScheme, hasTouch }); const [name, value] = cookie.split('='); await c.addCookies([{ name, value, url: srv.base }]); const page = await c.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message)); return { c, page, errors }; }
before(async () => {
    srv = await startServer({ writeLimit: 5000 });
    browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
    const r = await fetch(srv.base + '/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Holiday Admin', username: 'owner', password: 'holiday-admin-password', code: SETUP_CODE }) });
    ADMIN = cookieOf(r);
    today = (await api('GET', 'rota/me')).today;
    const y = Number(today.slice(0, 4)) - (today.slice(5) < '04-01' ? 1 : 0);
    yearFrom = y + '-04-01';
    yearTo = (y + 1) + '-03-31';
    holiday = addDays(today, 14);
    while ([0, 6].includes(new Date(holiday + 'T12:00:00Z').getUTCDay()))
        holiday = addDays(holiday, 1);
    const firstMay = Number(today.slice(0, 4)) + '-05-01';
    bankDay = firstMay;
    while (new Date(bankDay + 'T12:00:00Z').getUTCDay() !== 1)
        bankDay = addDays(bankDay, 1);
    if (bankDay > today)
        bankDay = today.slice(0, 4) + '-01-01';
    await api('PUT', 'rota/leave/settings', { enabled: true, yearStart: '04-01', bankHolidayPolicy: 'credit-worked', limits: {}, ifVersion: 0 });
});
after(async () => { await browser?.close(); await srv?.stop(); });
for (const [device, viewport] of [['smallphone', { width: 320, height: 740 }], ['phone', { width: 393, height: 852 }], ['portrait iPad', { width: 820, height: 1180 }], ['iPad', { width: 1180, height: 820 }], ['desktop', { width: 1440, height: 1000 }]])
    for (const colorScheme of ['light', 'dark'])
        test(`holiday management ${device} ${colorScheme}: individual allowance, half-day approval, rota calendar and bank-holiday lieu`, { timeout: 120000 }, async () => {
            const u = await user(), admin = await context(viewport, colorScheme, ADMIN), staff = await context(viewport, colorScheme, u.cookie);
            try {
                const p = admin.page;
                await p.goto(srv.base + '/rota/#leave-admin');
                await p.locator('#pageTitle', { hasText: 'Holiday management' }).waitFor();
                await p.locator('#leave_employee').selectOption(u.id);
                await p.getByRole('button', { name: 'Set up a leave year', exact: true }).click();
                await p.locator('#allow_from').fill(yearFrom);
                await p.locator('#allow_to').fill(yearTo);
                await p.locator('#allow_entitlement').fill('28');
                await p.locator('#allow_carry').fill('2');
                for (let i = 0; i < 7; i++)
                    await p.locator('#allow_week_' + i).fill(i < 5 ? '1' : '0');
                await p.locator('input[name="bankHolidayEligible"]').check();
                let lookupUnavailable = true;
                await p.route('**/api/rota/leave/bank-holidays?*', route => lookupUnavailable
                    ? route.fulfill({status:503,json:{code:'unavailable',message:'Government calendar unavailable; enter dates manually.'}})
                    : route.fulfill({ json: { region: 'England and Wales', holidays: [{ day: bankDay, title: 'Bank holiday fixture' }] } }));
                await p.getByRole('button', { name: 'Load England/Wales bank holidays', exact: true }).click();
                await p.locator('#sheet .smsg').filter({hasText:'Government calendar unavailable'}).waitFor();
                assert.equal(await p.locator('#conn').isVisible(),false,'an optional date feed failure must not mark the rota offline');
                assert.equal(await p.locator('#allow_entitlement').inputValue(),'28');
                assert.equal(await p.locator('#allow_banks').inputValue(),'');
                lookupUnavailable=false;
                await p.getByRole('button', { name: 'Load England/Wales bank holidays', exact: true }).click();
                await p.waitForFunction(day => document.getElementById('allow_banks')?.value === day, bankDay);
        assert.equal(await p.locator('#allow_banks').inputValue(), bankDay);
                await p.locator('#allow_reason').fill('Individual contract plus admin-approved exceptional carry-over');
                await p.getByRole('button', { name: 'Save allowance', exact: true }).click();
                await p.locator('#sheet').waitFor({ state: 'hidden' });
                const s = staff.page;
                await s.goto(srv.base + '/rota/#leave');
                await s.locator('#pageTitle', { hasText: 'Holidays' }).waitFor();
                await s.locator('.leave-stats .stat').first().waitFor();
                assert.match(await s.locator('.leave-stats .stat').first().innerText(), /29/);
                assert.equal(await s.locator('#snav a[href="#leave-admin"]').count(), 0);
                await s.getByRole('button', { name: 'Request leave', exact: true }).click();
                await s.locator('#leave_from').fill(holiday);
                await s.locator('#leave_to').fill(holiday);
                await s.locator('#leave_portion').selectOption('0.5');
                await s.locator('#leave_from_time').fill('09:00');
                await s.locator('#leave_to_time').fill('13:00');
                await s.locator('#leave_reason').fill('PRIVATE HOLIDAY NOTE <script>');
                await s.getByRole('button', { name: 'Review request', exact: true }).click();
                await s.getByRole('button', { name: 'Submit request', exact: true }).waitFor();
                assert.match(await s.locator('#sheet').innerText(), /0.5 days/);
                await s.getByRole('button', { name: 'Submit request', exact: true }).click();
                await s.locator('#sheet').waitFor({ state: 'hidden' });
                const d = await api('GET', 'rota/leave/dashboard', undefined, u.cookie), absence = d.absences.find(a => a.from === holiday);
                assert.equal(absence.days[0].amount, 0.5);
                assert.equal(d.balances[0].available, 28.5);
                await p.reload();
                await p.locator('[data-absence="' + absence.id + '"]').getByRole('button', { name: 'Review', exact: true }).click();
                await p.getByRole('button', { name: 'Approve', exact: true }).click();
                await p.locator('#sheet').waitFor({ state: 'hidden' });
                await s.reload();
                await s.locator('.leave-stats .stat').first().waitFor();
                assert.match(await s.locator('.leave-record[data-absence="' + absence.id + '"]').innerText(), /Approved/);
                const live = await api('GET', 'rota/week?start=' + addDays(holiday, -((new Date(holiday + 'T12:00:00Z').getUTCDay() + 6) % 7)));
                assert.ok(live.timeOff.some(t => t.id === absence.id && t.fromTime === '09:00'));
                await p.locator('#leave_employee').selectOption(u.id);
                await p.getByRole('button', { name: 'Bank holiday worked', exact: true }).click();
                await p.locator('#credit_day').fill(bankDay);
                await p.locator('#credit_reason').fill('Confirmed full-time employee worked this bank holiday');
                await p.locator('input[name="credit_worked"]').check();
                await p.getByRole('button', { name: 'Release one day', exact: true }).click();
                await p.locator('#sheet').waitFor({ state: 'hidden' });
                const after = await api('GET', 'rota/leave/dashboard', undefined, u.cookie);
                assert.equal(after.balances[0].available, 29.5);
                assert.equal(after.balances[0].total, 30);
                assert.equal(after.balances[0].bankHolidayReserved, 0);
                const layout = await s.evaluate(() => ({ overflow: document.documentElement.scrollWidth - innerWidth, targets: [...document.querySelectorAll('.leave-day,#pageAction button,.leave-calendar-head button')].filter(n => n.getClientRects().length).map(n => ({ w: n.getBoundingClientRect().width, h: n.getBoundingClientRect().height })) }));
                assert.equal(layout.overflow, 0);
                assert.ok(layout.targets.every(b => b.w >= 44 && b.h >= 44), JSON.stringify(layout));
                if (process.env.LEAVE_QA_DIR) {
                    await mkdir(process.env.LEAVE_QA_DIR, { recursive: true });
                    await s.screenshot({ path: `${process.env.LEAVE_QA_DIR}/${device}-${colorScheme}-staff.png`, fullPage: true });
                    await p.screenshot({ path: `${process.env.LEAVE_QA_DIR}/${device}-${colorScheme}-admin.png`, fullPage: true });
                }
                assert.deepEqual(admin.errors, []);
                assert.deepEqual(staff.errors, []);
            }
            catch (e) {
                if (process.env.LEAVE_QA_DIR) {
                    await mkdir(process.env.LEAVE_QA_DIR, { recursive: true });
                    await admin.page.screenshot({ path: `${process.env.LEAVE_QA_DIR}/${device}-${colorScheme}-failure.png`, fullPage: true });
                }
                throw e;
            }
            finally {
                await admin.c.close();
                await staff.c.close();
            }
        });
test('holiday dashboard and unsaved private note are erased when another employee signs in', { timeout: 60000 }, async () => {
    const a = await user(), b = await user();
    await api('PUT', 'rota/leave/allowances', { userId: a.id, from: yearFrom, to: yearTo, unit: 'days', entitlement: 23, weekly: [1, 1, 1, 1, 1, 0, 0], changeReason: 'Private test allowance', ifVersion: 0 });
    const x = await context({ width: 393, height: 852 }, 'light', a.cookie), page = x.page;
    try {
        await page.goto(srv.base + '/rota/#leave');
        await page.locator('.leave-stats').waitFor();
        await page.getByRole('button', { name: 'Request leave', exact: true }).click();
        await page.locator('#leave_reason').fill('PRIVATE UNSAVED HOLIDAY NOTE');
        await page.route('**/rota/', route => route.request().isNavigationRequest() ? route.abort('aborted') : route.continue());
        const [name, value] = b.cookie.split('=');
        await x.c.addCookies([{ name, value, url: srv.base }]);
        await page.evaluate(() => dispatchEvent(new Event('focus')));
        await page.waitForFunction(() => document.documentElement.hasAttribute('data-sc-session-locked') && !document.getElementById('page').textContent.trim() && !document.getElementById('sheet').textContent.trim());
        assert.equal(await page.locator('#leave_reason').count(), 0);
        assert.ok(!(await page.locator('body').innerText()).includes('PRIVATE UNSAVED HOLIDAY NOTE'));
        assert.ok(await page.evaluate(() => Object.values(localStorage).every(v => !v.includes('PRIVATE UNSAVED HOLIDAY NOTE'))));
    }
    finally {
        await x.c.close();
    }
});
test('team calendar shows approved holiday names and blackout labels, never private absence details', { timeout: 60000 }, async () => {
    const a = await user(), b = await user();
    for (const u of [a, b])
        await api('PUT', 'rota/leave/allowances', { userId: u.id, from: yearFrom, to: yearTo, unit: 'days', entitlement: 25, weekly: [1, 1, 1, 1, 1, 0, 0], changeReason: 'Calendar test allowance', ifVersion: 0 });
    const body = { userId: a.id, kind: 'annual', from: holiday, to: holiday, reason: 'PRIVATE ANNUAL NOTE', approved: true };
    const preview = await api('POST', 'rota/leave/preview', body);
    await api('POST', 'rota/leave/requests', { ...body, expectedCharges: preview.days, requestKey: crypto.randomUUID() });
    await api('POST', 'rota/leave/requests', { userId: a.id, kind: 'sick', from: addDays(holiday, 1), to: addDays(holiday, 1), reason: 'PRIVATE MEDICAL REASON', approved: true, requestKey: crypto.randomUUID() });
    await api('POST', 'rota/leave/requests', { userId: a.id, kind: 'unpaid', from: addDays(holiday, 2), to: addDays(holiday, 2), reason: 'PRIVATE UNPAID REASON', approved: true, requestKey: crypto.randomUUID() });
    const blocked = addDays(holiday, 3), admin = await context({ width: 393, height: 852 }, 'light', ADMIN), staff = await context({ width: 393, height: 852 }, 'light', b.cookie);
    try {
        await admin.page.goto(srv.base + '/rota/#leave-admin');
        await admin.page.getByRole('button', { name: 'Add blackout dates', exact: true }).click();
        await admin.page.locator('#block_from').fill(blocked);
        await admin.page.locator('#block_to').fill(blocked);
        // A preset reason or a custom one: "Custom reason…" shows the box to type it.
        assert.equal(await admin.page.locator('#block_title').isVisible(), false);
        await admin.page.locator('#block_reason').selectOption('custom');
        await admin.page.locator('#block_title').fill('Peak trading');
        await admin.page.getByRole('button', { name: 'Add blackout', exact: true }).click();
        await admin.page.locator('#sheet').waitFor({ state: 'hidden' });
        const s = staff.page;
        await s.goto(srv.base + '/rota/#leave');
        // Phones open on Days; the month grid is one tap away.
        await s.locator('.leave-views button', { hasText: 'Month' }).click();
        await s.locator('.leave-calendar').waitFor();
        // Each month loads before it's drawn: wait for it, so a quick second tap can't skip past the month wanted.
        for (let i = 0; i < 2 && !await s.locator('[data-leave-day="' + blocked + '"]').count(); i++) {
            const first = await s.locator('[data-leave-day]').first().getAttribute('data-leave-day');
            await s.getByRole('button', { name: 'Next month', exact: true }).click();
            await s.waitForFunction((was) => document.querySelector('[data-leave-day]')?.dataset.leaveDay !== was, first);
        }
        const holidayCell=s.locator('[data-leave-day="'+holiday+'"]');
        assert.ok((await holidayCell.getAttribute('aria-label')).includes(a.name));
        await holidayCell.click();
        assert.ok((await s.locator('#sheet').innerText()).includes(a.name));
        await s.locator('#sheet').getByRole('button',{name:'Cancel',exact:true}).click();
        // Holiday and unpaid leave are told apart by colour and by words (the day's label and sheet), never by colour alone.
        assert.ok(await holidayCell.locator('.leave-person.holiday').count() >= 1);
        const unpaidCell = s.locator('[data-leave-day="' + addDays(holiday, 2) + '"]');
        assert.ok(await unpaidCell.locator('.leave-person.unpaid').count() >= 1);
        assert.match(await unpaidCell.getAttribute('aria-label'), /on unpaid leave/);
        await unpaidCell.click();
        assert.match(await s.locator('#sheet').innerText(), /Unpaid leave/);
        await s.locator('#sheet').getByRole('button',{name:'Cancel',exact:true}).click();
        if (process.env.SHOT_DIR) await s.locator('.leave-calendar-panel').screenshot({ path: process.env.SHOT_DIR + '/leave-calendar-unpaid.png' });
        assert.ok(!(await s.locator('body').innerText()).includes('PRIVATE ANNUAL NOTE'));
        assert.ok(!(await s.locator('body').innerText()).includes('PRIVATE MEDICAL REASON'));
        assert.ok(!(await s.locator('body').innerText()).includes('PRIVATE UNPAID REASON'));
        const day = s.locator('[data-leave-day="' + blocked + '"]');
        // The reason is on the day itself, and blackout days look different from full ones.
        assert.match(await day.innerText(), /Peak trading/);
        assert.match(await day.getAttribute('class'), /blackout/);
        assert.doesNotMatch(await day.getAttribute('class'), /\bfull\b/);
        await day.click();
        assert.match(await s.locator('#sheet').innerText(), /Peak trading/);
        assert.equal(await s.locator('#sheet').getByRole('button', { name: 'No holiday this day', exact: true }).isDisabled(), true, 'the button says why');
    }
    finally {
        await admin.c.close();
        await staff.c.close();
    }
});
test('an admin can approve holiday on a blackout day as an exception, giving a reason', { timeout: 60000 }, async () => {
    const a = await user();
    await api('PUT', 'rota/leave/allowances', { userId: a.id, from: yearFrom, to: yearTo, unit: 'days', entitlement: 25, weekly: [1, 1, 1, 1, 1, 1, 1], changeReason: 'Exception test allowance', ifVersion: 0 });
    const day = addDays(holiday, 21), body = { kind: 'annual', from: day, to: day };
    const preview = await api('POST', 'rota/leave/preview', body, a.cookie);
    await api('POST', 'rota/leave/requests', { ...body, expectedCharges: preview.days, requestKey: crypto.randomUUID() }, a.cookie);
    await api('POST', 'rota/leave/blocks', { from: day, to: day, title: 'Christmas', site: null });
    for (const [viewport, scheme] of [[{ width: 393, height: 852 }, 'dark'], [{ width: 1180, height: 820 }, 'light']]) {
        const x = await context(viewport, scheme, ADMIN);
        try {
            await x.page.goto(srv.base + '/rota/#leave-admin');
            const row = x.page.locator('.leave-record', { hasText: a.name });
            await row.getByRole('button', { name: 'Review', exact: true }).click();
            await x.page.locator('#sheet').getByRole('button', { name: 'Approve', exact: true }).click();
            const panel = x.page.locator('#sheet .leave-notice.override');
            await panel.waitFor();
            assert.match(await panel.innerText(), /Christmas/);
            // A reason is needed before going ahead.
            await panel.getByRole('button', { name: 'Approve anyway', exact: true }).click();
            assert.match(await panel.innerText(), /Say why/);
            if (process.env.SHOT_DIR) await x.page.screenshot({ path: `${process.env.SHOT_DIR}/leave-exception-${scheme}.png` });
            if (scheme === 'light') {
                await panel.locator('#override_reason').fill('Booked before Christmas was blocked');
                await panel.getByRole('button', { name: 'Approve anyway', exact: true }).click();
                await x.page.locator('#sheet').waitFor({ state: 'hidden' });
            } else await x.page.locator('#sheet').getByRole('button', { name: 'Cancel', exact: true }).click();
        }
        finally {
            await x.c.close();
        }
    }
    const events = (await api('GET', 'rota/leave/events?userId=' + a.id)).events;
    assert.ok(events.some(e => e.action === 'approved' && JSON.parse(e.data).overrideBlocked?.reason === 'Booked before Christmas was blocked'));
});
test('an admin can edit a blackout from Holiday management', { timeout: 60000 }, async () => {
    const day = addDays(holiday, 40);
    await api('POST', 'rota/leave/blocks', { from: day, to: day, title: 'Staff training', site: null });
    for (const [viewport, scheme] of [[{ width: 393, height: 852 }, 'dark'], [{ width: 1180, height: 820 }, 'light']]) {
        const x = await context(viewport, scheme, ADMIN);
        try {
            await x.page.goto(srv.base + '/rota/#leave-admin');
            const row = x.page.locator('.lrow', { hasText: scheme === 'dark' ? 'Staff training' : 'Year-end stocktake' });
            await row.getByRole('button', { name: 'Edit', exact: true }).click();
            const sheet = x.page.locator('#sheet');
            if (scheme === 'dark') {
                assert.equal(await sheet.locator('#block_reason').inputValue(), 'Staff training');
                assert.equal(await sheet.locator('#block_from').inputValue(), day);
                await sheet.locator('#block_to').fill(addDays(day, 2));
                await sheet.locator('#block_reason').selectOption('custom');
                await sheet.locator('#block_title').fill('Year-end stocktake');
                if (process.env.SHOT_DIR) await x.page.screenshot({ path: `${process.env.SHOT_DIR}/leave-edit-blackout-${scheme}.png` });
                await sheet.getByRole('button', { name: 'Save changes', exact: true }).click();
                await sheet.waitFor({ state: 'hidden' });
            } else {
                // A custom reason opens on "Custom reason…" with its words in the box.
                assert.equal(await sheet.locator('#block_reason').inputValue(), 'custom');
                assert.equal(await sheet.locator('#block_title').inputValue(), 'Year-end stocktake');
                if (process.env.SHOT_DIR) await x.page.screenshot({ path: `${process.env.SHOT_DIR}/leave-edit-blackout-${scheme}.png` });
                await sheet.getByRole('button', { name: 'Cancel', exact: true }).click();
            }
        } finally { await x.c.close(); }
    }
    const b = (await api('GET', 'rota/leave/admin')).blocks.find(b => b.title === 'Year-end stocktake');
    assert.deepEqual([b.from, b.to, b.version], [day, addDays(day, 2), 2]);
});
test('on a phone, Days and People show who is off with each whole stretch of leave; the choice is remembered', { timeout: 60000 }, async () => {
    const a = await user(), calendarToday = (await api('GET', 'rota/me')).today, start = addDays(calendarToday, 2);
    const calendarClock = Date.parse(calendarToday + 'T12:00:00Z');
    await api('POST', 'rota/leave/requests', { userId: a.id, kind: 'unpaid', from: start, to: addDays(start, 2), reason: 'PRIVATE STRETCH REASON', approved: true, requestKey: crypto.randomUUID() });
    for (const [viewport, scheme] of [[{ width: 393, height: 852 }, 'dark'], [{ width: 320, height: 740 }, 'light']]) {
        const x = await context(viewport, scheme, ADMIN);
        try {
            await x.page.clock.setFixedTime(calendarClock);
            await serverTimeIs(x.page, calendarClock);
            await x.page.goto(srv.base + '/rota/#leave');
            const days = x.page.locator('.leave-list-panel');
            await days.waitFor();
            assert.equal(await x.page.locator('.leave-views button[aria-pressed="true"]').innerText(), 'Days');
            const first = x.page.locator('#leave-d-' + start + ' .leave-row', { hasText: a.name });
            assert.match(await first.innerText(), /Unpaid/);
            assert.ok(!/day \d of/.test(await first.innerText()), 'the first day shows the whole stretch');
            assert.match(await x.page.locator('#leave-d-' + addDays(start, 1) + ' .leave-row', { hasText: a.name }).innerText(), /day 2 of 3/);
            assert.match(await x.page.locator('#leave-d-' + addDays(start, 2) + ' .leave-row', { hasText: a.name }).innerText(), /last day/);
            await x.page.locator('.leave-views button', { hasText: 'People' }).click();
            const card = x.page.locator('.leave-person-card', { hasText: a.name });
            await card.waitFor();
            assert.match(await card.innerText(), /3 days/);
            // Filters: Holiday hides unpaid leave.
            await x.page.getByRole('button', { name: 'Holiday', exact: true }).click();
            // Wait for the selected filter and for the old card to be removed.
            await x.page.locator('#page[aria-busy="false"]').waitFor();
            await x.page.getByRole('button', { name: 'Holiday', exact: true, pressed: true }).waitFor();
            await card.waitFor({ state: 'detached' });
            assert.ok(!(await x.page.locator('body').innerText()).includes('PRIVATE STRETCH REASON'));
            assert.equal(await x.page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, 'no sideways scroll');
            await x.page.reload();
            await x.page.locator('.leave-list-panel').waitFor();
            assert.equal(await x.page.locator('.leave-views button[aria-pressed="true"]').innerText(), 'People', 'remembered on this device');
        } finally { await x.c.close(); }
    }
});

for (const [label, viewport] of [['phone', { width: 393, height: 852 }], ['desktop', { width: 1440, height: 1000 }]]) {
    test('loaded Holiday filters and views work without another fetch on ' + label + ', but a new month still refreshes', { timeout: 45000 }, async () => {
        const member = await user(), calendarToday = (await api('GET', 'rota/me')).today, start = addDays(calendarToday, 2);
        const fixedNow = Date.parse(calendarToday + 'T12:00:00Z');
        await api('POST', 'rota/leave/requests', { userId: member.id, kind: 'unpaid', from: start, to: addDays(start, 2), approved: true, requestKey: crypto.randomUUID() });
        const { c, page, errors } = await context(viewport, 'light', ADMIN, label === 'phone');
        const allowFailure = Promise.withResolvers(), monthRequest = Promise.withResolvers();
        try {
            await page.clock.setFixedTime(fixedNow);
            await serverTimeIs(page, fixedNow);
            await page.addInitScript(() => localStorage.setItem('sc.rota.leaveView', 'days'));
            await page.goto(srv.base + '/rota/#leave');
            await page.locator('.leave-list-panel').waitFor();
            assert.equal(await page.getByRole('button', { name: 'Request leave', exact: true }).evaluate(el => el.hasAttribute('data-w')), true);
            let requests = 0, hold = false;
            const pattern = /\/api\/rota\/leave\/(dashboard|calendar)(\?|$)/;
            const refuse = async route => {
                requests++;
                if (hold) { monthRequest.resolve(); await allowFailure.promise; }
                await route.fulfill({ status: 503, json: { message: 'Holiday data temporarily unavailable' } });
            };
            await page.route(pattern, refuse);

            await page.getByRole('button', { name: 'People', exact: true }).press('Enter');
            const person = page.locator('.leave-person-card', { hasText: member.name });
            await person.or(page.locator('#page .load-error')).waitFor({ timeout: 3500 });
            if (process.env.SHOT_DIR) {
                if (await person.count()) await person.evaluate(el => el.scrollIntoView({ block: 'center' }));
                await page.screenshot({ path: process.env.SHOT_DIR + '/loaded-holidays-people-' + label + '.png', animations: 'disabled' });
            }
            assert.equal(await person.count(), 1, 'the loaded calendar stays usable when a refresh would fail');
            const chip = page.getByRole('button', { name: 'Holiday', exact: true });
            await chip.press('Enter');
            await page.getByRole('button', { name: 'Holiday', exact: true, pressed: true }).waitFor({ timeout: 3000 });
            await person.waitFor({ state: 'detached' });
            assert.equal(await chip.evaluate(el => el === document.activeElement), true, 'keyboard focus stays on the filter');
            await page.getByRole('button', { name: 'Month', exact: true }).press('Enter');
            await page.getByRole('group', { name: 'Holiday calendar' }).waitFor({ timeout: 3000 });
            await page.getByRole('button', { name: 'People', exact: true }).click();
            await page.getByRole('button', { name: 'Holiday', exact: true, pressed: true }).waitFor();
            assert.equal(requests, 0, 'view and filter changes need no network calls');

            hold = true;
            const picker = page.locator('.leave-calendar-panel .period-nav input[type=date]');
            const month = await picker.inputValue();
            await page.getByRole('button', { name: 'Next month', exact: true }).click();
            await monthRequest.promise;
            // The prior panel is still visible during the fetch, but must not relabel its data.
            await page.getByRole('button', { name: 'Days', exact: true }).dispatchEvent('click');
            await page.getByRole('button', { name: 'People', exact: true, pressed: true }).waitFor();
            assert.equal(await picker.inputValue(), month);
            allowFailure.resolve();
            await page.locator('#page .load-error').waitFor({ timeout: 3500 });
            assert.ok(requests > 0, 'moving to an unloaded month refreshes from the server');
            await page.unroute(pattern, refuse);
            assert.ok(await page.locator('body').evaluate(el => el.classList.contains('offline')), 'the genuine read failure shows the offline state');
            const retry = page.getByRole('button', { name: 'Try again', exact: true });
            if (label === 'phone') await retry.tap({ timeout: 3000 });
            else await retry.click({ timeout: 3000 });
            await picker.waitFor();
            assert.notEqual(await picker.inputValue(), month, 'a successful retry displays the fresh month');
            assert.deepEqual(errors, []);
        } finally { allowFailure.resolve(); await c.close(); }
    });
}

test('staff Holidays loads the calendar alongside balances and ignores late results after leaving', { timeout: 45000 }, async () => {
    const member = await user(), { c, page, errors } = await context({ width: 393, height: 852 }, 'light', member.cookie);
    const firstResult = Promise.withResolvers(), release = Promise.withResolvers();
    let first = true;
    await page.route('**/api/rota/leave/dashboard', async route => {
        if (!first) return route.continue();
        first = false;
        const response = await route.fetch();
        firstResult.resolve();
        await release.promise;
        await route.fulfill({ response });
    });
    try {
        const calendar = page.waitForResponse(response => new URL(response.url()).pathname === '/api/rota/leave/calendar');
        await page.goto(srv.base + '/rota/#leave');
        await firstResult.promise;
        assert.equal((await calendar).status(), 200, 'the calendar can finish while the balance request is still awaiting delivery');
        await page.evaluate(() => { location.hash = 'profile'; });
        await page.locator('body[data-page="profile"] #page[aria-busy="false"]').waitFor();
        const delivered = page.waitForResponse(response => new URL(response.url()).pathname === '/api/rota/leave/dashboard');
        release.resolve();
        await (await delivered).finished();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await page.locator('#pageTitle').textContent(), 'My profile');
        assert.equal(await page.locator('#pageAction').getByRole('button', { name: 'Request leave' }).count(), 0);
        await page.evaluate(() => { location.hash = 'leave'; });
        await page.locator('.leave-calendar-panel').waitFor();
        assert.equal(await page.locator('#pageTitle').textContent(), 'Holidays');
        assert.deepEqual(errors, []);
    } finally { release.resolve(); await c.close(); }
});

test('a direct staff Holidays visit loads its data alongside its assets after verification', { timeout: 45000 }, async () => {
    const member = await user(), { c, page } = await context({ width: 393, height: 852 }, 'light', member.cookie);
    let captured = Promise.withResolvers(), release = Promise.withResolvers();
    const assetStarted = Promise.withResolvers(), abortAsset = Promise.withResolvers();
    const paths = [];
    page.on('request', request => paths.push(new URL(request.url()).pathname));
    await page.route('**/api/auth/me', async route => {
        const result = await route.fetch();
        captured.resolve();
        await release.promise;
        await route.fulfill({ response: result });
    });
    await page.route(/\/rota\/leave\.js(?:\?|$)/, async route => {
        assetStarted.resolve();
        await abortAsset.promise;
        await route.abort();
    }, { times: 1 });
    try {
        const style = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/rota/leave.css'));
        const balance = page.waitForResponse(response => new URL(response.url()).pathname === '/api/rota/leave/dashboard');
        const calendar = page.waitForResponse(response => new URL(response.url()).pathname === '/api/rota/leave/calendar');
        await page.goto(srv.base + '/rota/#leave', { waitUntil: 'domcontentloaded' });
        await captured.promise;
        const isLeaveRequest = path => path.startsWith('/api/rota/leave/') || /\/rota\/leave\.(js|css)$/.test(path);
        assert.ok(!paths.some(isLeaveRequest), 'the route waits for session verification');
        release.resolve();
        await assetStarted.promise;
        for (const response of await Promise.all([style, balance, calendar])) assert.equal(response.status(), 200);
        assert.equal(await page.locator('#page').getAttribute('aria-busy'), 'true');
        abortAsset.resolve();
        const retry = page.getByRole('button', { name: 'Try again' });
        await retry.waitFor();
        assert.equal(paths.filter(path => path.endsWith('/rota/leave.js')).length, 1);
        await retry.click();
        await page.locator('.leave-calendar-panel').waitFor();
        assert.equal(paths.filter(path => path.endsWith('/rota/leave.js')).length, 2);
        assert.ok(!paths.some(path => /\/rota\/(planner|sickness)\.(js|css)$/.test(path)));
        assert.ok(!paths.includes('/api/rota/me'));

        captured = Promise.withResolvers();
        release = Promise.withResolvers();
        paths.length = 0;
        await page.reload();
        await captured.promise;
        await page.evaluate(() => { location.hash = 'profile'; });
        release.resolve();
        await page.locator('body[data-page="profile"] #page[aria-busy=false]').waitFor();
        assert.equal(await page.locator('#pageTitle').textContent(), 'My profile');
        assert.ok(!paths.some(isLeaveRequest), 'a superseded startup skips holiday assets and data');
        assert.ok(!paths.includes('/api/rota/me'));
    } finally { abortAsset.resolve(); release.resolve(); await c.close(); }
});

for (const width of [393, 1440])
    test(`change dates at ${width}px cannot save a late review for edited dates`, { timeout: 25000 }, async () => {
        const member = await user(), first = addDays(holiday, 3), reviewedDay = addDays(holiday, 4), finalDay = addDays(holiday, 5);
        const { absence } = await api('POST', 'rota/leave/requests', { userId: member.id, kind: 'unpaid', from: first, to: first, approved: true, requestKey: crypto.randomUUID() });
        const { c, page } = await context({ width, height: 880 }, 'light', ADMIN, width < 400);
        let announce, release, completed;
        const caught = new Promise(resolve => { announce = resolve; });
        const held = new Promise(resolve => { release = resolve; });
        const delivered = new Promise(resolve => { completed = resolve; });
        const exchanges = [];
        try {
            const routePath = '/api/rota/leave/requests/' + absence.id + '/dates';
            await page.route('**' + routePath, async route => {
                const body = route.request().postDataJSON();
                exchanges.push(body);
                if (exchanges.length === 1) { announce(); await held; }
                try { await route.continue(); } finally { if (exchanges.length === 1) completed(); }
            });
            await page.goto(srv.base + '/rota/#leave-admin');
            await page.locator('#leave_employee').selectOption(member.id);
            await page.locator(`[data-absence="${absence.id}"]`).getByRole('button', { name: 'Review', exact: true }).click();
            await page.locator('#sheet').getByRole('button', { name: 'Change dates', exact: true }).click();
            const from = page.locator('#change_from'), to = page.locator('#change_to');
            const sheet = page.locator('#sheet'), check = sheet.getByRole('button', { name: 'Check new dates' }), save = sheet.getByRole('button', { name: 'Save new dates' });
            await from.fill(reviewedDay);
            await to.fill(reviewedDay);
            await check.click();
            await caught;
            await from.fill(finalDay);
            await to.fill(finalDay);
            release();
            await delivered;
            await page.waitForFunction(() => ![...document.querySelectorAll('#sheet button')].find(b => b.textContent === 'Check new dates')?.disabled);
            if (process.env.SHOT_DIR) await page.screenshot({ path: process.env.SHOT_DIR + '/rota-date-review-' + width + '.png' });
            assert.equal(await save.isVisible(), false, 'the old preview must not unlock saving edited dates');
            assert.equal(await sheet.locator('.leave-notice').count(), 0);
            assert.deepEqual(exchanges.map(x => [x.from, x.to, x.preview]), [[reviewedDay, reviewedDay, true]]);
            await check.click();
            await save.waitFor();
            await save.click();
            await sheet.waitFor({ state: 'hidden' });
            assert.deepEqual(exchanges.map(x => [x.from, x.to, x.preview === true]), [[reviewedDay, reviewedDay, true], [finalDay, finalDay, true], [finalDay, finalDay, false]]);
            const fresh = await api('GET', 'rota/leave/requests/' + absence.id);
            assert.equal(fresh.absence.from, finalDay);
        } finally { release(); await c.close(); }
    });

test('a stale blackout review cannot offer an exception for a changed leave date', { timeout: 25000 }, async () => {
    const member = await user(), first = addDays(holiday, 6), next = addDays(holiday, 7);
    const { absence } = await api('POST', 'rota/leave/requests', { userId: member.id, kind: 'unpaid', from: first, to: first, approved: true, requestKey: crypto.randomUUID() });
    const { c, page } = await context({ width: 393, height: 852 }, 'light', ADMIN, true);
    let notify, release;
    const started = new Promise(resolve => { notify = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const seen = [];
    try {
        await page.route('**/api/rota/leave/requests/' + absence.id + '/dates', async route => {
            seen.push(route.request().postDataJSON());
            notify();
            await held;
            await route.fulfill({ status: 409, json: { code: 'leave_blocked', message: 'Synthetic date blocked', blocked: [{ day: next, reasons: ['Fixture only'] }] } });
        });
        await page.goto(srv.base + '/rota/#leave-admin');
        await page.locator('#leave_employee').selectOption(member.id);
        await page.locator(`[data-absence="${absence.id}"]`).getByRole('button', { name: 'Review', exact: true }).click();
        const sheet = page.locator('#sheet');
        await sheet.getByRole('button', { name: 'Change dates', exact: true }).click();
        await page.locator('#change_to').fill(next);
        await sheet.getByRole('button', { name: 'Check new dates' }).click();
        await started;
        await page.locator('#change_to').fill(addDays(next, 1));
        release();
        await page.waitForFunction(() => ![...document.querySelectorAll('#sheet button')].find(b => b.textContent === 'Check new dates')?.disabled);
        assert.equal(await sheet.getByRole('button', { name: 'Use these dates anyway' }).count(), 0);
        assert.equal(await sheet.getByRole('button', { name: 'Save new dates' }).isVisible(), false);
        assert.deepEqual(seen.map(b => b.preview), [true]);
    } finally { release(); await c.close(); }
});

test('a held date save submits once and does not close a different sheet', { timeout: 25000 }, async () => {
    const member = await user(), first = addDays(holiday, 8), next = addDays(holiday, 9);
    const { absence } = await api('POST', 'rota/leave/requests', { userId: member.id, kind: 'unpaid', from: first, to: first, approved: true, requestKey: crypto.randomUUID() });
    const { c, page } = await context({ width: 1440, height: 960 }, 'light', ADMIN);
    let announce, release;
    const started = new Promise(resolve => { announce = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    const saves = [];
    const path = '/api/rota/leave/requests/' + absence.id + '/dates';
    try {
        await page.route('**' + path, async route => {
            const body = route.request().postDataJSON();
            if (body.preview) return route.continue();
            saves.push(body);
            announce();
            await held;
            return route.fulfill({ status: 200, json: { absence: { id: absence.id } } });
        });
        await page.goto(srv.base + '/rota/#leave-admin');
        await page.locator('#leave_employee').selectOption(member.id);
        await page.locator(`[data-absence="${absence.id}"]`).getByRole('button', { name: 'Review', exact: true }).click();
        const sheet = page.locator('#sheet');
        await sheet.getByRole('button', { name: 'Change dates', exact: true }).click();
        await page.locator('#change_to').fill(next);
        const check = sheet.getByRole('button', { name: 'Check new dates' }), save = sheet.getByRole('button', { name: 'Save new dates' });
        await check.click();
        await save.waitFor();
        await save.focus();
        await save.press('Enter');
        await started;
        assert.equal(await save.evaluate(node => document.activeElement === node), true, 'save keeps keyboard focus');
        assert.equal(await save.getAttribute('aria-busy'), 'true');
        assert.match(await sheet.locator('.smsg').innerText(), /Saving the reviewed dates/);
        assert.equal(await page.locator('#change_to').isDisabled(), true);
        assert.equal(await check.isDisabled(), true);
        assert.equal(await save.isDisabled(), true);
        await save.evaluate(node => { node.click(); });
        await sheet.getByRole('button', { name: 'Cancel', exact: true }).click();
        await page.getByRole('button', { name: 'Policy & limits' }).click();
        await sheet.getByRole('heading', { name: 'Leave policy and limits' }).waitFor();
        const returned = page.waitForResponse(r => r.url().endsWith(path) && r.request().postDataJSON()?.preview !== true);
        release();
        const response = await returned;
        await response.finished();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        assert.equal(await sheet.getByRole('heading', { name: 'Leave policy and limits' }).isVisible(), true);
        assert.deepEqual(saves.map(b => [b.from, b.to, b.expectedCharges]), [[first, next, []]]);
    } finally { release(); await c.close(); }
});

test('an ordinary date save refusal keeps the valid review available for retry', { timeout: 25000 }, async () => {
    const member = await user(), first = addDays(holiday, 10), next = addDays(holiday, 11);
    const { absence } = await api('POST', 'rota/leave/requests', { userId: member.id, kind: 'unpaid', from: first, to: first, approved: true, requestKey: crypto.randomUUID() });
    const { c, page } = await context({ width: 393, height: 852 }, 'light', ADMIN, true);
    const saves = [];
    try {
        await page.route('**/api/rota/leave/requests/' + absence.id + '/dates', async route => {
            const body = route.request().postDataJSON();
            if (body.preview) return route.continue();
            saves.push(body);
            if (saves.length === 1) return route.fulfill({ status: 422, json: { code: 'fixture_refused', message: 'Could not save these dates. Try again.' } });
            return route.continue();
        });
        await page.goto(srv.base + '/rota/#leave-admin');
        await page.locator('#leave_employee').selectOption(member.id);
        await page.locator(`[data-absence="${absence.id}"]`).getByRole('button', { name: 'Review', exact: true }).click();
        const sheet = page.locator('#sheet');
        await sheet.getByRole('button', { name: 'Change dates', exact: true }).click();
        await page.locator('#change_to').fill(next);
        const save = sheet.getByRole('button', { name: 'Save new dates' });
        await sheet.getByRole('button', { name: 'Check new dates' }).click();
        await save.click();
        await sheet.locator('.smsg').filter({ hasText: 'Could not save these dates' }).waitFor();
        assert.equal(await page.locator('#change_to').inputValue(), next);
        assert.equal(await save.isEnabled(), true);
        await save.click();
        await sheet.waitFor({ state: 'hidden' });
        assert.equal(saves.length, 2);
        assert.deepEqual(saves[1], saves[0], 'the retry saves the very same dates and charges');
    } finally { await c.close(); }
});

for (const [device, viewport] of [['phone', { width: 393, height: 852 }], ['desktop', { width: 1440, height: 1000 }]]) for (const operation of ['submission', 'cancellation']) {
    test(`a slow leave ${operation} preserves a newer draft on ${device}`, { timeout: 60000 }, async () => {
        const employee = await user();
        await api('PUT', 'rota/leave/allowances', { userId: employee.id, from: yearFrom, to: yearTo, unit: 'days', entitlement: 25, weekly: [1, 1, 1, 1, 1, 0, 0], changeReason: 'Leave submission fixture', ifVersion: 0 });
        const { c, page, errors } = await context(viewport, 'light', employee.cookie, device === 'phone');
        const release = Promise.withResolvers();
        const committed = Promise.withResolvers();
        try {
            const cancellation = operation === 'cancellation';
            let absence;
            if (cancellation) {
                const draft = { kind: 'annual', from: holiday, to: holiday };
                const preview = await api('POST', 'rota/leave/preview', draft, employee.cookie);
                ({ absence } = await api('POST', 'rota/leave/requests', { ...draft, expectedCharges: preview.days, requestKey: crypto.randomUUID() }, employee.cookie));
            }
            let attempts = 0;
            await page.route('**/api/rota/leave/requests' + (cancellation ? '/' + absence.id : ''), async route => {
                if (cancellation && ++attempts === 1) {
                    await route.fulfill({ status: 409, json: { code: 'conflict', message: 'Try cancelling again.' } });
                    return;
                }
                try {
                    const response = await route.fetch();
                    assert.equal(response.status(), 200);
                    committed.resolve((await response.json()).absence.id);
                    await release.promise;
                    await route.fulfill({ response });
                } catch (error) {
                    committed.reject(error);
                }
            });
            await page.goto(srv.base + '/rota/#leave');
            const request = page.getByRole('button', { name: 'Request leave', exact: true });
            const sheet = page.locator('#sheet');
            if (cancellation) {
                await page.locator(`[data-absence="${absence.id}"]`).getByRole('button', { name: 'Cancel', exact: true }).click();
                const cancelLeave = sheet.getByRole('button', { name: 'Cancel leave', exact: true });
                await cancelLeave.click();
                await sheet.getByText('Try cancelling again.', { exact: true }).waitFor();
                await cancelLeave.click();
            } else {
                await request.click();
                await sheet.locator('#leave_from').fill(holiday);
                await sheet.locator('#leave_to').fill(holiday);
                await sheet.getByRole('button', { name: 'Review request', exact: true }).click();
                await sheet.getByRole('button', { name: 'Submit request', exact: true }).click();
            }
            const saved = await committed.promise;

            const cancel = sheet.getByRole('button', { name: 'Cancel', exact: true });
            await cancel.click();
            await request.click();
            const note = sheet.locator('#leave_reason');
            await note.fill('The next leave draft');
            await note.focus();
            const success = page.getByText(cancellation ? 'Leave cancelled.' : 'Request sent for admin approval.', { exact: true });
            release.resolve();
            await success.waitFor();
            assert.equal(await sheet.evaluate(element => element.hidden), false, 'the earlier success must leave the later sheet open');
            assert.equal(await note.inputValue(), 'The next leave draft');
            assert.equal(await note.evaluate(element => element === document.activeElement), true);

            // Closing the newer draft refreshes the dashboard. The keyboard must stay on its
            // opener even while the updated balance is still on its way.
            const resume = Promise.withResolvers();
            await page.route('**/api/rota/leave/dashboard', async route => {
                await resume.promise;
                await route.continue();
            }, { times: 1 });
            try {
                const refreshing = page.waitForRequest('**/api/rota/leave/dashboard');
                await cancel.click();
                await refreshing;
                assert.equal(await request.and(page.locator(':focus')).count(), 1, 'Request leave keeps focus during the refresh');
            } finally { resume.resolve(); }
            await page.locator('#page[aria-busy="false"]').waitFor();
            await page.locator(`[data-absence="${saved}"]`).getByText(cancellation ? 'Cancelled' : 'Pending', { exact: true }).waitFor();
            const available = page.locator('.leave-stats .stat').filter({ hasText: 'Available to book' });
            assert.equal(await available.locator('b').textContent(), cancellation ? '25' : '24');
            assert.equal(await request.evaluate(element => element === document.activeElement), true);
            assert.deepEqual(errors, []);
        } finally {
            release.resolve();
            await c.close();
        }
    });
}
