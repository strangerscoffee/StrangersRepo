import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';

const workersBuild = process.argv.includes('--workers-ci');
if (workersBuild && process.env.WORKERS_CI) {
  const branch = process.env.WORKERS_CI_BRANCH;
  if (!branch) throw new Error('Workers Builds did not provide WORKERS_CI_BRANCH. Check the connected Git repository and its branch settings before deploying.');
  if (branch !== 'main') {
    const { STAGING_BRANCH } = await import('./deploy-staging.mjs');
    if (branch === STAGING_BRANCH) {
      // Cloudflare's usual branch command (wrangler versions upload) runs this file first. Staging is deployed from here,
      // with all its own checks, and that command is then stopped: it would upload this branch to the live Worker.
      const staging = spawnSync(process.execPath, [fileURLToPath(new URL('worker-branch-preview.mjs', import.meta.url))], { stdio: 'inherit' });
      if (staging.status === 0) console.error('\nStaging is done. Cloudflare marks this build as failed only because nothing was sent to the live site.');
      process.exit(1);
    }
    // The native preview command compiles these assets before invoking Wrangler with verified review bindings.
    throw new Error('Set the Workers Builds Preview command to npm run preview:worker. This branch build has not verified its storage or review URL.\n' +
      'In Cloudflare, open strangersrepo, Settings, Build, and set the Preview command to npm run preview:worker.');
  }
}
const root = resolve(process.env.STRANGERS_ASSETS_DIRECTORY || 'public');
if (workersBuild || root === fileURLToPath(new URL('../public', import.meta.url))) {
  execFileSync(process.execPath, [fileURLToPath(new URL('package-branded-retail.mjs', import.meta.url))], { stdio: 'inherit' });
}
if (workersBuild && !process.env.WORKERS_CI) process.exit(0);

const { verifyReleaseAssets } = await import('./verify-release-assets.mjs');
const { browserAssetGraphs, isRetailBrowserCode } = await import('./browser-asset-graphs.mjs');
const { isAdminBrowserAsset, minifiedAdminAssets } = await import('./admin-browser-assets.mjs');

const output = join(root, '_releases');
const work = await mkdtemp(join(tmpdir(), 'strangers-assets-'));
const staged = join(root, '._releases-build');
const releaseLimit = 16;
const historyLimit = 32;
const retained = new Set();
const retainedContent = new Set();
const retainedGraphs = new Set();
// These standalone startup helpers don't import modules or resolve URLs relative to their own script.
const independentScripts = new Set([
  'errors.js', 'claude-shim.js', 'diary/core.js', 'diary/today.js', 'diary/records.js', 'diary/maintenance.js', 'diary/shell.js',
  'admin/boot.js', 'admin/admin.js', 'orders/orders.js', 'shared/wholesale-preparation.js', 'wholesale/terms.js',
  'pinpad.js', 'shared/core.js', 'shared/parts.js', 'shared/focus.js', 'shared/passkeys.js', 'shared/staff-navigation.js',
]);
const staffStylesheet = /^(?:(?:app|theme|ui)|(?:admin|diary|orders|rota|shared|wholesale)\/[-\w]+)\.css$/;

function isIndependent(path, body) {
  if (independentScripts.has(path)) {
    if (/\b(?:import|currentScript)\b/.test(body)) return false;
    // A classic script can contain labels such as "export" and /export/ links. ES module exports cannot use this URL.
    try { new Script(body); return true; } catch { return false; }
  }
  // Keep stylesheets with imports or relative resource URLs alongside the release they were built with.
  return staffStylesheet.test(path) &&
    !/@import\b|\b(?:image-set|src)\s*\(|\burl\s*\((?!\s*["']?(?:\/(?!\/)|data:))/i.test(body);
}

function isBrowserAsset(path) {
  return /^(?![._])[-\w/]+\.(?:css|js)$/.test(path) && path !== 'wholesale/source-prices.js';
}

await rm(staged, { recursive: true, force: true });
await mkdir(staged);

function isPackagedAsset(path) {
  return isBrowserAsset(path) || isRetailBrowserCode(path);
}

async function emitAssets(id, files) {
  await Promise.all(files.map(async ([path, content]) => {
    const file = join(staged, id, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }));
}

async function independentContent(assets) {
  const byContent = {};
  for (const [path, body] of assets) {
    if (!isIndependent(path, body)) continue;
    const id = createHash('sha256').update('strangers-independent-asset-v1\0' + path + '\0' + body).digest('hex').slice(0, 20);
    byContent['/' + path] = id;
    if (!retainedContent.has(id)) {
      await emitAssets(id, [[path, body]]);
      retainedContent.add(id);
    }
  }
  return byContent;
}

async function emitGraph(id, files) {
  if (retainedGraphs.has(id)) return;
  await emitAssets(id, files);
  retainedGraphs.add(id);
}

async function release(source, { readResource, adminProfile } = {}) {
  const sourcePaths = (await readdir(source, { recursive: true, withFileTypes: true }))
    .filter(file => file.isFile())
    .map(file => relative(source, join(file.parentPath, file.name)).split(sep).join('/'));
  const paths = sourcePaths.filter(isPackagedAsset).sort();
  const assets = new Map(await Promise.all(paths.map(async path => [path, await readFile(join(source, path), 'utf8')])));
  if (assets.has('shop/shop.js') && assets.has('theme.css')) assets.set('shop/theme.css', assets.get('theme.css'));

  // Keep reproducing the old global release exactly. Older tabs and a previous Worker can still use these URLs.
  const legacyAssets = new Map([...assets].filter(([path]) => isBrowserAsset(path)));
  const hash = createHash('sha256').update('strangers-browser-assets-v1\0');
  for (const [path, body] of legacyAssets) hash.update(path + '\0' + body + '\0');
  const id = hash.digest('hex').slice(0, 20);
  if (!retained.has(id)) {
    const files = [...legacyAssets].map(([path, body]) => [path, path.endsWith('.js') ?
      body.replace(/(\b(?:from\s+|import\s*\(\s*|import\s+))(['"])\/([-\w/]+\.js)(?=['"?])/g,
        (match, prefix, quote, asset) => legacyAssets.has(asset) ? prefix + quote + '/_releases/' + id + '/' + asset : match) : body]);
    await emitAssets(id, files);
    retained.add(id);
  }
  const byContent = await independentContent(legacyAssets);
  const resources = new Set(sourcePaths);
  const readGraphResource = readResource || (path => resources.has(path) ? readFile(join(source, path)) : null);
  const { byGraph, applications } = await browserAssetGraphs(assets, byContent, readGraphResource, emitGraph);
  let byAdmin, adminApplication;
  if (adminProfile && (applications.admin || assets.has('admin/admin.js'))) {
    const minified = await minifiedAdminAssets(assets);
    const content = await independentContent(minified);
    const graph = await browserAssetGraphs(minified, content, readGraphResource, emitGraph, isAdminBrowserAsset);
    adminApplication = graph.applications.admin;
    byAdmin = Object.fromEntries(Object.entries({ ...content, ...graph.byGraph }).filter(([path, variant]) =>
      isAdminBrowserAsset(path.slice(1)) && variant !== (byGraph[path] ?? byContent[path])));
  }
  const files = [...new Set([...assets.keys()].map(path => '/' + path).concat(Object.keys(byGraph)))];
  return { id, files, byContent, byGraph, applications, byAdmin, adminApplication };
}

async function archivedRelease(commit) {
  const source = await mkdtemp(join(work, 'source-'));
  const archive = join(source, 'public.tar');
  try {
    // Extract JavaScript and CSS together and read only their bundled retail resource dependencies from Git.
    const tree = execFileSync('git', ['ls-tree', '-r', '--name-only', commit + ':public'], { encoding: 'utf8' }).split('\n');
    const paths = tree.filter(isPackagedAsset);
    const resources = new Set(tree);
    await mkdir(join(source, 'public'));
    if (paths.length) {
      execFileSync('git', ['archive', '--format=tar', '-o', archive, commit, '--', ...paths.map(path => 'public/' + path)]);
      execFileSync('tar', ['-xf', archive, '-C', source]);
    }
    const adminProfile = spawnSync('git', ['cat-file', '-e', commit + ':scripts/admin-browser-assets.mjs']).status === 0;
    return await release(join(source, 'public'), {
      adminProfile, readResource: path => resources.has(path) ? execFileSync('git', ['show', commit + ':public/' + path]) : null,
    });
  } finally {
    await rm(source, { recursive: true, force: true });
  }
}

function versionForTimestamp(timestamp) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return;
  const utc = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(date.toISOString());
  if (utc) return `${utc[1]}.${utc[2]}.${utc[3]}.${utc[4]}${utc[5]}`;
}

try {
  const head = spawnSync('git', ['show', '--no-show-signature', '-s', '--format=%H%n%cI', 'HEAD'], { encoding: 'utf8' });
  const [checkout, timestamp] = head.status === 0 ? head.stdout.trim().split('\n') : [];
  const source = process.env.WORKERS_CI_COMMIT_SHA || checkout;
  if (!source) throw new Error('Browser assets require a source revision.');
  // CI preflight can use a synthetic release marker, which has no matching version timestamp.
  const version = source === checkout && /^[a-f0-9]{40}$/.test(checkout) ? versionForTimestamp(timestamp) : undefined;
  const ref = process.env.STRANGERS_PRIOR_ASSETS_REF || 'HEAD^';
  const parentRef = checkout && /^HEAD(?:\^|$)/.test(ref) ? checkout + ref.slice(4) : ref;
  if (process.env.WORKERS_CI && ref === 'HEAD^' && execFileSync('git', ['rev-parse', '--is-shallow-repository'], { encoding: 'utf8' }).trim() === 'true') {
    const depth = historyLimit + 1;
    const available = Number(execFileSync('git', ['rev-list', '--first-parent', `--max-count=${depth}`, '--count', 'HEAD'], { encoding: 'utf8' }));
    // A shallow checkout can already contain every commit the asset retention walk will consider.
    if (available < depth) {
      try {
        execFileSync('git', ['fetch', '--no-tags', `--depth=${depth}`, 'origin', source], { stdio: 'inherit' });
      } catch (error) {
        throw new Error(`Could not fetch release asset history for ${source}. Check that the build can read this revision and its parents from origin.`, { cause: error });
      }
    }
  }
  const parent = spawnSync('git', ['rev-parse', '--verify', parentRef + '^{commit}'], { encoding: 'utf8' });
  if (parent.status !== 0 && process.env.WORKERS_CI) {
    throw new Error('Release assets require the previous production commit. Fetch parent history before building.');
  }
  // Prepare both profiles for this revision so toggling selection is safe even at the same SHA.
  const current = await release(root, { adminProfile: true });
  // A retained browser build is a comparison point, not proof of a production deployment.
  const history = [];
  let previous = null;
  if (parent.status === 0) {
    const commits = execFileSync('git', ['rev-list', '--first-parent', `--max-count=${historyLimit}`, parent.stdout.trim()], { encoding: 'utf8' }).trim().split('\n');
    const trees = new Set();
    for (const commit of commits) {
      const tree = spawnSync('git', ['rev-parse', '--verify', commit + ':public'], { encoding: 'utf8' });
      if (tree.status !== 0 || trees.has(tree.stdout)) continue;
      trees.add(tree.stdout);
      const archived = await archivedRelease(commit);
      if (!previous) previous = archived.id;
      if (history.length < 8 && !history.some(item => item.id === archived.id)) {
        const time = execFileSync('git', ['show', '--no-show-signature', '-s', '--format=%cI', commit], { encoding: 'utf8' }).trim();
        history.push({ source: commit, version: versionForTimestamp(time), id: archived.id });
      }
      if (retained.size >= releaseLimit) break;
    }
  }
  const useAdminProfile = process.env.STRANGERS_ADMIN_ASSET_MINIFICATION === '1';
  const applications = { ...current.applications };
  if (useAdminProfile && current.adminApplication) applications.admin = current.adminApplication;
  const manifest = {
    source, version, current: current.id, files: current.files, byContent: current.byContent,
    byGraph: current.byGraph, applications, previous, history, retained: [...retained],
    byAdmin: useAdminProfile ? current.byAdmin : undefined,
    retainedGraphIds: [...retainedGraphs],
  };
  manifest.verifiedFiles = await verifyReleaseAssets(staged, manifest, {
    adminPage: root === fileURLToPath(new URL('../public', import.meta.url)) ? join(root, 'admin/index.html') : undefined,
  });
  await writeFile(join(staged, 'manifest.json'), JSON.stringify(manifest));
  await rm(output, { recursive: true, force: true });
  await rename(staged, output);
  console.log('Browser assets', current.id, 'retained releases', retained.size, 'application graphs', applications);
} finally {
  await rm(work, { recursive: true, force: true });
  await rm(staged, { recursive: true, force: true });
}
