import { originalProduct, products } from './products.js';
import { productFromPath, productPath } from './product-paths.js';
import { brewLinkLabel, brewRecipes, brewRecommendation, brewTitle, originPhotoAlts, productContent, productDescription, productPhotoLabel } from './product-content.js';
import { escapeHtml as html } from './html.js';
import { money } from './store.js';
import { grindLabel, lineOptions, sizeNames } from './checkout.js';
import { coffeeFilterParams, readCoffeeFilters, readCoffeeSort } from './coffee-filters.js';
import { coffeePreferenceControls, readCoffeeSelection, rememberCoffeeSelection, setupCoffeePreferenceControls } from './shop-preferences.js';

const assets = '/consumer-preview/assets/';
const voucherPages = {
  'in-store-gift-card': {
    name: 'In-store Gift Card',
    description: 'This physical gift card can be used at our Norwich shops and is posted to the address provided at checkout.',
    note: 'It can be redeemed in our shops.',
    image: assets + 'in-store-gift-card.webp',
  },
  'online-gift-card': {
    name: 'Online Gift Card',
    description: 'Give someone a digital voucher to spend on coffee, gifts or accessories. The recipient can redeem their unique code at checkout.',
    note: 'Online gift cards have no expiry date and can be redeemed in our online shop.',
    image: assets + 'online-gift-card.webp',
  },
};
function sizeLabel(size) {
  return sizeNames[size] ?? size;
}

function galleryMarkup(photos, name, caption, hasBagOptions = false) {
  const first = photos[0];
  return `<div class="retail-product-gallery">
    <figure class="retail-product-figure">
      <img src="${html(first.src)}" width="722" height="511" alt="${html(first.label)}" fetchpriority="high" data-gallery-main data-gallery-current="0">
      ${hasBagOptions ? '<span class="retail-product-pack-weight" data-pack-weight aria-hidden="true" hidden></span>' : ''}
      <figcaption><span class="retail-product-caption-title">${html(name)}</span><span data-gallery-caption>${html(caption)}</span>
        ${photos.length > 1 ? `<span aria-hidden="true" data-gallery-position>1 / ${photos.length}</span>` : ''}
      </figcaption>
    </figure>
    ${photos.length > 1 ? `<div class="retail-product-thumbs" role="group" aria-label="Product photographs">
      ${photos.map((photo, index) => `<button type="button" data-gallery-index="${index}" data-gallery-key="${html(photo.key)}" aria-pressed="${index === 0}" aria-label="${html(photo.label)}">
        <img src="${html(photo.src)}" alt="" width="94" height="66" loading="lazy">
      </button>`).join('')}
    </div>` : ''}
  </div>`;
}

function productPhotos(product, details, catalogue) {
  const constituents = catalogue.filter(item => product.contents?.includes(item.id));
  const relatedPhotos = constituents.map(item => ({ key: `coffee:${item.id}`, src: item.image, label: item.name }));
  return [{ key: 'cover', src: product.image, label: product.category === 'flight' ? 'Strangers Coffee Roastery' : product.name },
    ...(details.photos ?? []).map((photo, index) => ({ ...photo, key: `detail:${index}`, label: `${product.name} · ${productPhotoLabel(photo)} ${index + 1}` })),
    ...relatedPhotos];
}

function breadcrumb(name, gift, filters) {
  const query = filters?.size ? `?${filters}` : '';
  return `<nav class="retail-product-crumb" aria-label="Breadcrumb">
    <a href="/coffee/${gift ? '#gifts' : html(query + '#coffee')}">${gift ? 'Gifts &amp; accessories' : query ? 'Back to results' : 'Shop coffee'}</a>
    <span aria-hidden="true">/</span><span aria-current="page">${html(name)}</span>
  </nav>`;
}

function productOptions(product, initialGrind) {
  const sizes = Object.keys(product.prices);
  const accessory = product.category === 'accessory';
  const firstSize = sizes[0];
  return `<form class="retail-product-form" id="retail-product-options">
    ${accessory && sizes.length === 1 ? `<input type="hidden" name="size" value="${html(firstSize)}">` : `
      <fieldset>
        <legend>${product.category === 'flight' ? 'Pack size' : accessory ? 'Size' : 'Bag size'}</legend>
        <div class="retail-product-sizes">
          ${sizes.map((size, index) => `<label><input type="radio" name="size" value="${html(size)}"${index === 0 ? ' checked' : ''}><span><b>${html(sizeLabel(size))}</b><small>${money(product.prices[size])}</small></span></label>`).join('')}
        </div>
      </fieldset>`}
    <div class="retail-product-fields">
      ${product.grinds.length > 1 ? `<div class="field"><label for="retail-product-grind">Grind</label><select name="grind" id="retail-product-grind">
        ${product.grinds.map(grind => `<option value="${html(grind)}"${grind === initialGrind ? ' selected' : ''}>${html(grind)}</option>`).join('')}
      </select></div>` : `<input type="hidden" name="grind" value="${html(initialGrind)}">${product.category === 'flight' ? `<p class="retail-product-fixed-grind">${html(grindLabel(initialGrind))}</p>` : ''}`}
      <div class="field retail-product-quantity"><label for="retail-product-quantity">Quantity</label>
        <div class="retail-quantity-controls">
          <button type="button" data-quantity-step="-1" aria-label="Decrease item count" aria-disabled="true">−</button>
          <input type="number" inputmode="numeric" min="1" max="99" step="1" required name="quantity" id="retail-product-quantity" value="1">
          <button type="button" data-quantity-step="1" aria-label="Increase item count">+</button>
        </div>
      </div>
    </div>
    <label class="retail-product-replacement" hidden><input type="checkbox" name="replacement" disabled required><span></span></label>
    <div class="retail-product-purchase">
      <div class="retail-product-price">
        <output aria-live="polite" for="retail-product-quantity" data-product-total>${money(product.prices[firstSize])}</output>
        ${product.category ? '' : `<span data-product-selection>${html(sizeLabel(firstSize))} · ${html(initialGrind)}</span>`}
      </div>
      <button class="button primary" type="submit">Add to cart</button>
    </div>
    <p class="form-error retail-product-error" role="alert" hidden></p>
    ${product.category ? '' : coffeePreferenceControls()}
  </form>`;
}

const tastingFamilies = [
  [/\b(?:citrus|lemon|lime|orange|tangerine|clementine|grapefruit)\b/i, 'citrus', 'Citrus', 'Look for a bright lift in the sip, or a fragrant zest in the finish.'],
  [/\b(?:berr\w*|cherr\w*|blueberr\w*|strawberr\w*|raspberr\w*|blackberr\w*|currant\w*)\b/i, 'berry', 'Berry & cherry', 'As the cup cools, notice whether the fruit reminds you of something fresh, tart or jammy.'],
  [/\b(?:peach|apricot|plum|nectarine|apple|pear)\b/i, 'orchard', 'Orchard fruit', 'Smell the cup first, then look for a juicy sweetness as you sip.'],
  [/\b(?:mango|papaya|guava|melon|honeydew|banana|pineapple|passion ?fruit)\b/i, 'tropical', 'Tropical fruit', 'Smell the cup as it cools and see whether the fruit comes through more in the aroma or in the sip.'],
  [/\b(?:raisin|fig|sultana|dried)\b/i, 'dried', 'Dried fruit', 'Look for a deeper, lingering fruit sweetness after you swallow.'],
  [/\b(?:chocolate|cocoa|cacao|gateau)\b/i, 'cocoa', 'Chocolate & cocoa', 'Notice whether the finish reminds you more of creamy milk chocolate or the bitterness of dark cocoa.'],
  [/\b(?:praline|hazelnut|nutty|almond|peanut|walnut)\b/i, 'nut', 'Nuts & praline', 'Look for a roasted-nut aroma and see how long it lingers after each sip.'],
  [/\b(?:caramel|toffee|sugar|honey|biscuit)\b/i, 'sweet', 'Caramel & baked notes', 'Try a sip without milk or sugar and notice any sweetness that stays in the finish.'],
  [/\b(?:floral|jasmine|rose|violet)\b/i, 'floral', 'Florals', 'Smell before you sip. A floral note may be easier to pick out in the aroma.'],
];
const originLeadTitles = new Set(['bom-jesus', 'rocko', 'colombia-campo-santo-washed']);

function tastingFamily(note) {
  return tastingFamilies.find(([pattern]) => pattern.test(note))?.slice(1)
    ?? ['other', 'Tasting note', 'Taste again as the coffee cools. Notice whether this note is clearest in the aroma, the sip or the finish.'];
}

function tastingMarkup(product) {
  if (!product.notes.length) return '';
  const first = product.notes[0];
  const [tone, family, tip] = tastingFamily(first);
  return `<section class="retail-product-tasting" id="tasting-profile" aria-labelledby="retail-tasting-heading">
    <div class="retail-taste-picker">
      ${product.profile ? `<p class="eyebrow">${html(product.profile)}</p>` : ''}
      <h2 id="retail-tasting-heading">Tasting profile</h2>
      <p>Let the cup cool a little, then choose a note to see what to look for.</p>
      <ul class="retail-product-notes" aria-label="Tasting notes">${product.notes.map((note, index) =>
        `<li><button type="button" data-taste-note="${index}" data-taste-tone="${tastingFamily(note)[0]}" aria-pressed="${index === 0}" aria-controls="retail-taste-result">${html(note)}</button></li>`).join('')}</ul>
    </div>
    <div class="retail-taste-result" id="retail-taste-result" data-taste-tone="${tone}" aria-live="polite" aria-atomic="true">
      <p class="eyebrow" data-taste-family>${family}</p>
      <h3 data-taste-title>${html(first)}</h3>
      <p data-taste-tip>${tip}</p>
    </div>
  </section>`;
}

function originMarkup(product, details, photos) {
  const provenance = details.provenance?.length ? details.provenance
    : [['Region', product.region], ['Process', product.process]].filter(([, value]) => value);
  const [intro, ...paragraphs] = details.story?.length ? details.story : [product.story];
  if (!intro && !provenance.length) return '';
  const photo = photos.find(({ src, key }) => key.startsWith('detail:') && Object.hasOwn(originPhotoAlts, src.split('/').pop()));
  const lead = paragraphs.length > 0 && originLeadTitles.has(product.id);
  const storyCopy = lead ? paragraphs.slice(1) : paragraphs;
  return `<section class="retail-product-origin${photo ? ' has-origin-photo' : ''}" id="coffee-origin" aria-labelledby="retail-origin-heading">
    ${photo ? `<figure class="retail-origin-photo"><img src="${html(photo.src)}" alt="${html(productPhotoLabel(photo))}" width="750" height="560" loading="lazy" decoding="async" data-origin-photo="${photos.indexOf(photo)}"></figure>` : ''}
    <div class="retail-origin-copy">
      <p class="eyebrow">From the producer</p>
      <h2 id="retail-origin-heading">Meet the coffee</h2>
      ${intro ? `<p${lead ? ' class="retail-origin-lead-title"' : ''}>${html(intro)}</p>` : ''}
      ${lead ? `<p data-producer-paragraph="1">${html(paragraphs[0])}</p>` : ''}
      ${provenance.length ? `<dl>${provenance.map(([label, value]) => `<div><dt>${html(label)}</dt><dd>${html(value)}</dd></div>`).join('')}</dl>` : ''}
      ${storyCopy.length ? `<details><summary>Read the producer story</summary><div class="retail-origin-long">${storyCopy.map((paragraph, index) =>
        `<p data-producer-paragraph="${index + (lead ? 2 : 1)}">${html(paragraph)}</p>`).join('')}</div></details>` : ''}
    </div>
  </section>`;
}

function brewStats(recipe) {
  return recipe.stats.map(([label, value]) => `<div><dt>${label}</dt><dd>${value}</dd></div>`).join('');
}

function recipeMarkup(product) {
  const recommendation = brewRecommendation(product);
  return `<section class="retail-product-brew" id="coffee-recipe" aria-labelledby="retail-brew-heading">
    <div class="retail-brew-copy">
      <p class="eyebrow">Brew at home</p>
      <h2 id="retail-brew-heading">${brewTitle}</h2>
      <p>${recommendation.description}</p>
      <div class="retail-brew-choices" role="group" aria-label="Brew method">
        ${Object.entries(brewRecipes).map(([method, recipe]) =>
          `<button type="button" data-brew-method="${method}"${method === recommendation.method ? ' data-brew-recommended' : ''} aria-pressed="${method === recommendation.method}" aria-controls="retail-brew-recipe">${recipe.name}</button>`).join('')}
      </div>
      <div class="retail-brew-recipe" id="retail-brew-recipe">
        <div class="retail-brew-instructions" aria-atomic="true" aria-live="polite">
          <h3 data-brew-title>${recommendation.name}</h3>
          <dl data-brew-stats>${brewStats(recommendation)}</dl>
          <p data-brew-instructions>${recommendation.instructions}</p>
        </div>
        <a href="/brewguides/#${recommendation.method}" data-brew-guide>${brewLinkLabel}</a>
      </div>
    </div>
    <figure class="retail-brew-photo"><img src="${assets + recommendation.image}" alt="${recommendation.alt}" width="${recommendation.width}" height="${recommendation.height}" loading="lazy" decoding="async" data-brew-photo></figure>
  </section>`;
}

function productStory(product, origin, catalogue, filters) {
  if (product.category === 'flight') {
    const coffees = (product.contents ?? []).map(id => catalogue.find(item => item.id === id)).filter(Boolean);
    return `<section class="retail-product-section" data-product-flight-section>
      <h2>In the flight</h2>
      <div class="retail-product-related">${coffees.map(coffee => relatedMarkup(coffee, filters)).join('')}</div>
    </section>`;
  }
  if (product.category === 'accessory') return '';
  return `<div class="retail-product-stories" id="producer">${tastingMarkup(product)}${origin}${recipeMarkup(product)}</div>`;
}

function relatedMarkup(product, filters) {
  const query = filters?.size ? `?${filters}` : '';
  return `<a class="retail-related-card" data-catalogue-id="${html(product.id)}" href="${html(productPath(product) + query)}">
    <img src="${html(product.image)}" alt="" width="420" height="298" loading="lazy">
    <span><strong>${html(product.name)}</strong><span>${html(product.shortCopy)}</span></span>
  </a>`;
}

function relatedProducts(product, catalogue) {
  const coffees = catalogue.filter(item => !item.category && item.available !== false && item.id !== product.id);
  const sameProfile = coffees.filter(item => item.profile === product.profile);
  const differentProfile = coffees.filter(item => item.profile !== product.profile);
  return [...sameProfile, ...differentProfile].slice(0, 3);
}

function voucherMarkup(id, voucher) {
  return `${breadcrumb(voucher.name, true)}
    <div class="retail-product-intro">
      ${galleryMarkup([{ src: voucher.image, label: voucher.name }], voucher.name, 'Strangers Coffee')}
      <div class="retail-product-copy">
        <p class="eyebrow">Gift vouchers</p><h1>${html(voucher.name)}</h1>
        <p class="retail-product-lede">${html(voucher.description)}</p>
        <p class="retail-product-lede">${html(voucher.note)}</p>
        <p class="retail-voucher-price">From £10.00</p>
        <div class="retail-voucher-actions">
          <a class="button primary" href="https://strangerscoffee.com/coffee/p/${id}">Buy on the Strangers shop</a>
          <a href="/terms-conditions/">Gift voucher terms</a>
        </div>
      </div>
    </div>`;
}

export function productPageView(id, suggestedGrind, stockKnown, catalogue = products, filters) {
  const voucher = Object.hasOwn(voucherPages, id) ? voucherPages[id] : null;
  if (voucher) return { markup: voucherMarkup(id, voucher), description: voucher.description, purchasable: false };
  const product = catalogue.find(item => item.id === id);
  if (!product) return null;
  // Retain the roastery's original long-form copy until the corresponding
  // catalogue field is changed. An intentionally cleared field also takes effect.
  const original = originalProduct(product.id);
  const matching = key => (original?.[key] ?? '') === (product[key] ?? '');
  const details = Object.hasOwn(productContent, product.id) ? { ...productContent[product.id] } : {};
  const matchesProvenance = ['country', 'region', 'process'].every(matching);
  const matchesOrigin = matchesProvenance && matching('story');
  if (!matchesOrigin) delete details.story;
  if (!matchesProvenance) {
    delete details.provenance;
    delete details.photos;
  }
  const photos = productPhotos(product, details, catalogue);
  const gift = product.category === 'accessory' || product.category === 'flight';
  const origin = gift ? (product.category === 'flight' ? 'Coffee tasting flight' : 'Gifts & accessories')
    : [product.country, product.process].filter(Boolean).join(' · ');
  const intro = productDescription(product);
  const initialGrind = product.grinds.includes(suggestedGrind) ? suggestedGrind : product.grinds[0];
  const related = relatedProducts(product, catalogue);
  const producer = gift ? '' : originMarkup(product, details, matchesOrigin ? photos : []);
  const markup = `${breadcrumb(product.name, gift, filters)}
    <article class="retail-product-intro retail-product-intro-configurable">
      <div class="retail-product-copy">
        ${origin ? `<p class="eyebrow">${html(origin)}</p>` : ''}<h1>${html(product.name)}</h1>
        <p class="retail-product-lede">${html(intro)}</p>
        ${gift ? product.notes.length ? `<ul class="retail-product-notes" aria-label="Tasting notes">${product.notes.map(note => `<li>${html(note)}</li>`).join('')}</ul>` : ''
          : `<nav class="retail-product-jumps" aria-label="About this coffee">
            ${product.notes.length ? '<a href="#tasting-profile">Tasting notes</a>' : ''}
            ${producer ? '<a href="#coffee-origin">Origin</a>' : ''}
            <a href="#coffee-recipe">Brew recipe</a>
          </nav>`}
      </div>
      ${galleryMarkup(photos, product.name, product.region || product.country || 'Strangers Coffee', !gift && product.available !== false)}
      <div class="retail-product-order">
        ${stockKnown ? `<div class="retail-product-config">
          ${product.available === false
            ? '<p class="retail-product-stock retail-product-unavailable" role="status">Currently unavailable</p><a class="button outline" href="/coffee/?inStock=1#coffee">Browse in-stock coffees</a>'
            : `<p class="retail-product-stock">In stock</p>${productOptions(product, initialGrind)}`}
        </div>` : ''}
        <p class="retail-product-delivery"><a href="/shipping/">UK delivery and returns</a><span aria-hidden="true">·</span><a href="/location/">Free Norwich collection</a></p>
      </div>
    </article>
    ${productStory(product, producer, catalogue, filters)}
    ${related.length ? `<section class="retail-product-section" data-product-related-section><h2>You might also like</h2><div class="retail-product-related">${related.map(coffee => relatedMarkup(coffee, filters)).join('')}</div></section>` : ''}`;

  return { markup, description: intro, photos, product, purchasable: stockKnown && product.available !== false };
}

function setupTasting(page, selected, focused) {
  const list = page.querySelector('.retail-taste-picker .retail-product-notes');
  if (!list) {
    if (focused) page.querySelector('.retail-product-crumb a')?.focus({ preventScroll: true });
    return;
  }
  const buttons = [...list.querySelectorAll('[data-taste-note]')];
  const result = page.querySelector('#retail-taste-result');
  const title = result.querySelector('[data-taste-title]');
  const family = result.querySelector('[data-taste-family]');
  const tip = result.querySelector('[data-taste-tip]');
  let active;
  function select(button) {
    active = button;
    const [tone, label, guidance] = tastingFamily(button.textContent);
    buttons.forEach(item => item.setAttribute('aria-pressed', String(item === button)));
    result.dataset.tasteTone = tone;
    if (title.textContent !== button.textContent) title.textContent = button.textContent;
    if (family.textContent !== label) family.textContent = label;
    if (tip.textContent !== guidance) tip.textContent = guidance;
  }
  const matching = note => buttons.find(button => button.textContent === note);
  buttons.forEach(button => button.addEventListener('click', () => select(button)));
  select(matching(selected) ?? buttons[0]);
  if (focused) (matching(focused) ?? active).focus({ preventScroll: true });
  // Published Editor note overrides also drive the interactive result and its palette.
  new MutationObserver(() => {
    buttons.forEach(button => { button.dataset.tasteTone = tastingFamily(button.textContent)[0]; });
    select(active);
  }).observe(list, { childList: true, characterData: true, subtree: true });
}

function setupRecipe(page, selected, focused) {
  const section = page.querySelector('.retail-product-brew');
  if (!section) {
    if (focused) page.querySelector('.retail-product-crumb a')?.focus({ preventScroll: true });
    return;
  }
  const buttons = [...section.querySelectorAll('[data-brew-method]')];
  const photo = section.querySelector('[data-brew-photo]');
  const title = section.querySelector('[data-brew-title]');
  const instructions = section.querySelector('[data-brew-instructions]');
  const stats = section.querySelector('[data-brew-stats]');
  const guide = section.querySelector('[data-brew-guide]');
  let previous = section.querySelector('[data-brew-recommended]').dataset.brewMethod;
  function select(method) {
    if (method === previous) return;
    const recipe = brewRecipes[method];
    const oldRecipe = brewRecipes[previous];
    // If the Editor supplied custom media or a link, retain it while changing methods.
    if (photo.getAttribute('src') === assets + oldRecipe.image && photo.alt === oldRecipe.alt
      && !photo.hasAttribute('srcset') && !photo.hasAttribute('data-consumer-image-hidden')) {
      photo.src = assets + recipe.image;
      photo.alt = recipe.alt;
      photo.width = recipe.width;
      photo.height = recipe.height;
    }
    if (guide.getAttribute('href') === '/brewguides/#' + previous) guide.href = '/brewguides/#' + method;
    buttons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.brewMethod === method)));
    title.textContent = recipe.name;
    stats.innerHTML = brewStats(recipe);
    instructions.textContent = recipe.instructions;
    previous = method;
  }
  buttons.forEach(button => button.addEventListener('click', () => select(button.dataset.brewMethod)));
  if (Object.hasOwn(brewRecipes, selected)) select(selected);
  if (focused) buttons.find(button => button.dataset.brewMethod === focused)?.focus({ preventScroll: true });
}

export function setupProductPage(page, { store, onAdd, availability, purchaseDraft }) {
  const stockKnown = availability.known;
  const focused = page.querySelector('#retail-product-options :focus');
  const viewedPhoto = page.querySelector('[data-gallery-key][aria-pressed="true"]')?.dataset.galleryKey;
  const focusedPhoto = page.querySelector('[data-gallery-key]:focus')?.dataset.galleryKey
    ?? (page.querySelector('[data-gallery-main]:focus') ? 'cover' : null);
  const previousLink = page.querySelector('a:focus');
  const selectedNote = page.querySelector('[data-taste-note][aria-pressed="true"]')?.textContent;
  const focusedNote = page.querySelector('[data-taste-note]:focus')?.textContent;
  const selectedRecipe = page.querySelector('[data-brew-method][aria-pressed="true"]')?.dataset.brewMethod;
  const focusedRecipe = page.querySelector('[data-brew-method]:focus')?.dataset.brewMethod;
  const story = page.querySelector('#producer details');
  const focusedStory = story?.querySelector('summary:focus');
  const baseline = productFromPath(location.pathname);
  const route = baseline && Object.hasOwn(voucherPages, baseline.id)
    ? baseline : productFromPath(location.pathname, products);
  const params = new URLSearchParams(location.search);
  const requestedProduct = params.get('product');
  const suggestedGrind = requestedProduct === null || requestedProduct === route?.id ? params.get('grind') : null;
  const filters = coffeeFilterParams(readCoffeeFilters(params));
  const sort = readCoffeeSort(params);
  if (sort !== 'featured') filters.set('sort', sort);
  const view = productPageView(route?.id, suggestedGrind, stockKnown, products, filters);
  if (!stockKnown && !view) return;
  page.removeAttribute('aria-busy');
  if (!view) {
    document.body.classList.remove('has-retail-purchase');
    page.innerHTML = '<div class="retail-product-missing"><h1>Coffee not found</h1><p>This coffee may have rotated out of the range.</p><a class="button outline" href="/coffee/#coffee">Shop our current coffees</a></div>';
    if (focused || focusedPhoto || previousLink || focusedStory || focusedNote || focusedRecipe) page.querySelector('a').focus({ preventScroll: true });
    return;
  }
  // The branded Worker renders both search and sharing metadata before hydration.
  if (!document.head.hasAttribute('data-consumer-seo')) {
    document.title = `${view.product?.name ?? route.name} | Strangers Coffee`;
    document.querySelector('meta[name="description"]')?.setAttribute('content', view.description);
  }
  document.body.classList.toggle('has-retail-purchase', view.purchasable);
  page.innerHTML = view.markup;
  setupTasting(page, selectedNote, focusedNote);
  setupRecipe(page, selectedRecipe, focusedRecipe);
  const newStory = page.querySelector('#producer details');
  if (story?.open && newStory) newStory.open = true;
  if (focusedStory || previousLink) {
    const group = ['[data-product-flight-section]', '[data-product-related-section]'].find(selector => previousLink?.closest(selector)) ?? '';
    const sameLink = previousLink && [...page.querySelectorAll(`${group} a`)].find(link => link.href === previousLink.href);
    const target = sameLink || (focusedStory && newStory?.querySelector('summary')) || page.querySelector('.retail-product-crumb a');
    target?.focus({ preventScroll: true });
  }
  const { photos, product } = view;
  if (!product) return;

  const mainPhoto = page.querySelector('[data-gallery-main]');
  const caption = page.querySelector('[data-gallery-caption]');
  const position = page.querySelector('[data-gallery-position]');
  const choices = page.querySelectorAll('[data-gallery-index]');
  function selectPhoto(index) {
    const photo = photos[index];
    choices.forEach((choice, i) => choice.setAttribute('aria-pressed', String(i === index)));
    mainPhoto.dataset.galleryCurrent = String(index);
    mainPhoto.src = photo.src;
    mainPhoto.alt = photo.label;
    caption.textContent = index === 0 ? product.region || product.country || 'Strangers Coffee' : photo.label;
    if (position) position.textContent = `${index + 1} / ${photos.length}`;
  }
  choices.forEach((button, index) => button.addEventListener('click', () => selectPhoto(index)));
  const viewedIndex = viewedPhoto ? photos.findIndex(photo => photo.key === viewedPhoto) : 0;
  if (viewedIndex > 0) selectPhoto(viewedIndex);
  if (focusedPhoto) {
    const focusIndex = photos.findIndex(photo => photo.key === focusedPhoto);
    const target = choices[focusIndex] ?? choices[Math.max(0, viewedIndex)] ?? mainPhoto;
    if (target === mainPhoto) target.tabIndex = -1;
    target.focus({ preventScroll: true });
  }

  const form = page.querySelector('#retail-product-options');
  if (!form) {
    if (focused) page.querySelector('.retail-product-config a')?.focus({ preventScroll: true });
    return;
  }
  const error = form.querySelector('.retail-product-error');
  const selection = form.querySelector('[data-product-selection]');
  const { size, grind, quantity, replacement } = form.elements;
  const steps = [...form.querySelectorAll('[data-quantity-step]')];
  const packWeight = page.querySelector('[data-pack-weight]');
  let previousBagSize;
  function updatePack() {
    if (!packWeight || size.value === previousBagSize) return;
    const weight = /^(\d{1,5})(g|kg)$/i.exec(size.value);
    const figure = packWeight.closest('figure');
    packWeight.hidden = !weight;
    if (weight) {
      const grams = Number(weight[1]) * (weight[2].toLowerCase() === 'kg' ? 1000 : 1);
      figure.style.setProperty('--pack-scale', Math.min(1.14, Math.max(.96, 1 + (grams - 250) / 3750)));
      packWeight.textContent = sizeNames[size.value] ?? `${weight[1]} ${weight[2]}`;
    } else figure.style.removeProperty('--pack-scale');
    if (previousBagSize && weight && mainPhoto.dataset.galleryCurrent === '0' && document.documentElement.dataset.motion !== 'paused'
      && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      packWeight.getAnimations().forEach(animation => animation.cancel());
      packWeight.animate([{ opacity: .5, translate: '0 3px' }, { opacity: 1, translate: '0 0' }], { duration: 290, easing: 'ease-out' });
    }
    previousBagSize = size.value;
  }
  function updateTotal() {
    const qty = quantity.valueAsNumber;
    const validQty = Number.isInteger(qty) && qty >= 1 && qty <= 99;
    form.querySelector('[data-product-total]').value = validQty ? money(product.prices[size.value] * qty) : '—';
    steps[0].setAttribute('aria-disabled', String(validQty && qty === 1));
    steps[1].setAttribute('aria-disabled', String(validQty && qty === 99));
    if (selection) selection.textContent = `${validQty && qty > 1 ? `${qty} × ` : ''}${sizeLabel(size.value)} · ${grind.value}`;
    updatePack();
    if (!replacement.disabled) {
      replacement.nextElementSibling.textContent = `Use ${lineOptions({ size: size.value, grind: grind.value })} instead`;
    }
  }
  let needsReview = false;
  if (purchaseDraft.id === product.id) {
    const sizeAvailable = Object.hasOwn(product.prices, purchaseDraft.size);
    const grindAvailable = product.grinds.includes(purchaseDraft.grind);
    if (sizeAvailable) size.value = purchaseDraft.size;
    if (grindAvailable) grind.value = purchaseDraft.grind;
    quantity.value = purchaseDraft.quantity;
    needsReview = purchaseDraft.needsReview || !sizeAvailable || !grindAvailable;
  } else {
    const requestedSize = params.get('size');
    const requestedGrind = params.get('grind');
    const requestedQty = params.get('qty');
    const productChanged = requestedProduct !== null && requestedProduct !== product.id;
    const saved = productChanged ? null : readCoffeeSelection(product);
    const preferredSize = requestedSize ?? saved?.size;
    const preferredGrind = requestedGrind || saved?.grind;
    const sizeAvailable = preferredSize != null && Object.hasOwn(product.prices, preferredSize);
    const grindAvailable = preferredGrind != null && product.grinds.includes(preferredGrind);
    if (!productChanged) {
      if (sizeAvailable) size.value = preferredSize;
      if (grindAvailable) grind.value = preferredGrind;
      if (/^[1-9][0-9]?$/.test(requestedQty ?? '')) quantity.value = requestedQty;
    }
    needsReview = productChanged || (preferredSize != null && !sizeAvailable)
      || (preferredGrind != null && !grindAvailable);
  }
  if (needsReview) {
    replacement.disabled = false;
    replacement.closest('label').hidden = false;
    error.textContent = 'Your previous option is unavailable. Confirm the replacement before adding it to your cart.';
    error.hidden = false;
  }
  function rememberSelection() {
    Object.assign(purchaseDraft, { id: product.id, size: size.value, grind: grind.value,
      quantity: quantity.value, needsReview: !replacement.disabled && !replacement.checked });
    updateTotal();
  }
  // Finder suggestions and initial options can change even if the shopper never touched a field.
  rememberSelection();
  setupCoffeePreferenceControls(form);
  if (focused) {
    const target = focused.name === 'size' ? form.querySelector('[name=size]:checked')
      : focused.name ? form.elements.namedItem(focused.name)
      : focused.dataset.quantityStep ? steps.find(step => step.dataset.quantityStep === focused.dataset.quantityStep)
      : focused.closest('[data-coffee-preference]') ? form.querySelector('[data-coffee-preference] input')
      : form.querySelector('[type=submit]');
    (target?.getClientRects().length ? target : quantity).focus({ preventScroll: true });
  }
  form.addEventListener('input', event => {
    if (event.target.name === 'size' || event.target === grind) replacement.checked = false;
    rememberSelection();
    error.hidden = !purchaseDraft.needsReview;
  });
  for (const step of steps) {
    step.addEventListener('click', () => {
      if (step.getAttribute('aria-disabled') === 'true') return;
      const qty = quantity.valueAsNumber;
      if (Number.isInteger(qty) && qty >= 1 && qty <= 99) quantity.value = qty + Number(step.dataset.quantityStep);
      else quantity.value = qty > 99 ? 99 : 1;
      quantity.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!availability.known || !replacement.reportValidity()) return;
    if (store.add(product.id, size.value, grind.value, Number(quantity.value))) {
      rememberCoffeeSelection(product, size.value, grind.value);
      onAdd(product, event.submitter);
      return;
    }
    error.textContent = 'You can add up to 99 of each item and option.';
    error.hidden = false;
    error.scrollIntoView({ block: 'nearest' });
  });
}
