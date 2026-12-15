import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserAssetGraphs } from '../scripts/browser-asset-graphs.mjs';

async function build(files) {
  const emitted = new Map();
  const { byGraph, applications } = await browserAssetGraphs(new Map(Object.entries(files)), {}, () => null,
    (id, paths) => emitted.set(id, new Map(paths)));
  const output = path => emitted.get(byGraph['/' + path]).get(path);
  return { byGraph, applications, output };
}

test('application cycles retain a single module identity and changes propagate to their importers', async () => {
  const sources = {
    'admin/entry.js': 'export { fromRota } from "/rota/entry.js";',
    'rota/entry.js': 'import { fromShared } from "../shared/counter.js"; export const fromRota = fromShared;',
    'shared/counter.js': 'export const fromShared = await import("/admin/entry.js?feature=1");',
    'orders/load.js': 'void import(/* late */ "../rota/entry.js");',
    'wholesale/entry.js': 'const comment = `import("/admin/entry.js")`;',
    'consumer-preview/assets/app.js': 'console.debug("retail");',
  };
  const old = await build(sources);
  const cycle = old.applications.admin;
  assert.equal(cycle, old.applications.rota);
  assert.equal(cycle, old.byGraph['/shared/counter.js']);
  assert.equal(old.output('rota/entry.js'), sources['rota/entry.js']);
  assert.equal(old.output('shared/counter.js'), `export const fromShared = await import("/_releases/${cycle}/admin/entry.js?feature=1");`);
  assert.equal(old.output('orders/load.js'), `void import(/* late */ "/_releases/${cycle}/rota/entry.js");`);
  assert.equal(old.output('wholesale/entry.js'), sources['wholesale/entry.js']);
  const changed = await build({ ...sources, 'shared/counter.js': sources['shared/counter.js'] + '\n// changed' });
  assert.notEqual(changed.applications.admin, cycle);
  assert.notEqual(changed.applications.staff, old.applications.staff);
  assert.equal(changed.applications.wholesale, old.applications.wholesale);
  assert.equal(changed.applications.retail, old.applications.retail);
  assert.deepEqual((await build(sources)).byGraph, old.byGraph);
});

test('styles pin bundled imports without rewriting comments, fragments or external URLs', async () => {
  const sources = {
    'admin/entry.css': '@import /* keep */ "../shared/colour.css?theme=1" screen;\n/* url(/shared/colour.css) */\na { mask: url(#mask); background: url(https://example.test/test.svg); }',
    'shared/colour.css': 'a { color: red; }',
    'consumer-preview/assets/style.css': '@import url(./typography.css);',
    'consumer-preview/assets/typography.css': 'a { color: blue; }',
  };
  const result = await build(sources);
  const shared = result.byGraph['/shared/colour.css'];
  assert.equal(result.output('admin/entry.css'), sources['admin/entry.css'].replace('../shared/colour.css', `/_releases/${shared}/shared/colour.css`));
  assert.equal(result.output('consumer-preview/assets/style.css'), sources['consumer-preview/assets/style.css']);
});
