import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir } from "node:fs/promises";
import { after, before, test } from "node:test";
import { SETUP_CODE, serverTimeIs, startServer } from "./harness.mjs";

const { chromium, webkit } = createRequire(import.meta.url)("playwright");
const day = new Intl.DateTimeFormat("en-CA", { timeZone:"Europe/London", year:"numeric", month:"2-digit", day:"2-digit" }).format(new Date());
const stamp = Date.parse(day + "T08:00:00Z");
const yesterday = new Date(stamp - 864e5).toISOString().slice(0,10);
const startDate = new Date(stamp - 12 * 864e5).toISOString().slice(0,10);
let server, browser, owner, staff;
const cookieOf = response => response.headers.getSetCookie().find(cookie => cookie.startsWith("sfbb_session=")).split(";")[0];
async function post(path, data, cookie = owner) {
  const response = await fetch(server.base + path, {
    method: "POST", headers: { "content-type": "application/json", cookie: cookie || "" }, body: JSON.stringify(data),
  });
  assert.ok(response.ok, await response.clone().text());
  return response;
}
const set = (path, data) => post("/api/db/set", { path, data });

before(async () => {
  server = await startServer({ vars: { COOKIE_DOMAIN: "" } });
  browser = process.env.UI_BROWSER === "webkit" ? await webkit.launch() :
    await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  owner = cookieOf(await post("/api/auth/setup", { code: SETUP_CODE, name: "Test Owner", username: "owner", password: "owner-test-password" }));
  await post("/api/admin/users", { name: "Sam Patel", username: "sam", role: "staff", password: "initial-test-password" });
  staff = cookieOf(await post("/api/auth/change", { username: "sam", password: "initial-test-password", newPassword: "new-test-password" }));
  await set("settings/main", {
    units: [{ id: "f1", name: "Counter fridge", kind: "fridge" }, { id: "f2", name: "Prep freezer", kind: "freezer" }],
    opening: [{ id: "sink", t: "Check the handwash station" }], closing: [{ id: "bins", t: "Empty the bins" }],
    closedDays: [], weekly: [], startDate, startSet: true,
  });
  await set("days/"+yesterday, { date: yesterday, opening: { items: { sink: true } } });
  await set("cleaning/espresso", { name: "Deep-clean espresso machine", freq: "daily", lastAt: stamp - 3 * 864e5 });
});
after(async () => { await browser?.close(); await server?.stop(); });

for (const [width, height] of [[390, 844], [1440, 900]]) {
  test(`Today keeps the next action, reminders and signature accessible at ${width}px`, async t => {
    await post("/api/db/delete", { path: "days/" + day });
    const context = await browser.newContext({
      viewport: { width, height }, hasTouch: width < 1024, isMobile: width < 1024, reducedMotion: "reduce",
    });
    try {
      const [name, value] = staff.split("=");
      await context.addCookies([{ name, value, url: server.base }]);
      const page = await context.newPage();
      await page.clock.setFixedTime(stamp);
      await serverTimeIs(page, stamp);
      await page.goto(server.base + "/?site=roastery#day");
      await page.locator("#dayAlerts .alert").nth(1).waitFor();
      const work = page.locator("#dayProgressCard"), fridge = work.locator("#t_f1"), freezer = work.locator("#t_f2");
      assert.equal(await work.locator("#units input").count(), 2);
      assert.equal(await page.locator("#t_f1").count(), 1);
      assert.match(await work.innerText(), /Counter fridge[\s\S]*5°C or below/);
      const panel = await work.boundingBox(), alerts = await page.locator("#dayAlerts").boundingBox();
      if (width < 1024) {
        const input = await fridge.boundingBox(), dock = await page.locator(".staff-workspaces-dock").boundingBox();
        assert.ok(input.y >= 0 && input.y + input.height <= dock.y);
        assert.ok(alerts.y >= panel.y + panel.height);
      } else assert.ok(alerts.x >= panel.x + panel.width);
      await work.getByRole("button", { name: "Temps: to do. Go to it", exact: true }).click();
      assert.equal(await page.evaluate(() => scrollY), 0);
      assert.ok(await fridge.evaluate(input => input === document.activeElement));
      await fridge.fill("4.");
      await fridge.evaluate(input => { input.setSelectionRange(1, 1); renderDay(); });
      assert.deepEqual(await fridge.evaluate(input => [input === document.activeElement, input.value, input.selectionStart]), [true, "4.", 1]);

      await fridge.fill("12"); await fridge.blur();
      await work.locator("#tempAdvice .advice").waitFor();
      assert.match(await work.locator("#tempAdvice").innerText(), /Counter fridge is out of range/);
      await fridge.fill("4.2"); await fridge.blur();
      await freezer.fill("-19"); await freezer.press("Tab");
      await work.getByRole("checkbox", { name: "Check the handwash station", exact: true }).waitFor();
      assert.ok(await page.evaluate(() => document.activeElement !== document.body),
        "the Tab destination remains focused when live data advances the task");
      const openingDone = work.locator("#openFoot button");
      await openingDone.focus(); await page.keyboard.press("Enter");
      await work.getByRole("checkbox", { name: "Empty the bins", exact: true }).waitFor();
      assert.ok(await work.locator("#closeCard > .sec").evaluate(button => button === document.activeElement));
      const closingDone = work.locator("#closeFoot button");
      await closingDone.focus(); await page.keyboard.press("Enter");
      const sign = work.getByRole("button", { name: /Sign off as Sam/ });
      await sign.waitFor();
      assert.ok(await sign.evaluate(button => button === document.activeElement));
      await page.waitForFunction(() => S.days[S.date]?.closing?.items?.bins === true);
      assert.equal(await page.evaluate(() => !!S.days[S.date]?.signed), false);
      await sign.click();
      await work.locator("#signCard.done").waitFor();
      assert.match(await work.locator("#signCard").innerText(), /By Sam Patel/);
      await page.reload();
      await work.locator("#signCard.done").waitFor();
      // The reloaded page can already show the signature while its saved queue is replaying.
      await t.waitFor(async () => {
        const record = (await (await post("/api/db/get", { path: "days/" + day })).json()).data;
        assert.equal(record?.temps?.f1?.am?.v, 4.2);
        assert.equal(record.temps.f2?.am?.v, -19);
        assert.equal(record.opening?.items?.sink, true);
        assert.equal(record.closing?.items?.bins, true);
        assert.equal(record.signed?.name, "Sam Patel");
      }, { timeout: 10000, interval: 150 });
    } finally {
      await context.close();
    }
  });
}

test("Diary day and week calendars fill compact layouts and support direct date entry", async () => {
  const monday = new Date(stamp);
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  const currentWeek = monday.toISOString().slice(0,10);
  // Include both sides of a Sunday-to-Monday boundary at the turn of a year.
  for (const [width, today = day, weekStart = currentWeek] of [
    [320], [390], [768, "2027-01-03", "2026-12-28"], [820, "2027-01-04", "2027-01-04"], [1024], [1440],
  ]) {
    const todayStamp = Date.parse(today + "T08:00:00Z");
    const previousDay = new Date(todayStamp - 864e5).toISOString().slice(0,10);
    const context = await browser.newContext({
      viewport: { width, height: 844 }, isMobile: width < 1024, hasTouch: width < 1024, reducedMotion: "reduce",
    });
    try {
      const [name, value] = staff.split("=");
      await context.addCookies([{ name, value, url: server.base }]);
      const page = await context.newPage();
      await page.clock.setFixedTime(todayStamp);
      await serverTimeIs(page, todayStamp);
      const checkLayout = async picker => {
        const { track, input, previous, next, left, right } = await picker.evaluate(group => {
          const rect = el => el.getBoundingClientRect().toJSON();
          const head = rect(document.getElementById("pagehead"));
          return { track: rect(group), input: rect(group.querySelector("input")), previous: rect(group.firstElementChild),
            next: rect(group.lastElementChild), left: head.left, right: head.right };
        });
        assert.ok(previous.width >= 44 && previous.height >= 44 && next.width >= 44 && next.height >= 44);
        assert.ok(previous.right < input.left && input.right < next.left && input.height >= 44);
        if (width < 1024) {
          assert.ok(Math.abs(track.left - left) <= 1 && Math.abs(track.right - right) <= 1,
            `the complete switcher aligns with both content edges at ${width}px`);
        } else assert.ok(track.width < right - left && track.right <= right + 1);
      };

      await page.goto(server.base + "/?site=roastery#day");
      const dayGroup = page.locator("#dayCtl"), dayInput = dayGroup.locator("input");
      await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
      await checkLayout(dayGroup);
      await dayGroup.getByRole("button", { name: "Previous day" }).click();
      assert.equal(await dayInput.inputValue(), previousDay);
      await dayGroup.getByRole("button", { name: "Next day" }).click();
      assert.equal(await dayInput.inputValue(), today);
      assert.equal(await dayGroup.getByRole("button", { name: "Next day" }).isDisabled(), true);

      await page.locator('[data-diary-nav="week"]:visible').first().click();
      await page.locator('[data-panel="week"][aria-busy="false"]').waitFor();
      const weekGroup = page.locator("#weekCtl"), weekInput = weekGroup.locator("input");
      await checkLayout(weekGroup);
      if (process.env.SHOT_DIR && [390, 820, 1440].includes(width)) {
        await mkdir(process.env.SHOT_DIR,{recursive:true});
        await page.evaluate(()=>window.scrollTo(0,0));
        await page.screenshot({path:`${process.env.SHOT_DIR}/staff-diary-calendar-${width}.png`,animations:"disabled"});
      }
      assert.equal(await weekInput.inputValue(), weekStart);
      await weekInput.fill("2025-12-31");
      assert.equal(await weekInput.inputValue(), "2025-12-29");
      await weekInput.blur();
      assert.match(await page.locator("#weekDateLabel").innerText(), /29 Dec 2025.+4 Jan 2026/);
      const label = await page.locator("#weekDateLabel").boundingBox(), icon = await weekGroup.locator("[data-calendar-display] svg").boundingBox();
      const field = await weekGroup.locator("[data-calendar-field]").boundingBox();
      assert.ok(label.x >= field.x && label.x + label.width <= field.x + field.width + 1);
      assert.ok(label.y >= field.y && label.y + label.height <= field.y + field.height + 1);
      assert.ok(icon.x + icon.width <= label.x + 1 || label.x + label.width <= icon.x + 1);
      await weekGroup.getByRole("button", { name: "Next week" }).click();
      assert.equal(await weekInput.inputValue(), "2026-01-05");
      await weekGroup.getByRole("button", { name: "Previous week" }).click();
      assert.equal(await weekInput.inputValue(), "2025-12-29");
      await weekInput.fill(today);
      assert.equal(await weekInput.inputValue(), weekStart);
      assert.equal(await weekGroup.getByRole("button", { name: "Next week" }).isDisabled(), true);
    } finally {
      await context.close();
    }
  }
});

test("Records and More keep keyboard focus visible inside their cards", async () => {
  for(const [width,height] of [[320,700],[390,844],[1440,900]]) {
    const context=await browser.newContext({viewport:{width,height},isMobile:width<1024,hasTouch:width<1024,reducedMotion:"reduce"});
    try {
      const [name,value]=staff.split("=");
      await context.addCookies([{name,value,url:server.base}]);
      const page=await context.newPage();
      await page.goto(server.base+"/?site=roastery#day");
      await page.locator('[data-panel="day"][aria-busy="false"]').waitFor();
      for(const route of ["records","more"]) {
        if(width<1024) await page.locator(`#tabbar [data-diary-nav="${route}"]`).click();
        else await page.evaluate(next=>{ location.hash=next; },route);
        await page.locator(`[data-panel="${route}"][aria-busy="false"]`).waitFor();
        const rowSelector=route==="records" ? "#recordsHub .lrow" : '#moreHub a.lrow[href$="#sick"]';
        const rows=page.locator(rowSelector);
        await rows.first().waitFor();
        for(const position of route==="records" ? [0,-1] : [0]) {
          // Switch to keyboard modality and use the active DOM in one browser task.
          // A live subscription can replace a row between resolving a locator and focusing it.
          await page.keyboard.press("Tab");
          const {before,focus}=await page.evaluate(({rowSelector,position})=>{
            const current=()=>[...document.querySelectorAll(rowSelector)].at(position);
            const row=current();
            row.focus();
            const before={active:row===document.activeElement,visible:row.matches(":focus-visible"),tabIndex:row.tabIndex};
            renderNav();
            const el=current();
            const css=getComputedStyle(el), clip=el.closest(".list"), b=el.getBoundingClientRect(), c=clip.getBoundingClientRect();
            const focus={visible:el===document.activeElement && el.matches(":focus-visible"),active:document.activeElement?.outerHTML.slice(0,120),inert:!!el.closest("[inert]"),
              style:css.outlineStyle,width:parseFloat(css.outlineWidth),offset:parseFloat(css.outlineOffset),overflow:getComputedStyle(clip).overflow,
              fillsCard:Math.abs(b.left-c.left)<=1 && Math.abs(b.right-c.right)<=1};
            return {before,focus};
          },{rowSelector,position});
          assert.deepEqual(before,{active:true,visible:true,tabIndex:0},`keyboard focus enters the ${route} control at ${width}px`);
          assert.ok(focus.visible && focus.style==="solid" && focus.width>=2 && focus.offset<=-focus.width,
            `focus ring must be inside the ${route} card at ${width}px: ${JSON.stringify(focus)}`);
          assert.ok(focus.overflow==="hidden" && focus.fillsCard,"retain the existing card clipping and row width");
        }
        if(process.env.SHOT_DIR && width!==320) {
          await mkdir(process.env.SHOT_DIR,{recursive:true});
          await rows.first().focus();
          if(route==="records") await page.evaluate(()=>window.scrollTo(0,0));
          await page.screenshot({path:`${process.env.SHOT_DIR}/staff-${route}-focus-${width}.png`,animations:"disabled"});
        }
      }
    } finally { await context.close(); }
  }
});
