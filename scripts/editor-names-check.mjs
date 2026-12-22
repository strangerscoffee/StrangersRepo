// Keeps the shop's editable places honest: a name that has ever been used must still be on its page, holding the same
// kind of thing, or be listed as renamed or retired in editor-names.js, because saved edits are found by it. Every
// name in the pages must be one the editor offers. See docs/shop-editor.md.
//
//   node scripts/editor-names-check.mjs         checks today's names against scripts/editor-names.json
//   node scripts/editor-names-check.mjs --add   records new names, once nothing else needs attention (it never takes one away)
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PAGES, cataloguePageForKey } from '../public/consumer-preview/assets/editor-model.js';
import { RENAMED, RETIRED } from '../public/consumer-preview/assets/editor-names.js';

const register = fileURLToPath(new URL('editor-names.json', import.meta.url));
const shop = fileURLToPath(new URL('../public/consumer-preview', import.meta.url));
const kinds = { text: 'words', link: 'a link', image: 'a photo', alt: 'a photo’s description', section: 'a section' };

/** Every name an edit can be saved under today and what it holds, by page. Coffee pages share the product template's names. */
export function namesToday(pages = PAGES) {
  const names = {};
  // A new coffee can have more tasting notes than any in the built-in range.
  for (const [key, page] of [...Object.entries(pages), ['product', cataloguePageForKey('product:any-new-coffee', null)]]) {
    const list = names[key.startsWith('product:') ? 'product' : key] ??= {};
    for (const field of page.fields) list[field.id] = field.kind;
    for (const section of page.sections) list['section-' + section.id] = 'section';
  }
  return names;
}

export function nameProblems(recorded, today, renamed = RENAMED, retired = RETIRED) {
  const problems = [], fresh = [];
  const pages = new Set([recorded, today, renamed, retired].flatMap(Object.keys));
  for (const page of pages) {
    const now = new Map(Object.entries(today[page] ?? {})), before = new Map(Object.entries(recorded[page] ?? {})), gone = new Set(retired[page]);
    const moved = new Map(Object.entries(renamed[page] ?? {}));
    for (const [name, kind] of before) {
      const next = now.get(name) ?? (moved.has(name) ? now.get(moved.get(name)) ?? before.get(moved.get(name)) : undefined);
      if (next && next !== kind) {
        problems.push(`${page}.${name} held ${kinds[kind]} and now holds ${kinds[next]}, which its saved edits can’t be. Give the new place its own name and list ${name} in RETIRED.`);
      }
      if (!now.has(name) && !moved.has(name) && !gone.has(name)) {
        problems.push(`${page}.${name} has gone. Put its name back, or list it in RENAMED or RETIRED in editor-names.js.`);
      }
    }
    for (const name of now.keys()) {
      if (!before.has(name)) fresh.push(`${page}.${name} is new. Record it with node scripts/editor-names-check.mjs --add.`);
      if (gone.has(name)) problems.push(`${page}.${name} is on the page and also listed as retired. A retired name is never used again.`);
      if (moved.has(name)) problems.push(`${page}.${name} is on the page and also listed as renamed. An earlier name is never used again.`);
    }
    const targets = new Set();
    for (const [name, next] of moved) {
      if (!now.has(next) && !moved.has(next) && !gone.has(next)) problems.push(`${page}.${name} was renamed to ${next}, which isn’t on the page.`);
      if (targets.has(next)) problems.push(`${page}: two earlier names both became ${next}, so one of their edits would have no place.`);
      targets.add(next);
      const seen = new Set([name]);
      for (let step = next; moved.has(step); step = moved.get(step)) {
        if (seen.has(step)) { problems.push(`${page}.${name} is renamed in a circle.`); break; }
        seen.add(step);
      }
    }
  }
  return { problems, fresh };
}

/** Names in the pages' HTML that the editor doesn't offer: outside the main area, say, or among the page's own messages. */
export function unofferedNames(pages = PAGES, folder = shop) {
  const offered = new Set(Object.values(pages).flatMap(page => [...page.fields.map(field => field.place),
    ...page.sections.map(section => /^\[data-edit="(.+)"\]$/.exec(section.selector)[1])]));
  return readdirSync(folder, { recursive: true }).filter(file => file.endsWith('.html')).sort().flatMap(file =>
    [...readFileSync(join(folder, file), 'utf8').matchAll(/\sdata-edit="([^"@]*)/g)].map(match => match[1]).filter(name => !offered.has(name))
      .map(name => `${file}: "${name}" is on the page, but the editor doesn’t offer it. Put it inside a section, away from the page’s own messages and forms, or take the name off.`));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const inventory = spawnSync('python3', [fileURLToPath(new URL('consumer-editor-inventory.py', import.meta.url)), '--check'], { stdio: 'inherit' });
  if (inventory.status !== 0) process.exit(1);
  const today = namesToday();
  let recorded = JSON.parse(readFileSync(register, 'utf8'));
  const { problems, fresh } = nameProblems(recorded, today);
  problems.push(...unofferedNames());
  if (!process.argv.includes('--add')) problems.push(...fresh);
  if (problems.length) {
    console.error('Editable names need attention:\n  ' + problems.join('\n  '));
    process.exit(1);
  }
  if (fresh.length) {
    recorded = Object.fromEntries([...new Set([...Object.keys(recorded), ...Object.keys(today)])].map(page =>
      [page, Object.fromEntries(Object.entries({ ...recorded[page], ...today[page] }).sort(([a], [b]) => a < b ? -1 : 1))]));
    writeFileSync(register, JSON.stringify(recorded, null, 1) + '\n');
  }
  console.log(`Every one of the ${Object.values(recorded).flatMap(Object.keys).length} recorded names is on its page or listed as renamed or retired.`);
}
