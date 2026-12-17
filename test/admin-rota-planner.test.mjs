import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isPublicCode } from "../src/hosts.ts";
import { admin, retail, startEditorFixture, wholesale } from "./editor-integration-fixture.mjs";
import { ROOT } from "./harness.mjs";

const diary = "https://staffstrangerscoffee.com";
const rota = "https://rota.staffstrangerscoffee.com";
const planner = "/admin/rota-planner";
const rotaHost = { type: "text", value: new URL(rota).hostname };

function checkFrames(response, allowed = false) {
  const csp = response.headers.get("content-security-policy").split("; ");
  assert.deepEqual(csp.filter(rule => rule.startsWith("frame-ancestors")), [allowed ? "frame-ancestors 'self'" : "frame-ancestors 'none'"]);
  assert.equal(response.headers.get("x-frame-options"), allowed ? "SAMEORIGIN" : null);
}

async function checkAccess(fixture, origin) {
  const { request, cookie } = fixture;
  const signedOut = await request(origin, planner);
  assert.equal(signedOut.status, 302);
  assert.equal(signedOut.headers.get("location"), "/signin?next=" + encodeURIComponent(planner));
  checkFrames(signedOut);
  for (const role of ["staff", "manager"]) {
    const account = { username: "planner." + role, password: "temporary-password" };
    const create = await request(origin, "/api/admin/users", "POST", { ...account, name: "Planner " + role, role }, cookie);
    assert.equal(create.status, 200);
    const signIn = await request(diary, "/api/auth/change", "POST", { ...account, newPassword: "planner-test-password" });
    assert.equal(signIn.status, 200);
    const session = signIn.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value)).split(";")[0];
    const denied = await request(origin, planner, "GET", undefined, session);
    assert.equal(denied.status, 302);
    assert.equal(new URL(denied.headers.get("location"), origin).href, diary + "/");
    checkFrames(denied);
  }
  for (const method of ["POST", "HEAD"]) {
    const rejected = await request(origin, planner, method, undefined, cookie);
    assert.equal(rejected.status, 405);
    checkFrames(rejected);
  }
  const page = await request(origin, planner, "GET", undefined, cookie);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /^text\/html/);
  assert.match(page.headers.get("cache-control"), /private, no-store/);
  checkFrames(page, true);
  const html = await page.text();
  assert.match(html, /id="rota-planner-assets"/);
  return html;
}

test("Admin embeds only the authenticated planner and serves its pinned rota dependencies", async t => {
  // Build the real rota release graph without touching public/ or retaining other releases.
  const assetsDirectory = await mkdtemp(join(tmpdir(), "planner-release-"));
  t.after(() => rm(assetsDirectory, { recursive: true, force: true }));
  for (const path of ["rota", "shared", "admin/index.html", "app.css", "theme.css", "ui.css", "errors.js", "pinpad.js"]) {
    await cp(join(ROOT, "public", path), join(assetsDirectory, path), { recursive: true });
  }
  execFileSync(process.execPath, [join(ROOT, "scripts/build-assets.mjs")], {
    cwd: assetsDirectory,
    env: { ...process.env, WORKERS_CI: "", WORKERS_CI_COMMIT_SHA: "a".repeat(40), STRANGERS_ASSETS_DIRECTORY: assetsDirectory },
  });
  const fixture = await startEditorFixture({ assetsDirectory, bindings: { ROTA_HOST: rotaHost } });
  t.after(() => fixture.stop());
  const { request, cookie } = fixture;
  const html = await checkAccess(fixture, admin);
  const urls = [...html.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css)(?:\?[^"]*)?)"/g)].map(match => match[1]);
  const paths = urls.map(url => url.split("?")[0].replace(/^\/_releases\/[a-f0-9]{20}/, ""));
  for (const path of ["/app.css", "/ui.css", "/rota/rota.js", "/rota/planner.js", "/rota/planner.css"]) {
    assert.ok(paths.includes(path), path);
    assert.equal((await request(admin, path)).status, 200);
  }
  // Include the planner's imported modules as well as the entry points in the HTML.
  const manifest = JSON.parse(await readFile(join(assetsDirectory, "_releases/manifest.json"), "utf8"));
  for (const path of manifest.files) {
    if (path.startsWith("/rota/") && !paths.includes(path)) {
      const id = manifest.byGraph[path] ?? manifest.byContent[path] ?? manifest.current;
      urls.push("/_releases/" + id + path);
    }
  }
  for (const url of urls) {
    if (!url.startsWith("/errors.js?")) assert.match(url, /^\/_releases\/[0-9a-f]{20}\//);
    const asset = await request(admin, url);
    assert.equal(asset.status, 200, url);
    assert.match(asset.headers.get("content-type"), url.endsWith(".css") ? /text\/css/ : /javascript/);
    assert.match(asset.headers.get("cache-control"), /immutable/);
    assert.equal(await asset.text(), await readFile(join(assetsDirectory, url.split("?")[0]), "utf8"));
    checkFrames(asset);
  }
  for (const origin of [diary, rota, wholesale, retail]) {
    const denied = await request(origin, planner, "GET", undefined, cookie);
    assert.equal(denied.status, 404, origin);
    checkFrames(denied);
  }
  for (const [origin, path, status] of [
    [admin, "/", 200], [admin, planner + "/", 404], [admin, "/rota/", 302], [admin, "/rota/index.html", 302], [rota, "/", 200],
    [admin, "/api/staff-orders/orders", 404], [admin, "/api/rota/week", 200],
  ]) {
    const response = await request(origin, path, "GET", undefined, cookie);
    assert.equal(response.status, status, path);
    checkFrames(response);
  }
  assert.equal((await request(admin, "/api/rota/week")).status, 401);
  for (const path of [planner, "/rota/index.html", "/rota/image.svg", "/rota/users.json", "/rota/sub/other.js", "/diary/core.js"]) {
    assert.equal(isPublicCode("admin", path), false, path);
  }
});

test("with no Admin hostname the diary can embed the planner and the regular rota stays unframeable", async t => {
  const fixture = await startEditorFixture({ bindings: { ADMIN_HOST: { type: "text", value: "" }, ROTA_HOST: rotaHost } });
  t.after(() => fixture.stop());
  const html = await checkAccess(fixture, diary);
  const standalone = await fixture.request(diary, "/rota/", "GET", undefined, fixture.cookie);
  assert.equal(await standalone.text(), html);
  checkFrames(standalone);
  assert.equal((await fixture.request(rota, planner, "GET", undefined, fixture.cookie)).status, 404);
});
