import {test} from 'node:test';
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
import {startServer, SETUP_CODE} from './harness.mjs';

const {chromium} = createRequire(import.meta.url)('playwright');

test('People reads authorised rota data, switches days locally and opens the real editors without writing', {timeout:150000}, async t => {
  const server = await startServer({vars:{ROTA_HOST:""}});
  let browser;
  t.after(async () => { await browser?.close(); await server.stop(); });
  const setup = await fetch(server.base + "/api/auth/setup", {method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({code:SETUP_CODE, name:"Example Admin", username:"schedule-owner", password:"test-schedule-password"})});
  assert.ok(setup.ok);
  const cookie = setup.headers.getSetCookie().find(line => /^sfbb_session=[\w-]/.test(line)).split(";")[0];
  const api = async (path, body) => {
    const response = await fetch(server.base + "/api/rota/" + path, {method: !body ? "GET" : path === "leave/settings" ? "PUT" : "POST",
      headers: {cookie,"content-type":"application/json"},body:JSON.stringify(body)});
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result));
    return result;
  };
  const {today,user} = await api("me");
  const {days} = await api("week?start=" + today);
  const another = days.find(day => day !== today);
  await api("leave/settings", {enabled:true, yearStart:"04-01", bankHolidayPolicy:"credit-worked", limits:{}, ifVersion:0});
  await api("shifts", {day:today, site:"office", start:"08:00", end:"12:00", breakMins:0, userId:user.id});
  const {shift} = await api("shifts", {day:another, site:"office", start:"12:00", end:"16:00", breakMins:0});
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  const context = await browser.newContext({viewport:{width:393,height:850},colorScheme:"dark",locale:"en-GB"});
  const [name,value] = cookie.split("=");
  await context.addCookies([{name,value,url:server.base}]);
  const page = await context.newPage(), errors = [], writes = [], weeks = [];
  page.setDefaultTimeout(30000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", req => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith("/api/rota/") && req.method() !== "GET") writes.push(path);
    if (path === "/api/rota/week") weeks.push(path);
  });
  const schedule = async () => {
    await page.goto(server.base + "/admin#schedule");
    await page.locator("#peopleSchedule").waitFor();
  };
  const embedded = page.frameLocator('#psPlannerFrame');
  const waitSheet = async title => {
    await embedded.locator('#sheet:not([hidden]) #sheetTitle').filter({hasText:title}).waitFor();
  };
  const checkDayNames = async buttons => {
    const names = await buttons.evaluateAll(days => days.map(button => {
      const words = text => text.toLowerCase().replace(/[\s,]/g, "");
      return [words(button.getAttribute("aria-label")), words(button.innerText)];
    }));
    assert.equal(names.length, 7);
    for (const [name, visible] of names) assert.ok(name.startsWith(visible), name + " includes " + visible);
  };
  await schedule();
  assert.match(await page.locator(".ps-day:not(.ps-hide)").innerText(), /Example Admin/);
  for (const width of [320,393,690,820,1024,1180,1440]) {
    await page.setViewportSize({width,height:850});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), String(width));
    assert.ok(await page.locator(".ps-tabs").evaluate(el => el.scrollWidth <= el.clientWidth), "tabs fit at " + width);
    const panel = await page.locator(".ps-panel:first-child").boundingBox();
    const summary = await page.locator(".ps-summary").boundingBox();
    if (width === 1440) assert.ok(summary.x >= panel.x + panel.width);
    if (width < 820) assert.ok(summary.y >= panel.y + panel.height);
    await checkDayNames(page.locator(".ps-week button"));
    assert.equal(await page.locator(".ps-week button[tabindex='0']").count(),1);
    assert.equal(await page.locator(".ps-summary progress").getAttribute("value"),"1");
    assert.equal(await page.locator(".ps-summary progress").getAttribute("max"),"2");
    assert.ok((await page.locator(".ps-gap").getAttribute("href")).endsWith("#schedule/week/"+another+"/shift/"+shift.id));
    if (process.env.SHOTS) await page.screenshot({path:process.env.SHOTS + "/people-" + width + ".png"});
  }
  await page.setViewportSize({width:393,height:850});
  const lastDay = days[6];
  await page.locator('.ps-week [data-id="' + lastDay + '"]').click();
  await page.locator("#psPlan").click();
  const selectedDate = embedded.locator('[data-move-day][aria-pressed=true]');
  await selectedDate.waitFor();
  assert.equal(await selectedDate.getAttribute("data-move-day"),lastDay);
  await checkDayNames(embedded.locator(".wday[data-move-day]"));
  await embedded.locator('[data-move-day="' + today + '"]').click();
  await page.waitForURL(url => url.hash === "#schedule/week/" + today);
  await page.reload();
  await selectedDate.waitFor();
  assert.equal(await selectedDate.getAttribute("data-move-day"),today);
  await schedule();
  const reads = weeks.length;
  await page.locator(".ps-week [aria-pressed=true]").focus();
  for (const [key, day] of [["Home",days[0]],["ArrowLeft",days[6]],["ArrowRight",days[0]],["End",days[6]]]) {
    await page.keyboard.press(key);
    assert.equal(await page.locator(".ps-week :focus[aria-pressed=true]").getAttribute("data-id"),day);
    assert.equal(await page.locator(".ps-day:not(.ps-hide)").getAttribute("data-ps-day"),day);
  }
  const empty = days.find(day => day !== today && day !== another);
  await page.locator('.ps-week [data-id="' + empty + '"]').click();
  assert.ok((await page.locator(".ps-day:not(.ps-hide) .ps-empty a").getAttribute("href")).endsWith("#schedule/week/"+empty+"/add"));
  await page.locator("[data-act=ps-filter][data-id=working]").click();
  assert.ok(await page.locator(".ps-filter-bar").isVisible());
  await page.locator("[data-act=ps-clear]").click();
  assert.equal(await page.locator(".ps-week :focus").getAttribute("data-id"),empty);
  assert.ok(await page.locator(".ps-filter-bar").isHidden());
  await page.locator('.ps-week [data-id="' + today + '"]').click();
  await page.getByRole("button",{name:/Open shifts 1/}).click();
  assert.equal(await page.locator(".ps-day:not(.ps-hide)").count(),1);
  assert.match(await page.locator(".ps-day:not(.ps-hide)").innerText(),/Open shift/);
  await page.getByRole("button",{name:/Open shifts 1/}).click();
  assert.match(await page.locator(".ps-day:not(.ps-hide)").innerText(),/Example Admin/);
  await page.locator('.ps-week [data-id="' + another + '"]').click();
  assert.match(await page.locator(".ps-day:not(.ps-hide)").innerText(), /Open shift/);
  assert.equal(weeks.length, reads);
  assert.ok((await page.locator("#psAdd").getAttribute("href")).endsWith("#schedule/week/"+another+"/add"));
  assert.equal(new URL(await page.locator("#psAdd").getAttribute("href"),page.url()).origin,server.base);
  await page.locator(".ps-day:not(.ps-hide) .ps-row").click();
  await waitSheet("Open shift");
  assert.equal(new URL(page.url()).hash,"#schedule/week/" + another);

  await schedule();
  let attempts = 0;
  await page.route("**/admin/rota-planner", async route => {
    if (++attempts === 1) return route.fulfill({status:503,contentType:"text/plain",body:"Unavailable"});
    await route.continue();
  });
  await page.locator("#psAdd").click();
  await page.getByRole("button",{name:"Try again",exact:true}).click();
  await waitSheet("New shift");
  assert.equal(attempts,2);
  await page.unroute("**/admin/rota-planner");
  await page.locator("#psPlannerFrame:not([aria-hidden])").waitFor();
  assert.equal(await page.locator("#sc-session-shield").isVisible(),false);
  assert.equal(await embedded.locator("#appbar").isVisible(),false);
  assert.equal(await embedded.locator("#tabbar").isVisible(),false);
  for (const width of [1440,1024,393,320]) {
    await page.setViewportSize({width,height:814});
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const rect = await page.locator("#psPlannerFrame").boundingBox();
    const dock = await page.locator("#tabBar").boundingBox();
    assert.ok(rect.y + rect.height <= (dock?.y ?? 814) + 1, "Planner fits above the dock at "+width);
    assert.ok(await embedded.locator("html").evaluate(el=>el.scrollWidth<=el.clientWidth+1), "No overflow at "+width);
    if (process.env.SHOTS) await page.screenshot({path:process.env.SHOTS + "/planner-shift-" + width + ".png"});
  }
  await page.goBack();
  await page.locator("#peopleSchedule").waitFor();
  assert.equal(await page.locator("#psPlannerFrame").count(),0);

  await schedule();
  await page.locator("a[href$='/publish']").click();
  await embedded.locator("#sheet .week-review .sfoot").waitFor();
  assert.match(await embedded.locator("#sheetTitle").innerText(),/Publish/);

  await schedule();
  await page.locator("a[href$='leave/request']").click();
  await waitSheet("Request leave");
  assert.equal(new URL(page.url()).hash,"#schedule/leave");

  await schedule();
  await page.locator("[data-act='ps-training']").click();
  const search = page.getByRole("searchbox",{name:"Search team"});
  await search.fill("Missing team member");
  assert.equal(await page.locator("#psTraining .ps-row:visible").count(),0);
  assert.match(await page.locator("#psTraining .ps-match").innerText(), /No matching/);
  await search.fill("  eXaMpLe  ");
  await page.getByLabel("Needs attention").check();
  assert.equal(await page.locator("#psTraining .ps-row:visible").count(),1);
  await page.locator("#psTraining .ps-row").first().click();
  await page.locator(".people-workspace.has-profile").waitFor();

  await page.goto(server.base + "/rota/#week/" + today + "/shift/" + shift.id);
  await page.locator("#page .pubbtn").waitFor();
  assert.equal(await page.locator("#sheet").isVisible(),false,"wrong day must never open an editor");

  const username = "schedule-staff", password = "temporary-schedule-password";
  const created = await fetch(server.base + "/api/admin/users", {method:"POST", headers:{cookie,"content-type":"application/json"},
    body:JSON.stringify({name:"Example Staff", username, role:"staff", password})});
  assert.ok(created.ok);
  const change = await fetch(server.base + "/api/auth/change", {method:"POST", headers:{"content-type":"application/json"},
    body:JSON.stringify({username,password,newPassword:"staff-schedule-password"})});
  assert.ok(change.ok);
  const staff = change.headers.getSetCookie().find(line => /^sfbb_session=[\w-]/.test(line)).split(";")[0].split("=")[1];
  await page.goto("about:blank");
  await context.clearCookies();
  await context.addCookies([{name,value:staff,url:server.base}]);
  await page.goto(server.base + "/rota/#week/" + today + "/add");
  await page.locator('body[data-page="mine"] #page').waitFor();
  assert.equal(await page.locator("#sheet").isVisible(),false,"staff cannot open an admin editor through an anchor");
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
});

test("Admin planner keeps a draft across search and safely retries a saved shift when the reply is lost", {timeout:90000}, async t => {
  const {startEditorFixture, openLocalBrowser, admin} = await import("./editor-integration-fixture.mjs");
  const fixture = await startEditorFixture({bindings:{ROTA_HOST:{type:"text",value:"rota.staffstrangerscoffee.com"}}});
  let browser;
  t.after(async () => {await browser?.close(); await fixture.stop();});
  browser = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {});
  const context = await openLocalBrowser(fixture, browser, {width:1440,height:940}, true);
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [], attempts = [], sockets = [];
  await page.routeWebSocket("**/api/live*", socket => sockets.push(socket));
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/rota/shifts", async route => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON();
    attempts.push(body);
    if (attempts.length > 1) return route.fallback();
    const saved = await fixture.request(admin,"/api/rota/shifts","POST",body,fixture.cookie);
    assert.ok(saved.ok, await saved.text());
    await route.fulfill({status:503,json:{message:"Lost reply"}});
  });
  await page.goto(admin + "/#schedule");
  await page.locator("#psAdd").click();
  const planner = page.frameLocator("#psPlannerFrame");
  const note = planner.locator("#f_note");
  await note.fill("Coffee training");
  assert.equal(sockets.length,1,"the planner shares the Admin live connection");
  const day = await planner.locator("#f_day").inputValue();
  await page.locator("#desktopFindPage").click();
  await page.locator("#adminPageQuery").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await note.inputValue(),"Coffee training");
  const save = planner.getByRole("button",{name:"Add open shift",exact:true});
  await save.click();
  await planner.getByText("The rota didn't respond. Try again.").waitFor();
  await planner.getByRole("button",{name:"Check connection",exact:true}).click();
  assert.equal(await note.inputValue(),"Coffee training");
  await save.click();
  await planner.locator("#sheet").waitFor({state:"hidden"});
  assert.equal(attempts.length,2);
  assert.ok(attempts[0].requestKey);
  assert.deepEqual(attempts[1],attempts[0]);
  await planner.locator("button[data-shift-id]").first().waitFor();
  const change = page.waitForRequest(req => new URL(req.url()).pathname === "/api/rota/week");
  sockets[0].send(JSON.stringify({accounts:1,rota:212,docs:14}));
  await change;
  await planner.locator('#page[aria-busy="false"]').waitFor();
  for (const width of [1440,393]) {
    await page.setViewportSize({width,height:width===1440 ? 940 : 852});
    await planner.locator(width===1440 ? "button[data-shift-id]" : "[data-rota-day-content]").first().waitFor();
    const setup = planner.getByRole("link", {name:"Open site settings"});
    assert.equal(await setup.getAttribute("target"), "_top");
    assert.equal(await setup.getAttribute("href"), admin + "/#settings/sites");
    if (process.env.SHOTS) await page.screenshot({path:process.env.SHOTS + "/planner-" + width + ".png"});
  }
  await page.locator("#psPlanner a[href='#schedule']").click();
  await page.locator("#peopleSchedule .ps-day:not(.ps-hide) a.ps-row").first().waitFor();
  assert.equal(await page.locator('#peopleSchedule .ps-day:not(.ps-hide)').getAttribute("data-ps-day"),day);
  assert.equal(await page.locator('.ps-day a.ps-row').count(),1);
  assert.equal(new URL(page.url()).origin,admin);
  assert.deepEqual(errors,[]);
});
