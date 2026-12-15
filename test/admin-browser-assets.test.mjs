import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const buildScript = fileURLToPath(new URL('../scripts/build-assets.mjs', import.meta.url));

test('only opted-in Admin pages select the smaller profile and builds keep its earlier bytes', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'strangers-admin-assets-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const assets = join(fixture, 'public');
  for (const directory of ['admin', 'consumer-preview/assets', 'shared']) await mkdir(join(assets, directory), { recursive: true });
  await mkdir(join(fixture, 'scripts'));
  const git = (...args) => execFileSync('git', args, { cwd: fixture, stdio: 'pipe' });
  const commit = message => {
    git('add', 'public', 'scripts');
    git('-c', 'user.name=Test', '-c', 'user.email=assets@example.test', 'commit', '-qm', message);
  };
  const build = async enabled => {
    execFileSync(process.execPath, [buildScript], { cwd: fixture, env: {
      ...process.env, STRANGERS_ASSETS_DIRECTORY: assets, STRANGERS_ADMIN_ASSET_MINIFICATION: enabled ? '1' : '0',
    } });
    return JSON.parse(await readFile(join(assets, '_releases', 'manifest.json'), 'utf8'));
  };
  const archived = (id, path) => readFile(join(assets, '_releases', id, path), 'utf8');
  const entry = '/admin/admin.js';
  const script = `// A readable source file.\nwindow.Admin = function startAdmin() {\n  const label = 'working';\n  return label;\n};\n`;
  const core = '/shared/core.js';
  const sharedModule = '/shared/dependent.js';
  git('init', '-q');
  await writeFile(join(assets, entry), script);
  await writeFile(join(assets, core), '// Raw shared helper\nwindow.SC = Object.freeze({  ready: true  });\n');
  await writeFile(join(assets, sharedModule), 'export const label = "Shared value";\n');
  await writeFile(join(assets, '/admin/feature.js'), `import { label } from "${sharedModule}";\nconsole.log(label);`);
  await writeFile(join(assets, '/consumer-preview/assets/app.js'), 'console.log("Retail");\n');
  commit('Before profiles');
  // History before the recipe keeps only the established profiles.
  await writeFile(join(fixture, 'scripts/admin-browser-assets.mjs'), '// Profile recipe marker\n');
  await writeFile(join(assets, entry), script + 'window.revision = 1;\n');
  commit('Introduce the profile');

  const raw = await build(false);
  const compact = await build(true);
  assert.equal(raw.byAdmin, undefined);
  assert.equal(raw.current, compact.current);
  assert.deepEqual(raw.byContent, compact.byContent);
  assert.deepEqual(raw.byGraph, compact.byGraph);
  assert.deepEqual(raw.retainedGraphIds, compact.retainedGraphIds);
  assert.equal(raw.applications.retail, compact.applications.retail);
  assert.notEqual(raw.applications.admin, compact.applications.admin);
  assert.notEqual(compact.byAdmin[core], raw.byContent[core]);
  const traditional = await archived(raw.byContent[entry], entry);
  const minified = await archived(compact.byAdmin[entry], entry);
  assert.ok(minified.length < traditional.length);
  for (const body of [traditional, minified]) {
    const context = { window: {} };
    runInNewContext(body, context);
    assert.equal(context.window.Admin(), 'working');
  }
  assert.equal(await archived(compact.current, entry), traditional);
  const possibleImport = await archived(compact.byAdmin['/admin/feature.js'], '/admin/feature.js');
  assert.ok(possibleImport.includes('/_releases/' + compact.byAdmin[sharedModule] + sharedModule));

  await writeFile(join(assets, entry), script + 'window.revision = 2;\n');
  commit('Change Admin and return to raw');
  const rollback = await build(false);
  assert.equal(rollback.byAdmin, undefined);
  assert.notEqual(rollback.byContent[entry], raw.byContent[entry]);
  assert.equal(await archived(compact.byAdmin[entry], entry), minified);
  assert.equal(await archived(compact.byContent[entry], entry), traditional);
});
