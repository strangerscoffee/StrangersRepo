import { norwichIcon } from './norwich-icons.js';
import './norwich-home.js';
import './norwich-shop.js';
import './norwich-pages.js';

const schemeKey = 'strangers-storefront-scheme';
const motionKey = 'strangers-storefront-motion';
const root = document.documentElement;
const deviceScheme = matchMedia('(prefers-color-scheme: dark)');
const deviceMotion = matchMedia('(prefers-reduced-motion: reduce)');

function preference(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function savePreference(key, value) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // Apply the preference to this page even when browser storage is unavailable.
  }
}

function setUpStorefront() {
  const nav = document.querySelector('.site-header .nav-inner');
  const footer = document.querySelector('.site-footer .footer-inner');
  if (!nav || !footer) return;

  const actions = nav.querySelector('.header-actions');
  const menu = actions.querySelector('#menu-button');
  const search = document.createElement('a');
  search.className = 'norwich-search';
  search.href = '/coffee/#search';
  search.setAttribute('aria-label', 'Search for coffee');
  search.innerHTML = norwichIcon('search');

  const mobileActions = document.createElement('div');
  mobileActions.className = 'norwich-mobile-tools';
  mobileActions.append(menu, document.querySelector('#mobile-menu'));
  nav.append(mobileActions);
  const desktop = nav.querySelector('.desktop-nav');
  const shopLink = desktop.querySelector('[data-menu-link="shop"]');
  const locationsLink = desktop.querySelector('[data-menu-link="locations"]');
  const aboutLink = desktop.querySelector('[data-menu-link="about"]');
  const guidesLink = desktop.querySelector('[data-menu-link="guides"]');
  shopLink.after(desktop.querySelector('[data-find]'), guidesLink, aboutLink, locationsLink);
  for (const [link, defaultLabel, label] of [
    [shopLink, 'Online shop', 'Shop coffee'],
    [aboutLink, 'About', 'Our story'],
    [locationsLink, 'Locations', 'Visit us'],
  ]) {
    if (link.textContent === defaultLabel) link.textContent = label;
  }
  const wideLayout = matchMedia('(min-width: 961px)');
  function moveSearch() {
    if (wideLayout.matches) actions.prepend(search);
    else mobileActions.prepend(search);
  }
  moveSearch();
  wideLayout.addEventListener('change', moveSearch);

  const notice = document.querySelector('.storefront-header > .notice');
  const noticeLink = notice.querySelector('a');
  if (noticeLink.textContent === 'Free shipping on orders over £45') {
    noticeLink.textContent = 'Free UK delivery on orders over £45';
  }
  notice.insertAdjacentHTML('afterbegin', norwichIcon('truck'));
  const scheme = document.createElement('button');
  scheme.type = 'button';
  scheme.className = 'norwich-scheme';
  scheme.setAttribute('role', 'switch');
  scheme.setAttribute('aria-label', 'Dark mode');
  scheme.innerHTML = norwichIcon('daylight') + norwichIcon('night');
  actions.prepend(scheme);

  for (const brand of [nav.querySelector('.brand'), footer.querySelector('.footer-brand')]) {
    brand.insertAdjacentHTML('beforeend', '<span class="norwich-signature" aria-hidden="true">STRANGERS<small>COFFEE COMPANY</small></span>');
  }
  const identity = footer.querySelector('.footer-identity');
  const footerLine = identity.querySelector('.footer-identity-copy p');
  if (footerLine.textContent === 'Roasted in Norwich.') {
    footerLine.innerHTML = 'Roasted on Dove Street,<br>Norwich, England.';
  }
  identity.insertAdjacentHTML('beforeend',
    '<a href="https://www.instagram.com/strangerscoffee/" target="_blank" rel="noopener noreferrer">@strangerscoffee</a>');
  footer.querySelector('#footer-explore').parentElement.insertAdjacentHTML('beforeend',
    '<button type="button" class="text-button" data-find>Find my coffee</button>');
  footer.querySelector('#footer-care').parentElement.insertAdjacentHTML('beforeend', '<a href="/account/">Your account</a>');
  footer.insertAdjacentHTML('beforeend', `
    <nav aria-labelledby="footer-norwich"><h2 class="footer-nav-title" id="footer-norwich">Find us in Norwich</h2>
      <a href="/location/#pottergate">Pottergate</a><a href="/location/#dove-street">Dove Street</a><a href="/location/#all-saints-green">All Saints Green</a>
    </nav>`);
  footer.insertAdjacentHTML('afterend', `
    <div class="container norwich-footer-bottom">
      <div class="norwich-footer-word" aria-hidden="true">STRANGERS</div>
      <div class="norwich-footer-small">
        <button type="button" data-motion-toggle></button>
        <button type="button" data-scheme-reset>Use device appearance</button>
        <span>© ${new Date().getFullYear()} Strangers Coffee Company</span>
        <span>Consumer preview · Demo orders only</span>
      </div>
    </div>`);

  const reset = document.querySelector('[data-scheme-reset]');
  const motion = document.querySelector('[data-motion-toggle]');
  let manualScheme;
  let manualPause;

  function readPreferences() {
    const savedScheme = preference(schemeKey);
    manualScheme = savedScheme === 'light' || savedScheme === 'dark' ? savedScheme : null;
    manualPause = preference(motionKey) === 'paused';
  }

  function updatePreferences() {
    const dark = manualScheme ? manualScheme === 'dark' : deviceScheme.matches;
    const paused = manualPause || deviceMotion.matches;
    root.dataset.scheme = dark ? 'dark' : 'light';
    root.dataset.motion = paused ? 'paused' : 'running';
    scheme.setAttribute('aria-checked', String(dark));
    scheme.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
    reset.disabled = !manualScheme;
    motion.hidden = deviceMotion.matches;
    motion.textContent = manualPause ? 'Resume motion' : 'Pause motion';
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
      meta.content = meta.media ? (dark ? '#243954' : '#dcecf5') : (dark ? '#111622' : '#fcfdff');
    }
  }

  scheme.addEventListener('click', () => {
    manualScheme = root.dataset.scheme === 'dark' ? 'light' : 'dark';
    savePreference(schemeKey, manualScheme);
    updatePreferences();
  });
  reset.addEventListener('click', () => {
    manualScheme = null;
    savePreference(schemeKey, null);
    updatePreferences();
  });
  motion.addEventListener('click', () => {
    manualPause = !manualPause;
    savePreference(motionKey, manualPause ? 'paused' : null);
    updatePreferences();
  });

  readPreferences();
  updatePreferences();
  deviceScheme.addEventListener('change', updatePreferences);
  deviceMotion.addEventListener('change', updatePreferences);
  window.addEventListener('storage', event => {
    if (event.key !== null && event.key !== schemeKey && event.key !== motionKey) return;
    readPreferences();
    updatePreferences();
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    readPreferences();
    updatePreferences();
  });
}

setUpStorefront();
