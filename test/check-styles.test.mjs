import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { checkOrderFiles, checkStyles, count, findStyles, isPurple, lower, problems, sizeNames, start, startingPoint } from '../scripts/check-styles.mjs';

const EXCEPTIONS = 'scripts/style-exceptions.json', ORDERS = 'scripts/wholesale-order-files.json';
const kinds = (file, source, options) => count(findStyles(file, source, options))[file] ?? {};

/** A tiny project of its own. */
function project(t, files, { counts = {}, artwork = [], skip = [], orders = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'strangers-styles-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  const read = path => JSON.parse(readFileSync(join(root, path), 'utf8'));
  put(EXCEPTIONS, JSON.stringify({ skip, artwork, counts }));
  put(ORDERS, JSON.stringify({ files: orders }));
  for (const [path, text] of Object.entries(files)) put(path, text);
  return { root, put, read };
}

test('no new one-off styles, and no new file reads wholesale orders directly', () => {
  assert.equal(problems(), undefined);
});

test('one-offs in a stylesheet are found, and shared values are left alone', () => {
  assert.deepEqual(kinds('public/a.css', `
    /* color:#ff0000; font-size:99px */
    .a{color:#ff0000;background:rgb(1 2 3 / .5);border:1px solid white;font:600 14px/20px var(--body)}
    .b{font-size:13px;border-radius:0 0 8px 8px;box-shadow:0 1px 2px var(--line);filter:drop-shadow(0 2px 3px var(--line))}
    @media (max-width:520px){.b:hover{border-top-left-radius:.5rem;font-size:clamp(20px,5vw,30px)}}
    .c{background:url("data:image/svg+xml,%3Csvg fill='%23123456'%3E")}
  `), { colours: 4, textSizes: 3, corners: 2, shadows: 2 });
  assert.deepEqual(kinds('public/a.css', `
    .a{color:var(--sc-text);background:color-mix(in srgb,var(--sc-accent) 20%,transparent);border-color:currentColor;grid-area:red;animation:tan 1s}
    .b{font-size:var(--sc-text-size);font-size:inherit;font-size:1em;border-radius:0;border-radius:calc(var(--sc-panel-size) - 4px);box-shadow:none;box-shadow:var(--sc-shine),var(--sc-lift)}
    .c{mask:linear-gradient(#000,transparent);background:url(#abc123);content:"#fff";filter:blur(4px)}
    a[href="#fff"]:hover{outline:2px solid Highlight}
  `), {});
});

test('a size, corner or shadow kept in a page’s own property counts, wherever it’s used', () => {
  const sheet = ':root{--big:17px;--soft:0 1px 2px var(--line);--round:9px;--gap:12px}';
  const names = sizeNames([sheet, '.a{font-size:var(--big);box-shadow:var(--soft);border-radius:var(--corner);gap:var(--gap)}', ':root{--corner:var(--round)}']);
  assert.deepEqual(kinds('public/a.css', sheet, { names }), { textSizes: 1, shadows: 1, corners: 1 });
  assert.deepEqual(kinds('public/a.css', '.a{font-size:var(--sc-text-size,17px)}'), { textSizes: 1 }, 'so does a spare value');
});

test('one-offs in style text inside scripts and pages are found', () => {
  assert.deepEqual(kinds('public/a.js', `
    // color:#ff0000
    el.style.fontSize = "13px";
    mk("div", { borderRadius: big ? "16px" : "var(--sc-panel-size)", boxShadow: "0 1px 2px var(--line)", color: dark ? "white" : fg });
    node.style.setProperty("font-size", "15px");
    const svg = \`<svg style="font-size:\${size}px;color:#123456" fill="\${colour}"><path stroke="#fff"/></svg>\`;
    const css = '.x{border-radius:' + '4px}.y{border-radius:6px}';
  `), { colours: 3, textSizes: 2, corners: 2, shadows: 1 });
  assert.deepEqual(kinds('public/a.js', `
    $("#add-location"); $("#fee"); note("Order #1234 is ready"); say("&#163;4"); go("#abc/12"); const n = "white";
  `), {}, 'names, links, order numbers and words are not colours');
  assert.deepEqual(kinds('public/a.html', '<style>\n.a{font-size:13px}\n</style>\n<p style="color:#ff0000">#abc123</p>'), { colours: 1, textSizes: 1 });
  assert.equal(findStyles('public/a.html', '<style>\n.a{font-size:13px}\n</style>')[0].line, 2);
});

test('purple is counted as well, including greys tinted with it', () => {
  for (const value of ['#55409d', '#514094', '#f6f5fa', 'rgb(104, 85, 182)', 'hsl(255 40% 50%)', 'rebeccapurple']) assert.ok(isPurple(value), value);
  for (const value of ['#0062cc', '#4ea4ff', '#0b1220', '#c0261b', '#17733a', '#ffffff', '#808080', 'rgba(0,98,204,.1)', 'steelblue']) assert.ok(!isPurple(value), value);
  assert.deepEqual(kinds('public/a.css', '.a{color:#55409d}'), { colours: 1, purple: 1 });
});

test('a rise fails with the file and line, and a fall asks for the number to be lowered', t => {
  const { root, put, read } = project(t, { 'public/a.css': '.a{color:#ff0000}\n.b{font-size:13px}\n' }, { counts: { 'public/a.css': { colours: { '#ff0000': 1 }, textSizes: { '13px': 1 } } } });
  assert.equal(problems(root), undefined);
  put('public/a.css', '.a{color:#ff0000}\n.b{font-size:13px}\n.c{color:#00ff00}\n');
  const risen = problems(root);
  assert.match(risen, /public\/a\.css has 2 one-off colours, and 1 is allowed\. Use a shared colour from public\/shared\/tokens\.css/);
  assert.match(risen, /public\/a\.css:3 {2}#00ff00 {3}in color:#00ff00/);
  put('public/new.css', '.a{border-radius:3px}');
  assert.match(problems(root), /public\/new\.css has 1 one-off corner size, and none are allowed/);

  // Lowering takes the easy win and leaves the two rises failing.
  put('public/a.css', '.a{color:#ff0000}\n.c{color:#00ff00}\n');
  assert.match(problems(root), /npm run styles:lower[\s\S]*public\/a\.css now has 0 one-off text sizes, and 1 is still allowed/);
  assert.deepEqual(lower(root), { lowered: 1, removed: 0 });
  assert.deepEqual(read(EXCEPTIONS).counts, { 'public/a.css': { colours: { '#ff0000': 1 } } });
  assert.match(problems(root), /2 one-off colours, and 1 is allowed/);
  rmSync(join(root, 'public/new.css'));
  rmSync(join(root, 'public/a.css'));
  lower(root);
  assert.deepEqual(read(EXCEPTIONS).counts, {});
  assert.equal(problems(root), undefined);
});

test('once the lists are on main, no total can be raised by hand', t => {
  const { root, put, read } = project(t, { 'public/a.css': '.a{color:#ff0000}', 'src/orders.ts': 'db("SELECT id FROM wholesale_preview")' },
    { counts: { 'public/a.css': { colours: { '#ff0000': 1 } } }, orders: ['src/orders.ts'] });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: root, stdio: 'pipe' });
  git('init', '-b', 'main'); git('add', '.'); git('commit', '-m', 'start');
  put('public/a.css', '.a{color:#ff0000}\n.b{color:#00ff00}');
  put('src/more.ts', 'db("SELECT data FROM wholesale_preview")');
  const lines = problems(root);
  assert.match(lines, /a\.css:2 {2}#00ff00/);
  assert.doesNotMatch(lines, /a\.css:1 /, 'only what looks new is shown');
  put(EXCEPTIONS, JSON.stringify({ ...read(EXCEPTIONS), counts: { 'public/a.css': { colours: { '#ff0000': 1, '#00ff00': 1 } } } }));
  put(ORDERS, JSON.stringify({ files: ['src/orders.ts', 'src/more.ts'] }));
  assert.match(problems(root), /allows 2 one-off colours altogether, and main allows 1\. The total can only go down/);
  assert.match(problems(root), /has src\/more\.ts, which main's list doesn't/);
  // Nor can one value on the list be swapped for another.
  put(ORDERS, JSON.stringify({ files: ['src/orders.ts'] })); rmSync(join(root, 'src/more.ts'));
  put('public/a.css', '.a{color:#00ff00}');
  put(EXCEPTIONS, JSON.stringify({ ...read(EXCEPTIONS), counts: { 'public/a.css': { colours: { '#00ff00': 1 } } } }));
  assert.match(problems(root), /has 1 one-off colour that main’s list doesn’t: #00ff00\. Values can only come off it/);
  assert.throws(() => start(root), /already on main, so it can only be lowered/);
  put('src/more.ts', 'db("SELECT data FROM wholesale_preview")');
  // Splitting a file moves its one-offs, and renaming one keeps its place.
  put('public/a.css', ''); put('public/b.css', '.a{color:#ff0000}');
  put(EXCEPTIONS, JSON.stringify({ ...read(EXCEPTIONS), counts: { 'public/b.css': { colours: { '#ff0000': 1 } } } }));
  rmSync(join(root, 'src/orders.ts'));
  put(ORDERS, JSON.stringify({ files: ['src/more.ts'] }));
  assert.equal(problems(root), undefined);
});

test('swapping one one-off for another is a rise, though the number stays the same', t => {
  const { root, put, read } = project(t, { 'public/a.css': '.a{color:#ff0000}\n.b{color:#ff0000}' });
  start(root);
  assert.deepEqual(read(EXCEPTIONS).counts, { 'public/a.css': { colours: { '#ff0000': 2 } } });
  assert.equal(problems(root), undefined);
  put('public/a.css', '.a{color:#ff0000}\n.b{color:#00ff00}');
  assert.match(problems(root), /public\/a\.css has 1 one-off colour that isn’t on its list\. Use a shared colour[\s\S]*a\.css:2 {2}#00ff00/);
  lower(root);
  assert.deepEqual(read(EXCEPTIONS).counts, { 'public/a.css': { colours: { '#ff0000': 1 } } }, 'lowering never adds the new one');
});

test('ways round the guard are counted too', () => {
  assert.deepEqual(kinds('public/a.css', `
    .a{font-size:calc(var(--sc-text-size) + 9px);border-radius:calc(var(--sc-panel-size) + 20px);box-shadow:0 0 calc(var(--sc-gap-size) + 40px) var(--sc-line)}
    .b{font-size:calc(var(--sc-text-size) * 1.4)}
    .c{font-size:calc(var(--sc-text-size) - 1px);border-radius:calc(var(--sc-panel-size) - 6px)}
  `), { textSizes: 2, corners: 1, shadows: 1 }, 'a sum with a shared size may only nudge it');
  assert.deepEqual(kinds('public/a.js', "el.style['font-size'] = '13px'; el.style[\"borderRadius\"] = `${9}px`; el.style.color = '#ff0000'; const css = `.x{font-size:${13}px;color:${'#00ff00'}}`;"),
    { colours: 2, textSizes: 2, corners: 1 });
  assert.deepEqual(kinds('public/a.mjs', 'el.style.fontSize = "13px";'), { textSizes: 1 }, 'a module is a script');
  assert.deepEqual(kinds('public/a.svg', '<svg xmlns="http://www.w3.org/2000/svg"><path fill="#ff0000" stroke="none"/><path style="stroke:#00ff00"/><g fill="currentColor"/></svg>'), { colours: 2 }, 'so is a picture file');
});

test('on GitHub, the guard compares with the commit before, and won’t pass if it can’t', t => {
  const { root, put } = project(t, { 'public/a.css': '' });
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], { cwd: root, stdio: 'pipe' }).toString().trim();
  git('init', '-b', 'work'); git('add', '.'); git('commit', '-m', 'one');
  assert.throws(() => startingPoint(root, true), /fetch-depth: 2/);
  const before = git('rev-parse', 'HEAD');
  put('public/a.css', '.a{color:inherit}'); git('add', '.'); git('commit', '-m', 'two');
  assert.equal(startingPoint(root, true), before);
  assert.match(readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8'), /fetch-depth: 2/);
});

test('artwork stays uncounted, but nothing else in its file can shelter there', t => {
  const artwork = [{ file: 'public/bags.css', selectors: '^\\.bag', reason: 'The bags.' }, { file: 'public/bags.js', lines: '^bag', reason: 'The bags.' }];
  const { root } = project(t, {
    'public/bags.css': '.bag{color:#ff0000}\n.bag .label{font-size:3px}\n.bag,.button{color:#00ff00}\n.button{color:#0000ff}',
    'public/bags.js': 'const bags = [\n  bag("#ff0000"),\n  "#00ff00",\n];',
  }, { artwork });
  assert.deepEqual(checkStyles(root).counts, { 'public/bags.css': { colours: 2 }, 'public/bags.js': { colours: 1 } });
  const bare = project(t, {}, { artwork: [{ file: 'public/gone.css' }] });
  assert.match(problems(bare.root), /say why public\/gone\.css is left out[\s\S]*public\/gone\.css has gone/);
});

test('only listed server files may use the wholesale orders table themselves', t => {
  const { root, put, read } = project(t, {
    'src/orders.ts': 'const a = db(`SELECT id FROM wholesale_preview\n WHERE kind=${kind}`);',
    'src/other.ts': '// wholesale_preview is looked after elsewhere\nconst index = "wholesale_preview_updated";',
  }, { orders: ['src/orders.ts'] });
  assert.equal(problems(root), undefined);
  put('src/other.ts', 'const a = 1;\nconst b = db(`UPDATE x SET y=${a}\n  WHERE id IN (SELECT id FROM wholesale_preview)`);');
  const { over } = checkOrderFiles(root);
  assert.equal(over.length, 1);
  assert.match(over[0], /src\/other\.ts uses the wholesale_preview table directly[\s\S]*src\/other\.ts:3$/);
  put('src/orders.ts', '');
  assert.match(problems(root), /src\/orders\.ts no longer uses the wholesale_preview table/);
  assert.deepEqual(lower(root), { lowered: 0, removed: 1 });
  assert.deepEqual(read(ORDERS).files, []);
});
