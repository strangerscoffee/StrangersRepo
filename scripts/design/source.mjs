/*
 * The one place the shared look is written down: colours, type sizes, corners, spacing and speeds.
 * Change a value here, then run `npm run design`. It writes public/shared/tokens.css, src/design/colours.ts,
 * public/shared/pdf-colours.js and public/admin/parts-look.js, and stops if any listed text would be hard to read.
 *
 * It starts from the blue wholesale look in public/theme.css and public/wholesale/. A comment beginning "was" marks
 * a value that moved, always because the old one was too faint to read or to see.
 *
 * Each entry says what it's for. Its CSS name is --sc- and the key in lower case: onAccent is --sc-on-accent.
 */

const BLUE = '#0062cc', SKY = '#4ea4ff';

/**
 * kind says how a colour is used, and sets the contrast it needs:
 *   text  words and icons, 4.5 to 1     mark  a line, ring or shape people must see, 3 to 1
 *   fill  something to put words on     trim  decoration only, never the only sign of anything
 * firm holds the light and dark values for people who ask their device for more contrast.
 */
export const colours = {
  page:       { kind: 'fill', light: '#edf1f6', dark: '#05070b', use: 'behind everything' },
  surface:    { kind: 'fill', light: '#ffffff', dark: '#1a1f27', use: 'solid boxes, windows and rows' },
  sunk:       { kind: 'fill', light: 'rgba(118,128,148,.12)', dark: 'rgba(255,255,255,.07)', use: 'tracks, insets and fields that can’t be changed, over any other fill' },
  chosen:     { kind: 'fill', light: '#ffffff', dark: '#30363e', use: 'the selected option in a switch or tab row' }, // dark was #3a3f46
  glass:      { kind: 'fill', light: 'rgba(255,255,255,.6)', dark: 'rgba(36,42,52,.52)', use: 'panels over the page; add the blur' },
  glassThick: { kind: 'fill', light: 'rgba(255,255,255,.8)', dark: 'rgba(30,35,44,.82)', use: 'bars and menus over anything; over photos use the text colour only' },

  text:       { kind: 'text', light: '#0b1220', dark: '#f2f5f9', use: 'words' },
  quiet:      { kind: 'text', light: '#4d5767', dark: '#a2acba', firm: ['#333a46', '#c7cace'], use: 'hints, labels and placeholders, never faded further' }, // light was #545f70

  accent:     { kind: 'mark', light: BLUE, dark: SKY, use: 'main buttons, ticks and selected outlines' },
  accentHover: { kind: 'fill', light: '#005cc0', dark: '#499af0', use: 'a main button under the pointer' },
  onAccent:   { kind: 'text', light: '#ffffff', dark: '#03101f', use: 'words on accent, or on ok, warn or bad used as a solid fill' },
  accentText: { kind: 'text', light: '#0059ba', dark: SKY, use: 'links and quiet button labels' }, // light was the accent itself
  accentSoft: { kind: 'fill', light: '#e6effa', dark: '#22344a', use: 'quiet buttons and information' },
  accentSoftHover: { kind: 'fill', light: '#d1e3f6', dark: '#1c2c40', use: 'a quiet button under the pointer' },

  ok:         { kind: 'text', light: '#166a36', dark: '#52d67f', use: 'done, in range, paid' }, // light was #17733a
  okSoft:     { kind: 'fill', light: '#dcf5e3', dark: '#1e3f30', use: 'behind ok' },
  warn:       { kind: 'text', light: '#835000', dark: '#ffc35c', use: 'due, part done, needs a look' },
  warnSoft:   { kind: 'fill', light: '#ffecce', dark: '#433622', use: 'behind warn' },
  bad:        { kind: 'text', light: '#b32117', dark: '#ff7a70', use: 'overdue, out of range, removing' }, // light was #c0261b
  badSoft:    { kind: 'fill', light: '#ffe4e2', dark: '#43262a', use: 'behind bad' },

  line:        { kind: 'trim', light: 'rgba(60,72,92,.15)', dark: 'rgba(255,255,255,.12)', firm: ['rgba(11,18,32,.45)', 'rgba(242,245,249,.45)'], use: 'dividers and the edges of boxes' },
  glassEdge:   { kind: 'trim', light: 'rgba(255,255,255,.8)', dark: 'rgba(255,255,255,.13)', firm: ['rgba(11,18,32,.35)', 'rgba(242,245,249,.35)'], use: 'the edge of glass' },
  controlLine: { kind: 'mark', light: '#6c7789', dark: '#768398', firm: ['#333a46', '#c7cace'], use: 'the border of a field, tick box or stepper, and a switch that is off' }, // was no border
  focus:       { kind: 'mark', light: '#4d5767', dark: '#a2acba', firm: ['#0b1220', '#f2f5f9'], use: 'the ring round whatever the keyboard is on' },
  switchOn:    { kind: 'mark', light: '#279a4b', dark: '#279a4b', use: 'a switch that is on' }, // was #30b158
  thumb:       { kind: 'mark', light: '#ffffff', dark: '#ffffff', firm: ['#ffffff', '#05070b'], use: 'the knob of a switch' },

  hover:      { kind: 'fill', light: 'rgba(11,18,32,.05)', dark: 'rgba(242,245,249,.04)', use: 'laid over a row or menu item under the pointer' },
  pressed:    { kind: 'fill', light: 'rgba(11,18,32,.1)', dark: 'rgba(242,245,249,.07)', use: 'laid over a row or menu item being pressed' },
  scrim:      { kind: 'trim', light: 'rgba(0,0,0,.3)', dark: 'rgba(0,0,0,.3)', use: 'dims the page behind a window' },
};

/** Soft patches of colour in the corners of the page: [size, place, light, dark]. Text on the page is checked over each. */
export const ambient = [
  ['42% 38%', '8% 4%', 'rgba(0,122,255,.20)', 'rgba(10,132,255,.28)'],
  ['36% 32%', '96% 14%', 'rgba(48,209,178,.16)', 'rgba(48,209,178,.16)'],
  ['48% 40%', '78% 96%', 'rgba(255,159,10,.13)', 'rgba(255,159,10,.12)'],
  ['40% 36%', '4% 80%', 'rgba(175,82,222,.10)', 'rgba(191,90,242,.16)'],
];

/**
 * Every pairing people have to read or see, checked in light, dark and more contrast. "over" stacks a see-through
 * fill on what's under it. The least contrast comes from each colour's kind, so it can't be lowered here.
 */
const PANELS = ['surface', 'glass over page', 'glassThick over page'];
const INSETS = PANELS.map(panel => 'sunk over ' + panel);
const TINTS = ['accentSoft', 'okSoft', 'warnSoft', 'badSoft'];
export const pairs = [
  { show: ['text', 'quiet'], on: ['page', 'sunk over page', ...PANELS, ...INSETS, 'chosen', ...TINTS, ...TINTS.map(tint => 'hover over ' + tint)] },
  { show: ['accentText', 'ok', 'warn', 'bad'], on: ['page', ...PANELS, ...INSETS] },
  { show: ['accentText'], on: ['accentSoft', 'accentSoftHover', 'chosen'] },
  { show: ['ok'], on: ['okSoft'] },
  { show: ['warn'], on: ['warnSoft'] },
  { show: ['bad'], on: ['badSoft', 'hover over badSoft'] },
  { show: ['onAccent'], on: ['accent', 'accentHover', 'ok', 'warn', 'bad', 'hover over bad'] },
  { show: ['text', 'quiet', 'accentText', 'bad'], on: PANELS.flatMap(panel => ['hover over ' + panel, 'pressed over ' + panel]) },
  // A button with no fill, inside an inset.
  { show: ['text'], on: INSETS.map(inset => 'hover over ' + inset) },
  // Bars and menus can sit over a photo of any colour.
  { show: ['text'], on: ['glassThick over #000000', 'glassThick over #ffffff'] },
  { show: ['text'], on: ['hover over glassThick over #000000', 'hover over glassThick over #ffffff'] },
  { show: ['accent', 'controlLine', 'focus'], on: ['page', ...PANELS, ...INSETS] },
  { show: ['focus'], on: ['sunk over page', 'chosen', ...TINTS] },
  { show: ['switchOn'], on: PANELS },
  { show: ['thumb'], on: ['switchOn', 'controlLine'] },
];

/** How each site feels: the same eleven values for each. Sizes in px at the browser's usual text size, move in ms. phone: what changes up to 700px wide. */
export const siteValues = {
  text: 'ordinary words', title: 'the heading of a page section or window', small: 'hints and labels',
  control: 'the height of a button or field (never under 44px on a touch screen)', padControl: 'space at each end of a button',
  gap: 'space between things', pad: 'space inside a panel', panel: 'panel corners', field: 'field corners',
  picture: 'the height of a coffee photo (0: no photo)', move: 'how long a window or menu takes to open',
};
export const sites = {
  // Shoppers: roomy.
  shop:  { text: 17, title: 30, small: 14, control: 50, padControl: 22, gap: 18, pad: 20, panel: 26, field: 14, picture: 210, move: 420 },
  // Wholesale customers: today's wholesale sizes. Also used where a page doesn't say which site it is.
  trade: { text: 16, title: 22, small: 13, control: 46, padControl: 17, gap: 14, pad: 20, panel: 22, field: 12, picture: 300, move: 250,
    phone: { pad: 16, panel: 20, picture: 244 } },
  // Diary, rota and staff orders: compact.
  staff: { text: 15, title: 21, small: 13, control: 44, padControl: 16, gap: 10, pad: 14, panel: 18, field: 12, picture: 0, move: 180 },
  // Admin: the most on screen at once.
  admin: { text: 14, title: 18, small: 12.5, control: 38, padControl: 14, gap: 8, pad: 12, panel: 14, field: 10, picture: 0, move: 120 },
};
/**
 * Worked out from a site's own eleven values, so the larger words grow and shrink with everything else.
 * CSS name: --sc-<key>-size. Written in rem (16px is 1rem), and used just as they are here.
 */
export const fromSite = {
  lead: ['calc(var(--sc-text-size) + .0625rem)', 'introductions'],
  figure: ['min(calc(var(--sc-title-size) + .1875rem),1.75rem)', 'totals and prices'],
  // Three gaps tall: 42px in the shop and wholesale, 30px for staff, 24px in Admin. The rest makes it grow with the browser's text size.
  pageTitle: ['min(calc(var(--sc-gap-size) * 3 + 1rem - 16px),clamp(2rem,6vw,2.625rem))', 'the page’s own heading'],
};
export const fallbackSite = 'trade';
export const phoneWidth = 700; // px, as the wholesale pages use
export const touchTarget = 44; // px
export const phoneInput = 16; // px: iPhones zoom into a field with smaller text

/** The same on every site. CSS name: --sc-<group>-<name>. */
export const shared = {
  // For the few places the site's own sizes don't fit. An old size in between takes the nearest. Written in px here
  // and in rem in the stylesheet, so words grow when someone sets a larger text size in their browser.
  type: {
    tiny: ['11px', 'badges and small counts'],
    caption: ['12px', 'capital labels and dates'],
    note: ['13px', 'notes and tabs'],
    label: ['14px', 'button labels'],
    detail: ['15px', 'prices in a line'],
    input: ['16px', 'fields'],
    lead: ['17px', 'headings on a card'],
    heading: ['18px', 'headings in a list'],
    section: ['20px', 'headings in a small space'],
    window: ['22px', 'headings of windows'],
    name: ['28px', 'a coffee’s name'],
  },
  weight: {
    normal: ['400', 'running text'],
    medium: ['500', 'a little firmer'],
    strong: ['600', 'buttons and labels'],
    firm: ['650', 'card headings, statuses and selected options'],
    title: ['700', 'section headings and totals'],
    page: ['800', 'the page’s own heading'],
  },
  leading: {
    flat: ['1', 'icons and single figures'],
    tight: ['1.15', 'large headings'],
    snug: ['1.3', 'small headings, buttons and rows'],
    normal: ['1.5', 'running text'],
  },
  tracking: {
    text: ['-.006em', 'running text'],
    title: ['-.025em', 'headings and totals'],
    page: ['-.035em', 'the page’s own heading'],
    caps: ['.06em', 'capital labels'],
  },
  space: {
    1: ['2px', 'between a word and its hint'],
    2: ['4px', 'inside a tab row'],
    3: ['6px', 'between small labels'],
    4: ['8px', 'between buttons'],
    5: ['10px', 'between an icon and its words'],
    6: ['12px', 'between rows'],
    7: ['16px', 'between groups'],
    8: ['20px', 'inside a window on a phone'],
    9: ['24px', 'inside a window'],
    10: ['32px', 'between parts of a page'],
  },
  corner: {
    tick: ['7px', 'tick boxes'],
    small: ['10px', 'menu items and number boxes'],
    inner: ['16px', 'insets, banners and pictures inside a panel'],
    menu: ['18px', 'menus'],
    window: ['26px', 'windows and large cards'],
    pill: ['99px', 'buttons, statuses and tab rows'],
    round: ['50%', 'circles'],
  },
  speed: {
    press: ['130ms', 'a button pressed'],
    close: ['150ms', 'something closing'],
    content: ['200ms', 'something unfolding'],
    spin: ['800ms', 'one turn of a busy ring'],
    sweep: ['1600ms', 'one pass over a loading shape'],
  },
  ease: {
    out: ['cubic-bezier(.22,1,.36,1)', 'ordinary movement'],
    spring: ['cubic-bezier(.23,1.12,.36,1)', 'a press or a tick'],
  },
  ring: {
    width: ['2px', 'the keyboard ring'],
    gap: ['2px', 'between the ring and what it’s round'],
  },
  touch: { target: [touchTarget + 'px', 'the least height and width of anything tapped'] },
  font: {
    text: ['-apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,"Segoe UI",Roboto,sans-serif', 'words'],
    title: ['-apple-system,BlinkMacSystemFont,"SF Pro Display",system-ui,"Segoe UI",Roboto,sans-serif', 'headings'],
    mono: ['ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace', 'long references'],
  },
};

/** Depth and blur. CSS name: --sc-<key>. */
export const materials = {
  shine: { use: 'the bright top edge of glass; put it before a lift or float',
    light: 'inset 0 1px 0 rgba(255,255,255,.95),inset 0 0 0 .5px rgba(255,255,255,.5)',
    dark: 'inset 0 1px 0 rgba(255,255,255,.14),inset 0 0 0 .5px rgba(255,255,255,.06)' },
  nudge: { use: 'the shadow of a selected option', light: '0 1px 5px rgba(0,0,0,.1)', dark: '0 1px 5px rgba(0,0,0,.1)' },
  lift: { use: 'the shadow of a panel',
    light: '0 1px 2px rgba(16,24,40,.05),0 10px 30px -8px rgba(16,24,40,.12)',
    dark: '0 1px 2px rgba(0,0,0,.3),0 12px 32px -10px rgba(0,0,0,.6)' },
  float: { use: 'the shadow of a bar, menu or window',
    light: '0 2px 6px rgba(16,24,40,.08),0 18px 40px -10px rgba(16,24,40,.22)',
    dark: '0 2px 8px rgba(0,0,0,.4),0 20px 44px -10px rgba(0,0,0,.7)' },
  blur: { use: 'backdrop-filter for glass', light: 'blur(24px) saturate(180%)', dark: 'blur(24px) saturate(180%)' },
  scrimBlur: { use: 'backdrop-filter for the scrim', light: 'blur(6px)', dark: 'blur(6px)' },
};

/**
 * Emails and PDFs are always light, and can't use see-through colours, so each colour is worked out on white.
 * src/email/blocks.ts, src/financePdf.ts and public/pdf.js draw with these.
 */
export const documents = {
  emailColours: ['page', 'surface', 'sunk', 'line', 'text', 'quiet', 'accent', 'onAccent', 'accentText', 'accentSoft',
    'ok', 'okSoft', 'warn', 'warnSoft', 'bad', 'badSoft'],
  pdfColours: ['surface', 'sunk', 'line', 'text', 'quiet', 'accent', 'onAccent', 'accentText', 'accentSoft',
    'ok', 'okSoft', 'warn', 'warnSoft', 'bad', 'badSoft'],
};
