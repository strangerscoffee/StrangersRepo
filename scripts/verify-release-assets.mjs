import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

// Verify the exact files that the HTML rewriter will serve, before swapping the
// staged directory into place. A successful compile need not mean the graph is complete.
export async function verifyReleaseAssets(directory, manifest, { adminPage } = {}) {
  const files = new Set(manifest.files);
  if (adminPage) {
    const shell = await readFile(adminPage, 'utf8');
    for (const [,path] of shell.matchAll(/\b(?:href|src)=["'](\/[^"']+\.(?:css|js))["']/gi)) {
      if (!files.has(path)) throw new Error('Admin depends on an unpackaged asset: ' + path);
    }
  }
  const published = new Set();
  for (const path of files) {
    if (!/\.(?:js|css)$/.test(path)) continue;
    if (!/^\/[\w./-]+$/.test(path) || path.split('/').includes('..')) throw new Error('Unexpected asset path: ' + path);
    const normal = manifest.byGraph?.[path] ?? manifest.byContent?.[path] ?? manifest.current;
    for (const id of [normal, manifest.byAdmin?.[path] ?? normal]) {
      if (!/^[0-9a-f]{20}$/.test(id)) throw new Error('Invalid build ID for ' + path);
      published.add(id + path);
    }
  }
  if (!published.size) throw new Error('No browser files in this package.');
  await Promise.all([...published].map(async path => {
    const file = await stat(join(directory,path));
    if (!file.isFile() || !file.size) throw new Error('Empty or invalid packaged file: ' + path);
  }));
  return published.size;
}
