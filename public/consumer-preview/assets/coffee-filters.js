export const coffeeSearchLength = 100;
const tastes = new Set(['Chocolatey', 'Fruity', 'Decaf']);
export const coffeeSortModes = [
  ['featured', 'Featured'],
  ['price-asc', 'Price: low to high'],
  ['price-desc', 'Price: high to low'],
  ['name', 'Name A–Z'],
];

export function readCoffeeSort(params) {
  const mode = params.get('sort');
  return coffeeSortModes.some(([key]) => key === mode) ? mode : 'featured';
}

export function readCoffeeFilters(params) {
  const taste = params.get('taste');
  return {
    taste: tastes.has(taste) ? taste : 'All',
    query: (params.get('q') ?? '').slice(0, coffeeSearchLength),
    inStock: params.get('inStock') === '1',
  };
}

export function coffeeFilterParams({ taste, query, inStock }) {
  const params = new URLSearchParams();
  if (tastes.has(taste)) params.set('taste', taste);
  if (query.trim()) params.set('q', query.trim().slice(0, coffeeSearchLength));
  if (inStock) params.set('inStock', '1');
  return params;
}

export function matchingCoffees(coffees, { taste, query, inStock }) {
  const searchable = text => text.normalize('NFD').replace(/[\p{M}'’]/gu, '')
    .toLocaleLowerCase('en-GB').replace(/[^\p{L}\p{N}]+/gu, ' ');
  const terms = searchable(query).trim().split(/\s+/).filter(Boolean);
  return coffees.filter(product => {
    if (taste !== 'All' && product.profile !== taste || inStock && product.available === false) return false;
    const text = searchable([product.name, product.country, product.region, product.process, product.profile, product.shortCopy, ...product.notes].join(' '));
    return terms.every(term => text.includes(term));
  });
}
