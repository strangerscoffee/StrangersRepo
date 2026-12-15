import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";
import { admin, consumer, origins, rota, setupCode, staff, startPlatform } from "./platform-fixture.mjs";

test("Chromium reuses one passkey for three origin-bound employee sessions", { timeout: 90_000 }, async t => {
  let browser;
  let context;
  // Finish intercepted browser requests before the fixture disposes Workerd.
  t.after(async () => {
    try { await context?.unrouteAll({ behavior: "wait" }); }
    finally { await browser?.close(); }
  });
  const { runtime, expect, external } = await startPlatform(t, { hostSessions: true });
  const credentials = { username: "browser.owner", password: "platform-browser-owner-password" };
  await expect(200, "staff", "/api/auth/setup", { method: "POST", body: { ...credentials, name: "Browser Owner", code: setupCode } });
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    // Use real HTTPS origins for WebAuthn and cookie policy. Every request is
    // fulfilled locally and host resolution is disabled as a fallback.
    args: ["--host-resolver-rules=MAP * ~NOTFOUND"],
  });
  context = await browser.newContext({ serviceWorkers: "block" });
  const hosts = new Map(Object.entries(origins).map(([surface, origin]) => [origin, surface]));
  const retailCookieRequests = [];
  await context.route("**/*", async route => {
    const request = route.request();
    const surface = hosts.get(new URL(request.url()).origin);
    if (!surface) return route.abort();
    const headers = await request.allHeaders();
    if (surface === "consumer" && /(?:^|;\s*)(?:__Host-)?sfbb_(?:session|device)=/.test(headers.cookie ?? "")) {
      retailCookieRequests.push(new URL(request.url()).pathname);
    }
    const response = await runtime.dispatchFetch(request.url(), {
      method: request.method(), headers: { ...headers, "x-fixture-target": surface },
      body: request.postDataBuffer() || undefined, redirect: "manual",
    });
    const returned = Object.fromEntries(response.headers.entries());
    const cookies = response.headers.getSetCookie();
    if (cookies.length) returned["set-cookie"] = cookies.join("\n");
    delete returned["content-encoding"];
    delete returned["content-length"];
    return route.fulfill({ status: response.status, headers: returned, body: Buffer.from(await response.arrayBuffer()) });
  });

  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true,
    isUserVerified: true, automaticPresenceSimulation: true,
  } });
  await page.goto(staff + "/signin");
  await page.locator("#username").fill(credentials.username);
  await page.locator("#password").fill(credentials.password);
  await Promise.all([
    page.waitForURL(staff + "/"),
    page.locator("#signin button[type=submit]").click(),
  ]);
  await page.goto(staff + "/signin#passkeys");
  await page.locator("#passkeyName").fill("Browser device");
  await page.locator("#passkeyPassword").fill(credentials.password);
  const [enrolled] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/passkeys/register/verify"),
    page.locator("#passkeyAdd").click(),
  ]);
  assert.ok(enrolled.ok(), await enrolled.text());
  assert.equal((await enrolled.json()).passkey.name, "Browser device");

  for (const origin of [rota, admin]) {
    await page.goto(origin + "/signin");
    const [verified] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === "/api/auth/passkeys/login/verify"),
      page.locator("#passkeySignIn").click(),
    ]);
    assert.equal(verified.status(), 200, `Passkey sign-in failed on ${origin}`);
    await page.waitForURL(origin + "/");
    const identity = await page.evaluate(async () => (await fetch("/api/auth/me")).json());
    assert.equal(identity.user.name, "Browser Owner");
  }
  const cookies = await Promise.all([staff, rota, admin].map(async origin => (
    await context.cookies(origin)
  ).find(cookie => cookie.name === "__Host-sfbb_session" && cookie.domain === new URL(origin).hostname)));
  assert.ok(cookies.every(cookie => cookie?.secure && cookie.httpOnly && cookie.path === "/"));
  assert.equal(new Set(cookies.map(cookie => cookie.value)).size, 3);
  const about = await page.goto(consumer + "/about/");
  assert.equal(about.status(), 200);
  assert.deepEqual(retailCookieRequests, []);
  assert.deepEqual(external, []);
});
