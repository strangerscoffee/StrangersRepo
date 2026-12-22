/*
 * The style guard. It stops new one-off colours, text sizes, corners, shadows and purple being written into the
 * sites' own files, and stops new server files reading or writing wholesale orders and customers directly.
 *   npm run styles                    check (npm test does this too, through test/check-styles.test.mjs)
 *   npm run styles -- --list <file>   show every one-off found in a file, or in every file under a folder
 *   npm run styles:lower              after tidying up, lower the allowed numbers. It can't raise one.
 *   npm run styles -- --start         write the first list. It's refused once the list is on main.
 *
 * What's allowed today is in style-exceptions.json (each value and how often each file has it, and the artwork that
 * stays) and wholesale-order-files.json. Both should only ever shrink.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, globSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const EXCEPTIONS = 'scripts/style-exceptions.json';
const ORDER_FILES = 'scripts/wholesale-order-files.json';
/** Each kind as one thing and as several. */
export const KINDS = {
  colours: ['one-off colour', 'one-off colours'],
  purple: ['purple value', 'purple values'],
  textSizes: ['one-off text size', 'one-off text sizes'],
  corners: ['one-off corner size', 'one-off corner sizes'],
  shadows: ['one-off shadow', 'one-off shadows'],
};
const HELP = {
  colours: 'Use a shared colour from public/shared/tokens.css, such as var(--sc-accent).',
  purple: 'Purple is going. Use a shared colour from public/shared/tokens.css instead.',
  textSizes: 'Use a shared size from public/shared/tokens.css, such as var(--sc-text-size) or var(--sc-type-note).',
  corners: 'Use a shared corner from public/shared/tokens.css, such as var(--sc-field-size) or var(--sc-corner-pill).',
  shadows: 'Use a shared shadow from public/shared/tokens.css, such as var(--sc-lift).',
};

/* ---------- values ---------- */

const NAMED = 'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen'.split(' ');
const PURPLE_NAMES = new Set('blueviolet darkmagenta darkorchid darkslateblue darkviolet fuchsia indigo lavender magenta mediumorchid mediumpurple mediumslateblue orchid plum purple rebeccapurple slateblue thistle violet'.split(' '));
const LITERAL = /(?<![\w&-])(?:#|%23)(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})(?![\w-])|(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\((?!\s*from\b)[^()]*(?:\([^()]*\)[^()]*)*\)/gi;
const NAME = new RegExp(`(?<![\\w#.-])(?:${NAMED.join('|')})(?![\\w(-])`, 'gi');
/** Properties whose plain words can be colours. A grid area or an animation may be called "red". */
const COLOUR_PROPERTY = /^(?:--.+|color|fill|stroke|filter|background(?:-image|-color)?|border(?:-.+)?|outline(?:-color)?|box-shadow|text-shadow|.+-color|stop-color|text-decoration)$/;
/** A mask's black only says how much shows through. */
const NOT_A_COLOUR = /^(?:-webkit-)?mask/;

/** Is this purple, or a grey or white tinted with it? Red, green and blue from 0 to 255. */
function purple(red, green, blue) {
  const high = Math.max(red, green, blue), spread = high - Math.min(red, green, blue);
  if (spread < 5 || high === green) return false;
  const hue = high === red ? (((green - blue) / spread) * 60 + 360) % 360 : ((red - green) / spread + 4) * 60;
  return hue >= 243 && hue <= 310;
}
export function isPurple(value) {
  const text = value.toLowerCase().replace('%23', '#');
  if (!/[#(]/.test(text)) return PURPLE_NAMES.has(text);
  if (text[0] === '#') {
    const hex = text.length < 6 ? [...text.slice(1, 4)].map(part => part + part) : text.slice(1, 7).match(/../g);
    return purple(...hex.map(part => parseInt(part, 16)));
  }
  const numbers = [...text.matchAll(/-?\d*\.?\d+/g)].map(Number);
  if (/^rgb/.test(text)) return numbers.length > 2 && purple(...numbers);
  if (/^hsl/.test(text)) return numbers[0] >= 243 && numbers[0] <= 310 && numbers[1] >= 5;
  if (/^oklch/.test(text)) return numbers[2] >= 285 && numbers[2] <= 330 && numbers[1] > .005;
  return false;
}

const blank = text => text.replace(/[^\n]/g, ' ');
/** The value without quoted words and addresses. A picture written inside an address stays, as it has colours. */
const withoutWords = value => value.replace(/url\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\s*\)|"[^"]*"|'[^']*'/g, text => /^url\(\s*["']?data:/i.test(text) ? text : blank(text));

function coloursIn(property, value) {
  if (NOT_A_COLOUR.test(property)) return [];
  const text = withoutWords(value);
  const found = [...text.matchAll(LITERAL)];
  if (COLOUR_PROPERTY.test(property)) {
    const plain = text.replace(/url\([^)]*\)/g, blank).replace(/var\([^,()]*/g, blank);
    found.push(...plain.matchAll(NAME));
  }
  return found.map(match => ({ value: match[0], at: match.index }));
}

const asPixels = length => Math.abs(parseFloat(length)) * (/[\d.]r?em$/i.test(length) ? 16 : /px$/i.test(length) ? 1 : Infinity);
const lengthsIn = text => [...text.matchAll(/(?<![\w#.-])-?(?:\d+\.?\d*|\.\d+)(?:px|r?em|r?ex|ch|pt|pc|in|cm|mm|q|%|[sld]?v(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max))(?![\w-])/gi)]
  .map(match => match[0]).filter(length => parseFloat(length) !== 0);
/** Leaves only the lengths written by hand: shared values become a word. So do sums made from them, unless the sum adds
 *  or takes away more than a nudge (in px). Multiplying a shared size makes a new one, so the number is kept as an em. */
function ownLengths(value, nudge) {
  let text = withoutWords(value), before;
  do {
    before = text;
    text = text.replace(/(?:var|env)\(\s*--?[\w-]+\s*\)/g, ' SHARED ')
      .replace(/(?:var|env)\(\s*--?[\w-]+\s*,([^()]*)\)/g, ' SHARED $1 ')
      .replace(/calc\(([^()]*)\)/g, (whole, sum) => {
        if (!/SHARED/.test(sum)) return ` ${sum} `;
        const factors = [...sum.matchAll(/[*/]\s*(\d*\.?\d+)(?![\w.%])|(?<![\w.])(\d*\.?\d+)\s*\*/g)].map(match => (match[1] ?? match[2]) + 'em');
        return ` SHARED ${[...lengthsIn(sum).filter(length => asPixels(length) > nudge), ...factors].join(' ')} `;
      });
  } while (text !== before);
  return lengthsIn(text);
}
const SAME_AS_PARENT = /^(?:1em|100%)$/;
const SIZE_WORD = /(?<![\w-])(?:xx-small|x-small|small|medium|large|x-large|xx-large|xxx-large|smaller|larger)(?![\w-])/;

/** The kind of size a property sets, or undefined. */
function sizeKind(property) {
  if (property === 'font' || property === 'font-size') return 'textSizes';
  if (/^(?:-webkit-)?border(?:-[a-z]+)*-radius$/.test(property)) return 'corners';
  if (/^(?:-webkit-)?(?:box|text)-shadow$/.test(property)) return 'shadows';
  if (/^(?:-webkit-)?(?:backdrop-)?filter$/.test(property)) return 'dropShadow';
}
/** How far, in px, a sum may move a shared size. A corner inside another corner is smaller by the padding between them. */
const NUDGE = { textSizes: 2, corners: 8, shadows: 2 };
function isOwnSize(kind, value) {
  if (kind === 'dropShadow') return [...value.matchAll(/drop-shadow\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g)].some(match => ownLengths(match[1], NUDGE.shadows).length);
  if (kind === 'textSizes') {
    // In the font shorthand, a length after the size is only its line height.
    return ownLengths(value.replace(/\/\s*[\d.]+[a-z%]*(?![^()]*\))/gi, ' '), NUDGE.textSizes).some(length => !SAME_AS_PARENT.test(length)) || SIZE_WORD.test(withoutWords(value));
  }
  return ownLengths(value, NUDGE[kind]).length > 0;
}

/* ---------- style files ---------- */

/** Every declaration in a stylesheet, with its selector and its place in the text. */
export function declarations(css) {
  const text = css.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, blank);
  const found = [], open = [];
  let start = 0, depth = 0;
  const declare = end => {
    const match = /^(\s*)(--[\w-]+|[a-z-]+)\s*:\s*/i.exec(text.slice(start, end));
    if (!match) return;
    const from = start + match[0].length;
    const selector = open.filter(prelude => !prelude.startsWith('@')).join(' ');
    found.push({ property: match[2].startsWith('--') ? match[2] : match[2].toLowerCase(), value: text.slice(from, end).trimEnd(), at: start + match[1].length, valueAt: from, selector });
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === '"' || c === "'") { for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++; }
    else if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (depth) continue;
    else if (c === '{') { open.push(text.slice(start, i).trim().replace(/\s+/g, ' ')); start = i + 1; }
    else if (c === ';') { declare(i); start = i + 1; }
    else if (c === '}') { declare(i); open.pop(); start = i + 1; }
  }
  if (start < text.length) declare(text.length);
  return found;
}

/** The names of the page's own properties that hold a text size, corner or shadow, so --big:17px counts as well. */
export function sizeNames(sheets) {
  const uses = [], names = new Map();
  for (const css of sheets) for (const { property, value } of declarations(css)) uses.push({ property, names: [...value.matchAll(/var\(\s*(--[\w-]+)/g)].map(match => match[1]) });
  for (let grew = true; grew;) {
    grew = false;
    for (const use of uses) {
      const kind = names.get(use.property) ?? sizeKind(use.property);
      if (!kind || kind === 'dropShadow') continue;
      for (const name of use.names) if (!names.has(name)) { names.set(name, kind); grew = true; }
    }
  }
  return names;
}

function scanDeclarations(list, names, add) {
  for (const { property, value, at, valueAt, selector } of list) {
    const text = `${property}:${value}`.replace(/\s+/g, ' ');
    for (const colour of coloursIn(property, value)) {
      add('colours', valueAt + colour.at, colour.value, text, selector);
      if (isPurple(colour.value)) add('purple', valueAt + colour.at, colour.value, text, selector);
    }
    const own = sizeKind(property), named = names.get(property);
    if (own && isOwnSize(own, value)) add(own === 'dropShadow' ? 'shadows' : own, at, value, text, selector);
    // Two or more lengths make a shadow; one is only a width used in it.
    else if (named && isOwnSize(named, value) && (named !== 'shadows' || ownLengths(value, NUDGE.shadows).length > 1)) add(named, at, value, text, selector);
  }
}

/* ---------- style text inside scripts ---------- */

const kebab = name => name.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
const SIZE_TEXT = /(?<![\w-])(font-size|font|border(?:-[a-z]+)*-radius|box-shadow|text-shadow|filter)\s*:\s*([^;{}"'`<>]+)/g;
const COLOUR_TEXT = /(?<![\w-])(color|fill|stroke|background(?:-color)?|border(?:-[a-z]+)*)\s*(?::\s*([^;{}"'`<>]+)|=\s*["']([^"']+)["'])/g;
/** "#123" can be an order number or an element's name. In scripts it's a colour when it's by itself, where a colour goes or a full one. */
function reallyAColour(text, { 0: value, index }) {
  if (!/^(?:#|%23)/.test(value)) return true;
  const digits = value.replace(/^(?:#|%23)/, '');
  if (text.trim() === value) return /\d/.test(digits) || /^(.)\1+$/.test(digits) || digits.length > 5;
  return /(?:[:,(=]\s*["']?|(?:solid|dashed|dotted|inset|px|%|\d)\s+)$/.test(text.slice(0, index)) || digits.length > 5 && /\d/.test(digits);
}

function scanScript(file, source, names, add) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  /** What a ${13} in a template says, when it's written there and not worked out. */
  const written = node => ts.isNumericLiteral(node) || ts.isStringLiteralLike(node) ? node.text : undefined;
  const strings = node => ts.isStringLiteralLike(node) ? [node]
    : ts.isConditionalExpression(node) ? [...strings(node.whenTrue), ...strings(node.whenFalse)]
    : ts.isBinaryExpression(node) ? [...strings(node.left), ...strings(node.right)]
    : ts.isParenthesizedExpression(node) ? strings(node.expression)
    : ts.isTemplateExpression(node) ? [{ text: node.head.text + node.templateSpans.map(({ expression, literal }) => (written(expression) ?? '\u0001') + literal.text).join(''), getStart: () => node.getStart(tree) }] : [];
  const near = at => source.slice(source.lastIndexOf('\n', at) + 1, source.indexOf('\n', at) < 0 ? undefined : source.indexOf('\n', at)).trim();
  // style.fontSize = "13px", { borderRadius: "16px" } and setProperty("font-size", "13px")
  const assign = (name, value) => {
    const property = kebab(name), kind = sizeKind(property);
    for (const string of strings(value)) {
      const at = string.getStart(tree);
      if (kind && isOwnSize(kind, string.text)) add(kind === 'dropShadow' ? 'shadows' : kind, at, string.text, near(at));
      if (COLOUR_PROPERTY.test(property) || /^(?:fill|stroke)-style$/.test(property)) {
        for (const match of string.text.matchAll(NAME)) {
          add('colours', at, match[0], near(at));
          if (isPurple(match[0])) add('purple', at, match[0], near(at));
        }
      }
    }
  };
  const visit = node => {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name))) assign(node.name.text, node.initializer);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) assign(node.left.name.text, node.right);
    else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isElementAccessExpression(node.left) && ts.isStringLiteralLike(node.left.argumentExpression)) assign(node.left.argumentExpression.text, node.right);
    else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && /^set(?:Property|Attribute)$/.test(node.expression.name.text) && node.arguments.length > 1 && ts.isStringLiteralLike(node.arguments[0])) {
      assign(node.arguments[0].text, node.arguments[1]);
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      // What a template works out as it runs is blanked, keeping every place in the text the same.
      let text = source.slice(node.getStart(tree) + 1, node.end - 1);
      const from = node.getStart(tree) + 1;
      if (ts.isTemplateExpression(node)) for (const { expression } of node.templateSpans) {
        const [left, right] = [expression.pos - from - 2, expression.end - from + 1];
        let words = written(expression);
        if (words?.match(LITERAL)) words = undefined; // A colour's own code is found by itself.
        text = text.slice(0, left) + (words !== undefined && words.length <= right - left ? words.padStart(right - left) : '\u0001' + blank(text.slice(left + 1, right))) + text.slice(right);
      }
      const literals = [...text.matchAll(LITERAL)].filter(match => reallyAColour(text, match));
      for (const match of text.matchAll(COLOUR_TEXT)) {
        const value = match[2] ?? match[3], start = match.index + match[0].indexOf(value);
        for (const name of value.matchAll(NAME)) literals.push({ 0: name[0], index: start + name.index });
      }
      for (const { 0: value, index } of literals) {
        add('colours', from + index, value, near(from + index));
        if (isPurple(value)) add('purple', from + index, value, near(from + index));
      }
      for (const match of text.matchAll(SIZE_TEXT)) {
        const kind = sizeKind(match[1]);
        if (isOwnSize(kind, match[2])) add(kind === 'dropShadow' ? 'shadows' : kind, from + match.index, match[2].trim(), near(from + match.index));
      }
      for (const match of text.matchAll(/(?<![\w-])font-size=["']([\d.]+[a-z]*)["']/g)) add('textSizes', from + match.index, match[1], near(from + match.index));
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
}

/* ---------- every file ---------- */

const tidy = path => path.split(sep).join('/');
export const readExceptions = root => JSON.parse(readFileSync(join(root, EXCEPTIONS), 'utf8'));

/** The styles in one file, as {file, line, kind, value, text}. */
export function findStyles(file, source, { names = new Map(), artwork = [] } = {}) {
  const found = [], drawn = artwork.filter(entry => entry.file === file);
  const lines = [0];
  for (let i = source.indexOf('\n'); i >= 0; i = source.indexOf('\n', i + 1)) lines.push(i + 1);
  const lineAt = at => { let low = 0, high = lines.length; while (high - low > 1) { const middle = (low + high) >> 1; if (lines[middle] <= at) low = middle; else high = middle; } return low + 1; };
  const parts = selector => selector.split(/,(?![^(]*\))/).map(part => part.trim());
  const add = offset => (kind, at, value, text, selector) => {
    // Every selector in the rule has to be the artwork, so nothing else can shelter beside it.
    if (drawn.some(entry => entry.selectors ? selector && parts(selector).every(part => new RegExp(entry.selectors).test(part)) : !entry.lines || new RegExp(entry.lines).test(text))) return;
    found.push({ file, line: lineAt(offset + at), kind, value: value.replace(/\s+/g, ' ').trim(), text });
  };
  if (file.endsWith('.css')) scanDeclarations(declarations(source), names, add(0));
  else if (/\.m?js$/.test(file)) scanScript(file, source, names, add(0));
  else {
    const page = source.replace(/<!--[\s\S]*?-->/g, blank);
    for (const match of page.matchAll(/(<style\b[^>]*>)([\s\S]*?)<\/style>/gi)) scanDeclarations(declarations(match[2]), names, add(match.index + match[1].length));
    for (const match of page.matchAll(/(\sstyle=)(?:"([^"]*)"|'([^']*)')/gi)) scanDeclarations(declarations(match[2] ?? match[3]), names, add(match.index + match[1].length + 1));
    for (const match of page.matchAll(/\s((?:fill|stroke|color|stop-color|flood-color|lighting-color|font-size)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi)) {
      scanDeclarations([{ property: match[1].split('=')[0].trim().toLowerCase(), value: match[2] ?? match[3], at: 0, valueAt: 0 }], names, (kind, at, value, text) => add(match.index + 1)(kind, 0, value, text));
    }
  }
  return found.sort((a, b) => a.line - b.line);
}

/** Every one-off in public/, apart from generated files, other people's code and the artwork that stays. */
export function scan(root = ROOT, exceptions = readExceptions(root)) {
  // Packaging for a release leaves copies in _releases, which git ignores.
  const files = globSync('public/**/*.{css,js,mjs,html,svg}', { cwd: root }).map(tidy).filter(file => !/^public\/\.?_releases/.test(file)).sort();
  const skip = new Set(exceptions.skip.map(entry => entry.file));
  const sources = files.filter(file => !skip.has(file)).map(file => [file, readFileSync(join(root, file), 'utf8')]);
  const names = sizeNames(sources.filter(([file]) => file.endsWith('.css')).map(([, source]) => source));
  return sources.flatMap(([file, source]) => findStyles(file, source, { names, artwork: exceptions.artwork }));
}

export function count(found) {
  const counts = {};
  for (const { file, kind } of found) (counts[file] ??= {})[kind] = (counts[file][kind] ?? 0) + 1;
  return counts;
}

/** The same, by value: {file: {kind: {value: how many}}}. This is what style-exceptions.json keeps. */
export function tally(found) {
  const values = {};
  for (const { file, kind, value } of found) { const each = (values[file] ??= {})[kind] ??= {}; each[value] = (each[value] ?? 0) + 1; }
  return values;
}
const sum = values => Object.values(values ?? {}).reduce((all, number) => all + number, 0);

/* ---------- wholesale orders and customers ---------- */

/** The server files whose database text names the wholesale_preview table, with the lines. */
export function findOrderFiles(root = ROOT) {
  const found = {};
  for (const file of globSync('src/**/*.{ts,js}', { cwd: root }).map(tidy).sort()) {
    const source = readFileSync(join(root, file), 'utf8');
    if (!/\bwholesale_preview\b/.test(source)) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const visit = node => {
      if (ts.isStringLiteralLike(node) || node.kind >= ts.SyntaxKind.FirstTemplateToken && node.kind <= ts.SyntaxKind.LastTemplateToken) {
        const start = node.getStart(tree);
        for (const match of source.slice(start, node.end).matchAll(/\bwholesale_preview\b/g)) {
          (found[file] ??= []).push(tree.getLineAndCharacterOfPosition(start + match.index).line + 1);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  }
  return found;
}

/* ---------- the check ---------- */

const git = (root, ...args) => {
  try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 }); }
  catch { return undefined; }
};
/** The version of main this work started from. GitHub tests a pull request already merged into main, so there it's the
 *  commit before this one, and the checkout has to fetch two (test.yml). */
export function startingPoint(root, onGitHub = root === ROOT && process.env.GITHUB_ACTIONS === 'true') {
  if (onGitHub) {
    const before = git(root, 'rev-parse', '--verify', 'HEAD^1')?.trim();
    if (!before) throw new Error('The style guard needs the commit before this one, to see that its lists only shrink. Set fetch-depth: 2 where test.yml checks out the project.');
    return before;
  }
  for (const branch of ['origin/main', 'main']) {
    const base = git(root, 'merge-base', branch, 'HEAD')?.trim();
    if (base) return base;
  }
}
/** Main's copy of a list. None when it isn't on main yet, or this checkout doesn't have main. */
function onMain(root, path) {
  const base = startingPoint(root), text = base && git(root, 'show', `${base}:${path}`);
  return text ? JSON.parse(text) : undefined;
}

/** The ones that look new since the last commit, or since main. All of them if there's nothing to compare with. */
function likelyNew(root, file, kind, now, artwork) {
  for (const base of ['HEAD', startingPoint(root)]) {
    const old = base && git(root, 'show', `${base}:${file}`);
    if (old === undefined) continue;
    const before = findStyles(file, old, { artwork }).filter(entry => entry.kind === kind).map(entry => entry.text + entry.value);
    const fresh = now.filter(entry => {
      const at = before.indexOf(entry.text + entry.value);
      if (at >= 0) before.splice(at, 1);
      return at < 0;
    });
    if (fresh.length) return fresh;
  }
  return now;
}

const says = (kind, number) => `${number} ${KINDS[kind][number === 1 ? 0 : 1]}`;
const show = ({ file, line, value, text }) => `  ${file}:${line}  ${value.slice(0, 80)}${text === value ? '' : `   in ${text.slice(0, 110)}`}`;
const totals = counts => Object.fromEntries(Object.keys(KINDS).map(kind => [kind, Object.values(counts).reduce((all, kinds) => all + sum(kinds[kind]), 0)]));

/** What's wrong, as {over, under}: things to fix, and numbers that can now be lowered. */
export function checkStyles(root = ROOT, exceptions = readExceptions(root)) {
  const found = scan(root, exceptions), counts = count(found), values = tally(found), over = [], under = [];
  for (const entry of [...exceptions.artwork, ...exceptions.skip]) {
    if (!entry.reason) over.push(`${EXCEPTIONS}: say why ${entry.file} is left out.`);
    if (!existsSync(join(root, entry.file))) over.push(`${EXCEPTIONS}: ${entry.file} has gone, so take it off the list.`);
  }
  for (const file of [...new Set([...Object.keys(exceptions.counts), ...Object.keys(counts)])].sort()) {
    for (const kind of Object.keys(KINDS)) {
      const listed = exceptions.counts[file]?.[kind] ?? {}, now = counts[file]?.[kind] ?? 0, allowed = sum(listed);
      if (now < allowed) under.push(`${file} now has ${says(kind, now)}, and ${allowed} ${allowed === 1 ? 'is' : 'are'} still allowed.`);
      // Swapping one for another leaves the number alone, so it's each value that counts.
      const risen = Object.entries(values[file]?.[kind] ?? {}).filter(([value, number]) => number > (listed[value] ?? 0));
      if (!risen.length) continue;
      const extra = risen.reduce((all, [value, number]) => all + number - (listed[value] ?? 0), 0);
      const list = likelyNew(root, file, kind, found.filter(entry => entry.file === file && entry.kind === kind && risen.some(([value]) => value === entry.value)), exceptions.artwork);
      over.push([`${file} has ${now > allowed ? `${says(kind, now)}, and ${allowed || 'none'} ${allowed === 1 ? 'is' : 'are'} allowed.` : `${says(kind, extra)} that ${extra === 1 ? 'isn’t' : 'aren’t'} on its list.`} ${HELP[kind]}`,
        ...list.slice(0, 20).map(show), ...(list.length > 20 ? [`  and ${list.length - 20} more: npm run styles -- --list ${file}`] : [])].join('\n'));
    }
  }
  const main = onMain(root, EXCEPTIONS);
  if (main) {
    const [was, is] = [totals(main.counts), totals(exceptions.counts)];
    for (const kind of Object.keys(KINDS)) if (is[kind] > was[kind]) over.push(`${EXCEPTIONS} allows ${says(kind, is[kind])} altogether, and main allows ${was[kind]}. The total can only go down.`);
    for (const kind of Object.keys(KINDS)) {
      const [before, after] = [main.counts, exceptions.counts].map(files => Object.values(files).reduce((all, kinds) => { for (const [value, number] of Object.entries(kinds[kind] ?? {})) all[value] = (all[value] ?? 0) + number; return all; }, {}));
      const added = Object.keys(after).filter(value => after[value] > (before[value] ?? 0));
      if (added.length && is[kind] <= was[kind]) over.push(`${EXCEPTIONS} has ${says(kind, added.length)} that main’s list doesn’t: ${added.slice(0, 10).join(', ')}. Values can only come off it.`);
    }
  }
  return { over, under, counts };
}

export function checkOrderFiles(root = ROOT, allowed = JSON.parse(readFileSync(join(root, ORDER_FILES), 'utf8')).files) {
  const found = findOrderFiles(root), over = [];
  for (const [file, lines] of Object.entries(found)) {
    if (!allowed.includes(file)) over.push(`${file} uses the wholesale_preview table directly. Ask a file that already looks after wholesale orders and customers (such as src/wholesaleStore.ts) instead.\n${lines.map(line => `  ${file}:${line}`).join('\n')}`);
  }
  const under = allowed.filter(file => !found[file]).map(file => `${file} no longer uses the wholesale_preview table, and is still on the list.`);
  const main = onMain(root, ORDER_FILES)?.files;
  if (main) {
    // A renamed file takes its old name's place.
    const added = allowed.filter(file => !main.includes(file)), gone = main.filter(file => !allowed.includes(file) && !existsSync(join(root, file)));
    if (added.length > gone.length) over.push(`${ORDER_FILES} has ${added.join(', ')}, which main's list doesn't. The list can only get shorter.`);
  }
  return { over, under, found };
}

/** Each file's values go on one line for each kind, so a change to the list is easy to read. */
const write = (root, path, value) => writeFileSync(join(root, path), JSON.stringify(value, null, 2)
  .replace(/^( {6}"\w+": )\{\n([^{}]*?)\n {6}\}/gm, (_, name, lines) => `${name}{ ${lines.replace(/\n\s*/g, ' ').trim()} }`) + '\n');
/** Lowers every number that's higher than it needs to be. Nothing here can raise one or add a file. */
export function lower(root = ROOT) {
  const exceptions = readExceptions(root), now = tally(scan(root, exceptions));
  let lowered = 0;
  for (const [file, kinds] of Object.entries(exceptions.counts)) {
    for (const [kind, listed] of Object.entries(kinds)) {
      for (const [value, allowed] of Object.entries(listed)) {
        const left = Math.min(allowed, now[file]?.[kind]?.[value] ?? 0);
        lowered += allowed - left;
        if (left) listed[value] = left; else delete listed[value];
      }
      if (!Object.keys(listed).length) delete kinds[kind];
    }
    if (!Object.keys(kinds).length) delete exceptions.counts[file];
  }
  const orders = JSON.parse(readFileSync(join(root, ORDER_FILES), 'utf8')), found = findOrderFiles(root);
  const kept = orders.files.filter(file => found[file]);
  const removed = orders.files.length - kept.length;
  if (lowered) write(root, EXCEPTIONS, exceptions);
  if (removed) write(root, ORDER_FILES, { ...orders, files: kept });
  return { lowered, removed };
}

/** Writes the first list from what's there now. Refused once main has one, because from then on it only shrinks. */
export function start(root = ROOT) {
  if (onMain(root, EXCEPTIONS)) throw new Error(`${EXCEPTIONS} is already on main, so it can only be lowered: npm run styles:lower.`);
  const exceptions = readExceptions(root), values = tally(scan(root, exceptions));
  const sorted = object => Object.fromEntries(Object.entries(object).sort(([a], [b]) => a < b ? -1 : 1));
  exceptions.counts = sorted(Object.fromEntries(Object.entries(values).map(([file, kinds]) => [file, Object.fromEntries(Object.entries(kinds).map(([kind, listed]) => [kind, sorted(listed)]))])));
  write(root, EXCEPTIONS, exceptions);
}

/** Everything that fails the check, as one message, or undefined. */
export function problems(root = ROOT) {
  try { startingPoint(root); } catch (error) { return error.message; }
  const styles = checkStyles(root), orders = checkOrderFiles(root);
  const over = [...styles.over, ...orders.over], under = [...styles.under, ...orders.under];
  if (under.length) over.push(['Good: there is less to tidy than the lists say. Run npm run styles:lower to lower them, so it can’t creep back.', ...under.map(line => '  ' + line)].join('\n'));
  return over.length ? over.join('\n\n') : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const list = process.argv.indexOf('--list');
  if (list > 0) {
    const path = tidy(relative(ROOT, resolve(process.argv[list + 1] ?? 'public')));
    const found = scan().filter(({ file }) => file === path || file.startsWith(path + '/'));
    for (const kind of Object.keys(KINDS)) {
      const some = found.filter(entry => entry.kind === kind);
      if (some.length) console.log(`${says(kind, some.length)}\n${some.map(show).join('\n')}\n`);
    }
    if (!found.length) console.log(`Nothing written by hand in ${path}.`);
  } else {
    if (process.argv.includes('--start')) start();
    if (process.argv.includes('--lower')) {
      const { lowered, removed } = lower();
      console.log(lowered || removed ? `Lowered ${lowered} ${lowered === 1 ? 'number' : 'numbers'} and took ${removed} ${removed === 1 ? 'file' : 'files'} off the wholesale orders list.` : 'Nothing to lower.');
    }
    const message = problems();
    if (message) { console.error(message); process.exitCode = 1; }
    else {
      const left = totals(readExceptions(ROOT).counts);
      console.log(`No new one-off styles. Still to tidy: ${Object.keys(KINDS).map(kind => says(kind, left[kind])).join(', ')}.`);
    }
  }
}
