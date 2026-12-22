/*
 * Makes the shared look's files from source.mjs:
 *   node scripts/design/build.mjs           check the colours, then write the files (npm run design)
 *   node scripts/design/build.mjs --check   say whether the files match the source, without writing (npm run design:check)
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as source from './source.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const SITE_KEYS = ['text', 'title', 'small', 'control', 'padControl', 'gap', 'pad', 'panel', 'field', 'picture', 'move'];
export const NEEDS = { text: 4.5, mark: 3 };
const MODES = [{ dark: false }, { dark: true }, { dark: false, firm: true }, { dark: true, firm: true }];
const modeName = mode => (mode.dark ? 'dark' : 'light') + (mode.firm ? ' mode with more contrast' : ' mode');

export const kebab = name => name.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
const token = (...parts) => '--sc-' + parts.map(kebab).join('-');

/* ---------- colour sums ---------- */

export function parseColour(value) {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value);
  if (hex) return [...hex.slice(1).map(pair => parseInt(pair, 16)), 1];
  const rgba = /^rgba\((\d{1,3}),(\d{1,3}),(\d{1,3}),(0|1|0?\.\d+)\)$/.exec(value);
  const parts = rgba?.slice(1).map(Number);
  if (!parts || parts.slice(0, 3).some(part => part > 255)) throw new Error(`Write colours as #rrggbb or rgba(r,g,b,.a), not ${value}.`);
  return parts;
}
const layer = ([r, g, b, a], under) => [...[r, g, b].map((part, i) => part * a + under[i] * (1 - a)), 1];
const toHex = colour => '#' + colour.slice(0, 3).map(part => Math.round(part).toString(16).padStart(2, '0')).join('');
function luminance(colour) {
  const [r, g, b] = colour.map(part => (part /= 255) <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4);
  return .2126 * r + .7152 * g + .0722 * b;
}
/** The WCAG contrast of two solid colours, from 1 (the same) to 21 (black on white). */
export function contrast(a, b) {
  const [lighter, darker] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (lighter + .05) / (darker + .05);
}

/** Every colour's value in one mode. More contrast also makes glass solid, as in tokens.css. */
function palette({ colours }, { dark = false, firm = false }) {
  const values = Object.fromEntries(Object.entries(colours).map(([name, colour]) =>
    [name, firm && colour.firm ? colour.firm[Number(dark)] : dark ? colour.dark : colour.light]));
  if (firm) values.glass = values.glassThick = values.surface;
  return values;
}

/** "sunk over glass over page" as solid colours: one, or one for each soft patch when the page shows through. */
function backgrounds(design, values, stack, dark) {
  const names = stack.split(' over ');
  const colour = name => {
    if (!name.startsWith('#') && !Object.hasOwn(values, name)) throw new Error(`There is no colour called ${name} (in "${stack}").`);
    return parseColour(name.startsWith('#') ? name : values[name]);
  };
  const base = colour(names.at(-1));
  if (base[3] !== 1) throw new Error(`"${stack}" is see-through: say what it's over.`);
  const bases = names.at(-1) === 'page' ? [base, ...design.ambient.map(patch => layer(parseColour(patch[dark ? 3 : 2]), base))] : [base];
  return bases.map(under => names.slice(0, -1).reduceRight((below, name) => layer(colour(name), below), under));
}

/** Every listed pair in every mode, with its lowest score and whether that's enough. */
export function contrastScores(design = source) {
  return MODES.flatMap(mode => {
    const values = palette(design, mode);
    return design.pairs.flatMap(({ show, on }) => show.flatMap(name => on.map(stack => {
      const need = NEEDS[design.colours[name]?.kind];
      if (!need) throw new Error(`${name} is in the pairs, so its kind has to be text or mark.`);
      const score = Math.min(...backgrounds(design, values, stack, mode.dark)
        .map(background => contrast(layer(parseColour(values[name]), background), background)));
      return { name, value: values[name], stack, mode: modeName(mode), score, need, ok: score >= need };
    })));
  });
}

/** Throws with every problem at once, so nothing is written from a source that isn't right. */
export function check(design = source) {
  const problems = [];
  for (const [site, values] of Object.entries(design.sites)) {
    const { phone = {}, ...sizes } = values;
    if (String(Object.keys(sizes)) !== String(SITE_KEYS)) problems.push(`The ${site} site has to set exactly these, in order: ${SITE_KEYS.join(', ')}.`);
    const unknown = Object.keys(phone).filter(key => !SITE_KEYS.includes(key));
    if (unknown.length) problems.push(`The ${site} site can't change ${unknown.join(', ')} on a phone.`);
    if ([...Object.values(sizes), ...Object.values(phone)].some(value => !Number.isFinite(value) || value < 0)) problems.push(`The ${site} site's values have to be plain numbers.`);
  }
  const covered = new Set(design.pairs.flatMap(pair => pair.show));
  for (const [name, { kind }] of Object.entries(design.colours)) {
    if (NEEDS[kind] && !covered.has(name)) problems.push(`${name} is ${kind}, but no pair says what it's shown on.`);
  }
  // Rounded down, so a near miss never reads as a pass.
  const short = score => (Math.floor(score * 100) / 100).toFixed(2);
  const refused = new Set();
  for (const { name, value, stack, mode, score, need, ok } of contrastScores(design)) {
    // Say it once: more contrast repeats the light and dark colours it doesn't change.
    const pair = `${name} ${value} ${stack} ${mode.split(' ')[0]}`;
    if (!ok && !refused.has(pair)) problems.push(`Refused: ${name} (${value}) on ${stack} in ${mode} scores ${short(score)} to 1. It needs ${need} to 1.`);
    if (!ok) refused.add(pair);
  }
  if (problems.length) throw new Error(problems.join('\n'));
}

/* ---------- tokens.css ---------- */

const DARK_CHOSEN = ':root[data-theme="dark"]', DARK_DEVICE = ':root:not([data-theme="light"])';
// As strong as both dark blocks, so a later rule wins in either theme.
const ANY_THEME = `:root,${DARK_DEVICE},${DARK_CHOSEN}`;
const indent = text => text.replace(/^(?=.)/gm, '  ');
const block = (selector, lines) => `${selector}{\n${indent(lines.join('\n'))}\n}`;
const media = (query, body) => `@media ${query}{\n${indent(body)}\n}`;
const set = (name, value, use) => `${name}:${value};${use ? ` /* ${use} */` : ''}`;

function ambientCss(design, dark) {
  return design.ambient.map(([size, place, light, night]) => `radial-gradient(${size} at ${place},${dark ? night : light},transparent 70%)`).join(',');
}

function themeLines(design, dark, notes) {
  const values = palette(design, { dark });
  return [
    ...Object.entries(design.colours).map(([name, { use }]) => set(token(name), values[name], notes && use)),
    set('--sc-ambient', ambientCss(design, dark), notes && 'the soft colours in the corners of the page'),
    ...Object.entries(design.materials).map(([name, material]) => set(token(name), dark ? material.dark : material.light, notes && material.use)),
  ];
}
function firmLines(design, dark) {
  const values = palette(design, { dark, firm: true });
  return Object.keys(design.colours).filter(name => design.colours[name].firm || /^glass(Thick)?$/.test(name)).map(name => set(token(name), values[name]));
}
/** Light, then the device's dark setting, then dark chosen on the page. inside: a part of the page, not the page itself. */
function themed(lines, query = '', inside = '') {
  const and = query && ' and ' + query;
  const chosen = [block(':root' + inside, lines(false)), block(DARK_CHOSEN + inside, lines(true))].map(text => query ? media(query, text) : text);
  return [chosen[0], media('(prefers-color-scheme: dark)' + and, block(DARK_DEVICE + inside, lines(true))), chosen[1]];
}
/** What dims the page behind a window. Older browsers don't hand the page's own values down to it. */
function scrimLines(design, dark) {
  return [set('--sc-scrim', palette(design, { dark }).scrim), set('--sc-scrim-blur', design.materials.scrimBlur[dark ? 'dark' : 'light'])];
}

/** Text sizes grow with the browser's own text size, so they're written in rem: 16px is 1rem. */
const rem = text => String(text).replace(/(\d*\.?\d+)px/g, (_, px) => Number((px / 16).toFixed(5)) + 'rem');
const WORDS = ['text', 'title', 'small'];
const siteLines = (values, notes = {}) => Object.entries(values).map(([key, value]) =>
  set(token(key, 'size'), key === 'move' ? value + 'ms' : WORDS.includes(key) ? rem(value + 'px') : value + 'px', notes[key]));

export function tokensCss(design = source) {
  const { sites, fallbackSite, siteValues, phoneWidth, touchTarget, phoneInput, shared, materials, fromSite } = design;
  const names = Object.keys(sites);
  // :where() gives a page without a site the fallback, and never beats a site's own values.
  const selector = site => (site === fallbackSite ? ':where(:root),' : '') + `[data-site="${site}"]`;
  const everySite = ':where(:root),' + names.map(site => `[data-site="${site}"]`).join(',');
  const sized = names.map((site, i) => {
    const { phone, ...values } = sites[site];
    return block(selector(site), siteLines(values, i ? {} : siteValues));
  });
  const phones = names.filter(site => sites[site].phone).map(site => block(selector(site), siteLines(sites[site].phone)));
  const tapped = names.filter(site => sites[site].control < touchTarget).map(site => block(selector(site), siteLines({ control: touchTarget })));
  const typed = names.filter(site => sites[site].text < phoneInput).map(site => `[data-site="${site}"]`);
  const pageColour = theme => names.map(site => `:root[data-site="${site}"]${theme}`).join(',');
  const solid = [set('--sc-glass', 'var(--sc-surface)'), set('--sc-glass-thick', 'var(--sc-surface)'), set('--sc-ambient', 'none'), set('--sc-blur', 'none'), set('--sc-scrim-blur', 'none')];

  const sections = [
    ['Colours and depth, light and dark', [
      ...themed(dark => themeLines(design, dark, !dark)),
      ...themed(dark => scrimLines(design, dark), '', ' ::backdrop'),
    ]],
    ['Only a page that has moved over (it names its site) tells the browser it has a dark mode', [
      block(pageColour(''), ['color-scheme:light dark;']),
      block(pageColour('[data-theme="light"]'), ['color-scheme:light;']),
      block(pageColour('[data-theme="dark"]'), ['color-scheme:dark;']),
    ]],
    ['The same on every site', [
      block(':root', Object.entries(shared).flatMap(([group, steps]) =>
        Object.entries(steps).map(([name, [value, use]]) => set(token(group, name), group === 'type' ? rem(value) : value, use)))),
    ]],
    ['How each site feels', [
      ...sized,
      ...(phones.length ? [media(`(max-width: ${phoneWidth}px)`, phones.join('\n'))] : []),
      ...(tapped.length ? [media('(any-pointer: coarse)', tapped.join('\n'))] : []),
    ]],
    ['Worked out from the site’s own values', [
      block(everySite, Object.entries(fromSite).map(([key, [value, use]]) => set(token(key, 'size'), value, use))),
    ]],
    [`Words typed into a field: the site’s own size, but never under ${phoneInput}px on a phone or touch screen, where iPhones zoom in`, [
      block(everySite, [set('--sc-input-size', 'var(--sc-text-size)')]),
      ...(typed.length ? [media(`(max-width: ${phoneWidth}px),(any-pointer: coarse)`, block(typed.join(','), [set('--sc-input-size', `max(${phoneInput}px,${rem(phoneInput + 'px')})`)]))] : []),
    ]],
    ['What people have asked their device for', [
      media('(prefers-reduced-motion: reduce)', [
        block(':root', Object.keys(shared.speed).map(name => set(token('speed', name), '0ms'))),
        block(everySite, siteLines({ move: 0 })),
      ].join('\n')),
      ...themed(dark => firmLines(design, dark), '(prefers-contrast: more)'),
      media('(prefers-reduced-transparency: reduce)', [
        block(ANY_THEME, solid),
        block(ANY_THEME.split(',').map(theme => theme + ' ::backdrop').join(','), solid.slice(-1)),
      ].join('\n')),
      media('(forced-colors: active)', block(ANY_THEME, [
        set('--sc-line', 'CanvasText'), set('--sc-glass-edge', 'CanvasText'), set('--sc-control-line', 'ButtonText'), set('--sc-focus', 'Highlight'), set('--sc-ambient', 'none'),
      ])),
      `@supports not ((backdrop-filter:blur(1px)) or (-webkit-backdrop-filter:blur(1px))){\n${indent(block(ANY_THEME, solid.slice(0, 2)))}\n}`,
    ]],
    ['Paper is always light and flat', [
      media('print', [
        block(ANY_THEME, [
          ...Object.entries({ ...palette(design, {}), page: design.colours.surface.light }).filter(([name]) => !/^glass(Thick)?$/.test(name)).map(([name, value]) => set(token(name), value)),
          ...solid,
          ...Object.keys(materials).filter(name => !/blur/i.test(name)).map(name => set(token(name), 'none')),
        ]),
        block(pageColour('') + ',' + pageColour('[data-theme]'), ['color-scheme:light;']),
      ].join('\n')),
    ]],
  ];
  const body = sections.map(([title, blocks]) => `/* ${title}. */\n${blocks.join('\n')}`).join('\n\n');
  return '/* Made from source.mjs, do not edit. Change scripts/design/source.mjs, then run npm run design. */\n' +
    `@layer reset, tokens, parts, layout, site;\n\n@layer tokens{\n${indent(body)}\n}\n`;
}

/* ---------- emails and PDFs ---------- */

export function coloursModule(design = source) {
  const values = palette(design, {});
  const surface = parseColour(values.surface);
  const lists = Object.entries(design.documents).map(([list, names]) => {
    const lines = names.map(name => `  ${name}: "${toHex(layer(parseColour(values[name]), surface))}", // ${design.colours[name].use}`);
    return `export const ${list} = {\n${lines.join('\n')}\n} as const;\n`;
  });
  return '// Made from source.mjs, do not edit. Change scripts/design/source.mjs, then run npm run design.\n' +
    '// The shared light colours for emails and PDFs, with see-through ones worked out on white.\n\n' + lists.join('\n');
}

/** The PDF colours again as plain JavaScript, for the PDFs made in the browser. */
export const pdfColoursScript = (design = source) =>
  coloursModule({ ...design, documents: { pdfColours: design.documents.pdfColours } }).replace(' for emails and PDFs', ' for PDFs').replace(' as const', '');

/* ---------- the Shared parts page in Admin ---------- */

/** What each colour is for and its lowest score, for /admin#parts. The page reads the values themselves from tokens.css. */
export function scoresScript(design = source) {
  const rows = contrastScores(design), say = stack => stack.replace(/#000000/, 'black').replace(/#ffffff/, 'white').replace(/[A-Z]/g, c => '-' + c.toLowerCase());
  const lowest = (found, words) => {
    const row = found.sort((a, b) => a.score - b.score)[0];
    // Rounded down, as in a refusal.
    return row ? [Math.floor(row.score * 100) / 100, words(row)] : null;
  };
  const colours = Object.entries(design.colours).map(([name, { kind, use }]) => {
    const score = mode => {
      const listed = rows.filter(row => row.mode === mode + ' mode');
      return NEEDS[kind] ? lowest(listed.filter(row => row.name === name), row => 'on ' + say(row.stack))
        : lowest(listed.filter(row => row.need === NEEDS.text && row.stack.split(' over ')[0] === name), row => `with ${say(row.name)}${row.stack === name ? '' : ', ' + say(row.stack.slice(name.length + 1))}`);
    };
    return { name: token(name), kind, use, need: NEEDS[kind] ?? NEEDS.text, light: score('light'), dark: score('dark') };
  });
  const list = items => `[\n${items.map(item => `    ${JSON.stringify(item)},\n`).join('')}  ]`;
  const named = (entries, group) => entries.map(([name, { use, 1: note }]) => ({ name: token(...group, name), use: use ?? note }));
  return '// Made from source.mjs, do not edit. Change scripts/design/source.mjs, then run npm run design.\n' +
    '// What the shared look is for and how readable it is, for the Shared parts page. The values are in tokens.css.\n' +
    `window.AdminPartsLook = {\n  colours: ${list(colours)},\n  materials: ${list(named(Object.entries(design.materials), []))},\n` +
    `  type: ${list([...named(Object.entries(design.shared.type), ['type']), ...Object.entries(design.fromSite).map(([name, [, use]]) => ({ name: token(name, 'size'), use }))])},\n` +
    `  feel: ${list(Object.entries(design.siteValues).map(([name, use]) => ({ name: token(name, 'size'), use })))},\n};\n`;
}

/** Each generated file and what it should hold. Refuses first if anything is hard to read. */
export function generate(design = source) {
  check(design);
  return { 'public/shared/tokens.css': tokensCss(design), 'src/design/colours.ts': coloursModule(design), 'public/shared/pdf-colours.js': pdfColoursScript(design), 'public/admin/parts-look.js': scoresScript(design) };
}

/** The generated files that don't match the source. */
export async function outOfDate(files = generate()) {
  const found = await Promise.all(Object.entries(files).map(async ([path, text]) => {
    const saved = await readFile(ROOT + path, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
    return saved === text ? [] : [path];
  }));
  return found.flat();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const files = generate();
    const scores = contrastScores();
    const lowest = scores.filter(row => row.need === NEEDS.text).sort((a, b) => a.score - b.score)[0];
    const summary = `${scores.length} colour pairs are readable. The closest is ${lowest.name} on ${lowest.stack} in ${lowest.mode}, ${lowest.score.toFixed(2)} to 1.`;
    if (process.argv.includes('--check')) {
      const old = await outOfDate(files);
      if (old.length) throw new Error(`Out of date: ${old.join(', ')}. Run npm run design.`);
      console.log(summary + '\nThe generated files are up to date.');
    } else {
      for (const [path, text] of Object.entries(files)) {
        await mkdir(dirname(ROOT + path), { recursive: true });
        await writeFile(ROOT + path, text);
      }
      console.log(summary + `\nWrote ${Object.keys(files).join(', ')}.`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
