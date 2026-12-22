import { originalProduct, products } from './products.js';
import { productFromPath } from './product-paths.js';
import { coffeeSortModes, readCoffeeSort } from './coffee-filters.js';
import { coffeeProvenance } from './coffee-provenance.js';
import { escapeHtml as html } from './html.js';
import { bagScene, hasBagScene } from './bag-scenes.js';

const labelArt = {
  'house-blend': ['sage', 'House Blend'],
  rocko: ['rose', 'Ethiopia', 'Rocko Mountain'],
  'bom-jesus': ['teal', 'Brazil', 'Bom Jesus'],
  'fine-city-blend': ['sky', 'Fine City Blend'],
  'cherry-bomb': ['peach', 'Ethiopia', 'Cherry Bomb'],
  anserma: ['lilac', 'Colombia', 'Anserma'],
  'ethiopia-idido-anaerobic-natural': ['sage', 'Ethiopia', 'Idido'],
  decaf: ['sky', 'Decaf Colombia', 'San Lorenzo'],
  'roasters-blend': ['mint', 'Roasters Blend'],
  'twin-peaks-blend': ['lilac', 'Twin Peaks Blend'],
  'half-caff-blend': ['sun', 'Half Caff Blend'],
  'colombia-campo-santo-washed': ['rose', 'Colombia', 'Campo Santo'],
  'christmas-blend': ['mint', 'Christmas Blend'],
  'boozy-santa-blend': ['peach', 'Boozy Santa Blend'],
  'honduras-rosalina-ramos-natural': ['sage', 'Honduras', 'Rosalina Ramos'],
};

// The blends and Cherry Bomb go out with their own printed label.
const printedLabels = new Set(['house-blend', 'fine-city-blend', 'cherry-bomb', 'roasters-blend', 'twin-peaks-blend',
  'half-caff-blend', 'christmas-blend', 'boozy-santa-blend']);

const labelFields = ['Process', 'Altitude', 'Variety', 'Location'];
const brazilLabel = {
  notes: ['Hazelnut', 'Milk Chocolate', 'Praline'],
  provenance: {
    Process: 'Natural',
    Altitude: '1000 MASL',
    Variety: 'Mundo Nuovo',
    Location: 'Cristais Paulistas, Alta Mogiana',
  },
};

let nextStampId = 0;

function pouchMarkup(id, size, animated) {
  const [tone, firstLine, secondLine] = labelArt[id];
  if (printedLabels.has(id)) return `<span class="norwich-pouch norwich-tone-${tone}">
    <span class="norwich-pouch-face">
      <span class="norwich-label-print" data-label="${id}"></span>
      <span class="norwich-pouch-weight" data-net-weight="${html(size ? size + ' NET' : '')}"></span>
      <span class="norwich-pouch-site">strangerscoffee.com</span>
    </span>
  </span>`;
  const product = originalProduct(id);
  const { notes, provenance } = id === 'bom-jesus'
    ? brazilLabel
    : { notes: product.notes, provenance: Object.fromEntries(coffeeProvenance[id] ?? []) };
  const facts = labelFields.filter(field => provenance[field]);
  const stampId = `norwich-label-stamp-${nextStampId++}`;
  return `<span class="norwich-pouch norwich-tone-${tone}">
    <span class="norwich-pouch-face">
      <span class="norwich-pouch-brand">
        <span class="norwich-pouch-mark"></span>
        <strong>Strangers</strong><span>Coffee Company</span><small>Est. 2009</small>
      </span>
      <span class="norwich-label">
        <span class="norwich-label-name">${html(firstLine)}${secondLine ? `<br>${html(secondLine)}` : ''}</span>
        <svg class="norwich-label-stamp" viewBox="0 0 44 44" focusable="false">
          <defs>
            <path id="${stampId}-top" d="M 8,24 A 14,14 0 0,1 36,24"/>
            <path id="${stampId}-bottom" d="M 4,23 A 18,18 0 0,0 40,23"/>
          </defs>
          <text><textPath href="#${stampId}-top" startOffset="50%">Strangers</textPath></text>
          <image href="/consumer-preview/assets/mark.svg" x="13.5" y="13.5" width="17" height="17"/>
          <text><textPath href="#${stampId}-bottom" startOffset="50%">Coffee Company</textPath></text>
        </svg>
        <span class="norwich-label-notes">${html(notes.join(', '))}</span>
        ${facts.length ? `<span class="norwich-label-facts">${facts.map(field =>
          `<span><b>${html(field)}</b><span>${html(provenance[field])}</span></span>`).join('')}</span>` : ''}
        <span class="norwich-label-roasted">Date roasted</span>
        ${animated ? '<span class="norwich-label-detail"></span>' : ''}
      </span>
      <span class="norwich-pouch-weight" data-net-weight="${html(size ? size + ' NET' : '')}"></span>
      <span class="norwich-pouch-site">strangerscoffee.com</span>
    </span>
  </span>`;
}

const assets = new URL('/consumer-preview/assets/', location.origin);
const ambientPacks = '.product-image, .home-coffee figure, .retail-product-figure, .shop-gift, .finder-best-photo, .detail-media, .retail-related-card';
const artVisibility = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    target.classList.toggle('is-in-view', isIntersecting);
    if (isIntersecting) arrive(target);
  }
}, { threshold: .15 }) : null;
const observedArt = new Set();
// A bag lands once in each place it's shown, not again whenever the shelf is redrawn.
const landed = new Set();
const landing = pack => `${pack.dataset.norwichArt} ${pack.parentElement?.className}`;

function arrive(pack) {
  if (!pack.classList.contains('has-scene') || pack.classList.contains('has-arrived')) return;
  pack.classList.add('has-arrived');
  landed.add(landing(pack));
}

function watchArt(element) {
  if (!element || observedArt.has(element)) return;
  if (artVisibility) {
    observedArt.add(element);
    artVisibility.observe(element);
  } else {
    element.classList.add('is-in-view');
    arrive(element);
  }
}
const pendingPacks = new Map();
const packObserver = 'IntersectionObserver' in window ? new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue;
    pendingPacks.get(target)?.();
    pendingPacks.delete(target);
    packObserver.unobserve(target);
  }
}, { rootMargin: '240px' }) : null;
const imageSelectors = [
  '#products .product-image > img',
  '.home-coffee figure img',
  '.shop-gift[data-catalogue-id] > img',
  '.retail-related-card > img',
  '.consumer-retail-card[data-catalogue-id] > img',
  '.retail-product-gallery [data-gallery-main]',
  '.retail-product-thumbs img',
  '#dialog .detail-media > img',
  '#dialog .finder-best-photo > img',
  '#dialog .comparison-photo > img',
  '#dialog .finder-alternative > img',
  '#dialog .cart-line > img',
  'img[data-norwich-pack-id]',
].join(',');

function imageProductId(image) {
  const id = image.dataset.norwichPackId || image.closest('[data-catalogue-id]')?.dataset.catalogueId;
  if (id) return id;

  const gallery = image.closest('.retail-product-gallery');
  if (gallery) {
    const key = image.closest('[data-gallery-key]')?.dataset.galleryKey
      ?? gallery.querySelector('[data-gallery-key][aria-pressed=true]')?.dataset.galleryKey
      ?? 'cover';
    if (key.startsWith('coffee:')) return key.slice('coffee:'.length);
    if (key === 'cover') return productFromPath(location.pathname, products)?.id ?? productFromPath(location.pathname)?.id;
    return;
  }

  const card = image.closest('.finder-best, .finder-alternative, .product-detail');
  const action = card?.querySelector('[data-finder-product], #product-form[data-id]');
  if (action) return action.dataset.finderProduct || action.dataset.id;
  const link = card?.querySelector('.detail-story a');
  if (link) return productFromPath(link.pathname, products)?.id;
}

function paint(image) {
  const id = imageProductId(image);
  const original = originalProduct(id);
  const flight = id === 'roasters-tasting-flight';
  const art = flight || Object.hasOwn(labelArt, id);
  const current = image.nextElementSibling;
  // Source comparisons keep catalogue, editor, and gallery photograph changes
  // in charge of the displayed image.
  const useArt = original && art && image.src === new URL(original.image, assets).href
    && !image.getAttribute('srcset') && !image.hasAttribute('data-consumer-image-hidden')
    && !navigator.connection?.saveData
    && !document.documentElement.hasAttribute('data-consumer-canvas');
  if (!useArt || current?.dataset.norwichArt !== id) {
    if (current?.classList.contains('norwich-pack')) current.remove();
    image.removeAttribute('data-norwich-painted');
  }
  if (!useArt || current?.dataset.norwichArt === id) return;

  const tone = flight ? 'sky' : labelArt[id][0];
  const pack = document.createElement('span');
  pack.setAttribute('aria-hidden', 'true');
  pack.dataset.norwichArt = id;
  pack.className = 'norwich-pack norwich-tone-' + tone;
  function fillPack() {
    const animated = Boolean(pack.parentElement?.closest(ambientPacks));
    if (flight) {
      pack.innerHTML = original.contents.map(coffee => pouchMarkup(coffee, '100g', animated)).join('');
    } else {
      const flightSample = image.closest('.retail-product-gallery') && productFromPath(location.pathname, products)?.category === 'flight';
      const defaultSize = flightSample ? '100g' : Object.hasOwn(original.prices, '250g') ? '250g' : '';
      const pouch = pouchMarkup(id, image.dataset.norwichSize ?? defaultSize, animated);
      if (hasBagScene(id)) {
        const { back, front } = bagScene(id, original.notes);
        pack.dataset.scene = id;
        pack.classList.add('has-scene');
        pack.classList.toggle('is-settled', landed.has(landing(pack)));
        // Thumbnails and basket lines are too small for the tasting notes to read.
        pack.innerHTML = `<span class="scene-stage">${back}<span class="scene-bag"><span class="scene-land">${pouch}</span></span>${animated ? front : ''}</span>`;
      } else pack.innerHTML = pouch;
    }
    if (animated) {
      pack.classList.add('norwich-pack-scene');
      watchArt(pack);
    }
  }
  image.after(pack);
  image.dataset.norwichPainted = '';
  if (packObserver && image.loading === 'lazy') {
    pendingPacks.set(pack, fillPack);
    packObserver.observe(pack);
  } else {
    fillPack();
  }
}

const voucherPrints = new Set(['in-store-gift-card.webp', 'online-gift-card.webp']
  .map(filename => new URL(filename, assets).href));

function paintVoucher(image) {
  const foil = image.nextElementSibling?.matches('.norwich-voucher-foil') && image.nextElementSibling;
  const original = voucherPrints.has(image.src) && !image.getAttribute('srcset')
    && !image.hasAttribute('data-consumer-image-hidden') && !navigator.connection?.saveData
    && !document.documentElement.hasAttribute('data-consumer-canvas');
  if (!original) {
    foil?.remove?.();
    return;
  }
  if (foil) return;
  image.insertAdjacentHTML('afterend', `<svg class="norwich-voucher-foil" viewBox="0 0 750 530" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
    <path d="M337 109l40-30 40 30-15 46h-50Z" />
    <path class="norwich-voucher-line" d="M224 67c23 48 63 74 108 65m89-13q54-18 124-59" />
  </svg>`);
  watchArt(image.nextElementSibling);
}

function buildShopArt() {
  const leafPositions = [
    [470, 221, -84, .67, 'lit'],
    [477, 210, -146, .81, 'shade'],
    [504, 195, -57, .94, 'shade'],
    [515, 192, 10, .81, 'lit'],
    [544, 175, -102, .87, 'lit'],
    [552, 167, -13, 1.06, 'shade'],
    [573, 149, -76, .73, 'lit'],
    [588, 137, -13, .85, 'lit'],
    [617, 112, -73, .7, 'shade'],
    [632, 92, -31, .72, 'lit'],
  ];

  const cherries = [
    [486, 223, 12, 'light'], [500, 227, 12, 'red'], [491, 241, 11, 'dark'],
    [540, 196, 12, 'red'], [555, 198, 11, 'light'], [549, 215, 12, 'dark'],
    [582, 171, 12, 'light'], [598, 169, 10, 'red'], [591, 185, 11, 'dark'],
    [619, 137, 9, 'red'], [632, 141, 8, 'light'],
  ];

  const terraceRows = [
    'M-15 195Q91 145 199 189Q269 217 358 187',
    'M-18 209Q84 154 198 199Q270 227 342 206',
    'M-22 226Q75 164 197 210Q266 237 325 224',
    'M-27 248Q68 176 195 223Q258 248 304 242',
    'M-30 273Q59 189 191 238Q236 260 287 262',
    'M-29 302Q51 206 181 253Q227 275 262 280',
    'M-23 324Q48 225 164 268Q201 288 232 296',
    'M370 183Q434 141 519 157T671 171',
    'M354 202Q428 150 517 168T672 183',
    'M336 221Q418 160 514 181T673 197',
    'M315 240Q407 171 516 197T674 215',
    'M294 261Q391 183 518 214T675 235',
  ];

  const terrace = terraceRows.map(d => `<path d="${d}"/>`).join('');
  return `<svg class="norwich-shop-art" viewBox="0 0 660 320" preserveAspectRatio="xMaxYMid slice" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="norwich-shop-sky" x2="0" y2="1">
        <stop stop-color="var(--shop-sky-high)"/><stop offset="1" stop-color="var(--shop-sky-low)"/>
      </linearGradient>
      <pattern id="norwich-shop-grain" width="13" height="11" patternUnits="userSpaceOnUse">
        <path d="M1 1h.6m6 6h.35m2-5h.4m-9 8h.4" fill="none" stroke="var(--shop-line)" stroke-linecap="round" opacity=".23"/>
      </pattern>
      <clipPath id="norwich-shop-fields">
        <path d="M0 184C72 133 116 151 184 163c72 15 114 43 182 9 113-57 172-21 294-25v173H0Z"/>
      </clipPath>
      <g id="norwich-shop-leaf" stroke="var(--shop-line)" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">
        <path d="M0 0c13-22 38-24 59-11l9 .8c-16 5-23 20-39 18C15 7 5 4 0 0Z"/>
        <path d="M2 0c20-3 37-8 60-10M13-2l6-8m5 5 9-10m3 8 11-7M17-3l10 8m4-10 11 6m1-8 9 3" fill="none" opacity=".66"/>
      </g>
      <path id="norwich-shop-swift" d="M-14-4q9-1 14 6 6-7 15-8C8-4 5 1 3 5l-4-2-3 3c1-4-3-8-10-10Z"/>
    </defs>
    <path d="M0 0h660v320H0Z" fill="url(#norwich-shop-sky)"/>
    <g class="norwich-shop-sun" fill="none" stroke="var(--shop-sun)" stroke-linecap="round">
      <circle cx="420" cy="91" r="30" fill="var(--shop-sun)" stroke="none"/>
      <circle cx="420" cy="91" r="38" opacity=".74"/>
      <path class="norwich-shop-rays shop-art-motion" d="M420 46v-8m0 106v-8m-45-45h-10m110 0h-10m-78-33-6-6m72 72 6 6m-72-6-6 6m72-72 6-6m-54-6-2-4m35 95-2-4m-60-60-5-2m96 37-6-2m-84 2-6 2m95-36-5 2m-60 61-2 4m36-95-2 4" opacity=".73"/>
    </g>
    <g class="norwich-shop-moon" fill="var(--shop-sun)">
      <path d="M433 55a36 36 0 1 0 22 60 33 33 0 0 1-22-60Z"/>
      <path class="norwich-shop-stars shop-art-motion" d="M470 50q1 8 8 9-7 1-8 9-1-8-8-9 7-1 8-9zm-91-3q1 5 6 6-5 1-6 6-1-5-6-6 5-1 6-6zm123 42q1 4 5 5-4 1-5 5-1-4-5-5 4-1 5-5z"/>
      <g class="norwich-shop-stars shop-art-motion" data-shop-stars="distant"><circle cx="354" cy="75" r="1.6"/><circle cx="538" cy="52" r="1.7"/><circle cx="448" cy="81" r="1.3"/><circle cx="563" cy="73" r="1.4"/>
      <circle cx="262" cy="82" r="1.2"/><circle cx="304" cy="44" r="1.5"/><circle cx="195" cy="47" r="1.3"/><circle cx="591" cy="44" r="1.5"/></g>
    </g>
    <g class="norwich-shop-mobile-sky" fill="var(--shop-sun)">
      <g class="norwich-shop-sun">
        <circle cx="570" cy="55" r="20"/>
        <path class="norwich-shop-rays shop-art-motion" data-shop-sky="mobile" d="M570 25v5m0 50v5m-30-30h5m50 0h5m-51-21 4 4m34 34 4 4m-42 0 4-4m34-34 4-4" stroke="currentColor" color="var(--shop-sun)" stroke-linecap="round"/>
      </g>
      <g class="norwich-shop-moon">
        <path d="M576 34a22 22 0 1 0 13 36 21 21 0 0 1-13-36Z"/><path class="norwich-shop-stars shop-art-motion" d="M599 28q1 5 6 6-5 1-6 6-1-5-6-6 5-1 6-6Z"/>
      </g>
    </g>
    <g class="norwich-shop-clouds shop-art-motion" fill="var(--shop-cloud)" stroke-linecap="round" stroke="var(--shop-cloud)" stroke-width="1.1">
      <path d="M43 86c6-5 15-6 24-5 7-10 18-12 28-8 11-12 33-10 40 2 11-3 25 2 28 7 10-1 22 1 27 4-46 4-115 5-147 0Z" stroke="none"/>
      <path d="M237 100c5-4 14-4 21-5 5-5 11-8 20-7 8 0 14 3 19 8 8-1 20 0 26 4-20 2-61 3-86 0Z" stroke="none"/>
      <path d="M552 89c12-5 18-4 28-5 5-9 18-12 28-6 10-1 17 1 21 5 11-1 21 2 23 5-17 4-76 4-100 1Z" stroke="none"/>
      <path d="M21 57q38 3 71 0m82 9q26 2 44-1m257 23q24 2 40-1m68 22q17 1 32-1M97 104q23 1 49-1"/>
    </g>
    <g class="norwich-shop-swifts shop-art-motion" fill="var(--shop-line)">
      ${['translate(319 67) scale(.65) rotate(-9)', 'translate(349 54) scale(.85) rotate(12)', 'translate(354 88) scale(.44) rotate(-21)',
        'translate(547 106) scale(.46) rotate(-9)', 'translate(574 97) scale(.31) rotate(12)'].map((position, index) =>
        `<g transform="${position}"${index >= 3 ? ' class="norwich-shop-mobile-sky"' : ''}><use href="#norwich-shop-swift" class="norwich-shop-wing shop-art-motion" data-wing="${index}"/></g>`).join('')}
    </g>
    <g stroke="var(--shop-line)" stroke-linecap="round" stroke-linejoin="round">
      <path d="M0 174c42-16 75-12 110-31 41-23 72-50 98-52 55-4 92 48 146 59 37 9 73-1 106 15v155H0Z" fill="var(--shop-ridge)" stroke-width="1.15"/>
      <path d="M0 181c63-17 108-12 151-45 39-30 60-31 88-15 41 23 70 44 105 46 36 4 57-9 116 11v142H0Z" fill="var(--shop-ridge-near)" stroke-width="1.05"/>
      <path d="M94 158c37-5 50-29 84-41m-28 14c29-21 51-31 68-28m-19 19c32-7 52 13 74 24m18 8c32 14 54 19 87 17" fill="none" opacity=".44"/>
      <path d="M271 208c72-28 113-60 173-82 58-22 106-4 142 4 35 8 52 2 74-9v199H271Z" fill="var(--shop-ridge)" stroke-width="1.15"/>
      <path d="M329 196c77-36 135-68 210-56 33 5 68 20 121 3v177H329Z" fill="var(--shop-ridge-near)" stroke-width="1.05"/>
      <path d="M441 131q58-19 102-5m21 3 19 6m24 2q14 2 31-3" fill="none" opacity=".44"/>
      <path d="M0 184C72 133 116 151 184 163c72 15 114 43 182 9 113-57 172-21 294-25v173H0Z" fill="var(--shop-field)" stroke-width="1.4"/>
      <g clip-path="url(#norwich-shop-fields)" fill="none">
        <g stroke="var(--shop-row)" stroke-width="5">${terrace}</g>
        <path class="norwich-shop-field-light shop-art-motion" d="M-18 209Q84 154 198 199Q270 227 342 206 M370 183Q434 141 519 157T671 171 M315 240Q407 171 516 197T674 215" stroke="var(--shop-sun)" stroke-width="2"/>
        <g stroke="var(--shop-line)" stroke-width="2" stroke-dasharray=".8 3.6" opacity=".73">${terrace}</g>
        <g stroke="var(--shop-line)" stroke-width=".85" opacity=".6">
          <path d="M7 202c63-39 124-37 158-23m-127 67c57-41 111-41 164-17m-96 56c24-10 53-12 84-1m101-33c52-28 94-41 147-47m-94 39q41-22 80-24m-8-44q37-13 78-7"/>
        </g>
      </g>
      <path d="M0 289c54-40 106-49 167-19 18 9 41 24 59 25 47 4 78-27 147-36 106-16 148 24 287-11v72H0Z" fill="var(--shop-bank)" stroke-width="1.4"/>
      <path d="M0 311c64-27 107-37 159-18m-103 21q55-22 91-15m69 6c55 0 96-29 146-34m-6 31q48-20 101-14m74 15q60-10 87-21" fill="none" opacity=".52"/>
    </g>
    <path d="M0 0h660v320H0Z" fill="url(#norwich-shop-grain)"/>
    <g class="norwich-shop-branch shop-art-motion">
      <path d="M286 333c56-23 106-66 157-94 44-24 80-52 117-74 35-21 59-49 101-105" fill="none" stroke="var(--shop-line)" stroke-width="8" stroke-linecap="round"/>
      <path d="M286 333c56-23 106-66 157-94 44-24 80-52 117-74 35-21 59-49 101-105" fill="none" stroke="var(--shop-stem)" stroke-width="4.5" stroke-linecap="round"/>
      <path d="M478 219q7-1 14 21m-6-23 15 9m33-35 16 22m-5-29 11 14m23-46 12 29m0-35 9 23m17-47 3 17m4-26 10 27" fill="none" stroke="var(--shop-line)" stroke-width="2.5" stroke-linecap="round"/>
      ${leafPositions.map(([x, y, angle, scale, colour], index) => `<g transform="translate(${x} ${y}) rotate(${angle}) scale(${scale})"><use href="#norwich-shop-leaf" class="norwich-shop-leaf shop-art-motion" data-leaf="${index % 3}" fill="var(--shop-leaf-${colour})"/></g>`).join('')}
      ${cherries.map(([x, y, size, colour]) => `<g transform="translate(${x} ${y}) scale(${size / 12})"><path d="M-10 2c-2-8 3-13 9-13 7-1 12 4 12 10 0 7-5 12-11 12-5 0-9-3-10-9Z" fill="var(--shop-cherry-${colour})" stroke="var(--shop-line)" stroke-width="1.3"/><path class="norwich-shop-cherry-light shop-art-motion" d="M-6-3q2-4 6-4M5 6l1-1" fill="none" stroke="var(--shop-glint)" stroke-width="1.4" stroke-linecap="round"/></g>`).join('')}
    </g>
  </svg>`;
}

function installShopArt() {
  const frame = document.querySelector('.shop-hero-frame');
  const photo = frame?.querySelector('.shop-hero-image');
  if (!photo || document.documentElement.hasAttribute('data-consumer-canvas')) return;

  const design = document.getElementById('consumer-design');
  let fields = {};
  if (design) {
    try {
      fields = JSON.parse(design.textContent)?.pages?.shop?.fields ?? {};
    } catch {
      // Leave merchant-managed content intact when its settings cannot be read.
      return;
    }
  }

  const defaultPhoto = photo.getAttribute('src') === '/consumer-preview/assets/finder-brew.webp'
    && photo.alt === '' && !photo.hasAttribute('srcset') && !photo.hasAttribute('data-consumer-image-hidden')
    && !Object.hasOwn(fields, 'hero-photo') && !Object.hasOwn(fields, 'hero-photo-alt');
  if (defaultPhoto) {
    photo.insertAdjacentHTML('afterend', buildShopArt());
    watchArt(frame.querySelector('.norwich-shop-art'));
  }
}

const shelf = document.querySelector('#products');
const shelfSort = document.createElement('select');
const sorter = new Intl.Collator('en-GB', { sensitivity: 'base', numeric: true });

function addSortParam(link, mode) {
  const url = new URL(link.href, location.href);
  if (url.origin !== location.origin) return;
  if (mode === 'featured') url.searchParams.delete('sort');
  else url.searchParams.set('sort', mode);
  const href = url.pathname + url.search + url.hash;
  if (link.getAttribute('href') !== href) link.setAttribute('href', href);
}

function sortShelf() {
  if (!shelf) return;
  const mode = readCoffeeSort(new URLSearchParams(location.search));
  shelfSort.value = mode;
  const catalogue = new Map(products.map((product, rank) => [product.id, { product, rank }]));
  const current = [...shelf.querySelectorAll(':scope > [data-catalogue-id]')];
  const cards = current.map(card => {
    const id = card.dataset.catalogueId;
    const { product, rank } = catalogue.get(id) ?? {};
    const prices = Object.values(product?.prices ?? {});
    return { card, rank: rank ?? products.length, name: product?.name ?? '', price: prices.length ? Math.min(...prices) : null };
  });
  cards.sort((a, b) => {
    if (mode === 'name') return sorter.compare(a.name, b.name);
    if (mode !== 'featured' && a.price !== b.price) {
      if (a.price === null) return 1;
      if (b.price === null) return -1;
      if (mode === 'price-desc') return b.price - a.price;
      return a.price - b.price;
    }
    return a.rank - b.rank;
  });

  const focused = shelf.contains(document.activeElement) ? document.activeElement : null;
  for (const [index, { card }] of cards.entries()) {
    if (shelf.children[index] !== card) shelf.insertBefore(card, shelf.children[index]);
    const link = card.querySelector('.product-open');
    if (link) addSortParam(link, mode);
  }
  if (focused && document.activeElement !== focused) focused.focus({ preventScroll: true });
}

if (shelf) {
  const tools = document.querySelector('.shelf-tools');
  const search = tools.querySelector('#search');
  tools.querySelector('.shelf-search-clear')?.addEventListener('click', () => {
    search.value = '';
    search.focus();
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const sortLabel = document.createElement('label');
  sortLabel.className = 'norwich-sort sc-select';
  shelfSort.className = 'sc-input';
  sortLabel.append(shelfSort);
  shelfSort.setAttribute('aria-label', 'Sort products');
  for (const [value, label] of coffeeSortModes) shelfSort.add(new Option(label, value));
  tools.append(sortLabel);
  shelfSort.addEventListener('change', () => {
    const url = new URL(location.href);
    if (shelfSort.value === 'featured') url.searchParams.delete('sort');
    else url.searchParams.set('sort', shelfSort.value);
    history.replaceState(history.state, '', url);
    sortShelf();
    if (allowsMotion()) {
      shelf.animate([{ opacity: .7 }, { opacity: 1 }], { duration: 220 });
    }
  });
  window.addEventListener('popstate', sortShelf);

  installShopArt();
}

function allowsMotion() {
  return !matchMedia('(prefers-reduced-motion: reduce)').matches && document.documentElement.dataset.motion !== 'paused';
}

function refresh() {
  document.querySelectorAll(imageSelectors).forEach(paint);
  document.querySelectorAll('.shop-gift > img, .retail-product-figure > img').forEach(paintVoucher);
  watchArt(document.querySelector('.retail-taste-result'));
  for (const element of observedArt) {
    if (element.isConnected) continue;
    artVisibility.unobserve(element);
    observedArt.delete(element);
  }
  for (const pack of pendingPacks.keys()) {
    if (pack.isConnected) continue;
    packObserver.unobserve(pack);
    pendingPacks.delete(pack);
  }
}

const observer = new MutationObserver(records => {
  if (shelf && records.some(record => record.target === shelf)) sortShelf();
  if (records.some(record => record.type === 'attributes' || [...record.addedNodes, ...record.removedNodes].some(node => {
    return node.nodeType === Node.ELEMENT_NODE && !node.matches('.norwich-pack, .norwich-voucher-foil');
  }))) refresh();
  const changedCover = records.find(record => record.attributeName === 'data-gallery-current')?.target;
  if (changedCover && allowsMotion()) {
    const photo = changedCover.hasAttribute('data-norwich-painted') ? changedCover.nextElementSibling : changedCover;
    photo.getAnimations().forEach(animation => animation.cancel());
    photo.animate([{ opacity: .4, scale: 1.025 }, { opacity: 1, scale: 1 }], { duration: 320, easing: 'ease-out' });
  }
});
observer.observe(document.body, {
  subtree: true,
  childList: true,
  attributes: true,
  attributeFilter: ['src', 'srcset', 'data-gallery-current', 'data-consumer-image-hidden'],
});
observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-consumer-canvas'] });
sortShelf();
refresh();
