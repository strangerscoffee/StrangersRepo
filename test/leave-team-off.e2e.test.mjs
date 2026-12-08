// Browser test: an admin reviewing a holiday request sees who else is off, overlapping and nearby kept apart, on a
// phone and an iPad in light and dark. Run with `npm run test:e2e`; SHOT_DIR=<dir> saves screenshots.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, SETUP_CODE } from './harness.mjs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
const { chromium } = createRequire(import.meta.url)('playwright');
let browser;

let srv, ADMIN, MGR;
const S = {}, ids = {};
const cookie = r => (r.headers.getSetCookie().find(c => /^sfbb_session=[\w-]/.test(c)) || '').split(';')[0];
async function call(method, path, body, session = ADMIN) {
    const r = await fetch(srv.base + '/api/' + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), cookie: session }, body: body ? JSON.stringify(body) : undefined });
    let data = {}; try { data = await r.json(); } catch {}
    return { status: r.status, data };
}
async function ok(method, path, body, session) { const r = await call(method, 'rota/leave/' + path, body, session); assert.equal(r.status, 200, JSON.stringify(r)); return r.data; }
async function user(name, role = 'staff') {
    const r = await call('POST', 'admin/users', { name, username: name.toLowerCase(), role, password: 'temporary-password' });
    ids[name] = r.data.user.id;
    const c = await fetch(srv.base + '/api/auth/change', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: name.toLowerCase(), password: 'temporary-password', newPassword: 'personal-password-' + name }) });
    return cookie(c);
}
async function book(session, from, to, extra = {}) {
    const body = { kind: 'annual', from, to, reason: 'Fixture note: planned leave', ...extra };
    const p = await ok('POST', 'preview', body, session);
    return (await ok('POST', 'requests', { ...body, requestKey: crypto.randomUUID(), expectedCharges: p.days }, session)).absence;
}

before(async () => {
    srv = await startServer({ writeLimit: 4000 });
    browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
    const r = await fetch(srv.base + '/api/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Leave Owner', username: 'owner', password: 'leave-owner-password', code: SETUP_CODE }) });
    ADMIN = cookie(r);
    await call('POST', 'db/set', { path: 'settings/main', data: { closedDays: [], units: [], opening: [], closing: [], weekly: [], hide: {}, info: {} } });
    for (const name of ['Alice', 'Beth', 'Carol', 'Dan']) S[name] = await user(name);
    MGR = await user('Manager', 'manager');
    const p = await ok('GET', 'admin');
    await ok('PUT', 'settings', { enabled: true, yearStart: '04-01', bankHolidayPolicy: 'credit-worked', limits: {}, ifVersion: p.version });
    for (const name of ['Alice', 'Beth', 'Carol', 'Dan']) await ok('PUT', 'allowances', { userId: ids[name], from: '2030-04-01', to: '2031-03-31', unit: 'days', entitlement: 25, carry: 0, openingUsed: 0, weekly: [1, 1, 1, 1, 1, 1, 1], excludedDates: [], bankHolidays: [], changeReason: 'Agreed entitlement', ifVersion: 0 });
});
after(async () => { await browser?.close(); await srv?.stop(); });

const layouts = [['compact', { width: 320, height: 680 }], ['phone', { width: 393, height: 852 }],
    ['iPad', { width: 1180, height: 820 }], ['desktop', { width: 1440, height: 950 }]];
async function checkCalendarMarkers(cal, width, word) {
    const legend = cal.locator('.tcal-legend');
    const clear = cal.locator('.tcal-day.req:not(.clash)').first();
    const clash = cal.locator('.tcal-day.clash').first();
    assert.match(await clear.getAttribute('aria-label'), new RegExp(word + ': nobody else off'));
    assert.match(await clash.getAttribute('aria-label'), new RegExp(word + ': Beth'));
    assert.equal(await cal.locator('.tcal-day:not(.req) .tcal-mark').count(), 0);
    for (const [cell, swatch, symbol] of [[clear,'req','•'],[clash,'clash','!']]) {
        const marker = cell.locator('.tcal-mark'), key = legend.locator(`i.${swatch} .tcal-mark`);
        assert.equal(await marker.isVisible(), width <= 420);
        assert.equal(await key.isVisible(), width <= 420);
        assert.equal(await marker.getAttribute('aria-hidden'), 'true');
        assert.equal(await marker.textContent(), symbol);
        assert.equal(await key.textContent(), symbol);
        assert.equal(await cell.locator('.tcal-req').isVisible(), width > 420);
        if (width <= 420) {
            const [m,b] = await Promise.all([marker.boundingBox(),cell.boundingBox()]);
            assert.ok(m.x>=b.x && m.x+m.width<=b.x+b.width+1 && m.y+m.height<=b.y+b.height+1, 'marker fits cell');
        }
    }
}

let asked;
for (const [label, viewport] of layouts) for (const scheme of ['light', 'dark']) test(`who else is off on a ${label} (${scheme})`, { timeout: 90000 }, async () => {
    if (!asked) {
        asked = await book(S.Alice, '2031-01-15', '2031-01-17');
        await book(ADMIN, '2031-01-16', '2031-01-20', { userId: ids.Beth, approved: true });
        await book(ADMIN, '2031-01-08', '2031-01-10', { kind: 'unpaid', userId: ids.Carol, approved: true });
        await book(ADMIN, '2031-01-20', '2031-01-21', { userId: ids.Dan, approved: true });
    }
    const ctx = await browser.newContext({ viewport, colorScheme: scheme, hasTouch: true, isMobile: viewport.width < 1024 });
    const [name, value] = ADMIN.split('=');
    await ctx.addCookies([{ name, value, url: srv.base }]);
    const page = await ctx.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    try {
        await page.goto(srv.base + '/rota/#requests');
        const card = page.locator(`[data-leave-request="${asked.id}"]`);
        await card.waitFor();
        await card.getByRole('button', { name: 'Review request', exact: true }).click();
        const panel = page.locator('#sheet section[aria-label="Who else is off"]');
        await panel.waitFor();
        const overlap = panel.locator('.team-off-group.overlap'), nearby = panel.locator('.team-off-group.nearby');
        assert.match(await overlap.innerText(), /1 person is already off on these dates/);
        assert.match(await overlap.innerText(), /Beth[\s\S]*Holiday · Thu 16 Jan – Mon 20 Jan[\s\S]*Overlaps Thu 16 Jan – Fri 17 Jan/);
        assert.doesNotMatch(await overlap.innerText(), /Carol|Dan/);
        const near = await nearby.innerText();
        assert.match(near, /Nearby, not overlapping/);
        assert.match(near, /Carol[\s\S]*Unpaid leave · Wed 8 Jan – Fri 10 Jan[\s\S]*Back 5 days before this starts/);
        assert.match(near, /Dan[\s\S]*Holiday · Mon 20 Jan – Tue 21 Jan[\s\S]*Starts 3 days after this ends/);
        await page.locator('#sheet').evaluate(s => Promise.all(s.getAnimations().map(a => a.finished.catch(() => {}))));
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        // The decision buttons are still there.
        await page.locator('#sheet').getByRole('button', { name: 'Approve', exact: true }).waitFor();
        if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, `team-off-${label}-${scheme}.png`), animations: 'disabled' });
        // The same people as a calendar: the request outlined, a week either side, tap a day for who's off.
        await panel.getByRole('button', { name: 'Calendar', exact: true }).click();
        const cal = panel.locator('.tcal');
        await cal.waitFor();
        assert.equal(await panel.locator('.team-off-list').isHidden(), true);
        assert.equal(await cal.locator('.tcal-day.req').count(), 3, 'Wed 15 – Fri 17 Jan requested');
        assert.equal(await cal.locator('.tcal-day.clash').count(), 2, 'Beth is off on two of them');
        await checkCalendarMarkers(cal, viewport.width, 'requested');
        assert.match(await cal.locator('.tcal-detail').innerText(), /Thursday 16 January · requested[\s\S]*Beth/);
        if (process.env.SHOT_DIR && scheme==='light' && ['phone','desktop'].includes(label)) {
            await cal.scrollIntoViewIfNeeded();
            await page.screenshot({ path: join(process.env.SHOT_DIR, `leave-clash-${label}.png`), animations: 'disabled' });
        }
        await cal.locator('.tcal-day[data-day="2031-01-09"]').click();
        assert.match(await cal.locator('.tcal-detail').innerText(), /Thursday 9 January[\s\S]*Carol[\s\S]*Unpaid leave/);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await cal.scrollIntoViewIfNeeded();
        await page.waitForTimeout(250);
        if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, `team-off-calendar-${label}-${scheme}.png`), animations: 'disabled' });
        // Back to the list for the next run (the choice is remembered on the device).
        await panel.getByRole('button', { name: 'List', exact: true }).click();
        assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
});

// Recording an absence for someone (the owner's request, 25 Nov 2026): the same who-else-is-off calendar, starting on
// the calendar and following the dates as they're chosen, before anything is saved.
for (const [label, viewport] of layouts) for (const scheme of ['light', 'dark']) test(`who else is off while recording an absence on a ${label} (${scheme})`, { timeout: 90000 }, async () => {
    if (!asked) {
        asked = await book(S.Alice, '2031-01-15', '2031-01-17');
        await book(ADMIN, '2031-01-16', '2031-01-20', { userId: ids.Beth, approved: true });
        await book(ADMIN, '2031-01-08', '2031-01-10', { kind: 'unpaid', userId: ids.Carol, approved: true });
        await book(ADMIN, '2031-01-20', '2031-01-21', { userId: ids.Dan, approved: true });
    }
    const ctx = await browser.newContext({ viewport, colorScheme: scheme, hasTouch: true, isMobile: viewport.width < 1024 });
    const [name, value] = ADMIN.split('=');
    await ctx.addCookies([{ name, value, url: srv.base }]);
    const page = await ctx.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    try {
        await page.goto(srv.base + '/rota/#leave-admin');
        const pick = page.locator('select[name="leave_employee"], #leave_employee').first();
        await pick.waitFor();
        await pick.selectOption({ label: 'Alice' });
        await page.getByRole('button', { name: 'Record absence', exact: true }).first().click();
        const sheet = page.locator('#sheet');
        await sheet.getByText('Record employee absence').first().waitFor();
        await sheet.locator('input[type="date"]').nth(0).fill('2031-01-15');
        await sheet.locator('input[type="date"]').nth(0).dispatchEvent('change');
        await sheet.locator('input[type="date"]').nth(1).fill('2031-01-17');
        await sheet.locator('input[type="date"]').nth(1).dispatchEvent('change');
        const cal = sheet.locator('.team-off-box .tcal');
        await cal.waitFor();
        await page.waitForFunction(() => document.querySelectorAll('#sheet .team-off-box .tcal-day.req').length === 3);
        assert.equal(await sheet.locator('.team-off-box .team-off-list').isHidden(), true, 'starts on the calendar');
        assert.equal(await cal.locator('.tcal-day.clash').count(), 2, 'Beth is off on two of the three chosen days');
        await checkCalendarMarkers(cal, viewport.width, 'chosen');
        assert.match(await cal.locator('.tcal-detail').innerText(), /Thursday 16 January · chosen[\s\S]*Beth[\s\S]*Holiday/);
        assert.match(await cal.locator('.tcal-day[data-day="2031-01-09"]').innerText(), /Carol/);
        assert.match(await cal.locator('.tcal-legend').innerText(), /Chosen[\s\S]*Chosen, others off[\s\S]*Holiday[\s\S]*Unpaid leave/);
        // The list says the same in words.
        await sheet.locator('.team-off-box').getByRole('button', { name: 'List', exact: true }).click();
        assert.match(await sheet.locator('.team-off-box .team-off-group.overlap').innerText(), /1 person is already off on the chosen dates[\s\S]*Beth/);
        await sheet.locator('.team-off-box').getByRole('button', { name: 'Calendar', exact: true }).click();
        // Nothing was saved, and the request can still be reviewed as before.
        await sheet.getByRole('button', { name: 'Review request', exact: true }).waitFor();
        await page.locator('#sheet').evaluate(s => Promise.all(s.getAnimations().map(a => a.finished.catch(() => {}))));
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        const box = await cal.boundingBox(), sheetBox = await sheet.locator('.sbody').first().boundingBox();
        assert.ok(box.x >= sheetBox.x - 1 && box.x + box.width <= sheetBox.x + sheetBox.width + 1, 'the calendar fits the sheet');
        await cal.scrollIntoViewIfNeeded();
        await page.waitForTimeout(250);
        if (process.env.SHOT_DIR) await page.screenshot({ path: join(process.env.SHOT_DIR, `record-team-off-${label}-${scheme}.png`), animations: 'disabled' });
        assert.deepEqual(errors, []);
    } finally { await ctx.close(); }
});

let pendingReviews;
async function openRequestQueue(device) {
    pendingReviews ??= [
        await book(S.Alice, '2031-02-10', '2031-02-10', { reason: 'Alice pending review' }),
        await book(S.Beth, '2031-02-14', '2031-02-14', { reason: 'Beth pending review' }),
    ];
    const viewport = layouts.find(([label]) => label === device)[1];
    const phone = device === 'phone';
    const ctx = await browser.newContext({ viewport, hasTouch: phone, isMobile: phone });
    const [name, value] = ADMIN.split('=');
    await ctx.addCookies([{ name, value, url: srv.base }]);
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const activate = locator => phone ? locator.tap() : locator.press('Enter');
    const nav = tab => page.locator(phone ? `#tabbar [data-rota-focus="tab:${tab}"]` : `#snav a[href="#${tab}"]`);
    const opener = record => page.locator(`[data-leave-request="${record.id}"]`).getByRole('button', { name: 'Review request', exact: true });
    try {
        await page.goto(srv.base + '/rota/');
        await activate(nav('requests'));
        await opener(pendingReviews[0]).waitFor();
        return { ctx, page, nav, opener, activate, errors, sheet: page.getByRole('dialog', { name: 'Review absence' }) };
    } catch (error) {
        await ctx.close();
        throw error;
    }
}

const reviewPath = record => '/api/rota/leave/requests/' + record.id;
async function holdReview(page, record, failure) {
    const received = Promise.withResolvers(), hold = Promise.withResolvers();
    const path = reviewPath(record), pattern = '**' + path;
    await page.route(pattern, async route => {
        if (route.request().method() !== 'GET') return route.fallback();
        const response = failure ? undefined : await route.fetch();
        received.resolve();
        await hold.promise;
        if (failure) await route.fulfill({ status: 500, json: { message: failure } });
        else await route.fulfill({ response });
    });
    return {
        received: received.promise,
        release: hold.resolve,
        async complete() {
            const completed = page.waitForResponse(response => response.url().endsWith(path) && response.request().method() === 'GET');
            hold.resolve();
            await (await completed).finished();
            // Let the response body and the review's continuation settle before checking the existing UI.
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            await page.unroute(pattern);
        },
    };
}

for (const device of ['phone', 'desktop']) {
    test(`a delayed absence review preserves the selected request on ${device}`, { timeout: 60000 }, async () => {
        const { ctx, page, opener, activate, errors, sheet } = await openRequestQueue(device);
        const [older, newer] = pendingReviews;
        const delayed = await holdReview(page, older);
        try {
            await activate(opener(older));
            await delayed.received;
            await activate(opener(newer));
            await sheet.getByRole('heading', { name: 'Beth', exact: true }).waitFor();
            const decline = sheet.getByRole('button', { name: 'Decline', exact: true });
            if (device === 'desktop') await decline.focus();

            await delayed.complete();
            const displayed = await sheet.locator('h3').innerText();
            const note = await sheet.innerText();
            const decision = Promise.withResolvers();
            await page.route('**/api/rota/leave/requests/*', async route => {
                if (route.request().method() !== 'PATCH') return route.fallback();
                decision.resolve({ path: new URL(route.request().url()).pathname, body: route.request().postDataJSON() });
                // Keep the sheet open after exercising the action and preserve the pending records for other tests.
                await route.fulfill({ status: 409, json: { message: 'Fixture decision was intercepted.' } });
            });
            const keptDecisionFocus = device === 'desktop' ? await decline.evaluate(button => button === document.activeElement) : undefined;
            await activate(decline);
            const attempted = await decision.promise;
            await sheet.getByRole('alert').filter({ hasText: 'Fixture decision was intercepted.' }).waitFor();
            await page.keyboard.press('Escape');
            await sheet.waitFor({ state: 'hidden' });
            const restoredFocus = device === 'desktop' ? await opener(newer).evaluate(button => button === document.activeElement) : undefined;
            assert.deepEqual({
                displayed,
                note: note.includes('Beth pending review'),
                path: attempted.path,
                status: attempted.body.status,
                keptDecisionFocus,
                restoredFocus,
            }, {
                displayed: 'Beth',
                note: true,
                path: reviewPath(newer),
                status: 'declined',
                keptDecisionFocus: device === 'desktop' ? true : undefined,
                restoredFocus: device === 'desktop' ? true : undefined,
            });
            assert.deepEqual(errors, []);
        } finally {
            delayed.release();
            await ctx.close();
        }
    });
}

test('a superseded absence review failure is silent and the current review can be retried', { timeout: 60000 }, async () => {
    const { ctx, page, nav, opener, activate, errors, sheet } = await openRequestQueue('desktop');
    const [older, newer] = pendingReviews;
    const staleMessage = 'The earlier review failed.';
    const currentMessage = 'The selected review failed. Try again.';
    const stale = await holdReview(page, older, staleMessage);
    const current = await holdReview(page, newer, currentMessage);
    const toast = page.locator('#toast');
    let movedFocus;
    try {
        await activate(opener(older));
        await stale.received;
        await opener(newer).focus();
        await page.keyboard.press('Enter');
        await current.received;
        await current.complete();
        await toast.filter({ hasText: currentMessage }).waitFor();
        await stale.complete();
        assert.equal(await toast.innerText(), currentMessage);
        assert.equal(await sheet.isVisible(), false);
        await page.waitForFunction(button => !button.disabled && button === document.activeElement, await opener(newer).elementHandle());

        await page.keyboard.press('Enter');
        await sheet.getByRole('heading', { name: 'Beth', exact: true }).waitFor();
        await page.keyboard.press('Escape');

        const movedMessage = 'The review failed after focus moved.';
        movedFocus = await holdReview(page, newer, movedMessage);
        await opener(newer).focus();
        await page.keyboard.press('Enter');
        await movedFocus.received;
        const holidays = nav('leave');
        await holidays.focus();
        await movedFocus.complete();
        await toast.filter({ hasText: movedMessage }).waitFor();
        assert.equal(await holidays.evaluate(link => link === document.activeElement), true);
        assert.deepEqual(errors, []);
    } finally {
        stale.release();
        current.release();
        movedFocus?.release();
        await ctx.close();
    }
});

test('a delayed absence review does not reopen a dismissed review on phone', { timeout: 60000 }, async () => {
    const { ctx, page, opener, activate, sheet } = await openRequestQueue('phone');
    const [older, newer] = pendingReviews;
    const delayed = await holdReview(page, older);
    try {
        await activate(opener(older));
        await delayed.received;
        await activate(opener(newer));
        await sheet.getByRole('heading', { name: 'Beth', exact: true }).waitFor();
        await activate(sheet.getByRole('button', { name: 'Cancel', exact: true }));
        await sheet.waitFor({ state: 'hidden' });
        await delayed.complete();
        assert.equal(await sheet.isVisible(), false);
        assert.equal(await opener(newer).isVisible(), true);
    } finally {
        delayed.release();
        await ctx.close();
    }
});

test('an absence review failure after navigation stays on the new page', { timeout: 60000 }, async () => {
    const { ctx, page, nav, opener, activate, sheet } = await openRequestQueue('desktop');
    const [older] = pendingReviews;
    const failure = 'The review from the previous page failed.';
    const delayed = await holdReview(page, older, failure);
    try {
        await activate(opener(older));
        await delayed.received;
        await activate(nav('leave'));
        await page.locator('#pageTitle', { hasText: 'Holidays' }).waitFor();
        await delayed.complete();
        assert.equal(await sheet.isVisible(), false);
        assert.equal(await page.locator('#toast').filter({ hasText: failure }).isVisible(), false);
    } finally {
        delayed.release();
        await ctx.close();
    }
});

test('a delayed absence review preserves an employee absence draft', { timeout: 60000 }, async () => {
    const { ctx, page, nav, activate } = await openRequestQueue('desktop');
    const [older] = pendingReviews;
    const delayed = await holdReview(page, older);
    try {
        await activate(nav('leave-admin'));
        const review = page.locator(`[data-absence="${older.id}"]`).getByRole('button', { name: 'Review', exact: true });
        await activate(review);
        await delayed.received;
        const record = page.getByRole('button', { name: 'Record absence', exact: true });
        await activate(record);
        const draft = page.getByRole('dialog', { name: 'Record employee absence' });
        const reason = draft.locator('#leave_reason');
        const typed = 'This draft belongs to the current sheet.';
        await reason.fill(typed);
        await delayed.complete();

        assert.equal(await draft.isVisible(), true);
        assert.equal(await reason.inputValue(), typed);
        assert.equal(await reason.evaluate(input => input === document.activeElement), true);
        await page.keyboard.press('Escape');
        assert.equal(await record.evaluate(button => button === document.activeElement), true);
    } finally {
        delayed.release();
        await ctx.close();
    }
});

test('opening and dismissing leave policy invalidates a delayed absence review', { timeout: 60000 }, async () => {
    const { ctx, page, nav, activate, sheet } = await openRequestQueue('desktop');
    const [older] = pendingReviews;
    const delayed = await holdReview(page, older);
    try {
        await activate(nav('leave-admin'));
        const review = page.locator(`[data-absence="${older.id}"]`).getByRole('button', { name: 'Review', exact: true });
        await activate(review);
        await delayed.received;
        await activate(page.getByRole('button', { name: 'Policy & limits', exact: true }));
        const policy = page.getByRole('dialog', { name: 'Leave policy and limits' });
        await policy.waitFor();
        await page.keyboard.press('Escape');
        await policy.waitFor({ state: 'hidden' });
        await delayed.complete();
        assert.equal(await sheet.isVisible(), false);

        await activate(review);
        await sheet.getByRole('heading', { name: 'Alice', exact: true }).waitFor();
    } finally {
        delayed.release();
        await ctx.close();
    }
});

test('a delayed absence decision preserves a newer review and its keyboard focus through refresh', { timeout: 60000 }, async () => {
    const { ctx, page, opener, activate, sheet, errors } = await openRequestQueue('desktop');
    const [older, newer] = pendingReviews;
    const received = Promise.withResolvers(), hold = Promise.withResolvers();
    const confirmation = page.locator('#toast').filter({ hasText: 'Absence approved.' });
    try {
        await page.route('**' + reviewPath(older), async route => {
            if (route.request().method() !== 'PATCH') return route.fallback();
            received.resolve();
            await hold.promise;
            await route.fulfill({ json: { absence: { ...older, status: 'approved' } } });
        });
        await activate(opener(older));
        await sheet.getByRole('heading', { name: 'Alice', exact: true }).waitFor();
        await activate(sheet.getByRole('button', { name: 'Approve', exact: true }));
        await received.promise;
        await page.keyboard.press('Escape');
        const newerOpener = opener(newer);
        const originalOpener = await newerOpener.elementHandle();
        await activate(newerOpener);
        const heading = sheet.getByRole('heading', { name: 'Beth', exact: true });
        await heading.waitFor();
        const approve = sheet.getByRole('button', { name: 'Approve', exact: true });
        await approve.focus();
        hold.resolve();
        await confirmation.waitFor();
        assert.equal(await heading.isVisible(), true);
        assert.equal(await approve.evaluate(button => button === document.activeElement), true);

        await page.keyboard.press('Escape');
        // A's success refreshes the queue when B's sheet closes, replacing B's original opener.
        await page.waitForFunction(button => !button.isConnected, originalOpener);
        await newerOpener.waitFor();
        assert.equal(await newerOpener.evaluate(button => button === document.activeElement), true);
        assert.deepEqual(errors, []);
    } finally {
        hold.resolve();
        await ctx.close();
    }
});
