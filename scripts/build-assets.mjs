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
    // The native preview command compiles these assets before invoking Wrangler with verified review bindings.
    throw new Error('Set the Workers Builds Preview command to npm run preview:worker. This branch build has not verified its storage or review URL.');
  }
}
const root = resolve(process.env.STRANGERS_ASSETS_DIRECTORY || 'public');
if (workersBuild || root === fileURLToPath(new URL('../public', import.meta.url))) {
  execFileSync(process.execPath, [fileURLToPath(new URL('package-branded-retail.mjs', import.meta.url))], { stdio: 'inherit' });
}
if (workersBuild && !process.env.WORKERS_CI) process.exit(0);

const output = join(root, '_releases');
const work = await mkdtemp(join(tmpdir(), 'strangers-assets-'));
const staged = join(root, '._releases-build');
const releaseLimit = 16;
const historyLimit = 32;
const retained = new Set();
const retainedContent = new Set();
// These standalone startup helpers don't import modules or resolve URLs relative to their own script.
const independentScripts = new Set([
  'errors.js', 'claude-shim.js', 'diary/core.js', 'diary/today.js', 'diary/records.js', 'diary/maintenance.js', 'diary/shell.js',
  'admin/boot.js', 'admin/admin.js', 'orders/orders.js', 'shared/wholesale-preparation.js', 'wholesale/terms.js',
  'pinpad.js', 'shared/core.js', 'shared/focus.js', 'shared/passkeys.js', 'shared/staff-navigation.js',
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

async function release(source) {
  const paths = (await readdir(source, { recursive: true, withFileTypes: true }))
    .filter(file => file.isFile())
    .map(file => relative(source, join(file.parentPath, file.name)).split(sep).join('/'))
    .filter(isBrowserAsset)
    .sort();
  const assets = new Map(await Promise.all(paths.map(async path => [path, await readFile(join(source, path), 'utf8')])));
  if (assets.has('shop/shop.js') && assets.has('theme.css')) assets.set('shop/theme.css', assets.get('theme.css'));
  const hash = createHash('sha256').update('strangers-browser-assets-v1\0');
  for (const [path, body] of assets) hash.update(path + '\0' + body + '\0');
  const id = hash.digest('hex').slice(0, 20);
  if (retained.has(id)) return { id };
  const byContent = {};
  for (const [path, body] of assets) {
    const file = join(staged, id, path);
    await mkdir(dirname(file), { recursive: true });
    // Relative imports already stay inside the release. Root-relative browser module imports need the same prefix.
    const content = path.endsWith('.js') ? body.replace(/(\b(?:from\s+|import\s*\(\s*|import\s+))(['"])\/([-\w/]+\.js)(?=['"?])/g,
      (match, prefix, quote, asset) => assets.has(asset) ? prefix + quote + '/_releases/' + id + '/' + asset : match) : body;
    await writeFile(file, content);
    if (isIndependent(path, body)) {
      const contentId = createHash('sha256').update('strangers-independent-asset-v1\0' + path + '\0' + body).digest('hex').slice(0, 20);
      byContent['/' + path] = contentId;
      // Older pages may request a stylesheet or helper they first saw before this deploy.
      if (!retainedContent.has(contentId)) {
        const stableFile = join(staged, contentId, path);
        await mkdir(dirname(stableFile), { recursive: true });
        await writeFile(stableFile, body);
        retainedContent.add(contentId);
      }
    }
  }
  retained.add(id);
  return { id, files: [...assets.keys()].map(path => '/' + path), byContent };
}

async function archivedRelease(commit) {
  const source = await mkdtemp(join(work, 'source-'));
  const archive = join(source, 'public.tar');
  try {
    // Historical graphs contain only JavaScript and CSS. Leave images, fonts and other retail files in Git.
    const paths = execFileSync('git', ['ls-tree', '-r', '--name-only', commit + ':public'], { encoding: 'utf8' })
      .split('\n').filter(isBrowserAsset);
    await mkdir(join(source, 'public'));
    if (paths.length) {
      execFileSync('git', ['archive', '--format=tar', '-o', archive, commit, '--', ...paths.map(path => 'public/' + path)]);
      execFileSync('tar', ['-xf', archive, '-C', source]);
    }
    return await release(join(source, 'public'));
  } finally {
    await rm(source, { recursive: true, force: true });
  }
}

function versionForSource(source) {
  // CI preflight can build a synthetic checkout with a separate release source SHA.
  const commit = spawnSync('git', ['show', '--no-show-signature', '-s', '--format=%H%n%cI', 'HEAD'], { encoding: 'utf8' });
  if (commit.status !== 0) return;
  const [sha, timestamp] = commit.stdout.trim().split('\n');
  if (sha !== source || !/^[a-f0-9]{40}$/.test(sha)) return;
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return;
  const utc = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(date.toISOString());
  if (utc) return `${utc[1]}.${utc[2]}.${utc[3]}.${utc[4]}${utc[5]}`;
}

try {
  const source = process.env.WORKERS_CI_COMMIT_SHA || execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const current = await release(root);
  const ref = process.env.STRANGERS_PRIOR_ASSETS_REF || 'HEAD^';
  const resolveParent = () => spawnSync('git', ['rev-parse', '--verify', ref + '^{commit}'], { encoding: 'utf8' });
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
  const parent = resolveParent();
  if (parent.status !== 0 && process.env.WORKERS_CI) {
    throw new Error('Release assets require the previous production commit. Fetch parent history before building.');
  }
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
      if (retained.size >= releaseLimit) break;
    }
  }
  await writeFile(join(staged, 'manifest.json'), JSON.stringify({
    source, version: versionForSource(source), current: current.id, files: current.files, byContent: current.byContent, previous, retained: [...retained],
  }));
  await rm(output, { recursive: true, force: true });
  await rename(staged, output);
  console.log('Browser assets', current.id, 'retained releases', retained.size);
} finally {
  await rm(work, { recursive: true, force: true });
  await rm(staged, { recursive: true, force: true });
}
