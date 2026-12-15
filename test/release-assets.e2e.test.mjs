import assert from 'node:assert/strict';
import { products } from '../public/consumer-preview/assets/products.js';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import ts from 'typescript';
import { ROOT, SETUP_CODE, startServer } from './harness.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');

test('asset builds reuse independent files and retain earlier release graphs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'strangers-asset-history-'));
  const assets = join(dir, 'public'), file = join(assets, 'theme.css');
  const git = (...args) => execFileSync('git', args, {
    cwd: dir, stdio: 'pipe', env: { ...process.env, GIT_COMMITTER_DATE: '2026-12-11T19:04:38-05:00' },
  });
  try {
    git('init', '-q');
    await mkdir(assets);
    await mkdir(join(assets, 'shared'));
    await mkdir(join(assets, 'diary'));
    await mkdir(join(assets, 'admin'));
    await writeFile(join(assets, 'admin', 'admin.js'), 'window.exportPath = "/export/people.csv";');
    await writeFile(join(assets, 'diary', 'core.js'), 'export { item } from "./dependency.js";');
    await writeFile(join(assets, 'shared', 'core.js'), 'window.SC = {};');
    await writeFile(join(assets, 'shared', 'sibling.css'), 'div { background: url("./image.svg"); }');
    const retail = join(assets, 'consumer-preview', 'assets');
    await mkdir(retail, { recursive: true });
    await writeFile(join(retail, 'app.js'), 'import "/shared/core.js";');
    await writeFile(join(retail, 'font.woff2'), 'original font');
    await writeFile(join(retail, 'style.css'), '@font-face { src: url(/consumer-preview/assets/font.woff2); }');
    const entry = join(assets, 'diary', 'start.js');
    await writeFile(entry, 'import "/shared/core.js";');
    for (const version of ['old', 'middle', 'middle', 'new']) {
      await writeFile(file, `/* ${version} */`);
      git('add', 'public');
      git('-c', 'user.name=Test', '-c', 'user.email=assets@example.test', 'commit', '--allow-empty', '-qm', version);
    }
    const env = { ...process.env, STRANGERS_ASSETS_DIRECTORY: assets };
    const build = async (prior, source = git('rev-parse', 'HEAD').toString().trim()) => {
      execFileSync(process.execPath, [join(ROOT, 'scripts/build-assets.mjs')], {
        cwd: dir, env: { ...env, STRANGERS_PRIOR_ASSETS_REF: prior, WORKERS_CI_COMMIT_SHA: source },
      });
      return JSON.parse(await readFile(join(assets, '_releases', 'manifest.json'), 'utf8'));
    };
    const { retained, current, previous, byContent, byGraph, applications, version, history, verifiedFiles } = await build('HEAD^');
    assert.equal(version, '2026.12.12.0004');
    assert.deepEqual(retained.slice(0, 2), [current, previous]);
    assert.equal(retained.length, 3);
    assert.equal(history.length,2);
    assert.deepEqual(history[0], {id:previous,source:git('rev-parse','HEAD^').toString().trim(),version});
    assert.ok(verifiedFiles > 0);
    assert.deepEqual(await Promise.all(retained.map(id => readFile(join(assets, '_releases', id, 'theme.css'), 'utf8'))),
      ['/* new */', '/* middle */', '/* old */']);
    assert.deepEqual(Object.keys(byContent).sort(), ['/admin/admin.js', '/shared/core.js', '/theme.css']);

    await writeFile(entry, 'import "/shared/core.js";\nconsole.debug("updated");');
    const unrelated = await build('HEAD');
    assert.notEqual(unrelated.current, current);
    assert.equal(unrelated.version, version);
    assert.equal(unrelated.previous, current);
    assert.deepEqual(unrelated.byContent, byContent);
    assert.equal(unrelated.applications.retail, applications.retail);
    assert.notEqual(unrelated.applications.staff, applications.staff);
    assert.match(await readFile(join(assets, '_releases', byGraph['/consumer-preview/assets/app.js'], 'consumer-preview/assets/app.js'), 'utf8'),
      new RegExp(`import "/_releases/${byContent['/shared/core.js']}/shared/core.js"`));
    assert.equal(await readFile(join(assets, '_releases', byContent['/theme.css'], 'theme.css'), 'utf8'), '/* new */');
    // Even a shared script imported by a module stays pinned to that module's release graph.
    for (const id of [current, unrelated.current]) {
      const js = await readFile(join(assets, '_releases', id, 'diary', 'start.js'), 'utf8');
      assert.match(js, new RegExp(`import "/_releases/${id}/shared/core.js"`));
    }

    await writeFile(file, '/* new style */');
    const changed = await build('HEAD');
    assert.notEqual(changed.byContent['/theme.css'], byContent['/theme.css']);
    assert.equal(changed.byContent['/shared/core.js'], byContent['/shared/core.js']);
    assert.equal(await readFile(join(assets, '_releases', changed.byContent['/theme.css'], 'theme.css'), 'utf8'), '/* new style */');
    assert.equal(await readFile(join(assets, '_releases', byContent['/theme.css'], 'theme.css'), 'utf8'), '/* new */');

    await writeFile(join(assets, 'shared', 'core.js'), 'window.SC = { updated: true };');
    await writeFile(join(retail, 'font.woff2'), 'updated font');
    const dependencyUpdate = await build('HEAD');
    assert.notEqual(dependencyUpdate.applications.retail, applications.retail);
    assert.notEqual(dependencyUpdate.applications.staff, unrelated.applications.staff);
    const fontPath = '/consumer-preview/assets/font.woff2';
    for (const [manifest, expected] of [[unrelated, 'original font'], [dependencyUpdate, 'updated font']]) {
      const graph = manifest.byGraph[fontPath];
      assert.equal(await readFile(join(assets, '_releases', graph + fontPath), 'utf8'), expected);
      assert.match(await readFile(join(assets, '_releases', graph, 'consumer-preview/assets/style.css'), 'utf8'),
        new RegExp(`url\\(/_releases/${graph}${fontPath}\\)`));
    }
    for (const source of ['f'.repeat(40), git('rev-parse', 'HEAD^').toString().trim()]) {
      const mismatched = await build('HEAD', source);
      assert.equal(mismatched.source, source);
      assert.equal(Object.hasOwn(mismatched, 'version'), false);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CI asset builds fetch shallow history only when the retention walk needs it', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'strangers-asset-clone-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const origin = join(fixture, 'origin');
  await mkdir(join(origin, 'public'), { recursive: true });
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(origin, 'init', '-q');
  for (let version = 1; version <= 34; version++) {
    await writeFile(join(origin, 'public', 'theme.css'), `/* v${version} */`);
    git(origin, 'add', 'public');
    git(origin, '-c', 'user.name=Test', '-c', 'user.email=assets@example.test', 'commit', '-qm', `Release ${version}`);
  }

  for (const depth of [1, 33]) {
    const checkout = join(fixture, 'build-' + depth);
    git(fixture, 'clone', '-q', `--depth=${depth}`, pathToFileURL(origin).href, checkout);
    if (depth === 33) git(checkout, 'remote', 'set-url', 'origin', pathToFileURL(join(fixture, 'unavailable')).href);
    assert.equal(git(checkout, 'rev-parse', '--is-shallow-repository'), 'true');
    const sha = git(checkout, 'rev-parse', 'HEAD');
    const assets = join(checkout, 'public');
    execFileSync(process.execPath, [join(ROOT, 'scripts/build-assets.mjs')], { cwd: checkout, env: {
      ...process.env, STRANGERS_ASSETS_DIRECTORY: assets, STRANGERS_PRIOR_ASSETS_REF: 'HEAD^',
      WORKERS_CI: '1', WORKERS_CI_BRANCH: 'review/example', WORKERS_CI_COMMIT_SHA: sha,
    } });
    const releases = join(assets, '_releases');
    const { source, previous, retained } = JSON.parse(await readFile(join(releases, 'manifest.json'), 'utf8'));
    assert.equal(source, sha);
    assert.equal(retained.length, 16);
    assert.equal(previous, retained[1]);
    for (const [index, graph] of retained.entries()) {
      assert.equal(await readFile(join(releases, graph, 'theme.css'), 'utf8'), `/* v${34 - index} */`);
    }
  }
});

test('versioned assets keep the previous release and keep the retail host boundary', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'strangers-versioned-assets-'));
  let server, staff, browser;
  try {
    const assets = join(dir, 'public');
    const config = ts.parseConfigFileTextToJson('wrangler.jsonc', await readFile(join(ROOT, 'wrangler.jsonc'), 'utf8')).config;
    delete config.build;
    config.main = join(ROOT, config.main);
    config.assets.directory = assets;
    const file = join(dir, 'wrangler.json');
    await writeFile(file, JSON.stringify(config));
    await cp(join(ROOT, 'public'), assets, { recursive: true });
    const retailCss = 'consumer-preview/assets/style.css';
    await writeFile(join(assets, retailCss), '\n/* versioned fixture */', { flag: 'a' });
    execFileSync(process.execPath, ['scripts/build-assets.mjs'], {
      cwd: ROOT, env: { ...process.env, STRANGERS_ASSETS_DIRECTORY: assets, STRANGERS_PRIOR_ASSETS_REF: 'HEAD',
        STRANGERS_ADMIN_ASSET_MINIFICATION: '1' },
    });
    const { current, previous, source, byContent, byGraph, byAdmin, version } = JSON.parse(await readFile(join(assets, '_releases', 'manifest.json'), 'utf8'));
    assert.notEqual(current, previous);
    const oldCss = `/_releases/${previous}/${retailCss}`;
    const newCss = `/_releases/${byGraph['/' + retailCss]}/${retailCss}`;
    const font = '/consumer-preview/assets/nunito-sans.woff2';
    const fontURL = `/_releases/${byGraph[font]}${font}`;
    const sicknessCss = `/_releases/${byAdmin['/admin/sickness.css']}/admin/sickness.css`;
    const legacy = 'preview.staffstrangerscoffee.com';
    server = await startServer({ config: file, host: legacy, readyPath: '/', vars: { LEGACY_PREVIEW_HOST: legacy } });
    const home = await fetch(server.base + '/');
    const html = await home.text();
    assert.ok(html.includes(`name="sc-release" content="${source}"`));
    assert.ok(html.includes(newCss));
    assert.ok(html.includes(`href="${fontURL}"`));
    const fontResponse = await fetch(server.base + fontURL);
    assert.equal(fontResponse.status, 200);
    assert.match(fontResponse.headers.get('cache-control'), /immutable/);
    await fontResponse.arrayBuffer();
    assert.doesNotMatch(html, /name="sc-version"/);
    const old = await fetch(server.base + oldCss);
    assert.equal(old.status, 200);
    assert.match(old.headers.get('cache-control'), /immutable/);
    assert.doesNotMatch(await old.text(), /versioned fixture/);
    assert.match(await (await fetch(server.base + newCss)).text(), /versioned fixture/);
    const expired = "/_releases/ffffffffffffffffffff";
    assert.equal((await fetch(server.base + expired + "/consumer-preview/assets/app.js")).status, 404);
    for (const path of [
      `/_releases/${current}/admin/admin.js`, sicknessCss, `/_releases/${current}/wholesale/wholesale.js`,
      `/_releases/${current}/shop/shop.js`, expired + '/errors.js', '/_releases/manifest.json',
    ]) {
      assert.equal((await fetch(server.base + path)).status, 404, path);
    }
    assert.match(await readFile(join(assets, '_releases', current, 'admin/wholesale-insights.js'), 'utf8'), new RegExp('/_releases/' + current + '/shared/csv.js'));
    browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
    const page = await browser.newPage({ viewport: { width: 393, height: 852 } });
    const errors = [];
    const fontRequests = [];
    page.on('pageerror', error => errors.push(String(error)));
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/nunito-sans.woff2')) fontRequests.push(path);
    });
    await page.route('**/api/retail/products', route => route.fulfill({ json: { products } }));
    await page.goto(server.base + '/');
    await page.getByRole('heading', { name: /Speciality coffee/ }).waitFor();
    await page.getByRole('button', { name: 'Menu' }).click();
    await page.getByRole('navigation', { name: 'Mobile navigation' }).getByRole('link', { name: 'Shop coffee', exact: true }).waitFor();
    await page.evaluate(() => document.fonts.ready);
    assert.deepEqual(fontRequests, [fontURL]);
    assert.deepEqual(errors, []);

    staff = await startServer({ config: file, readyPath: '/robots.txt', vars: { SETUP_CODE, ADMIN_HOST: '', PREVIEW_HOST: '' } });
    const reporter = await fetch(staff.base + expired + "/errors.js");
    assert.equal(reporter.status, 200);
    assert.match(reporter.headers.get("cache-control"), /no-store/);
    assert.equal(await reporter.text(), await readFile(join(assets, "errors.js"), "utf8"));
    assert.equal((await fetch(staff.base + newCss)).status, 404);
    assert.equal((await fetch(staff.base + fontURL)).status, 404);
    const theme = `/_releases/${byContent['/theme.css']}/theme.css`;
    const signin = await fetch(staff.base + '/signin');
    assert.match(signin.headers.get('cache-control'), /no-store/);
    const signinHtml = await signin.text();
    assert.ok(signinHtml.includes(theme), 'the sign-in links to the stable stylesheet');
    assert.ok(signinHtml.includes(`/_releases/${byContent['/shared/core.js']}/shared/core.js`));
    assert.ok(!signinHtml.includes(`/_releases/${byAdmin['/shared/core.js']}/shared/core.js`));
    const sheet = await fetch(staff.base + theme);
    assert.equal(sheet.status, 200);
    assert.match(sheet.headers.get('cache-control'), /^private, max-age=31536000, immutable$/);
    assert.equal(await sheet.text(), await readFile(join(assets, 'theme.css'), 'utf8'));
    const setup = await fetch(staff.base + '/api/auth/setup', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Admin', username: 'owner', password: 'owner-password', code: SETUP_CODE }),
    });
    assert.equal(setup.status, 200);
    const cookie = setup.headers.getSetCookie().find(value => /^sfbb_session=[\w-]/.test(value)).split(';')[0];
    const admin = await browser.newPage();
    const adminErrors = [];
    const sicknessAssets = new Set();
    admin.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path.endsWith('/admin/sickness.js') || path.endsWith('/admin/sickness.css')) sicknessAssets.add(path);
    });
    admin.on('pageerror', error => adminErrors.push(String(error)));
    admin.on('response', response => {
      if (response.status() >= 400) adminErrors.push(response.status() + ' ' + new URL(response.url()).pathname);
    });
    await admin.context().addCookies([{ name: 'sfbb_session', value: cookie.slice('sfbb_session='.length), url: staff.base }]);
    await admin.goto(staff.base + '/admin#overview');
    assert.match(version, /^\d{4}\.\d{2}\.\d{2}\.\d{4}$/);
    assert.equal(await admin.locator('meta[name="sc-version"]').getAttribute('content'), version);
    assert.equal(await admin.locator('meta[name="sc-release"]').getAttribute('content'), source);
    try {
      await admin.locator('#main[aria-busy="false"] .admin-overview').waitFor({ timeout: 10000 });
    } catch (error) {
      throw new Error('Versioned Admin failed to start at ' + admin.url() + '\n' + adminErrors.join('\n') + '\n' + await admin.locator('body').innerText(), { cause: error });
    }
    assert.equal(sicknessAssets.size, 0, 'Overview leaves the Sickness script and stylesheet deferred');
    await admin.getByRole('navigation', { name: 'Admin sections' }).getByRole('button', { name: 'Sickness', exact: true }).click();
    await admin.locator('#main').getByRole('searchbox', { name: 'Search sickness records' }).waitFor();
    assert.equal(await admin.locator('script[data-sc-module="SC"]').getAttribute('src'), `/_releases/${byAdmin['/shared/core.js']}/shared/core.js`);
    assert.deepEqual(sicknessAssets, new Set([`/_releases/${byAdmin['/admin/sickness.js']}/admin/sickness.js`, sicknessCss]));
    assert.deepEqual(adminErrors, []);
  } finally {
    await browser?.close();
    await server?.stop();
    await staff?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
