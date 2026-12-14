// The paths use the source photographs' 760 × 760 coordinate space.
const effects = {
  aeropress: `<g class="brew-bloom" stroke="#ffe3aa" stroke-width="2.8">
    <path d="M384 276q13-5 25 3m-29 4q13 8 27 2"/>
    <path d="M373 275q5-6 14-8m-9 25q14 7 30 2"/>
  </g>`,
  v60: `<path class="brew-pour" pathLength="1" stroke="#fff4de" stroke-width="3.4"
    d="M246 127c24 17 41 36 51 56s32 28 44 46s21 52 44 73"/>`,
  'french-press': `<path class="brew-foam" pathLength="1" stroke="#f4c891" stroke-width="3.2"
    d="M420 509c32 1 72-4 106-14s50-21 78-44"/>`,
};

function brewId(source) {
  try {
    const url = new URL(source, location.href);
    if (url.origin === location.origin) {
      return /^\/consumer-preview\/assets\/brew-(aeropress|v60|french-press)\.webp$/.exec(url.pathname)?.[1];
    }
  } catch { /* A replaced image can have an invalid URL. */ }
}

export function enhanceBrewPhotos(root) {
  if (!root || !('IntersectionObserver' in window) || !CSS.supports('width', '1cqb')) return;
  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      target.classList.toggle('brew-photo-offscreen', !isIntersecting);
    }
  }, { threshold: 0.01 });
  const sync = new WeakMap();
  const sourceChanges = new MutationObserver(records => {
    for (const { target } of records) sync.get(target)?.();
  });
  for (const image of root.querySelectorAll('img[src^="/consumer-preview/assets/brew-"]')) {
    const id = brewId(image.src);
    if (!id || image.parentElement.classList.contains('brew-photo-frame')) continue;
    const parent = image.parentElement;
    const photo = parent.hasAttribute('data-brew-photo') ? parent : document.createElement('span');
    photo.classList.add('brew-photo-frame', 'brew-photo-offscreen');
    if (photo !== parent) {
      image.before(photo);
      photo.append(image);
    }
    photo.insertAdjacentHTML('beforeend', `<svg class="brew-photo-effect" data-brew="${id}" viewBox="0 0 760 760"
      aria-hidden="true" focusable="false" display="none" fill="none" stroke-linecap="round">${effects[id]}</svg>`);
    const update = () => photo.classList.toggle('brew-photo-ready',
      image.complete && image.naturalWidth === 760 && image.naturalHeight === 760 &&
      brewId(image.src) === id && brewId(image.currentSrc) === id);
    sync.set(image, update);
    image.addEventListener('load', update);
    image.addEventListener('error', update);
    sourceChanges.observe(image, { attributes: true, attributeFilter: ['src', 'srcset', 'sizes'] });
    observer.observe(photo);
    update();
  }
}
