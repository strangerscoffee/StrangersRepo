export const productRoutes = Object.freeze({
  "christmas-blend": {
    "id": "christmas-blend",
    "name": "Christmas Blend"
  },
  "boozy-santa-blend": {
    "id": "boozy-santa-blend",
    "name": "Boozy Santa Blend"
  },
  "ethiopia-cherry-bomb": {
    "id": "cherry-bomb",
    "name": "Ethiopia Cherry Bomb"
  },
  "brazil-fazenda-bom-jesus-natural": {
    "id": "bom-jesus",
    "name": "Brazil Fazenda Bom Jesus Natural"
  },
  "colombia-anserma-natural": {
    "id": "anserma",
    "name": "Colombia Anserma Natural"
  },
  "ethiopia-idido-anaerobic-natural": {
    "id": "ethiopia-idido-anaerobic-natural",
    "name": "Ethiopia Idido Anaerobic Natural"
  },
  "honduras-rosalina-ramos-natural": {
    "id": "honduras-rosalina-ramos-natural",
    "name": "Honduras Rosalina Ramos Natural"
  },
  "ethiopia-rocko-mountain-natural": {
    "id": "rocko",
    "name": "Ethiopia Rocko Mountain Natural"
  },
  "colombia-campo-santo-washed": {
    "id": "colombia-campo-santo-washed",
    "name": "Colombia Campo Santo Washed"
  },
  "decaf-colombia-san-lorenzo": {
    "id": "decaf",
    "name": "Decaf Colombia San Lorenzo"
  },
  "half-caff-blend": {
    "id": "half-caff-blend",
    "name": "Half Caff Blend"
  },
  "house-blend": {
    "id": "house-blend",
    "name": "House Blend"
  },
  "fine-city-blend": {
    "id": "fine-city-blend",
    "name": "Fine City Blend"
  },
  "roasters-blend": {
    "id": "roasters-blend",
    "name": "Roasters Blend"
  },
  "twin-peaks-blend": {
    "id": "twin-peaks-blend",
    "name": "Twin Peaks Blend"
  },
  "roasters-tasting-flight": {
    "id": "roasters-tasting-flight",
    "name": "Roaster’s Tasting Flight"
  },
  "strangers-coffee-tea-towel": {
    "id": "strangers-coffee-tea-towel",
    "name": "Strangers Coffee Tea Towel"
  },
  "in-store-gift-card": {
    "id": "in-store-gift-card",
    "name": "In-store Gift Card"
  },
  "online-gift-card": {
    "id": "online-gift-card",
    "name": "Online Gift Card"
  }
});

// Staging keeps the shop's pages under /shop on the diary's address (data-shop-base on <html>). Everywhere else this is ''.
export const shopBase = globalThis.document?.documentElement?.dataset?.shopBase || '';
/** A path or link without that base, to compare with the shop's own paths. */
export const shopPath = path => path?.startsWith(shopBase + '/') ? path.slice(shopBase.length) : path;
/** How to ask for something as nobody in particular. Staging opens for no one without its own cookie. */
export const anonymous = shopBase ? 'same-origin' : 'omit';

const slugById = new Map(Object.entries(productRoutes).map(([slug, { id }]) => [id, slug]));
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const routePattern = /^\/coffee\/p\/((?:id--)?[a-z0-9]+(?:-[a-z0-9]+)*)\/?$/;

export function isReservedProductId(id) {
  return Object.hasOwn(productRoutes, id) && productRoutes[id].id !== id;
}

export function isRetailProductPath(path) {
  return routePattern.test(path);
}

export function productPath(product) {
  const slug = slugById.get(product.id) ?? (slugPattern.test(product.id)
    ? (isReservedProductId(product.id) ? 'id--' + product.id : product.id) : '');
  return slug ? `/coffee/p/${slug}/` : '/coffee/';
}

export function productFromPath(path, catalogue) {
  const slug = routePattern.exec(shopPath(path))?.[1];
  if (!slug) return null;
  if (slug.startsWith('id--')) {
    const id = slug.slice(4);
    return isReservedProductId(id) ? catalogue?.find(item => item.id === id) ?? null : null;
  }
  const baseline = Object.hasOwn(productRoutes, slug) ? productRoutes[slug] : null;
  if (!catalogue) return baseline;
  // Keep the original URL bound to its original item when both exist. If an
  // old product is gone, resolve the original link to an existing replacement.
  return catalogue.find(item => item.id === (baseline?.id ?? slug)) ??
    (baseline && baseline.id !== slug ? catalogue.find(item => item.id === slug) : undefined) ?? null;
}
