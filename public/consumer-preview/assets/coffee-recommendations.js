import { escapeHtml as html } from './html.js';
import { grindLabel, sizeNames } from './checkout.js';
import { finderMatches, finderOptions, finderVariant } from './finder.js';
import { productPath } from './product-paths.js';
import { money } from './store.js';
import { readCoffeeSelections, readFinderAnswers } from './shop-preferences.js';

const festive = new Set(['christmas-blend', 'boozy-santa-blend']);
const seasons = [
  { name: 'Winter', taste: 'Chocolatey', cue: 'Rounded chocolate and nut notes for winter brews.' },
  { name: 'Spring', taste: 'Fruity', cue: 'Bright fruit notes for lighter spring brews.' },
  { name: 'Summer', taste: 'Fruity', cue: 'Fruit-forward coffees to try over ice.' },
  { name: 'Autumn', taste: 'Chocolatey', cue: 'Chocolate and nut notes for cooler mornings.' },
];

export function recommendCoffees(products, { month, answers, selections = [] }) {
  const current = products.filter(product => !product.category && finderVariant(product, ''));
  const seasonalRange = current.filter(product => !festive.has(product.id) || month === 11 || month === 12);
  const validAnswers = Object.entries(finderOptions).every(([name, options]) =>
    options.some(option => option.value === answers?.[name]));
  const match = validAnswers && finderMatches(current.filter(product => product.grinds.includes(answers.brew)), answers)[0];
  const previous = selections.flatMap(({ id, size, grind }) => {
    const product = current.find(coffee => coffee.id === id);
    return product && Object.hasOwn(product.prices, size) && product.grinds.includes(grind)
      ? [{ product, variant: { size, grind, price: product.prices[size] } }] : [];
  }).find(({ product }) => product.id !== match?.id);
  const personal = match ? {
    product: match, variant: finderVariant(match, answers.brew), title: 'Your Finder match',
    cue: `Based on the brew, taste and caffeine choices you saved on this device.`,
  } : !validAnswers && previous ? {
    ...previous, title: 'From your coffee choices', cue: 'A coffee and bag option you previously added on this device.',
  } : null;
  const season = seasons[Math.floor(month % 12 / 3)];
  const candidates = seasonalRange.filter(product => product.id !== personal?.product.id);
  const limited = candidates.find(product => festive.has(product.id));
  const seasonal = limited ?? candidates.find(product => product.profile === season.taste);
  return { personal, seasonal: seasonal && {
    product: seasonal, variant: finderVariant(seasonal, ''), title: `${season.name} pick`,
    cue: limited ? 'A festive blend from the current range.' : season.cue,
  }, hadAnswers: validAnswers };
}

function card({ product, variant, title, cue }) {
  const { size, grind, price } = variant;
  const link = productPath(product) + '?' + new URLSearchParams({ size, grind });
  return `<article class="coffee-pick sc-panel" data-kind="solid">
    <img src="${html(product.image)}" alt="" loading="lazy" width="112" height="112">
    <div><p class="eyebrow">${html(title)}</p><h3><a class="sc-link" href="${html(link)}">${html(product.name)}</a></h3>
      <p>${html(product.notes.join(', '))}</p><p>${html(sizeNames[size] ?? size)} · ${html(grindLabel(grind))} · ${money(price)}</p>
      <p class="coffee-pick-cue sc-hint">${html(cue)}</p></div>
  </article>`;
}

export function renderRecommendations(root, products) {
  const { personal, seasonal, hadAnswers } = recommendCoffees(products, {
    month: Number(new Intl.DateTimeFormat('en-GB', { month: 'numeric', timeZone: 'Europe/London' }).format(new Date())),
    answers: readFinderAnswers(), selections: readCoffeeSelections(),
  });
  const content = root.querySelector('[data-coffee-picks]');
  const focused = content.contains(document.activeElement) && document.activeElement.getAttribute('href');
  root.hidden = !personal && !seasonal;
  const markup = [personal, seasonal].filter(Boolean).map(card).join('');
  if (content.innerHTML !== markup) content.innerHTML = markup;
  root.querySelector('[data-pick-finder]').textContent = hadAnswers ? 'Retake Coffee Finder' : 'Get a personal match';
  root.querySelector('[data-pick-help]').textContent = personal ? '' : hadAnswers
    ? 'Your saved brew and caffeine preferences have no current match.'
    : 'Answer three quick questions to find a coffee for your brew.';
  if (focused && !content.contains(document.activeElement)) {
    ([...content.querySelectorAll('a')].find(link => link.getAttribute('href') === focused)
      ?? root.querySelector('[data-pick-finder]')).focus({ preventScroll: true });
  }
}
