import { originalProduct, products } from './products.js';
import { productFromPath } from './product-paths.js';

const labelArt = {
  'house-blend': ['sage', 'house-blend'],
  rocko: ['rose', 'ethiopia-rocko-mountain-natural'],
  'bom-jesus': ['sun', 'brazil-fazenda-bom-jesus-natural'],
  'fine-city-blend': ['sky', 'fine-city-blend'],
  'cherry-bomb': ['peach', 'ethiopia-cherry-bomb'],
  anserma: ['lilac', 'colombia-anserma-natural'],
  'ethiopia-idido-anaerobic-natural': ['sage', 'ethiopia-idido-anaerobic-natural'],
  decaf: ['sky', 'decaf-colombia-san-lorenzo'],
  'roasters-blend': ['mint', 'roasters-blend'],
  'twin-peaks-blend': ['lilac', 'twin-peaks-blend'],
  'half-caff-blend': ['sun', 'half-caff-blend'],
  'colombia-campo-santo-washed': ['rose', 'colombia-campo-santo-washed'],
  'christmas-blend': ['mint', 'christmas-blend'],
  'boozy-santa-blend': ['peach', 'boozy-santa-blend'],
  'honduras-rosalina-ramos-natural': ['sage', 'honduras-rosalina-ramos-natural'],
  'roasters-tasting-flight': ['sky', 'brazil-fazenda-bom-jesus-natural', 'ethiopia-rocko-mountain-natural', 'colombia-anserma-natural'],
};

const assets = new URL('/consumer-preview/assets/', location.origin);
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
  const art = Object.hasOwn(labelArt, id) && labelArt[id];
  const current = image.nextElementSibling;
  // Source comparisons keep catalogue, editor, and gallery photograph changes
  // in charge of the displayed image.
  const useArt = original && art && image.src === new URL(original.image, assets).href
    && !image.getAttribute('srcset') && !image.hasAttribute('data-consumer-image-hidden')
    && !document.documentElement.hasAttribute('data-consumer-canvas');
  if (!useArt || current?.dataset.norwichArt !== id) {
    if (current?.classList.contains('norwich-pack')) current.remove();
    image.removeAttribute('data-norwich-painted');
  }
  if (!useArt || current?.dataset.norwichArt === id) return;

  const [tone, ...labels] = art;
  const pack = document.createElement('span');
  pack.setAttribute('aria-hidden', 'true');
  pack.dataset.norwichArt = id;
  pack.className = 'norwich-pack norwich-tone-' + tone;
  for (const label of labels) {
    const pouch = document.createElement('span');
    pouch.className = 'norwich-pouch';
    const face = document.createElement('span');
    face.className = 'norwich-label';
    face.style.backgroundImage = 'url("' + new URL('norwich-label-' + label + '.webp', assets).href + '")';
    pouch.append(face);
    pack.append(pouch);
  }
  image.after(pack);
  image.dataset.norwichPainted = '';
}

const shelf = document.querySelector('#products');
const shelfSort = document.createElement('select');
const sorter = new Intl.Collator('en-GB', { sensitivity: 'base', numeric: true });
const sortModes = [
  ['featured', 'Featured'],
  ['price-asc', 'Price: low to high'],
  ['price-desc', 'Price: high to low'],
  ['name', 'Name'],
];

function sortMode() {
  const mode = new URLSearchParams(location.search).get('sort');
  return sortModes.some(([key]) => key === mode) ? mode : 'featured';
}

function addSortParam(link, mode, originalHref) {
  if (!link) return;
  const url = new URL(originalHref, location.href);
  if (url.origin !== location.origin) return;
  if (mode === 'featured') url.searchParams.delete('sort');
  else url.searchParams.set('sort', mode);
  const href = url.pathname + url.search + url.hash;
  if (link.getAttribute('href') !== href) link.setAttribute('href', href);
}

function sortShelf() {
  if (!shelf) return;
  const mode = sortMode();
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
    if (link) addSortParam(link, mode, link.href);
  }
  if (focused && document.activeElement !== focused) focused.focus({ preventScroll: true });
}

const crumb = document.querySelector('[data-retail-product]');
function restoreSortLink() {
  const mode = sortMode();
  const back = crumb?.querySelector('.retail-product-crumb a[href*="#coffee"]');
  if (back && mode !== 'featured') addSortParam(back, mode, back.href);
}

if (shelf) {
  const results = document.querySelector('.shelf-results');
  const sortLabel = document.createElement('label');
  sortLabel.className = 'norwich-sort';
  sortLabel.append('Sort by', shelfSort);
  shelfSort.setAttribute('aria-label', 'Sort products');
  for (const [value, label] of sortModes) shelfSort.add(new Option(label, value));
  results.append(sortLabel);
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

  const copy = document.querySelector('.shop-hero-copy');
  const heading = copy?.querySelector('h1');
  if (heading?.textContent.trim() === 'Online shop' && !document.documentElement.hasAttribute('data-consumer-canvas')) {
    const emphasis = document.createElement('em');
    emphasis.textContent = 'coffee';
    heading.replaceChildren('Shop ', emphasis);
  }
}

function allowsMotion() {
  return !matchMedia('(prefers-reduced-motion: reduce)').matches && document.documentElement.dataset.motion !== 'paused';
}

function refresh() {
  sortShelf();
  restoreSortLink();
  document.querySelectorAll(imageSelectors).forEach(paint);
}

const observer = new MutationObserver(records => {
  if (records.some(record => record.type === 'attributes' || [...record.addedNodes, ...record.removedNodes].some(node => {
    return node.nodeType === Node.ELEMENT_NODE && !node.classList.contains('norwich-pack');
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
refresh();
