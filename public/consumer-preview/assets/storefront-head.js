(() => {
  const icons = {
    daylight: '<circle cx="12" cy="12" r="4.3"/><path d="M12 1v2m11 9h-2m-9 11v-2M1 12h2m1.2-7.8 1.6 1.6m14-1.6-1.6 1.6m1.6 14-1.6-1.6m-14 1.6 1.6-1.6"/>',
    night: '<path d="M20.8 14a9.4 9.4 0 0 1-11-11 9.4 9.4 0 1 0 11 11Z"/><path d="M17 2v6m-3-3h6"/>',
    search: '<circle cx="10.3" cy="10.3" r="7.5"/><path d="m16 16 5.4 5.4"/>',
    truck: '<path d="M2 17V5h12v12H8m6-9h4l4 5v4h-2m-6 0h2m-14 0h2m11-4h6"/><circle cx="6" cy="17.5" r="2.2"/><circle cx="18" cy="17.5" r="2.2"/>',
  };

  function norwichIcon(name) {
    return `<svg class="norwich-icon norwich-icon-${name}" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round">${icons[name]}</svg>`;
  }

  const schemeKey = 'strangers-storefront-scheme';
  const root = document.documentElement;
  const deviceScheme = matchMedia('(prefers-color-scheme: dark)');
  const deviceMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const connection = navigator.connection;
  // Staging keeps the shop's pages under /shop (product-paths.js has the same). Links made by the page's scripts,
  // or saved in the shop editor, get the base here.
  const shopBase = root.dataset.shopBase || '';
  const shopPath = path => path.startsWith(shopBase + '/') ? path.slice(shopBase.length) : path;
  if (shopBase) {
    const baseLink = link => {
      const href = link.getAttribute('href');
      if (/^\/(?!\/|api\/|consumer-)/.test(href) && shopPath(href) === href) link.setAttribute('href', shopBase + href);
    };
    new MutationObserver(records => {
      for (const { target, type, addedNodes } of records) {
        if (type === 'attributes') { if (target.matches('a')) baseLink(target); }
        else for (const node of addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.matches('a')) baseLink(node);
          node.querySelectorAll('a').forEach(baseLink);
        }
      }
    }).observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
  }
  const privatePage = path => /^\/(?:account|checkout)(?:\/|$)/.test(path);
  const editorialRoutes = new Set(['/brewguides/', '/location/', '/about/']);
  const productPage = path => path.startsWith('/coffee/p/');
  let manualScheme = null;
  let scheme;
  let footerReady = false;
  let coverReady = false;
  let transitionSheet;
  let transitionsEnabled;
  let activeTransition;
  let headerScrolled = false;

  // Keep the scriptless editor and documents without this bootstrap out of native transitions.
  if ('onpagereveal' in window && 'adoptedStyleSheets' in document && CSS.supports('selector(:active-view-transition)')) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync('@view-transition { navigation: none; }');
      if (sheet.cssRules.length) {
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
        transitionSheet = sheet;
      }
    } catch {
      // The browser can use ordinary document navigation if stylesheet construction is unavailable.
    }
  }

  function readPreferences() {
    try {
      const savedScheme = localStorage.getItem(schemeKey);
      manualScheme = savedScheme === 'light' || savedScheme === 'dark' ? savedScheme : null;
    } catch {
      // Keep any choices made in this document if browser storage is unavailable.
    }
  }

  function updatePreferences() {
    const dark = manualScheme ? manualScheme === 'dark' : deviceScheme.matches;
    const paused = deviceMotion.matches || connection?.saveData || root.hasAttribute('data-consumer-canvas');
    root.dataset.scheme = dark ? 'dark' : 'light';
    root.dataset.motion = paused ? 'paused' : 'running';
    const animateNavigation = !paused && !privatePage(shopPath(location.pathname));
    if (transitionSheet && transitionsEnabled !== animateNavigation) {
      transitionsEnabled = animateNavigation;
      transitionSheet.replaceSync(animateNavigation ? '@view-transition { navigation: auto; }' : '@view-transition { navigation: none; }');
    }
    if (paused && activeTransition) activeTransition.skipTransition();

    if (scheme) {
      scheme.setAttribute('aria-checked', String(dark));
      scheme.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
    }
    paintBrowserBar();
  }

  // The phone's status bar matches the announcement band (--u-top-bar in unified.css)
  // at the top of the page, and the page's own background (--cover) once it scrolls.
  function paintBrowserBar() {
    const dark = root.dataset.scheme === 'dark';
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
      meta.content = meta.media
        ? (dark ? '#05070b' : headerScrolled ? '#edf1f6' : '#dcecf5')
        : (dark ? '#111622' : '#fcfdff');
    }
  }

  function refreshPreferences() {
    readPreferences();
    updatePreferences();
  }

  function savePreference(key, value) {
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch {
      // Apply the preference to this page even when browser storage is unavailable.
    }
  }

  function prepareHeader() {
    const menuPanel = document.getElementById('mobile-menu');
    if (!menuPanel || !document.querySelector('.storefront-header + main')) return null;
    const nav = document.querySelector('.site-header .nav-inner');

    const actions = nav.querySelector('.header-actions');
    const menu = actions.querySelector('#menu-button');
    const search = document.createElement('a');
    search.className = 'norwich-search';
    search.href = '/coffee/#search';
    search.setAttribute('aria-label', 'Search for coffee');
    search.title = 'Search for coffee';
    search.innerHTML = norwichIcon('search');

    const mobileActions = document.createElement('div');
    mobileActions.className = 'norwich-mobile-tools';
    mobileActions.append(menu, menuPanel);
    nav.prepend(mobileActions);
    for (const links of [nav.querySelector('.desktop-nav'), menuPanel.querySelector('.mobile-links')]) {
      const shopLink = links.querySelector('[data-menu-link="shop"]');
      const locationsLink = links.querySelector('[data-menu-link="locations"]');
      const aboutLink = links.querySelector('[data-menu-link="about"]');
      const guidesLink = links.querySelector('[data-menu-link="guides"]');
      shopLink.after(links.querySelector('[data-find]'), guidesLink, aboutLink, locationsLink);
      for (const [link, defaultLabel, label] of [
        [shopLink, 'Online shop', 'Shop coffee'],
        [aboutLink, 'About', 'Our story'],
        [locationsLink, 'Locations', 'Visit us'],
      ]) {
        if (link.textContent === defaultLabel) link.textContent = label;
      }
    }
    const wideLayout = matchMedia('(min-width: 961px)');
    function moveSearch() {
      const hadFocus = document.activeElement === search;
      if (wideLayout.matches) actions.prepend(search);
      else mobileActions.append(search);
      if (hadFocus) search.focus({ preventScroll: true });
    }
    moveSearch();
    wideLayout.addEventListener('change', moveSearch);

    const notice = document.querySelector('.storefront-header > .notice');
    notice.setAttribute('role', 'region');
    notice.setAttribute('aria-label', 'Delivery announcement');
    const noticeLink = notice.querySelector('a');
    if (noticeLink.textContent === 'Free shipping on orders over £45') {
      noticeLink.textContent = 'Free UK delivery on orders over £45';
    }
    noticeLink.insertAdjacentHTML('afterbegin', norwichIcon('truck'));
    const scheme = document.createElement('button');
    scheme.type = 'button';
    scheme.className = 'norwich-scheme';
    scheme.setAttribute('role', 'switch');
    scheme.setAttribute('aria-label', 'Dark mode');
    scheme.innerHTML = norwichIcon('daylight') + norwichIcon('night');
    const account = actions.querySelector('.account-link');
    account.title = account.getAttribute('aria-label') || 'My account';
    const bag = actions.querySelector('.bag-button');
    bag.title = 'Cart';
    actions.insertBefore(scheme, bag);
    scheme.addEventListener('click', () => {
      manualScheme = root.dataset.scheme === 'dark' ? 'light' : 'dark';
      savePreference(schemeKey, manualScheme);
      updatePreferences();
    });

    // Once the page has scrolled, the announcement leaves with it and the header floats
    // on its own, so Safari shows the page behind the notch (unified.css).
    const markScrolled = () => {
      const now = scrollY > 2;
      if (now === headerScrolled && root.hasAttribute('data-storefront-scrolled') === now) return;
      headerScrolled = now;
      root.toggleAttribute('data-storefront-scrolled', now);
      paintBrowserBar();
    };
    addEventListener('scroll', markScrolled, { passive: true });
    markScrolled();

    addSignature(nav.querySelector('.brand'));
    return scheme;
  }

  function addSignature(brand) {
    brand.insertAdjacentHTML('beforeend', '<span class="norwich-signature" aria-hidden="true">STRANGERS <small>COFFEE COMPANY</small></span>');
  }

  function prepareFooter() {
    const footer = document.querySelector('.site-footer .footer-inner');
    if (!footer || !document.querySelector('.site-footer + #dialog')) return false;
    addSignature(footer.querySelector('.footer-brand'));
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
    return true;
  }

  function prepareCover() {
    const figure = document.querySelector('.norwich-home #top .home-hero-image');
    const fallback = figure?.querySelector('img');
    if (!fallback) return false;
    if (connection?.saveData) return true;
    const design = document.getElementById('consumer-design');
    const home = design ? JSON.parse(design.textContent)?.pages?.home : null;
    const fields = home?.fields ?? {};
    if (fallback.getAttribute('src') !== '/consumer-preview/assets/hero.webp' ||
        Object.hasOwn(fields, 'hero-photo') || Object.hasOwn(fields, 'hero-photo-alt')) return true;

    // Photo composition uses the same asset shown in the editor.
    const shared = home?.sectionStyles?.hero;
    const mobile = { ...shared, ...home?.mobile?.sectionStyles?.hero };
    const sharedPhoto = Boolean(shared?.crop || shared?.stack);
    const mobilePhoto = Boolean(mobile.crop || mobile.stack);
    if (sharedPhoto && mobilePhoto) return true;
    if (sharedPhoto !== mobilePhoto && !figure.hasAttribute('data-norwich-responsive-cover')) {
      const mobileWidth = matchMedia('(max-width: 760px)');
      const syncPhotoLayout = () => {
        figure.toggleAttribute('data-norwich-photo-layout', mobileWidth.matches ? mobilePhoto : sharedPhoto);
        if (!figure.hasAttribute('data-norwich-photo-layout') && !figure.querySelector('.norwich') &&
            !figure.hasAttribute('data-norwich-cover')) prepareCover();
      };
      figure.setAttribute('data-norwich-responsive-cover', '');
      figure.toggleAttribute('data-norwich-photo-layout', mobileWidth.matches ? mobilePhoto : sharedPhoto);
      mobileWidth.addEventListener('change', syncPhotoLayout);
    }
    if (figure.hasAttribute('data-norwich-photo-layout')) return true;

    figure.dataset.norwichCover = 'loading';
    // Load the illustration independently of the catalogue, finder and cart.
    const compactCup = matchMedia('(max-width: 760px), (max-resolution: 1.75dppx)').matches;
    const cupPath = compactCup ? '/consumer-preview/assets/cup-850.webp' : '/consumer-preview/assets/cup.webp';
    const cup = new Image();
    cup.fetchPriority = 'high';
    cup.src = cupPath;
    Promise.all([import('./norwich-city.js'), cup.decode()]).then(([{ showNorwichCover }]) => {
      showNorwichCover(figure, fallback, cupPath);
    }).catch(() => {
      // The photo in the document remains available if the illustration fails.
    }).finally(() => {
      delete figure.dataset.norwichCover;
    });
    return true;
  }

  function preparePrefetch() {
    // Not on staging: the rule below is fixed, and names the live paths.
    if (shopBase || !HTMLScriptElement.supports?.('speculationrules') || root.hasAttribute('data-consumer-canvas') ||
        /^\/(?:account|checkout)\//.test(location.pathname) ||
        document.body.hasAttribute('data-retail-signed-in')) return;
    const publicPaths = new Set(['/coffee/', '/brewguides/', '/location/', '/about/']);
    const eligible = () => navigator.onLine && !connection?.saveData &&
      !['slow-2g', '2g', '3g'].includes(connection?.effectiveType);
    const listeners = new AbortController();
    let timer;

    function warm(link) {
      if (!eligible() || document.visibilityState !== 'visible' || !link?.isConnected ||
          !publicPaths.has(link.getAttribute('href')) || link.pathname === location.pathname ||
          link.hasAttribute('download') || (link.target && link.target !== '_self')) return;
      listeners.abort();
      clearTimeout(timer);
      link.setAttribute('data-storefront-prefetch', '');
      const rules = document.createElement('script');
      rules.type = 'speculationrules';
      // The branded Worker's CSP permits only this exact rule.
      rules.textContent = `{"prefetch":[{"where":{"selector_matches":"a[data-storefront-prefetch]:is([href='/coffee/'],[href='/brewguides/'],[href='/location/'],[href='/about/'])"},"eagerness":"immediate"}]}`;
      document.head.append(rules);
    }

    function hint(event) {
      const link = event.target.closest?.('a[href]');
      if (!link || !publicPaths.has(link.getAttribute('href')) ||
          (event.type === 'pointerover' && (event.pointerType === 'touch' || link.contains(event.relatedTarget)))) return;
      clearTimeout(timer);
      timer = setTimeout(() => warm(link), 160);
    }

    function cancelHint(event) {
      const link = event.target.closest?.('a[href]');
      if (link && !link.contains(event.relatedTarget)) clearTimeout(timer);
    }

    const options = { signal: listeners.signal, passive: true };
    document.addEventListener('pointerover', hint, options);
    document.addEventListener('pointerout', cancelHint, options);
    document.addEventListener('focusin', hint, options);
    document.addEventListener('focusout', cancelHint, options);
    document.addEventListener('pointerdown', event => {
      if (event.isPrimary && event.button === 0 && !event.altKey && !event.metaKey && !event.shiftKey && !event.ctrlKey) {
        warm(event.target.closest?.('a[href]'));
      }
    }, options);

    // Warm the homepage's primary destination once the visible page has settled.
    if (location.pathname === '/') {
      const warmShop = () => {
        if (listeners.signal.aborted) return;
        const link = document.querySelector('.home-hero-shop');
        const bounds = link?.getBoundingClientRect();
        if (bounds && bounds.top >= 0 && bounds.bottom <= innerHeight) warm(link);
      };
      const afterLoad = () => setTimeout(() => {
        if ('requestIdleCallback' in window) requestIdleCallback(warmShop);
        else warmShop();
      }, 500);
      if (document.readyState === 'complete') afterLoad();
      else window.addEventListener('load', afterLoad, { once: true, signal: listeners.signal });
    }
    window.addEventListener('pagehide', () => clearTimeout(timer), options);
  }

  function transitionContext(activation) {
    const from = activation?.from;
    const to = activation?.entry;
    if (!from?.url || !to?.url) return null;
    const previous = new URL(from.url);
    const next = new URL(to.url);
    const leavingShop = !next.pathname.startsWith(shopBase + '/'); // for the diary or another part of staging
    for (const url of [previous, next]) url.pathname = shopPath(url.pathname);
    return { previous, next, leavingShop, from, to, history: activation.navigationType === 'traverse' };
  }

  // Skipping a transition, or the browser reaching its own time limit on a slow device,
  // rejects the native ready promise. The page still shows as usual, so neither is an error.
  function expectEarlyEnd(transition) {
    transition.ready.catch(error => {
      if (!(error instanceof DOMException) || !['AbortError', 'TimeoutError'].includes(error.name)) throw error;
    });
  }

  function prepareTransition(transition, activation) {
    const context = transitionContext(activation);
    if (root.dataset.motion === 'paused' || privatePage(shopPath(location.pathname)) || (context &&
        (context.leavingShop || privatePage(context.previous.pathname) || privatePage(context.next.pathname)))) {
      transition.skipTransition();
      return false;
    }
    if (!context) return true;
    const { previous, next, from, to, history } = context;
    const canCompareHistory = history && from.index >= 0 && to.index >= 0;
    const returnsToShop = next.pathname === '/coffee/' &&
      productPage(previous.pathname);
    const backwards = canCompareHistory ? to.index < from.index : returnsToShop;
    transition.types?.add(backwards ? 'backward' : 'forward');
    if (productPage(next.pathname) || productPage(previous.pathname)) {
      if (!next.hash || returnsToShop) transition.types?.add('detail');
      else transition.types?.add('fragment');
    } else if (next.hash) {
      transition.types?.add('fragment');
    } else if (!history && editorialRoutes.has(previous.pathname) && editorialRoutes.has(next.pathname)) {
      transition.types?.add('lateral');
    }
    return true;
  }

  function revealLateProduct(transition) {
    if (!productPage(shopPath(location.pathname)) || location.hash) return;
    const selector = '.retail-product-intro';
    let observer;
    let leaving = false;
    const leave = () => { leaving = true; observer?.disconnect(); };
    window.addEventListener('pagehide', leave, { once: true });
    transition.ready.then(async () => {
      if (document.querySelector(selector)) {
        window.removeEventListener('pagehide', leave);
        return;
      }
      await transition.finished;
      if (leaving || root.dataset.motion === 'paused') return;
      const reveal = () => {
        const intro = document.querySelector(selector);
        if (!intro) return;
        observer?.disconnect();
        window.removeEventListener('pagehide', leave);
        if (root.dataset.motion === 'running' && !intro.contains(document.activeElement)) {
          intro.dataset.storefrontHydrated = '';
        }
      };
      observer = new MutationObserver(reveal);
      observer.observe(document.querySelector('[data-retail-product]') ?? root, { childList: true, subtree: true });
      reveal();
    }).catch(() => { window.removeEventListener('pagehide', leave); });
  }

  refreshPreferences();
  deviceScheme.addEventListener('change', updatePreferences);
  deviceMotion.addEventListener('change', updatePreferences);
  connection?.addEventListener('change', updatePreferences);
  window.addEventListener('storage', event => {
    if (event.key === null || event.key === schemeKey) refreshPreferences();
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) refreshPreferences();
  });
  window.addEventListener('pageswap', event => {
    if (!event.viewTransition) return;
    expectEarlyEnd(event.viewTransition);
    prepareTransition(event.viewTransition, event.activation);
  });
  window.addEventListener('pagereveal', event => {
    refreshPreferences();
    const transition = event.viewTransition;
    if (!transition) return;
    expectEarlyEnd(transition);
    // A streamed document can reach its first reveal before the sticky chrome is present.
    // An ordinary reveal avoids fading a lone outgoing header and leaves the parser free to continue.
    if (!document.querySelector('.storefront-header:not([hidden]) .brand')) {
      transition.skipTransition();
      return;
    }
    if (!prepareTransition(transition, window.navigation?.activation)) return;
    root.dataset.storefrontArrival = '';
    activeTransition = transition;
    const clearTransition = () => {
      if (activeTransition === transition) activeTransition = undefined;
    };
    transition.finished.then(clearTransition, clearTransition);
    revealLateProduct(transition);
  });

  // Hydrate the shared chrome as the parser completes it, before the app's module graph runs.
  function prepareChrome() {
    const hadScheme = !!scheme;
    const hadFooter = footerReady;
    if (!scheme) scheme = prepareHeader();
    if (!coverReady) coverReady = prepareCover();
    if (!footerReady) footerReady = prepareFooter();
    if (hadScheme !== !!scheme || hadFooter !== footerReady) updatePreferences();
    if (scheme && footerReady) chrome.disconnect();
  }
  const chrome = new MutationObserver(prepareChrome);
  chrome.observe(root, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', () => {
    prepareChrome();
    chrome.disconnect();
    if (scheme) preparePrefetch();
  }, { once: true });
})();
