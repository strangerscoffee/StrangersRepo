import { grindLabel, sizeNames } from './checkout.js';
import { escapeHtml as html } from './html.js';
import { productPath } from './product-paths.js';
import { originalProduct } from './products.js';
import { money } from './store.js';
import { coffeePreferenceControls, readCoffeeSelection } from './shop-preferences.js';

const brews = [
  { value: 'Espresso / Fine', label: 'Espresso', detail: 'Espresso machine', guide: ['espresso', 'Espresso recipe'], concentrated: true },
  { value: 'Filter / Medium', label: 'Filter', detail: 'Pour-over or drip', guide: ['v60', 'V60 recipe'] },
  { value: 'Cafetiere / Coarse', label: 'Cafetière', detail: 'French press', guide: ['french-press', 'Cafetière recipe'] },
  { value: 'Moka Pot / Fine', label: 'Moka pot', detail: 'Stovetop brewer', concentrated: true },
  { value: 'Whole bean', label: 'I grind my own', detail: 'Whole beans for any brewer' },
];

const tastes = [
  { value: 'Chocolatey', label: 'Chocolate & nuts', detail: 'Rounded and familiar' },
  { value: 'Fruity', label: 'Bright & fruity', detail: 'Berries, citrus and tropical fruit' },
  { value: 'Any', label: 'Surprise me', detail: 'A little variety to explore' },
];

const caffeineOptions = [
  { value: 'regular', label: 'Regular' },
  { value: 'half', label: 'Half caff' },
  { value: 'decaf', label: 'Decaf' },
];

export const tastingFlightId = 'roasters-tasting-flight';

const preference = {
  Chocolatey: ['bom-jesus', 'honduras-rosalina-ramos-natural', 'colombia-campo-santo-washed', 'roasters-blend'],
  Fruity: ['rocko', 'cherry-bomb', 'anserma', 'ethiopia-idido-anaerobic-natural'],
  Any: ['anserma', 'bom-jesus', 'rocko'],
};
const concentratedPreference = {
  Chocolatey: ['roasters-blend', 'bom-jesus', 'honduras-rosalina-ramos-natural'],
  Fruity: ['anserma', 'rocko', 'cherry-bomb'],
  Any: ['anserma', 'roasters-blend', 'bom-jesus'],
};

const reasons = {
  'bom-jesus': ['Chocolate and praline', 'A rounded Brazil with chocolate, hazelnut and praline. A good fit if you like a familiar, nutty cup.'],
  'roasters-blend': ['Darker and fuller', 'A more developed roast with dark chocolate and cinder toffee. It suits a concentrated brew.'],
  'honduras-rosalina-ramos-natural': ['Sweeter and rounder', 'Hazelnut praline brings a familiar sweetness, with dried fig for a little more fruit.'],
  'colombia-campo-santo-washed': ['A brighter cup', 'Milk chocolate and caramel keep it mellow, with a little orange to lift the cup.'],
  anserma: ['Fruit and chocolate', 'Cherry and liqueur chocolate give this Colombian natural the character of Black Forest gateau.'],
  rocko: ['Berry-forward', 'Blueberry and strawberry are up front, with chocolate underneath.'],
  'cherry-bomb': ['Bolder and fruitier', 'Ripe cherry is followed by white peach and guava. A good fit if you want a more expressive cup.'],
  decaf: ['Decaffeinated', 'Sugar cane decaffeination gives you a cup with dark chocolate, hazelnut and a little orange.'],
  'half-caff-blend': ['Half caff', 'Chocolate and hazelnut make for a round, familiar cup, with orange to finish.'],
};

function caffeine(product) {
  if (product.profile === 'Decaf') return 'decaf';
  return product.id === 'half-caff-blend' ? 'half' : 'regular';
}

export function finderVariant(product, brew) {
  if (!product || product.available === false || !product.grinds?.length) return null;
  const sizes = Object.keys(product.prices).filter(size => Number.isSafeInteger(product.prices[size]) && product.prices[size] >= 0);
  const saved = readCoffeeSelection(product);
  const preferred = product.id === tastingFlightId ? '300g' : '250g';
  const size = [saved?.size, preferred, ...sizes].find(candidate => sizes.includes(candidate));
  if (!size) return null;
  const grind = product.grinds.includes(brew) ? brew : product.grinds[0];
  return { size, grind, price: product.prices[size] };
}

export function availableTastingFlight(products) {
  const flight = products.find(product => product.id === tastingFlightId);
  return flight && finderVariant(flight, '') && flight.contents?.length && flight.contents.every(id =>
    products.some(product => product.id === id && product.available !== false)) ? flight : null;
}

export function finderMatches(products, answers) {
  const brew = brews.find(({ value }) => value === answers.brew);
  const weights = (brew?.concentrated ? concentratedPreference : preference)[answers.taste] ?? preference.Any;
  const score = product => {
    const index = weights.indexOf(product.id);
    return (product.profile === answers.taste ? 12 : 0) +
      (index === -1 ? 0 : weights.length - index) +
      (product.grinds.includes(answers.brew) ? 16 : 0);
  };
  return products.filter(product => !product.category && caffeine(product) === answers.caffeine &&
      finderVariant(product, answers.brew))
    .sort((a, b) => score(b) - score(a))
    .slice(0, 3);
}

export const finderOptions = { brew: brews, taste: tastes, caffeine: caffeineOptions };
// The editor's fixed name for a choice, such as brew-espresso-fine. Saved wording depends on it.
export const finderOptionName = (group, value) => group + '-' + value.toLowerCase().replace(/[^a-z0-9]+/g, '-');

export function updateFinderAnswers(form, answers) {
  const groups = form.dataset.step === 'brew' ? ['brew'] : ['taste', 'caffeine'];
  let complete = true;
  for (const group of groups) {
    const value = form.elements[group].value;
    if (finderOptions[group].some(option => option.value === value)) answers[group] = value;
    else complete = false;
  }
  form.elements.namedItem('finder-next').disabled = !complete;
  return complete;
}

function choices(name, answers) {
  return finderOptions[name].map(({ value, label, detail }) => {
    const input = `<input type="radio" name="${name}" value="${html(value)}" required ${value === answers[name] ? 'checked' : ''}>`;
    const copy = `<strong data-edit="finder.${finderOptionName(name, value)}-label">${html(label)}</strong>`;
    if (!detail) return `<label class="finder-option">${input}<span>${copy}</span></label>`;
    return `<label class="finder-option sc-tick" data-card>${input}<span>${copy}<small class="sc-hint" data-edit="finder.${finderOptionName(name, value)}-detail">${html(detail)}</small></span></label>`;
  }).join('');
}

const steps = ['Brew', 'Taste', 'Match'];
function progress(step) {
  const current = steps.findIndex(label => label.toLowerCase() === step);
  return `<ol class="finder-progress" aria-label="Finder progress">${steps.map((label, index) =>
    `<li ${index < current ? 'class="is-complete"' : ''} ${index === current ? 'aria-current="step"' : ''} data-edit="finder.progress-${label.toLowerCase()}">${label}</li>`).join('')}</ol>`;
}

const finderArt = {
  brew: `<svg class="finder-visual-detail finder-steam" viewBox="0 0 620 349" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
    <path d="M273 78c-9-7 11-13 3-22s-1-16 5-23"/><path d="M292 76c-6-8 11-14 5-23s-3-16 4-25"/>
  </svg>`,
  taste: `<svg class="finder-visual-detail finder-cherry-light" viewBox="0 0 462 299" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
    <path d="M85 101q7-11 18-11m60 53q5-8 12-8m53-14q6-8 16-7m33 81q7-8 17-8m53-17q4-7 12-8"/>
  </svg>`,
};

function question(step, answers) {
  const brew = step === 'brew';
  const heading = brew ? 'How do you brew?' : 'What flavours do you enjoy?';
  return `<div class="finder"><div class="finder-stage" data-step="${step}">
    <figure class="finder-visual"><img src="/consumer-preview/assets/${brew ? 'finder-brew' : 'finder-taste'}.webp" alt="" width="620" height="420" data-edit="finder.${step}-image">${finderArt[step]}</figure>
    <div class="finder-content">
      ${progress(step)}
      <h3 class="finder-heading sc-title" id="finder-heading" tabindex="-1" data-edit="finder.${step}-title">${heading}</h3>
      <p class="finder-intro sc-quiet" data-edit="finder.${step}-intro">${brew ? 'We’ll suggest a grind for your setup.' : 'Pick the flavours you’d like in your cup.'}</p>
      <form class="finder-form" id="finder-form" data-step="${step}">
        <fieldset aria-labelledby="finder-heading"><div class="finder-options ${brew ? 'finder-brews' : 'finder-tastes'}">${choices(step, answers)}</div></fieldset>
        ${brew ? coffeePreferenceControls() : `<fieldset class="finder-caffeine"><legend class="sc-label" data-edit="finder.caffeine-legend">Caffeine preference</legend><div class="sc-choice" data-kind="boxes">${choices('caffeine', answers)}</div></fieldset>`}
      </form>
    </div>
  </div></div>`;
}

export function finderActions(step, answers) {
  if (step === 'match') return '';
  const brew = step === 'brew';
  return `<div class="finder-actions" data-step="${step}">
    ${brew ? '' : '<button class="sc-button finder-back" data-kind="quiet" type="button" data-finder-back="brew" data-edit="finder.taste-back">Back</button>'}
    <button class="sc-button finder-next" form="finder-form" name="finder-next" type="submit" ${answers[step] ? '' : 'disabled'} data-edit="finder.${step}-next">${brew ? 'Continue to taste' : 'Find my match'}</button>
  </div>`;
}

function finderProductPath(product, { size, grind }) {
  return productPath(product) + '?' + new URLSearchParams({ size, grind });
}

function addAttributes(product, { size, grind, price }) {
  return `data-finder-add="${html(product.id)}" data-finder-size="${html(size)}" data-finder-grind="${html(grind)}" data-finder-price="${price}"`;
}

function match(product, brew, originLabel) {
  const variant = finderVariant(product, brew.value);
  const { size, grind, price } = variant;
  const origin = [product.country, product.process].filter(Boolean).map(html).join(' · ');
  const original = originalProduct(product.id);
  const sameNotes = original && product.shortCopy === original.shortCopy && product.notes.join() === original.notes.join()
    && product.country === original.country && product.process === original.process;
  const reason = sameNotes ? reasons[product.id]?.[1] ?? product.shortCopy : product.shortCopy;
  const suitableGrind = grind === brew.value;
  return `<article class="finder-best sc-panel" data-kind="inset">
    <div class="finder-best-photo"><img src="${html(product.image)}" width="580" height="580" alt=""></div>
    <div class="finder-best-head">
      ${originLabel ? `<p class="sc-status finder-best-tag" data-tone="info">${originLabel}</p>` : ''}
      ${origin ? `<p class="sc-quiet">${origin}</p>` : ''}
      <h4 class="sc-title">${html(product.name)}</h4>
      <p class="sc-quiet">${html(product.notes.join(', '))}</p>
    </div>
    <div class="finder-best-copy">
      <p class="finder-best-reason">${html(reason)}</p>
      <div class="finder-best-grind"><span>${suitableGrind ? 'Suggested grind' : 'Available grind'} <strong>${html(grindLabel(grind))}</strong></span>${brew.guide ? `<a class="sc-link" data-finder-guide href="/brewguides/#${brew.guide[0]}">${brew.guide[1]}</a>` : '<a class="sc-link" href="/brewguides/">Brew guides</a>'}</div>
      ${suitableGrind ? '' : '<p class="sc-hint">Your preferred grind is unavailable for this coffee.</p>'}
      <div class="finder-best-actions">
        ${suitableGrind ? `<button class="sc-button" type="button" ${addAttributes(product, variant)}><span data-finder-add-label data-edit="finder.add-label@${html(product.id)}">Add</span> ${html(sizeNames[size] ?? size)} · ${money(price)}</button>` : ''}
        <a class="sc-button" data-kind="quiet" data-finder-product="${html(product.id)}" href="${html(finderProductPath(product, variant))}" data-edit="finder.details-link">Coffee details</a>
      </div>
      <p class="finder-add-error sc-problem" role="alert" hidden></p>
    </div>
  </article>`;
}

function alternative(product, brew) {
  const variant = finderVariant(product, brew.value);
  const original = originalProduct(product.id);
  const difference = original && original.notes.join() === product.notes.join() ? reasons[product.id]?.[0] ?? product.country : product.country;
  return `<article class="finder-alternative sc-panel" data-kind="solid">
    <img src="${html(product.image)}" width="300" height="240" alt="" loading="lazy">
    <div><p class="sc-caption">${html(difference)}</p><h5 class="sc-heading"><a data-finder-product="${html(product.id)}" href="${html(finderProductPath(product, variant))}">${html(product.name)}</a></h5>
    <p class="sc-quiet">${html(product.notes.join(', '))}</p>
    ${variant.grind === brew.value
      ? `<button type="button" class="sc-button" data-kind="quiet" data-size="small" ${addAttributes(product, variant)}><span data-finder-add-label data-edit="finder.add-label@${html(product.id)}">Add</span> ${html(sizeNames[variant.size] ?? variant.size)} · ${money(variant.price)}</button>`
      : `<p class="sc-hint">Your preferred grind is unavailable. <a class="sc-link" data-finder-product="${html(product.id)}" href="${html(finderProductPath(product, variant))}">Review options</a></p>`}<p class="finder-add-error sc-problem" role="alert" hidden></p></div>
  </article>`;
}

function tastingFlight(product) {
  const variant = finderVariant(product, '');
  const { price, grind, size } = variant;
  return `<article class="finder-alternative finder-flight sc-panel" data-kind="solid">
    <img src="${html(product.image)}" width="300" height="300" alt="" loading="lazy">
    <div><p class="sc-caption">${html(sizeNames[size] ?? size)} · ${html(grindLabel(grind))}</p><h5 class="sc-heading"><a data-finder-product="${html(product.id)}" href="${html(productPath(product))}">${html(product.name)}</a></h5>
      <p class="sc-quiet" data-edit="finder.flight-copy">${html(product.shortCopy)}</p>
      <button type="button" class="sc-button" data-kind="quiet" data-size="small" ${addAttributes(product, variant)}><span data-finder-flight-label data-edit="finder.add-flight">Add flight</span> · ${money(price)}</button><p class="finder-add-error sc-problem" role="alert" hidden></p></div>
  </article>`;
}

export function finderMarkup(step, products, answers) {
  if (step !== 'match') return question(step, answers);
  const brew = brews.find(({ value }) => value === answers.brew) ?? brews[1];
  const taste = tastes.find(({ value }) => value === answers.taste) ?? tastes[2];
  const caff = caffeineOptions.find(({ value }) => value === answers.caffeine) ?? caffeineOptions[0];
  const [product, ...others] = finderMatches(products, answers);
  const flight = answers.caffeine === 'regular' ? availableTastingFlight(products) : null;
  const exactMatch = product?.grinds.includes(brew.value) && (product.profile === answers.taste || answers.taste === 'Any');
  return `<div class="finder finder-result" id="finder-result">
    ${progress(step)}
    <div class="finder-result-head">
      <h3 class="finder-heading sc-title" tabindex="-1" data-edit="finder.match-title">Your coffee match</h3>
      <ul aria-label="Your answers">${[['brew',brew],['taste',taste],['caffeine',caff]].map(([group,option])=>
        `<li class="sc-status" data-finder-answer="${group}" data-value="${html(option.value)}" data-edit="finder.${finderOptionName(group, option.value)}-label@answer">${html(option.label)}</li>`).join('')}</ul>
      <div class="finder-result-actions"><button class="sc-button finder-change" data-kind="quiet" data-size="small" type="button" data-finder-back="brew" data-edit="finder.change">Change answers</button>
      ${others.length ? '<button class="sc-button" data-kind="quiet" data-size="small" type="button" data-compare-matches>Compare top two</button>' : ''}</div>
    </div>
    ${product ? match(product, brew, exactMatch ? '' : 'Closest available match')
      : '<p class="sc-notice">There isn’t an available coffee for these choices at the moment. Change your answers to explore the current range.</p>'}
    ${others.length || flight ? `<section class="finder-alternatives" aria-labelledby="finder-others">
      <h4 class="sc-heading" id="finder-others" data-edit="finder.alternatives">Also worth trying</h4><div class="finder-alternative-grid">
      ${others.map(candidate => alternative(candidate, brew)).join('')}${flight ? tastingFlight(flight) : ''}</div></section>` : ''}
  </div>`;
}
