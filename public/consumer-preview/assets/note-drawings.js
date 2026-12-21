// Tasting notes drawn as small objects. Each stands on y=0, centred on x=0, about 40 units tall.
// Colours follow the scheme through the --note-line custom property, so no inline styles are needed.
const line = 'stroke="var(--note-line)" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"';
const leaf = d => `<path d="${d}" fill="#6f9a5a"/>`;
const shine = (d, colour = '#fff') => `<path d="${d}" fill="none" stroke="${colour}" stroke-opacity=".7" stroke-width="2.3"/>`;
const drawing = body => `<g ${line}>${body}</g>`;

const chocolate = (base, square) => drawing(`<path d="M-24-4-17-34 21-27 14 3Z" fill="${base}"/>${[[-18, -7], [1, -3], [-15, -21], [4, -17]].map(([x, y]) =>
  `<path d="M${x} ${y}l2.4-9.6 13 2.6-2.4 9.6Z" fill="${square}" stroke-width="1"/>`).join('')}`);
const truffle = drawing('<path d="M-19 0-15-14h30L19 0Z" fill="#d9a25f"/><path d="M-9 0-8-14M0 0v-14M9 0 8-14" stroke-width=".9"/><path d="M-15-14C-14-32 14-32 15-14Z" fill="#6b3f2a"/><path d="M-9-18q4-9 9-5t9-3" fill="none" stroke="#f0d3a4"/>');
const liqueur = drawing('<path d="M-20 0-17-12h34L20 0Z" fill="#c9a04c"/><path d="M-10 0-9-12M0 0v-12M10 0 9-12" stroke-width=".9"/><path d="M-17-12Q-16-28 0-28T17-12Z" fill="#4c2a20"/><circle cy="-31" r="6" fill="#b8263a"/><path d="M1-37q2-8 8-9" fill="none"/>');
const hazelnuts = drawing('<path d="M11 0C1 0-1-9 3-16 6-21 16-21 19-16 23-9 21 0 11 0Z" fill="#a96b39"/><path d="M3-16C6-22 16-22 19-16 15-12 7-12 3-16Z" fill="#dcb47b"/><path d="M-8 0C-21 0-23-13-18-21-13-28-3-28 2-21 7-13 5 0-8 0Z" fill="#b87843"/><path d="M-18-21C-14-30-2-30 2-21-4-16-12-16-18-21Z" fill="#e2bd86"/><path d="M-12-12q-1 5 1 8M-4-12q1 5-1 8" fill="none" stroke-width="1"/>');
const praline = drawing('<path d="M-22-2q-1-18 4-20h36q5 2 4 20Z" fill="#8a5636"/><path d="M-20-13q20 5 40 0" fill="none" stroke="#e0ae6c" stroke-width="3"/><path d="M-22-13q22 5 44 0" fill="none" stroke-width="1"/><path d="M-6-22c-3-9 3-15 7-15s10 6 6 15Z" fill="#c98a4f"/>');
const slice = (rind, flesh) => drawing(`<circle cy="-19" r="19" fill="${rind}"/><circle cy="-19" r="14.6" fill="${flesh}" stroke="none"/>${[0, 60, 120].map(angle =>
  `<path d="M-14-19h28" transform="rotate(${angle} 0 -19)" stroke="${rind}" stroke-width="2"/>`).join('')}`);
const citrus = colour => drawing(`<ellipse cy="-17" rx="20" ry="17" fill="${colour}"/>${leaf('M0-33c4-8 14-9 18-6-3 6-12 9-18 6Z')}${shine('M-13-21q3-7 9-8')}`);
const cherries = colour => drawing(`<path d="M-9-16Q-2-36 8-40M9-14Q8-30 8-40" fill="none"/><circle cx="-11" cy="-11" r="11" fill="${colour}"/><circle cx="10" cy="-10" r="10" fill="${colour}"/>${leaf('M8-40c5-8 15-7 18-3-5 6-12 7-18 3Z')}${shine('M-17-13q1-4 5-5M5-13q1-3 4-4')}`);
const redBerries = (colour, light) => drawing(`${leaf('M2-28c-12 2-18-6-17-12 9-1 16 4 17 12ZM2-28c2-10 11-13 17-10-2 8-9 12-17 10Z')}<circle cx="-13" cy="-10" r="10" fill="${colour}"/><circle cx="12" cy="-10" r="10" fill="${colour}"/><circle cy="-22" r="10" fill="${light}"/>${shine('M-19-12q1-4 4-5M-6-24q1-4 4-5M7-12q1-4 4-5')}`);
const caramel = (light, dark) => drawing(`<path d="M-24-6-10-14 6-8-8 1Z" fill="${light}"/><path d="M-24-6v-13l14-8 16 6v13" fill="${light}"/><path d="M-24-19-8-12 6-21M-8-12V1" fill="none"/><path d="M4-1v-14l13-6 9 5v13L13 3Z" fill="${dark}"/><path d="M4-15l9 4 13-5M13-11V3" fill="none"/>`);

const pictures = {
  milkChocolate: chocolate('#8a5636', '#a86f49'),
  darkChocolate: chocolate('#4a2a20', '#68402f'),
  liqueurChocolate: liqueur, truffle, hazelnuts, praline,
  orange: slice('#f28b2e', '#fbc36b'),
  clementine: citrus('#f28b2e'),
  tangerine: citrus('#f0702a'),
  cherries: cherries('#c8323c'),
  cranberries: redBerries('#a81f35', '#c8323c'),
  redBerries: redBerries('#c8323c', '#df4350'),
  blueberries: drawing([[-13, -10, 11], [11, -10, 11], [-1, -25, 10.5]].map(([x, y, r]) =>
    `<circle cx="${x}" cy="${y}" r="${r}" fill="#4a5fa8"/><path d="M${x - 4} ${y - 3}l4 3 4-3-2 5h-4Z" fill="#2f3d78" stroke-width="1"/>`).join('')),
  strawberry: drawing(`<path d="M0 0C-16-10-20-24-13-32-7-37 7-37 13-32 20-24 16-10 0 0Z" fill="#df4350"/>${leaf('M-13-33 0-29l13-4-7-6-6 3-6-3Z')}<path d="M-7-22v2M6-22v2M0-15v2M-4-9v1M8-14v1" stroke="#ffdf9e" stroke-width="2"/>`),
  peach: drawing(`<path d="M0 0C-20 0-24-20-17-30-10-37-3-35 0-31 3-35 10-37 17-30 24-20 20 0 0 0Z" fill="#ffc48f"/><path d="M0-31C-6-20-5-9 0 0" fill="none" stroke="#e27b5c"/>${leaf('M0-31c3-9 12-12 18-9-2 8-11 12-18 9Z')}`),
  guava: drawing(`<circle cy="-18" r="18" fill="#a9c26a"/><circle cy="-18" r="14" fill="#f58a92" stroke="none"/><circle cy="-18" r="7" fill="#fcc0be" stroke="none"/>${[[6, -18], [3, -13], [-3, -13], [-6, -18], [-3, -23], [3, -23]].map(([x, y]) =>
    `<circle cx="${x}" cy="${y}" r="1.3" fill="#8a4a35" stroke="none"/>`).join('')}`),
  mango: drawing(`<path d="M-3 0C-20 0-26-14-19-26-11-39 9-40 18-29 26-18 16 0-3 0Z" fill="#ffb03a"/><path d="M18-29C26-18 16 0-3 0 12-6 18-16 18-29Z" fill="#ee6d4a" stroke="none"/><path d="M-3 0C-20 0-26-14-19-26-11-39 9-40 18-29 26-18 16 0-3 0Z" fill="none"/>${leaf('M9-35c1-9 10-13 17-11-1 8-9 13-17 11Z')}${shine('M-14-21q3-7 9-9')}`),
  papaya: drawing('<path d="M0 0C-17 0-20-16-13-28-8-36-5-42 0-42S8-36 13-28C20-16 17 0 0 0Z" fill="#c8b34a"/><path d="M0-4C-13-4-15-16-9-26-6-32-3-38 0-38S6-32 9-26C15-16 13-4 0-4Z" fill="#ff8f52" stroke="none"/><path d="M0-9C-6-9-7-16-4-22-3-25-1-28 0-28S3-25 4-22C7-16 6-9 0-9Z" fill="#ffc48a" stroke="none"/><path d="M-2-13v.1M2-14v.1M0-18v.1M-2-22v.1M2-20v.1" stroke-width="3.4"/>'),
  melon: drawing('<path d="M-26-22Q-20 0 0 0T26-22L22-24Q0-14-22-24Z" fill="#b9cf6f"/><path d="M-22-24Q-16-5 0-5T22-24Q0-14-22-24Z" fill="#e9f0b8"/><path d="M-9-15v.1M0-13v.1M9-15v.1M-4-10v.1M5-10v.1" stroke="#c99b52" stroke-width="3"/>'),
  digestives: drawing(`${[0, 1, 2].map(index => `<path d="M-22 ${-3 - index * 8}q0-6 6-6h32q6 0 6 6 0 3-6 3h-32q-6 0-6-3Z" fill="${index % 2 ? '#d49a55' : '#e0ae6c'}"/>`).join('')}<path d="M-20-26h40v3q-7 4-11 1-6 6-12 0-8 3-17-1Z" fill="#6b3f2a"/>`),
  garibaldi: drawing('<path d="M-23-2-18-14H22L17-2Z" fill="#dda35a"/><path d="M-23-2h40v4h-40ZM17-2l5-12v4L17 2Z" fill="#c1843f"/><path d="M-20-15-15-27H25L20-15Z" fill="#e6b26c"/><path d="M-20-15h40v3h-40Z" fill="#c1843f"/><path d="M-9-21v.1M0-24v.1M4-18v.1M13-22v.1M-3-19v.1M-11-8v.1M-1-9v.1M9-7v.1" stroke="#4a2530" stroke-width="4"/>'),
  sugar: drawing('<path d="M-23 0v-15l8-6h15l3 5V0Z" fill="#c08a4c"/><path d="M-23-15H-3V0M-3-15l6-1" fill="none"/><path d="M-1 0v-13l7-5h13l3 4V0Z" fill="#a8713a"/><path d="M-1-13h18V0M17-13l5-1" fill="none"/><path d="M-18-5h1M-11-10h1M-8-4h1M5-8h1M11-4h1" stroke="#f3dbb1" stroke-width="2"/>'),
  marmalade: drawing('<path d="M-17-3v-26h34v26q0 3-3 3h-28q-3 0-3-3Z" fill="#f29a2e"/><path d="M-19-37h38v8h-38Z" fill="#fff3dd"/><path d="M-11-22h22v13h-22Z" fill="#fff8ea"/><circle cy="-15.500" r="4" fill="#f29a2e" stroke-width="1"/>'),
  caramel: caramel('#dd9a4a', '#c27a30'),
  toffee: drawing('<path d="M-22 0-25-14-12-25 3-21 6-6-4 2Z" fill="#d98f2c"/><path d="M4 1 2-12 12-20 25-13 24 0 13 4Z" fill="#c4761d"/><path d="M-16-7v.1M-10-15v.1M-5-7v.1M-1-15v.1M10-5v.1M14-12v.1M19-5v.1" stroke="#ffd98a" stroke-width="4.500"/>'),
  pudding: drawing('<path d="M-24-2C-27-34 27-34 24-2Z" fill="#5a3123"/><path d="M-22-14C-18-34 18-34 22-14 17-8 14-17 9-11 4-3 0-16-6-9-12-3-15-15-22-14Z" fill="#fff3dd"/><path d="M-13-5v.1M14-5v.1M2-3v.1" stroke="#b8263a" stroke-width="4"/><path d="M-27-2h54l-6 4h-42Z" fill="#fff"/><path d="M0-29c-10 1-13-5-12-9 7-1 12 3 12 9 1-7 7-11 13-9 0 6-5 10-13 9Z" fill="#3f8a5a"/><path d="M-2-31v.1M4-31v.1" stroke="#c8323c" stroke-width="6"/>'),
  sauce: drawing('<path d="M14-27c14-2 14 18 0 18" fill="none" stroke-width="4"/><path d="M-16-32H15Q18-8 11 0h-20Q-16-8-16-32Z" fill="#fff"/><path d="M-16-32q-8-1-10-5 8-3 14 0h26q3 3 1 5Z" fill="#ffe2a0"/><path d="M-14-18q14 5 30 0" fill="none" stroke="#2d6b56" stroke-width="3"/>'),
  spice: drawing('<path d="M-24-6 12-25l4 7L-20 1Z" fill="#a8622f"/><path d="M-20-14 17-9l-1 8-37-5Z" fill="#bf7a3e"/><path d="M12-25q5 1 4 7M17-9q3 4-1 8" fill="none"/><path d="m2-39 3 8 8-3-3 8 8 4-8 3 3 8-8-3-3 8-4-8-8 3 4-8-9-3 9-4-4-8 8 3Z" fill="#7a3f22"/><circle cx="2" cy="-22" r="3" fill="#e0ae6c"/>'),
  gateau: drawing('<path d="M-25-1v-27L17-33l7 6V-1Z" fill="#4c2a20"/><path d="M-25-21l49-3v6l-49 3ZM-25-10l49-1v5l-49 1Z" fill="#fff3e6" stroke-width="1"/><path d="M-25-28 17-33l7 6-49 3Z" fill="#fff"/><circle cx="6" cy="-37" r="6" fill="#b8263a"/><path d="M7-43q2-6 7-7" fill="none"/>'),
  fig: drawing('<path d="M-9 0C-24 0-24-17-15-24-10-28-9-33-6-37-3-33-3-28 1-24 9-17 6 0-9 0Z" fill="#6d416a"/><path d="M12 0C1 0 1-13 7-19 10-22 11-25 13-28 15-25 16-22 19-19 25-13 24 0 12 0Z" fill="#8a5a86"/><path d="M12-3C5-3 5-12 9-16q3-3 4-3 2 0 4 3C21-12 20-3 12-3Z" fill="#e58a7a" stroke-width="1"/><path d="M10-8v.1M14-7v.1M12-12v.1" stroke="#ffe0a8" stroke-width="2.4"/>'),
};

const notes = new Map(Object.entries({
  cranberry: 'cranberries', marmalade: 'marmalade', 'liqueur chocolate': 'liqueurChocolate',
  'christmas pudding': 'pudding', 'brandy sauce': 'sauce', 'christmas spice': 'spice',
  'cherry liqueur': 'cherries', cherry: 'cherries', 'white peach': 'peach', guava: 'guava',
  chocolate: 'milkChocolate', 'milk chocolate': 'milkChocolate', 'dark chocolate': 'darkChocolate',
  hazelnut: 'hazelnuts', nutty: 'hazelnuts', praline: 'praline', 'hazelnut praline': 'praline',
  'black forest gateau': 'gateau', mango: 'mango', papaya: 'papaya', 'honeydew melon': 'melon',
  'garibaldi biscuit': 'garibaldi', 'dried fig': 'fig', blueberry: 'blueberries', strawberry: 'strawberry',
  orange: 'orange', 'orange citrus': 'orange', caramel: 'caramel', 'brown sugar': 'sugar',
  'chocolate digestive': 'digestives', clementine: 'clementine', tangerine: 'tangerine',
  'red berries': 'redBerries', 'cinder toffee': 'toffee',
}));

// Returns nothing for a note without a drawing, such as one a merchant has typed.
export const noteDrawing = note => pictures[notes.get(String(note).trim().toLowerCase())] ?? '';
