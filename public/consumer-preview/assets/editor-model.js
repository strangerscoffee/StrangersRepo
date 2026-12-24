import {SECTION_STYLES, orderedSections, crossesLockedSection} from './editor-layout.js';
import { assetFiles, staticPages } from './editor-inventory.js';
import { isReservedProductId, productPath, productRoutes } from './product-paths.js';
import { brewLinkLabel, brewRecommendation, brewTitle, productContent, productPhotoLabel } from './product-content.js';
import { products } from './products.js';
import { authModes } from './account.js';
import { finderOptionName, finderOptions } from './finder.js';
import { currentName, firstName, isRetired, placeSelector } from './editor-names.js';

// This storefront's own address. The staging site has another: src/staging.ts sets it for the Worker, and on the page.
// That one can end in /shop, which is no part of the shop's own paths.
const shopAddress = new URL(globalThis.strangersShopOrigin || globalThis.document?.documentElement?.dataset?.shopOrigin || 'https://preview.staffstrangerscoffee.com');
export const shopOrigin = shopAddress.origin;
function shopUrl(value) {
  const url = new URL(value, shopOrigin), base = shopAddress.pathname.replace(/\/$/, '');
  if (url.origin === shopOrigin && url.pathname.startsWith(base + '/')) url.pathname = url.pathname.slice(base.length);
  return url;
}

export const THEMES = Object.freeze({ heritage: 'Strangers green', espresso: 'Espresso', oat: 'Oat', sage: 'Sage' });
export const LAYOUTS = Object.freeze({ standard: 'Standard', wide: 'Wide', compact: 'Compact' });
export const WIDGET_TYPES = Object.freeze({
  text: 'Text section', hero: 'Feature banner', image: 'Photograph', cards: 'Feature card',
  callout: 'Call to action', divider: 'Divider', 'coffee-shelf': 'Shoppable coffees', 'locations-list': 'Café locations',
});
export const ASSETS = Object.freeze(assetFiles);
export const COFFEE_CHOICES = products.filter(p => !p.category).map(({id, name}) => ({id,name}));
const externalGiftCards = new Set(['online-gift-card', 'in-store-gift-card']);
const productIdPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const TEMPLATES = {
  collection: { label: 'Coffee collection', widgets: [
    { type: 'text', heading: 'Explore our coffee', body: 'Choose your next coffee from our Norwich roastery.' },
    { type: 'coffee-shelf', heading: 'On the roaster', items: ['bom-jesus','rocko','anserma'] },
  ] },
  roastery: { label: 'Roastery story', widgets: [
    { type: 'hero', heading: 'Visit our roastery', image: 'asset:roastery.webp', alt: 'Strangers Coffee Roastery', layout: 'split' },
    { type: 'text', heading: 'Roasted in Norwich', body: 'Meet the people behind the coffee.', label: 'Our story', href: '/about/' },
  ] },
  feature: { label: 'Featured coffee', widgets: [
    { type: 'cards', heading: 'Coffee of the week', image: 'asset:bom-jesus.webp', alt: 'Fazenda Bom Jesus', layout: 'split', label: 'Explore our coffee', href: '/coffee/' },
    { type: 'callout', heading: 'Brew it at home', label: 'Brew guides', href: '/brewguides/' },
  ] },
  visit: { label: 'Visit a café', widgets: [
    { type: 'hero', heading: 'Come in for a coffee', image: 'asset:pottergate.webp', alt: 'Pottergate café', layout: 'reverse' },
    { type: 'callout', heading: 'Find us in Norwich', label: 'Our locations', href: '/location/' },
  ] },
};

// Each field is found by the fixed name of its place on the page (data-edit in the HTML), never by where it sits.
// A place can hold more than one field: a link's words and address, or a photograph and its description.
const field = (id, label, place, value, kind = 'text', section) =>
  ({ id, label, place, selector: placeSelector(place), default: value, kind, section });
function photo(id, label, place, reference = '', alt = '', section) {
  return [field(id, label, place, reference, 'image', section),
    field(id + '-alt', label + ' · alternative text', place, alt, 'alt', section)];
}
const link = (id, label, place, href) => field(id, label, place, href, 'link');
// Most places share their field's name.
const captions = (page, definitions) => definitions.map(([id, label, copy]) => field(id, label, page + '.' + id, copy));

function sharedFields() {
  const fields = [
    field('announcement', 'Announcement', 'shared.announcement', 'Free shipping on orders over £45'),
    link('announcement-link', 'Announcement · link', 'shared.announcement', '/shipping/'),
    ...photo('header-logo', 'Header logo', 'shared.header-logo', 'asset:mark.svg', 'Strangers Coffee Company'),
    ...photo('footer-logo', 'Footer logo', 'shared.footer-logo', 'asset:mark.svg', 'Strangers Coffee Company'),
    field('account-label', 'My account link', 'shared.account-label', 'My account'),
    field('menu-label', 'Mobile menu accessible label', 'shared.menu-label', 'Menu'),
    field('footer-name', 'Footer brand line', 'shared.footer-name', 'Roasted in Norwich.'),
    field('explore', 'Explore navigation heading', 'shared.explore', 'Explore'),
    field('care', 'Customer care heading', 'shared.care', 'Customer care'),
    field('bag-label', 'Cart button', 'shared.bag-label', 'Cart'),
    field('find-label', 'Coffee finder button', 'shared.find-label', 'Find my coffee'),
  ];
  // The desktop and mobile headers share editor fields even when their link order differs.
  const groups = [
    ['header', [['shop','Online shop','/coffee/'],['locations','Locations','/location/'],['about','About','/about/'],['guides','Brew guides','/brewguides/']]],
    ['explore', [['shop','Online shop','/coffee/'],['locations','Locations','/location/'],['about','About','/about/'],['guides','Brew guides','/brewguides/']]],
    ['care', [['contact','Contact','/contact/'],['shipping','Shipping & returns','/shipping/'],['privacy','Privacy policy','/privacy-policy/'],['terms','Terms & conditions','/terms-conditions/']]],
  ];
  for (const [area, items] of groups) {
    for (const [key, label, url] of items) {
      const id = area + '-' + key;
      fields.push(field(id, area + ' · ' + label, 'shared.' + id, label),
        link(id + '-link', area + ' · ' + label + ' destination', 'shared.' + id, url));
    }
  }
  return fields;
}

const finderFields = captions('finder', [
  ['title', 'Finder title', 'Find my coffee'],
  ['match-title', 'Match heading', 'Your coffee match'],
  ['alternatives', 'Alternatives heading', 'Also worth trying'],
  ['change', 'Change answers', 'Change answers'],
]);
for (const [step, heading, intro, next] of [
  ['brew','How do you brew?', 'We’ll suggest a grind for your setup.', 'Continue to taste'],
  ['taste','What flavours do you enjoy?', 'Pick the flavours you’d like in your cup.', 'Find my match'],
]) {
  finderFields.push(...captions('finder', [[step+'-title', step+' · heading',heading], [step+'-intro',step+' · introduction',intro],
    [step+'-next',step+' · continue button',next]]),
  ...photo(step+'-image',step+' · photograph','finder.'+step+'-image','asset:finder-'+step+'.webp'));
}
for (const [group, options] of Object.entries(finderOptions)) {
  for (const {value, label, detail} of options) {
    const id = finderOptionName(group, value);
    finderFields.push(...captions('finder', [[id+'-label',group+' choice · '+label,label]]));
    if (detail) finderFields.push(...captions('finder', [[id+'-detail',group+' description · '+label,detail]]));
  }
}
finderFields.push(...captions('finder', [
  ['caffeine-legend','Caffeine question','Caffeine preference'],
  ['taste-back','Taste step · back button','Back'],
  ['details-link','Coffee details link','Coffee details'],
  ['add-label','Add button · label before the bag size and price','Add'],
  ['add-flight','Tasting flight · label before the price','Add flight'],
  ['flight-copy','Tasting flight · description','Try Bom Jesus, Rocko Mountain and Anserma side by side.'],
  ...['Brew','Taste','Match'].map(name=>['progress-'+name.toLowerCase(),'Progress · '+name,name]),
]));

const cartFields = captions('cart', [
  ['title', 'Cart title', 'Your cart'],
  ['empty-title', 'Empty cart heading', 'Your cart is empty.'],
  ['empty-copy', 'Empty cart description', 'Start with one of the coffees on the shelf.'],
  ['empty-action', 'Browse button', 'Browse coffee'],
  ['keep-shopping', 'Continue shopping button', 'Keep shopping'],
  ['checkout','Checkout link','Checkout'],
  ['resume-checkout','Resume checkout button','Resume checkout'],
  ['remove','Remove item button','Remove'],
  ['subtotal','Subtotal label','Subtotal'],
  ['shipping','Delivery charge label','Royal Mail Tracked 48'],
  ['total','Grand total label','Total'],
]);
// The editable labels live alongside native controls, leaving personal values, rates, prices and order status intact.
const checkoutFields = captions('checkout', [
  ['details-heading', 'Delivery and contact heading', 'Delivery and contact'],
  ['review-heading', 'Order review heading', 'Review your order'],
  ['summary-heading', 'Order summary heading', 'Order summary'],
  ['empty-heading', 'Empty checkout heading', 'Your cart is empty'],
  ['empty-intro', 'Empty checkout description', 'Choose a coffee to begin.'],
  ['fulfilment-legend','Fulfilment question','Delivery or collection'],
  ['details-legend','Contact section heading','Contact details'],
  ['address-legend','Delivery address section heading','Delivery address'],
  ['collection-legend','Collection section heading','Collection location'],
  ['guest-intro','Guest checkout introduction','Continue as a guest.'],
  ['guest-signin','Guest sign-in link','Sign in'],
  ['name-label','Contact name label','Full name'],
  ['email-label','Contact email label','Email address'],
  ['phone-label','Telephone number label','Phone'],
  ['phone-optional','Telephone optional label','Optional'],
  ['street-label','Street address label','Street address'],
  ['town-label','Town or city label','Town or city'],
  ['postcode-label','Postcode label','UK postcode'],
  ['cafe-label','Café selection label','Choose a café'],
  ['sample-action','Sample details button','Fill sample details'],
  ['express-heading','Express checkout heading','Express checkout'],
  ['express-intro','Express checkout instructions','Review the details filled in below.'],
  ['express-action','Express checkout button','Express review'],
  ['saved-address-action','Saved address suggestion','Use saved address'],
  ['estimated-dispatch-label','Estimated dispatch label','Estimated dispatch'],
  ['estimated-delivery-label','Estimated delivery label','Estimated delivery'],
  ['recovery-heading','Order recovery heading','Confirm your test order'],
  ['recovery-action','Order recovery button','Confirm order'],
  ['back-to-cart','Back to cart button','Back to cart'],
  ['review-action','Review order button','Review order'],
  ['edit-action','Edit details button','Edit details'],
  ['place-action','Place test order button','Place test order'],
  ['review-instruction','Review stage instruction','Check your details before placing the test order.'],
  ['review-delivery','Review · UK delivery heading','UK delivery'],
  ['review-collection','Review · collection heading','Norwich collection'],
  ['contact-summary','Review and receipt · contact details heading','Contact details'],
  ['processing-heading','Processing screen heading','Preparing your receipt'],
  ['confirmed-heading','Confirmation screen heading','Your test order is confirmed.'],
  ['updates-heading','Receipt · timeline heading','Delivery progress'],
  ['receipt-delivery','Receipt · delivery heading','Delivery address'],
  ['receipt-collection','Receipt · collection heading','Collection location'],
  ['refresh-action','Receipt · refresh button','Refresh order status'],
  ['tracking-copy','Receipt · copy link button','Copy private order link'],
  ['account-action','Receipt · view account link','View My account'],
  ['continue-shopping','Receipt · continue shopping link','Continue shopping'],
  ['empty-action','Empty checkout · shop link','Shop coffee'],
  ['subtotal','Order summary subtotal label','Subtotal'],
  ...['Details','Review','Confirmation'].map(name=>['step-'+name.toLowerCase(),'Checkout progress · '+name,name]),
  ['total','Order total label','Total'],
]);
for (const [method, label, help, estimate] of [
  ['delivery','UK delivery','Royal Mail Tracked 48','Usually 2–3 working days from dispatch'],
  ['collection','Collect in Norwich','Café collection','Collect from your chosen location once it’s ready'],
]) checkoutFields.push(...captions('checkout', [
  [method+'-option',method+' · fulfilment option',label],
  [method+'-help',method+' · fulfilment help',help],
  [method+'-estimate',method+' · order summary help',estimate],
]));

const productSections = [
  { id: 'crumb', label: 'Breadcrumbs', selector: '[data-edit="product.section-crumb"]' },
  { id: 'intro', label: 'Photographs and purchase options', selector: '[data-edit="product.section-intro"]', locked: true },
  { id: 'producer', label: 'Tasting profile, producer and brew guide', selector: '[data-edit="product.section-producer"]' },
  { id: 'related', label: 'Related coffees', selector: '[data-edit="product.section-related"]' },
];
function brewFields(product) {
  const { description, image, alt } = brewRecommendation(product);
  return [
    field('brew-title', 'Brew guide heading', 'product.brew-title', brewTitle, 'text', 'producer'),
    field('brew-copy', 'Brewing instructions', 'product.brew-copy', description, 'text', 'producer'),
    ...photo('brew-image', 'Brew guide photograph', 'product.brew-image', 'asset:'+image, alt, 'producer'),
  ];
}
// These links' words and addresses were filed separately, so the address's field isn't the place's name with -link.
const defaultProductFields = [
  ...captions('product', [
    ['size-label', 'Size selector label', 'Bag size'],
    ['add-to-cart', 'Add to cart button', 'Add to cart'],
    ['quantity-label', 'Quantity label', 'Quantity'],
    ['grind-label', 'Grind label', 'Grind'],
    ['related-title', 'Related coffees heading', 'You might also like'],
    ['producer-label', 'Producer label', 'From the producer'],
    ['producer-title', 'Producer title', 'Meet the coffee'],
    ['brew-label', 'Brew guide label', 'Brew at home'],
    ['brew-guide', 'Brew guide link label', brewLinkLabel],
  ]),
  link('brew-link','Brew guide destination','product.brew-guide','/brewguides/'),
  field('delivery-label','Delivery information label','product.delivery-label','UK delivery and returns'),
  link('delivery-link','Delivery information destination','product.delivery-label','/shipping/'),
  link('collection-link','Collection information destination','product.collection-label','/location/'),
  field('collection-label','Collection information label','product.collection-label','Norwich collection'),
];
function productFieldSection(f) {
  if (f.id === 'related-title') return 'related';
  if (f.id === 'flight-heading') return 'contents';
  if (/^(producer-|brew-|provenance-)/.test(f.id)) return 'producer';
  return 'intro';
}
for (const f of defaultProductFields) f.section=productFieldSection(f);
const firstProductSlug = Object.keys(productRoutes).find(slug => productRoutes[slug].id === 'bom-jesus');

export const PAGES = {
  shared: { label: 'Header and footer', path: '/', root: 'body', fields: sharedFields(), sections: [], widgets: false },
  ...Object.fromEntries(Object.entries(staticPages).map(([key, page]) => [key, {...page,
    fields: page.fields.map(({place, ...item}) => ({...item, place: key + '.' + place, selector: placeSelector(key + '.' + place)}))}])),
  product: { label: 'Product page template', path: '/coffee/p/'+firstProductSlug+'/', root: 'main', sections: productSections, fields: defaultProductFields },
  finder: { label: 'Coffee finder', path: '/', root: '#dialog[data-view="finder"]', sections: [], fields: finderFields, widgets: false },
  cart: { label: 'Cart drawer', path: '/', root: '#dialog[data-view="bag"]', sections: [], fields: cartFields, widgets: false },
};
PAGES.home.fields.push(field('featured-action', 'Featured coffee · product button', 'home.featured-action', 'View coffee', 'text', 'featured'));
PAGES.shop.fields.push(
  field('quick-view-action', 'Coffee card · quick view button', 'shop.quick-view-action', 'Quick view', 'text', 'catalogue'),
  field('product-action', 'Coffee card · product button', 'shop.product-action', 'View coffee', 'text', 'catalogue'),
  field('product-action-short', 'Coffee card · compact product button', 'shop.product-action-short', 'View', 'text', 'catalogue'),
);
PAGES.account.fields.push(field('account-heading', 'Account loading and retry title', 'account.account-heading', 'My account', 'text', 'access'));
PAGES.checkout.fields.push(
  field('checkout-heading', 'Checkout page title', 'checkout.checkout-heading', 'Checkout', 'text', 'heading'),
  field('confirmation-heading', 'Confirmation page title', 'checkout.confirmation-heading', 'Order confirmation', 'text', 'heading'),
);
PAGES.checkout.fields.push(...checkoutFields.map(f=>({...f,section:'checkout'})));
for (const [mode, settings] of Object.entries(authModes)) {
  for (const [part, name] of [['heading','heading'],['copy','description'],['submit','submit label']]) {
    PAGES.account.fields.push(field(mode+'-'+part,mode+' · '+name,'account.'+mode+'-'+part,settings[part],'text','access'));
  }
}
for (const [slug, {id, name}] of Object.entries(productRoutes)) {
  const product = products.find(item => item.id === id);
  const details = productContent[id] || {};
  const fallback = id === 'online-gift-card' ? 'Give someone a digital voucher to spend on coffee, gifts or accessories. The recipient can redeem their unique code at checkout.' :
    'This physical gift card can be used at our Norwich shops and is posted to the address provided at checkout.';
  const intro = product ? details.description || (product.notes.length ? 'Tasting notes of ' + product.notes.join(', ') + '.' : product.shortCopy) : fallback;
  const image = product?.image?.split('/').pop() || id + '.webp';
  const isCoffee = Boolean(product && !product.category);
  const provenance = details.provenance?.length ? details.provenance
    : [['Region',product?.region],['Process',product?.process]].filter(([,value])=>value);
  const producer = details.story?.[0] || product?.story;
  const fields = [
    ...defaultProductFields.filter(f=>{
      if (f.id.startsWith('producer-')) return isCoffee && (producer || provenance.length);
      if (f.id.startsWith('brew-')) return isCoffee;
      return Boolean(product);
    }),
    field('product-title', 'Product title', 'product.product-title', name),
    field('product-description', 'Product description', 'product.product-description', intro),
  ];
  const photos = [
    {file:image,alt:product?.category==='flight'?'Strangers Coffee Roastery':name},
    ...(details.photos || []).map((p,i) => ({ file:p.src.split('/').pop(), alt:name+' · '+productPhotoLabel(p)+' '+(i+1) })),
    ...products.filter(item => product?.contents?.includes(item.id)).map(p => ({ file:p.image.split('/').pop(), alt:p.name })),
  ];
  photos.forEach((p,i) => {
    const id = i ? 'gallery-'+i : 'product-image';
    fields.push(...photo(id,i?'Gallery photograph '+(i+1):'Primary product photograph','product.'+id,'asset:'+p.file,p.alt,'intro'));
  });
  if (isCoffee) {
    fields.push(...brewFields(product));
    if (producer) fields.push(field('producer-intro','Producer introduction','product.producer-intro',producer));
    for (const [index, [title, value]] of provenance.entries()) {
      const row = (part, label, copy) => field('provenance-'+part+'-'+(index+1),label,'product.provenance-'+part+'-'+(index+1),copy);
      fields.push(row('label','Provenance · '+title+' label',title), row('value','Provenance · '+title,value));
    }
    for (const [index, note] of product.notes.entries()) {
      fields.push(field('note-'+(index+1),'Tasting note '+(index+1),'product.note-'+(index+1),note,'text','producer'));
    }
    for (const [index, paragraph] of (details.story || []).slice(1).entries()) {
      fields.push(field('producer-paragraph-'+(index+1),'Producer story · paragraph '+(index+1),'product.producer-paragraph-'+(index+1),paragraph));
    }
  }
  const sections = productSections.filter(section =>
    section.id === 'producer' ? isCoffee : section.id === 'related' ? Boolean(product) : true);
  if (product?.category === 'flight') {
    sections.splice(2,0,{id:'contents',label:'In the flight',selector:'[data-edit="product.section-contents"]'});
    fields.push(field('flight-heading','Flight contents heading','product.flight-heading','In the flight'));
  }
  if (!product) {
    fields.push(field('voucher-buy', 'Gift card purchase button', 'product.voucher-buy', 'Buy on the Strangers shop'),
      field('voucher-terms-label', 'Gift voucher terms label', 'product.voucher-terms-label', 'Gift voucher terms'),
      link('voucher-terms-link', 'Gift voucher terms destination', 'product.voucher-terms-label', '/terms-conditions/'));
    fields.push(field('voucher-note','Gift card redemption note','product.voucher-note',id==='online-gift-card'?'Online gift cards have no expiry date and can be redeemed in our online shop.':'It can be redeemed in our shops.'));
  }
  for (const f of fields) f.section ||= productFieldSection(f);
  PAGES['product:'+id] = { label:name, path:'/coffee/p/'+slug+'/',root:'main',sections,fields };
}
// Catalogue products created after a release use the same fixed names.
// Their default copy/photos come from the current catalogue and never become saved overrides.
export function cataloguePageForKey(key, product) {
  if (typeof key !== 'string' || !key.startsWith('product:')) return null;
  const id = key.slice(8);
  if (!id || id.length > 100 || !productIdPattern.test(id)) return null;
  if (Object.hasOwn(PAGES,key)) return PAGES[key];
  const item = product === undefined ? products.find(row => row.id === id) : product;
  const name = item?.name || id;
  const file = item?.image?.split('/').pop();
  const fields = [...defaultProductFields, ...brewFields(item),
    field('producer-intro', 'Producer introduction', 'product.producer-intro', item?.story || '', 'text', 'producer'),
    field('product-title', 'Product title', 'product.product-title', name, 'text', 'intro'),
    field('product-description', 'Product description', 'product.product-description', item?.shortCopy || '', 'text', 'intro'),
    ...photo('product-image', 'Primary product photograph', 'product.product-image', ASSETS.includes(file) ? 'asset:'+file : '', name, 'intro'),
  ];
  // The Products form supports twelve notes. Persist a saved override even if the merchant
  // later shortens this product's list, while only presenting its actual notes in the editor.
  const noteCount = item ? (item.notes?.length || 0) : 12;
  for (let i = 0; i < noteCount; i++) {
    fields.push(field('note-'+(i+1), 'Tasting note '+(i+1), 'product.note-'+(i+1), item?.notes[i] || '', 'text', 'producer'));
  }
  return {label:name, path:productPath({id}), root:'main', sections:productSections, fields};
}
const slugs = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export function customPageForKey(key, title) {
  const slug = typeof key === 'string' && key.startsWith('custom:') ? key.slice(7) : '';
  if (!slug || slug.length > 60 || !slugs.test(slug)) return null;
  return { label: title || slug, path: '/pages/'+slug+'/', root: 'main', sections: [], fields: [] };
}
const pageByPath = new Map(Object.entries(PAGES)
  .filter(([key]) => !['shared','finder','cart','product'].includes(key)).map(([key,page])=>[page.path,key]));
export function pageForPath(path) {
  const pathname = typeof path === 'string' ? path.split(/[?#]/,1)[0].replace(/\/?$/, '/') : '';
  const slug = /^\/pages\/([a-z0-9-]+)\/$/.exec(pathname)?.[1];
  const known = pageByPath.get(pathname);
  if (known) return known;
  const reservedId = /^\/coffee\/p\/id--([a-z0-9-]{1,100})\/$/.exec(pathname)?.[1];
  if (reservedId && isReservedProductId(reservedId)) return 'product:'+reservedId;
  const productId = /^\/coffee\/p\/([a-z0-9-]{1,100})\/$/.exec(pathname)?.[1];
  if (productId && productIdPattern.test(productId)) return 'product:'+productId;
  return slug && customPageForKey('custom:'+slug) ? 'custom:'+slug : null;
}
export const EMPTY_DOCUMENT = Object.freeze({schema:1,theme:'heritage',pages:Object.freeze({})});
export function emptyDocument() { return {schema:1,theme:'heritage',pages:{}}; }

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const files = new Set(ASSETS);
export function imageUrl(value, admin = false) {
  if (typeof value !== 'string') return '';
  if (value.startsWith('asset:') && files.has(value.slice(6))) return '/consumer-preview/assets/'+value.slice(6);
  if (value.startsWith('media:') && uuid.test(value.slice(6))) return (admin ? '/api/admin/consumer/editor/media/' : '/consumer-media/')+value.slice(6);
  return '';
}
function invalid(message) { throw new TypeError(message); }
function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== null && Object.getPrototypeOf(Object.getPrototypeOf(value)) !== null)) invalid('Check '+label+'.');
  return value;
}
function allowedKeys(object, keys, label) {
  if (Object.keys(object).some(key => !keys.includes(key))) invalid('Unsupported setting in '+label+'.');
}
function choice(value, options, label) {
  if (typeof value !== 'string' || !Object.hasOwn(options,value)) invalid('Choose a valid '+label+'.');
  return value;
}
function textValue(value, max, label) {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) invalid('Check '+label+' (up to '+max+' characters).');
  return value;
}
export function safeLink(value, pages) {
  textValue(value,2048,'link');
  if (!value) return '';
  if (/\s|\\|[\u0000-\u001f\u007f]/.test(value) || /%(?:[01][0-9a-f]|7f|2f|5c|2e)/i.test(value)) invalid('Choose a valid link.');
  if (/^#[A-Za-z][\w.:-]*$/.test(value) || /^mailto:[^?@\s]+@[^/@\s]+\.[^/?@\s]+$/.test(value) || /^tel:\+?[\d()-]+$/.test(value)) return value;
  const base = shopOrigin;
  let url;
  try { url = shopUrl(value); } catch { invalid('Choose a valid link.'); }
  if (url.protocol !== 'https:' || url.username || url.password || value.startsWith('//')) invalid('Choose an HTTPS or storefront link.');
  if (value.startsWith('/') || url.origin === base) {
    const productSlug = /^\/coffee\/p\/([a-z0-9-]{1,100})\/?$/.exec(url.pathname)?.[1];
    if (productSlug && productIdPattern.test(productSlug)) return url.pathname+url.search+url.hash;
    const key = pageForPath(url.pathname);
    if (!key || (key.startsWith('custom:') && !Object.hasOwn(pages,key))) invalid('Choose an existing storefront page.');
    return url.pathname+url.search+url.hash;
  }
  if (!value.startsWith('https://')) invalid('Choose an HTTPS or storefront link.');
  return value;
}
// Canonicals point to a consumer page. Strip campaign parameters from automatic
// canonicals and reject them in manual entries, as well as private destinations.
export function canonicalPath(value, pages = {}) {
  if (value === '') return '';
  const origin = shopOrigin;
  const problem = () => invalid('Use a public storefront page path without a query or fragment.');
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\?#%]/.test(value) ||
      !/^(?:\/(?!\/)|https:\/\/)/.test(value) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(value)) problem();
  let url;
  try { url = shopUrl(value); } catch { problem(); }
  if (url.origin !== origin || url.username || url.password) problem();
  const key = pageForPath(url.pathname);
  if (!key || ['checkout','account'].includes(key) || key.startsWith('custom:') && !Object.hasOwn(pages,key)) problem();
  return (PAGES[key] || cataloguePageForKey(key) || customPageForKey(key)).path;
}
function imageValue(value) {
  if (value === '' || imageUrl(value)) return value;
  invalid('Choose a photograph from the media library.');
}
function uniqueList(value, allowed, label) {
  if (!Array.isArray(value) || value.length>allowed.size || value.some(id=>typeof id !== 'string' || !allowed.has(id)) ||
      new Set(value).size !== value.length) invalid('Check the '+label+'.');
  return [...value];
}
function normalizeWidget(raw, pages) {
  const w=record(raw,'widget');
  allowedKeys(w,['id','type','heading','body','alt','image','label','href','layout','items'],'widget');
  if (typeof w.id !== 'string' || !/^w-[a-z0-9][a-z0-9-]{0,58}$/.test(w.id)) invalid('Check the widget identifier.');
  const out={id:w.id,type:choice(w.type,WIDGET_TYPES,'widget')};
  for (const [key,cap] of Object.entries({heading:240,body:8000,alt:500,label:160})) {
    if (Object.hasOwn(w,key)) out[key]=textValue(w[key],cap,key);
  }
  if (Object.hasOwn(w,'items')) {
    if (w.type !== 'coffee-shelf' || !Array.isArray(w.items) || !w.items.length || w.items.length > 6) invalid('Choose up to six coffees for a coffee shelf.');
    // A saved shelf remains editable after a coffee is archived. The renderer
    // resolves each stable ID against the current catalogue and skips missing items.
    if (w.items.some(id => typeof id !== 'string' || id.length > 100 || !productIdPattern.test(id) || externalGiftCards.has(id))
        || new Set(w.items).size !== w.items.length) invalid('Check the coffee selection.');
    out.items = [...w.items];
  }
  if (Object.hasOwn(w,'layout')) out.layout=choice(w.layout,{stack:true,split:true,reverse:true},'widget layout');
  if (Object.hasOwn(w,'image')) out.image=imageValue(w.image);
  if (Object.hasOwn(w,'href')) out.href=safeLink(w.href,pages);
  return out;
}
function sectionStyleMap(value, ids, locked, templateWidgets) {
  const result = {};
  for (const [id,rawStyle] of Object.entries(record(value,'section styles'))) {
    if (!ids.has(id) || locked.has(id)) invalid('Choose an editable section.');
    const style = record(rawStyle,'section style');
    allowedKeys(style,Object.keys(SECTION_STYLES),'section style');
    result[id] = {};
    for (const [property,preset] of Object.entries(style)) {
      if (property === 'arrangement' && !templateWidgets?.has(id)) invalid('Choose an inherited product widget for this arrangement.');
      result[id][property] = choice(preset,SECTION_STYLES[property],property);
    }
  }
  return result;
}

export function validateLayoutChanges(previous, next) {
  for (const [key,page] of Object.entries(next.pages)) {
    const def = PAGES[key] || cataloguePageForKey(key,null) || customPageForKey(key);
    if (!def?.sections.some(section => section.locked)) continue;
    const old = previous.pages[key] || {};
    const oldTemplate = key.startsWith('product:') ? previous.pages.product : undefined;
    const template = key.startsWith('product:') ? next.pages.product : undefined;
    if (crossesLockedSection(orderedSections(def,old,oldTemplate),orderedSections(def,page,template),def)) {
      invalid('Keep storefront controls in their fixed position.');
    }
  }
}

// Every place that can hold a saved edit on a page, or null for a page the site doesn't know.
function placesOn(key) {
  const def = Object.hasOwn(PAGES,key) ? PAGES[key] : customPageForKey(key) || cataloguePageForKey(key, null);
  return def && new Map(def.fields.map(f => [f.id, f]));
}
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// A second edit for a place that already has one is filed as "<name>~1", so it can never be taken for the place's own.
const spareName = /~\d+$/;
function addSpare(unplaced, id, value) {
  const base = id.replace(spareName, '') + '~';
  if (Object.entries(unplaced).some(([other, kept]) => other.startsWith(base) && kept === value)) return;
  let n = 1;
  while (Object.hasOwn(unplaced, base + n)) n++;
  unplaced[base + n] = value;
}

/**
 * A stored design as this version of the site reads it: every saved edit under its place's name today. An edit with
 * no place (a name this site doesn't know, or one taken off the page) and a second edit for a place that has one are
 * kept in the page's `unplaced`. They're listed in the editor and never put on the page. `spares` are the second edits
 * kept beside the stored design (spareEdits).
 */
export function namedDocument(stored, spares = {}) {
  if (!plain(stored) || !plain(stored.pages)) return stored;
  const pages = {};
  for (const [key, page] of Object.entries(stored.pages)) {
    const places = plain(page) && plain(page.fields) ? placesOn(key) : null;
    if (!places) { pages[key] = page; continue; }
    const fields = {}, unplaced = plain(page.unplaced) ? {...page.unplaced} : {};
    for (const [id, value] of Object.entries(page.fields)) {
      const name = places.has(id) ? id : currentName(key, id);
      const today = name !== id && Object.hasOwn(page.fields, name) ? page.fields[name] : fields[name];
      if (!places.has(name)) unplaced[id] = value;
      else if (today === undefined) fields[name] = value;
      else if (today !== value) addSpare(unplaced, id, value);
    }
    pages[key] = {...page, fields};
    if (!Object.keys(fields).length && Object.keys(page.fields).length) delete pages[key].fields;
    if (Object.keys(unplaced).length) pages[key].unplaced = unplaced;
  }
  return keepUnplaced({pages: Object.fromEntries(Object.entries(spares).map(([key, unplaced]) => [key, {unplaced}]))}, {...stored, pages});
}
/**
 * The same design in its first filing, which every version of the site reads: each edit under the first name its place
 * ever had. It's how designs are stored and how they travel to and from the editor, so an earlier or later version, or
 * a tab opened on one, finds every edit. An edit with no place here stays in it under its own name, because another
 * version may have the place. Second edits are left out (spareEdits).
 */
export function documentBeforeNames(document) {
  const pages = {};
  for (const [key, {unplaced, ...page}] of Object.entries(document.pages)) {
    const kept = Object.entries(unplaced || {}).filter(([id]) => !spareName.test(id));
    if (page.fields || kept.length) {
      page.fields = Object.fromEntries([...Object.entries(page.fields || {}).map(([id, value]) => [firstName(key, id), value]), ...kept]);
    }
    pages[key] = page;
  }
  return {...document, pages};
}
/** Every edit with no place, by page. */
export function unplacedEdits(document) {
  return Object.fromEntries(Object.entries(document.pages).filter(([, page]) => page.unplaced).map(([key, page]) => [key, page.unplaced]));
}
/** The second edits, which the first filing has no room for, by page. */
export function spareEdits(document) {
  return Object.fromEntries(Object.entries(unplacedEdits(document))
    .map(([key, unplaced]) => [key, Object.fromEntries(Object.entries(unplaced).filter(([id]) => spareName.test(id)))])
    .filter(([, unplaced]) => Object.keys(unplaced).length));
}
/** What customers can be sent: the design without anything that has no place on the page. */
export function placedDocument(document) {
  return {...document, pages: Object.fromEntries(Object.entries(document.pages)
    .map(([key, {unplaced, ...page}]) => [key, page, Boolean(unplaced)])
    .filter(([, page, kept]) => !kept || Object.keys(page).length)
    .map(([key, page]) => [key, page]))};
}
/** The next design with the stored one's unplaced edits added to its own. Nothing is dropped: two under one name are both kept. */
export function keepUnplaced(stored, next) {
  const pages = {...next.pages};
  for (const [key, {unplaced}] of Object.entries(stored.pages)) {
    if (!unplaced || !Object.hasOwn(pages, key) && key.startsWith('custom:')) continue;
    const kept = {...pages[key]?.unplaced};
    for (const [id, value] of Object.entries(unplaced)) {
      if (!Object.hasOwn(kept, id)) kept[id] = value;
      else if (kept[id] !== value) addSpare(kept, id, value);
    }
    pages[key] = {...pages[key], unplaced: kept};
  }
  return {...next, pages};
}

export function validateDocument(raw) {
  const doc=record(raw,'storefront document');
  allowedKeys(doc,['schema','theme','pages'],'document');
  if (doc.schema !== 1) invalid('Unsupported storefront document version.');
  const pages=record(doc.pages,'pages');
  if (Object.keys(pages).filter(k=>k.startsWith('custom:')).length>24) invalid('A storefront can have up to 24 custom pages.');
  const result={schema:1,theme:choice(doc.theme,THEMES,'storefront theme'),pages:{}};
  for (const [key,rawPage] of Object.entries(pages)) {
    const custom=customPageForKey(key);
    const def=Object.hasOwn(PAGES,key)?PAGES[key]:custom || cataloguePageForKey(key, null);
    if (!def) invalid('Unknown storefront page.');
    const page=record(rawPage,'page settings');
    const pageKeys=['theme','layout','sectionLayouts','sectionStyles','mobile','fields','unplaced','sections','hidden','widgets'];
    if (custom) pageKeys.push('title','inNavigation');
    if (!['finder','cart','shared'].includes(key)) pageKeys.push('meta');
    allowedKeys(page,pageKeys,def.label);
    const out={};
    if (custom) {
      out.title=textValue(page.title,80,'page title').trim();
      if (!out.title) invalid('Give the page a title.');
      if (Object.hasOwn(page,'inNavigation')) {
        if (typeof page.inNavigation !== 'boolean') invalid('Choose a navigation setting.');
        out.inNavigation=page.inNavigation;
      }
    }
    if (Object.hasOwn(page,'meta')) {
      const meta=record(page.meta,'page metadata');
      const privatePage = ['account','checkout'].includes(key);
      const textFields = {title:150, description:320};
      if (!privatePage) Object.assign(textFields, {socialTitle:150, socialDescription:320, socialImageAlt:500});
      const supported = Object.keys(textFields);
      if (!privatePage) supported.push('socialImage','robots');
      if (!privatePage && key !== 'product') supported.push('canonical');
      allowedKeys(meta,supported,'page metadata');
      out.meta={};
      if (Object.hasOwn(meta,'canonical')) {
        const path = canonicalPath(meta.canonical, pages);
        if (path) out.meta.canonical = path;
      }
      if (Object.hasOwn(meta,'robots')) out.meta.robots = choice(meta.robots,{index:true,noindex:true},'search visibility');
      if (Object.hasOwn(meta,'socialImage')) {
        const value = imageValue(meta.socialImage);
        if (value.startsWith('asset:') && !value.endsWith('.webp')) invalid('Choose a share photograph.');
        if (value) out.meta.socialImage = value;
      }
      for (const [property,cap] of Object.entries(textFields)) {
        if (!Object.hasOwn(meta,property)) continue;
        const value=textValue(meta[property],cap,'page '+property).trim();
        if (!value) invalid('Enter a '+property+' or clear its override.');
        out.meta[property]=value;
      }
    }
    if (Object.hasOwn(page,'theme')) out.theme=choice(page.theme,THEMES,'page theme');
    if (Object.hasOwn(page,'layout')) out.layout=choice(page.layout,LAYOUTS,'page layout');
    const nativeIds=new Set(def.sections.map(section=>section.id));
    if (Object.hasOwn(page,'sectionLayouts')) {
      const layouts=record(page.sectionLayouts,'section layouts');
      out.sectionLayouts={};
      for (const [id,value] of Object.entries(layouts)) {
        if (!nativeIds.has(id)) invalid('Unknown section layout.');
        out.sectionLayouts[id]=choice(value,LAYOUTS,'section layout');
      }
    }
    const ids=new Set(nativeIds);
    if (Object.hasOwn(page,'widgets')) {
      if (!Array.isArray(page.widgets) || page.widgets.length>40 || (def.widgets===false && page.widgets.length)) invalid('Choose a supported number of widgets for '+def.label+'.');
      out.widgets=page.widgets.map(rawWidget=>{
        const w=normalizeWidget(rawWidget,pages);
        if (ids.has(w.id)) invalid('Use a distinct identifier for each widget.');
        ids.add(w.id); return w;
      });
    }
    const template = key.startsWith('product:') ? pages.product || {} : {};
    if (Array.isArray(template.widgets)) for (const widget of template.widgets) {
      if (typeof widget?.id === 'string') ids.add(widget.id);
    }
    if (Object.hasOwn(page,'sections')) out.sections=uniqueList(page.sections,ids,'section order');
    const locked = new Set(def.sections.filter(section => section.locked).map(section => section.id));
    if (Object.hasOwn(page,'sectionStyles')) {
      const templateWidgets = new Set(Array.isArray(template.widgets) ? template.widgets.filter(widget => widget?.type !== 'divider').map(widget=>widget?.id) : []);
      out.sectionStyles=sectionStyleMap(page.sectionStyles,ids,locked,templateWidgets);
    }
    if (Object.hasOwn(page,'mobile')) {
      const mobile = record(page.mobile,'mobile layout');
      allowedKeys(mobile,['sections','sectionStyles'],'mobile layout');
      out.mobile = {};
      if (Object.hasOwn(mobile,'sectionStyles')) out.mobile.sectionStyles=sectionStyleMap(mobile.sectionStyles,ids,locked);
      if (Object.hasOwn(mobile,'sections')) {
        out.mobile.sections=uniqueList(mobile.sections,ids,'mobile section order');
        // Accounts with historical desktop layouts keep their current lock bands.
        // Compare the requested subsequence with its boundary-respecting expansion.
        const requested = new Set(out.mobile.sections);
        const order = orderedSections(def,out,template,true).filter(id => requested.has(id));
        if (order.some((id,i) => id !== out.mobile.sections[i])) invalid('Keep storefront controls in their fixed mobile position.');
      }
    }
    if (Object.hasOwn(page,'hidden')) out.hidden=uniqueList(page.hidden,new Set(def.sections.filter(s=>!s.locked).map(s=>s.id)),'hidden sections');
    if (Object.hasOwn(page,'fields')) {
      const fields=record(page.fields,'content fields');
      const definitions=new Map(def.fields.map(f=>[f.id,f]));
      out.fields={};
      const unplaced={};
      for (const [id,value] of Object.entries(fields)) {
        // An editing tab opened before a place was renamed still sends its earlier name.
        const name=definitions.has(id)?id:currentName(key,id);
        const f=definitions.get(name);
        if (!f && !isRetired(key,id) && !isRetired(key,name)) invalid('Unknown content field on '+def.label+'.');
        if (!f) { unplaced[id]=textValue(value,16000,'an earlier edit'); continue; }
        const today=name!==id && Object.hasOwn(fields,name) ? fields[name] : out.fields[name];
        if (today!==undefined) {
          if (today!==value) addSpare(unplaced,id,textValue(value,16000,'an earlier edit'));
          continue;
        }
        out.fields[name]=f.kind==='image'?imageValue(value):f.kind==='link'?safeLink(value,pages):textValue(value,f.kind==='alt'?500:16000,f.label);
      }
      if (Object.keys(unplaced).length) out.unplaced=unplaced;
    }
    if (Object.hasOwn(page,'unplaced')) {
      const unplaced=record(page.unplaced,'edits without a place');
      if (Object.keys(unplaced).length>500) invalid('Check the edits without a place on '+def.label+'.');
      for (const [id,value] of Object.entries(unplaced)) {
        if (!/^[a-z0-9][a-z0-9-]{0,79}(?:~[1-9]\d{0,2})?$/.test(id)) invalid('Unknown content field on '+def.label+'.');
        (out.unplaced ||= {})[id]=textValue(value,16000,'an earlier edit');
      }
    }
    result.pages[key]=out;
  }
  if (new TextEncoder().encode(JSON.stringify(result)).length > 384*1024) invalid('The storefront document exceeds 384 KiB.');
  return result;
}

export function referencedMedia(doc) {
  const ids=new Set();
  function collect(value) {
    if (typeof value==='string' && value.startsWith('media:') && uuid.test(value.slice(6))) ids.add(value.slice(6));
  }
  for (const [key,page] of Object.entries(doc.pages)) {
    const def=PAGES[key] || cataloguePageForKey(key);
    for (const field of def?.fields || []) if (field.kind==='image') collect(page.fields?.[field.id]);
    // A photograph whose place has gone is still kept.
    for (const value of Object.values(page.unplaced || {})) collect(value);
    collect(page.meta?.socialImage);
    for (const widget of page.widgets || []) collect(widget.image);
  }
  return [...ids];
}
