import { city, palette, dusk } from './norwich-city.js';

const icon = (className, drawing) => `<svg class="${className}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${drawing}</svg>`;
const sun = icon('norwich-sun', '<path d="M2 19h20M1 15h2m18 0h2m-11-11v3M4 7l2 2m14-2-2 2M2 11l1.5.5M22 11l-1.5.5M8 5l.6 1.7M16 5l-.6 1.7M6 15a6 6 0 0 1 12 0Z"/>');
const bean = icon('norwich-bean', '<ellipse cx="12" cy="12" rx="7.7" ry="10.9" transform="rotate(41 12 12)"/><path d="M19 4c-11 2-3 14-14 16"/>');
const pin = icon('norwich-pin', '<path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0"/><circle cx="12" cy="10" r="2.7"/>');
const swash = '<svg class="norwich-swash" viewBox="0 0 340 28" aria-hidden="true" preserveAspectRatio="none"><path d="M4 21Q140 -2 333 17Q157 12 25 25" stroke-width="5" stroke-linejoin="round" stroke-linecap="round" fill="currentColor" stroke="currentColor"/></svg>';

const finderPrint = `<svg class="norwich-finder-print" viewBox="0 0 540 394" fill="none" stroke="currentColor" stroke-linejoin="round" stroke-linecap="round" stroke-width="4" aria-hidden="true">
<defs><pattern id="norwich-print-stripes" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(24)"><path d="M0 0v5" stroke-width="2"/></pattern></defs>
<ellipse cx="273" cy="350" rx="203" ry="12" fill="currentColor" stroke="none"/>
<g class="norwich-print-steam"><path d="M209 90c-35-35 35-41 7-65M243 88c-36-36 31-40 3-77M275 92c-37-31 36-40 3-69" stroke-width="6"/></g>
<g transform="rotate(-8 230 230)">
<path d="M313 156c100-23 74 77 48 114l-17-5c18-54 14-90-23-77Z" fill="currentColor"/>
<path d="m127 139 217 1-44 112H165l-25-85-34-28ZM164 263h130l24 82H140Z" fill="var(--butter)"/>
<path d="M132 139q95-77 205 1ZM161 251h137v13H161zm56-145-5-17h34l-6 17Z" fill="currentColor"/>
<path d="m173 141 17 110-25 1-25-87-32-26ZM167 266l-25 76h39l9-76Z" fill="url(#norwich-print-stripes)"/>
<path d="m190 266-10 76m89-77 11 79M270 141l-9 105M190 141l7 109"/>
<path d="m272 143-9 105h34l42-105Zm-2 123 13 76h32l-23-76Z" fill="currentColor"/>
<path stroke-width="7" d="m217 183 1 6m22-7 1 6"/><path d="M214 200q18 22 34-1"/>
</g>
<g fill="var(--butter)"><path d="M331 279q48-14 105 0c-1 93-105 93-105 0Z"/><path d="M437 284c45-21 36 38-9 32m11-20c21-13 16 7-6 10"/><ellipse cx="383" cy="280" rx="52" ry="10"/><ellipse cx="383" cy="284" rx="39" ry="5" fill="currentColor"/></g>
<g class="norwich-print-glints" fill="currentColor" stroke-width="2"><path d="M88 198q-2 32-23 32 23 2 23 32 1-30 24-32-20 0-24-32Zm310-139q-2 32-24 32 23 3 24 33 1-30 24-32-20 0-24-32ZM458 164q-1 21-17 21 16 2 17 20 2-18 16-20-14 0-16-21Z"/></g>
<path d="m65 103-31-8m49-12L62 57m51 10-5-29m301 216 8-29m11 33 17-21m2 30 29-10"/>
</svg>`;

const finder = `<section class="norwich-finder" aria-labelledby="norwich-finder-title">
  <div class="norwich-home-wrap norwich-finder-inner">
    <div><p class="eyebrow">Coffee finder</p>
      <h2 id="norwich-finder-title">Find your <em>coffee</em></h2>
      <p>Answer three questions about how you brew your coffee and the flavours you enjoy. We’ll recommend a coffee from our range.</p>
      <button type="button" class="button" data-find>Find my coffee</button>
    </div>
    ${finderPrint}
  </div>
</section>`;

const guides = [
  ['aeropress', 'Aeropress'],
  ['v60', 'V60 and Filter Coffee'],
  ['french-press', 'Cafetiere and French Press'],
];

const guideShelf = `<section class="norwich-guides norwich-home-wrap" aria-labelledby="norwich-guides-title">
  <header class="home-section-head">
    <h2 id="norwich-guides-title">Brew <em>guides</em></h2>
    <a class="norwich-text-link" href="/brewguides/">View all guides</a>
  </header>
  <div class="norwich-guide-grid">
    ${guides.map(([id, name]) => `<a href="/brewguides/#${id}">
      <img src="/consumer-preview/assets/brew-${id}.webp" width="760" height="760" alt="" loading="lazy" decoding="async">
      <h3>${name}</h3>
    </a>`).join('')}
  </div>
</section>`;

function enhanceHome(home) {
  const hero = home.querySelector('#top');
  const photo = hero?.querySelector('.home-hero-image');
  const image = photo?.querySelector('img');
  const designNode = document.getElementById('consumer-design');
  const design = designNode ? JSON.parse(designNode.textContent) : null;
  const settings = design?.pages?.home;
  const fields = settings?.fields || {};
  const customPhoto = image?.getAttribute('src') !== '/consumer-preview/assets/hero.webp' ||
    Object.hasOwn(fields, 'image-fcb27f5726b1') || Object.hasOwn(fields, 'alt-fcb27f5726b1');

  if (image && !customPhoto) {
    const colours = document.createElement('style');
    colours.textContent = `.norwich-home .norwich{${palette}} html[data-scheme="dark"] .norwich-home .norwich{${dusk}}`;
    document.head.append(colours);
    photo.insertAdjacentHTML('beforeend', city);
    image.classList.add('norwich-hero-fallback');
    image.setAttribute('aria-hidden', 'true');

    if ('IntersectionObserver' in window) {
      const observer = new IntersectionObserver(entries => {
        for (const { target, isIntersecting } of entries) {
          target.classList.toggle('norwich-city-offscreen', !isIntersecting);
        }
      }, { rootMargin: '48px' });
      observer.observe(photo);
    }
  }

  const title = hero?.querySelector('#hero-title');
  if (title?.textContent === 'Speciality coffee roasters') {
    title.querySelector('em')?.insertAdjacentHTML('beforeend', swash);
  }

  hero?.querySelector('.eyebrow')?.insertAdjacentHTML('afterbegin', sun);
  hero?.querySelector('.home-hero-actions [data-find]')?.insertAdjacentHTML('afterbegin', bean);
  home.querySelector('#visit .eyebrow')?.insertAdjacentHTML('afterbegin', pin);
  if (!Object.hasOwn(fields, 'home-roasting-intro')) {
    home.querySelector('#home-roasting-intro')?.classList.add('norwich-default-intro');
  }

  // Keep the existing merchant-managed sections in their chosen order.
  const visit = home.querySelector('#visit');
  if (visit) visit.insertAdjacentHTML('beforebegin', finder + guideShelf);
  else home.insertAdjacentHTML('beforeend', finder + guideShelf);
  home.classList.add('norwich-home');
}

const home = document.querySelector('main.retail-home');
if (home) enhanceHome(home);
