import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { transform } from 'esbuild';
import { check, contrast, contrastScores, generate, kebab, outOfDate, parseColour, SITE_KEYS, tokensCss } from '../scripts/design/build.mjs';
import * as source from '../scripts/design/source.mjs';
import { emailColours, pdfColours } from '../src/design/colours.ts';
import { ROOT } from './harness.mjs';

const css = readFileSync(ROOT + '/public/shared/tokens.css', 'utf8');
const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
const declared = text => [...text.matchAll(/(--[\w-]+)\s*:/g)].map(match => match[1]);
/** The rules in some CSS as {within, selector, body}, where within lists the at-rules round each one. */
function rules(text, within = []) {
  const found = [];
  let at = 0, start = 0, depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{' && !depth++) at = i;
    else if (text[i] === ';' && !depth) start = i + 1;
    else if (text[i] === '}' && !--depth) {
      const selector = text.slice(start, at).trim(), body = text.slice(at + 1, i);
      found.push(...(selector.startsWith('@') ? rules(body, [...within, selector]) : [{ within, selector, body }]));
      start = i + 1;
    }
  }
  assert.equal(depth, 0, 'every bracket is closed');
  return found;
}
const all = rules(plain);
const values = rule => Object.fromEntries(rule.body.split(';').map(line => line.trim()).filter(Boolean)
  .map(line => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1)]));
const changed = colours => ({ ...source, colours: { ...source.colours, ...colours } });

test('the generated files match the source', async () => {
  assert.deepEqual(await outOfDate(), [], 'Out of date. Run npm run design.');
  for (const text of Object.values(generate())) assert.match(text.split('\n')[0], /Made from source\.mjs, do not edit/);
  assert.match(execFileSync(process.execPath, [ROOT + '/scripts/design/build.mjs', '--check'], { encoding: 'utf8' }), /up to date/);
  assert.deepEqual(await outOfDate({ 'public/shared/tokens.css': css + ' ', 'src/design/missing.ts': '' }), ['public/shared/tokens.css', 'src/design/missing.ts']);
});

test('every listed pair can be read in light, dark and more contrast', () => {
  // The sums themselves, against well-known scores.
  assert.equal(contrast(parseColour('#000000'), parseColour('#ffffff')).toFixed(2), '21.00');
  assert.equal(contrast(parseColour('#767676'), parseColour('#ffffff')).toFixed(2), '4.54');

  const scores = contrastScores();
  assert.deepEqual(scores.filter(row => !row.ok), []);
  assert.deepEqual([...new Set(scores.map(row => row.mode))], ['light mode', 'dark mode', 'light mode with more contrast', 'dark mode with more contrast']);
  for (const { name, score } of scores) assert.ok(score >= (source.colours[name].kind === 'text' ? 4.5 : 3), `${name}: ${score}`);
  assert.doesNotThrow(() => check());
});

test('the build refuses colours that are hard to read, naming the pair and score', () => {
  assert.throws(() => generate(changed({ bad: { ...source.colours.bad, light: '#ff9d95' } })), error => {
    assert.match(error.message, /^Refused: bad \(#ff9d95\) on surface in light mode scores 1\.99 to 1\. It needs 4\.5 to 1\.$/m);
    assert.match(error.message, /^Refused: bad \(#ff9d95\) on badSoft in light mode scores 1\.\d\d to 1\. It needs 4\.5 to 1\.$/m);
    assert.doesNotMatch(error.message, /dark mode|more contrast/);
    return true;
  });
  assert.throws(() => check(changed({ quiet: { ...source.colours.quiet, dark: '#4d5767' } })), /Refused: quiet \(#4d5767\) on surface in dark mode scores/);
  assert.throws(() => check(changed({ controlLine: { ...source.colours.controlLine, light: '#c9d0da' } })),
    /Refused: controlLine \(#c9d0da\) on surface in light mode scores 1\.\d\d to 1\. It needs 3 to 1\./);
  // A text colour can't slip through by being left out of the pairs, or a pair by naming nothing.
  assert.throws(() => check(changed({ extra: { kind: 'text', light: '#ffffff', dark: '#000000', use: '' } })), /extra is text, but no pair says what it's shown on/);
  assert.throws(() => check({ ...source, pairs: [...source.pairs, { show: ['text'], on: ['paper'] }] }), /There is no colour called paper/);
  assert.throws(() => check({ ...source, pairs: [...source.pairs, { show: ['text'], on: ['sunk'] }] }), /"sunk" is see-through/);
});

test('colours use plain light and dark blocks that every phone understands', () => {
  assert.doesNotMatch(css + generate()['public/shared/tokens.css'], /light-dark\(|color-mix\(/);
  assert.match(plain, /^\s*@layer reset, tokens, parts, layout, site;\s*@layer tokens\{/);
  assert.ok(all.every(rule => rule.within[0] === '@layer tokens'), 'nothing is outside the layer, so old rules still win');

  const names = Object.keys(source.colours).map(name => '--sc-' + kebab(name));
  const [light, dark, chosen] = all.filter(rule => '--sc-page' in values(rule));
  assert.deepEqual([light.within.slice(1), light.selector], [[], ':root']);
  assert.deepEqual([dark.within.slice(1), dark.selector], [['@media (prefers-color-scheme: dark)'], ':root:not([data-theme="light"])']);
  assert.deepEqual([chosen.within.slice(1), chosen.selector], [[], ':root[data-theme="dark"]']);
  assert.deepEqual(values(dark), values(chosen), 'dark looks the same however it was chosen');
  assert.deepEqual(Object.keys(values(light)), Object.keys(values(dark)));
  for (const name of names) assert.ok(name in values(light), name);

  // Printing comes last and puts back every colour that dark changed.
  const paper = all.filter(rule => rule.within.at(-1) === '@media print');
  assert.deepEqual(all.slice(-paper.length), paper);
  assert.equal(paper[0].selector, ':root,:root:not([data-theme="light"]),:root[data-theme="dark"]');
  const printed = values(paper[0]);
  assert.deepEqual(Object.keys(values(light)).filter(name => !(name in printed)), []);
  for (const name of ['--sc-text', '--sc-accent', '--sc-ok-soft', '--sc-line']) assert.equal(printed[name], values(light)[name]);

  // A page that hasn't moved over isn't told it has a dark mode.
  for (const rule of all.filter(rule => 'color-scheme' in values(rule))) {
    assert.ok(rule.selector.split(',').every(part => part.startsWith(':root[data-site="')), rule.selector);
  }
});

test('the new names never clash with ones already in use', () => {
  const mine = new Set(declared(plain));
  assert.ok(mine.size > 80);
  assert.deepEqual([...mine].filter(name => !name.startsWith('--sc-')), []);
  const files = globSync('public/**/*.{css,html,js}', { cwd: ROOT }).filter(file => !/public\/\.?_releases|shared\/tokens\.css$/.test(file));
  assert.ok(files.some(file => file.endsWith('theme.css')) && files.some(file => file.includes('consumer-preview/')));
  // The page editor's spare shop themes give the shared parts their colours on purpose, in one rule for those themes only.
  const THEMES = /^\[data-consumer-theme\]:is\(\[data-consumer-theme="espresso"\],.*?\n\}$/gms;
  const clashes = files.flatMap(file => {
    let text = readFileSync(ROOT + '/' + file, 'utf8');
    if (file.endsWith('consumer-preview/assets/editor-render.css')) {
      const themes = text.match(THEMES);
      assert.equal(themes?.length, 1);
      assert.ok(declared(themes[0]).every(name => /^--sc-(?:page|surface|chosen|glass|text|quiet|line|control-line|focus|sunk|ambient|accent|on-accent)/.test(name)));
      text = text.replace(THEMES, '');
    }
    const used = [...declared(text), ...[...text.matchAll(/setProperty\(\s*["'`](--[\w-]+)/g)].map(match => match[1])];
    return [...new Set(used)].filter(name => mine.has(name)).map(name => `${file} also sets ${name}`);
  });
  assert.deepEqual(clashes, []);
});

test('the four sites each set the same eleven values', () => {
  assert.deepEqual(Object.keys(source.sites), ['shop', 'trade', 'staff', 'admin']);
  assert.equal(SITE_KEYS.length, 11);
  const names = SITE_KEYS.map(key => `--sc-${kebab(key)}-size`);
  const own = site => all.filter(rule => new RegExp(`^(:where\\(:root\\),)?\\[data-site="${site}"\\]$`).test(rule.selector));
  for (const site of Object.keys(source.sites)) {
    const [base, ...others] = own(site);
    assert.deepEqual(base.within, ['@layer tokens']);
    assert.deepEqual(Object.keys(values(base)), names, site);
    // A phone or touch screen only changes those same values.
    for (const rule of others) for (const name of Object.keys(values(rule))) assert.ok(names.includes(name), `${site} ${name}`);

    const touch = others.filter(rule => rule.within.at(-1) === '@media (any-pointer: coarse)');
    const control = parseFloat({ ...values(base), ...touch.map(values)[0] }['--sc-control-size']);
    assert.ok(control >= 44, `${site} buttons are ${control}px on a touch screen`);
    const typed = all.find(rule => rule.within.at(-1) === '@media (max-width: 700px),(any-pointer: coarse)');
    assert.equal(values(typed)['--sc-input-size'], 'max(16px,1rem)');
    assert.ok(source.sites[site].text >= 16 || typed.selector.includes(`[data-site="${site}"]`), `${site} fields don't zoom on iPhones`);
  }
  const { move, ...missing } = source.sites.staff;
  for (const staff of [missing, { ...source.sites.staff, extra: 1 }, { ...missing, move: '1s' }]) {
    assert.throws(() => check({ ...source, sites: { ...source.sites, staff } }), /The staff site/);
  }
});

test('emails and PDFs get the same colours, solid and light', () => {
  for (const list of [emailColours, pdfColours]) {
    for (const [name, value] of Object.entries(list)) {
      assert.match(value, /^#[0-9a-f]{6}$/);
      if (source.colours[name].light.startsWith('#')) assert.equal(value, source.colours[name].light);
    }
    for (const [name, on] of [['text', 'surface'], ['quiet', 'surface'], ['quiet', 'sunk'], ['accentText', 'accentSoft'], ['onAccent', 'accent'], ['ok', 'okSoft'], ['warn', 'warnSoft'], ['bad', 'badSoft']]) {
      assert.ok(contrast(parseColour(list[name]), parseColour(list[on])) >= 4.5, `${name} on ${on}`);
    }
  }
  assert.ok(contrast(parseColour(emailColours.quiet), parseColour(emailColours.page)) >= 4.5);
});

test('tokens.css is valid and still says the same once it is minified', async () => {
  const { code, warnings } = await transform(tokensCss(), { loader: 'css', minify: true });
  assert.deepEqual(warnings, []);
  assert.deepEqual(new Set(declared(code)), new Set(declared(plain)));
});
