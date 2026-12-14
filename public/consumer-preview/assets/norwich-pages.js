// Coordinates match the original photographs. Registration accounts for object-fit and
// object-position so a wider crop does not detach the moving detail from its subject.
const editorialScenes = {
  roastery: { file: 'roastery.webp', width: 1080, height: 852, art: `
    <g fill="none" stroke="#fff0d0" stroke-width="3.2" stroke-linecap="round">
      <path class="editorial-heat" d="M663 585q-15-18-4-39t2-34" style="--scene-delay:-1.5s"/>
      <path class="editorial-heat" d="M747 603q17-23 4-42t-2-36" style="--scene-delay:-3.9s"/>
      <path class="editorial-heat" d="M825 601q-10-16 1-33t5-31" style="--scene-delay:-.5s"/>
    </g>` },
  dove: { file: 'dove-street.webp', width: 750, height: 646, art: `
    <g fill="none" stroke-linecap="round" stroke-width="3.1">
      <path class="editorial-grain" stroke="#e7a672" d="m486 331 3 9" style="--scene-delay:-.13s"/>
      <path class="editorial-grain" stroke="#b87743" d="m503 362 2 10" style="--scene-delay:-.57s"/>
      <path class="editorial-grain" stroke="#ffc995" d="m516 397 2 8" style="--scene-delay:-.87s"/>
      <path class="editorial-grain" stroke="#af6a39" d="m527 352 4 10" style="--scene-delay:-1.05s"/>
      <path class="editorial-grain" stroke="#f6b478" d="m544 436 3 8" style="--scene-delay:-.31s"/>
      <path class="editorial-grain" stroke="#d99052" d="m462 365 4 8" style="--scene-delay:-1.24s"/>
    </g>` },
  pottergate: { file: 'pottergate.webp', width: 750, height: 646, art: `
    <g fill="none" stroke="#f8ddac" stroke-linecap="round" stroke-width="3.5" stroke-dasharray="56 210">
      <path class="editorial-reflection" d="m77 327 22-51 m29 32 29-61 m118 23 27-49" style="--scene-delay:-2.4s"/>
      <path class="editorial-reflection" d="m80 354 19-40 m51 18 42-94" style="--scene-delay:-3.1s"/>
      <path class="editorial-reflection" d="m489 337 31-81 m7 94 40-108" style="--scene-delay:-1.2s"/>
    </g>` },
  'all-saints': { file: 'all-saints-green.webp', width: 750, height: 693, art: `
    <g fill="none" stroke="#c9e3fc" stroke-linecap="round" stroke-width="4" stroke-dasharray="49 205">
      <path class="editorial-reflection" d="m304 229 23-66 m20 74 29-72 m20 70 28-67" style="--scene-delay:-2.5s"/>
      <path class="editorial-reflection" d="m316 237 26-73 m91 66 25-59" style="--scene-delay:-3s"/>
      <path class="editorial-reflection" d="m452 241 29-72" style="--scene-delay:-1.5s"/>
    </g>` },
  espresso: { file: 'extraction.webp', width: 1902, height: 827, art: `
    <g fill="none" stroke-linecap="round">
      <path class="editorial-extraction" d="M1205 224c10 21 13 43 14 67l4 61" stroke="#ffcb7f" stroke-width="5" stroke-dasharray="22 160" style="--scene-delay:-.35s"/>
      <path class="editorial-extraction" d="M1422 226c-3 29-5 55-5 79l-3 48" stroke="#ffe1a0" stroke-width="4" stroke-dasharray="18 163" style="--scene-delay:-1.01s"/>
      <ellipse class="editorial-ripple" cx="1222" cy="356" rx="30" ry="5" stroke="#ffda98" stroke-width="2.7" style="--scene-delay:-.18s"/>
      <ellipse class="editorial-ripple" cx="1415" cy="358" rx="24" ry="4" stroke="#ffcf88" stroke-width="2.6" style="--scene-delay:-1.18s"/>
    </g>` },
};

function enhanceEditorialScenes(root) {
  if (!('IntersectionObserver' in window) || !('ResizeObserver' in window)) return;
  const stages = new Map();
  const visible = new Set();

  function registeredImage(stage, { scene, video }) {
    const image = stage.querySelector('img');
    if (!image?.complete || image.naturalWidth !== scene.width || image.naturalHeight !== scene.height ||
        image.srcset || image.closest('picture')?.querySelector('source[srcset]') || video?.querySelector('iframe')) return null;
    const path = '/consumer-preview/assets/' + scene.file;
    for (const value of [image.src, image.currentSrc]) {
      if (!value) return null;
      const url = new URL(value, document.baseURI);
      if (url.origin !== location.origin || url.pathname !== path) return null;
    }
    return image;
  }

  function alignCrop(stage, image, { overlay, scene }) {
    const frame = stage.getBoundingClientRect();
    const photo = image.getBoundingClientRect();
    if (!frame.width || !frame.height || !photo.width || !photo.height) return false;
    const position = getComputedStyle(image).objectPosition.split(' ').map(value => Number.parseFloat(value) / 100);
    const scale = Math.max(photo.width / scene.width, photo.height / scene.height);
    const left = photo.left + (photo.width - scene.width * scale) * (Number.isFinite(position[0]) ? position[0] : .5);
    const top = photo.top + (photo.height - scene.height * scale) * (Number.isFinite(position[1]) ? position[1] : .5);
    overlay.setAttribute('viewBox', [
      (frame.left - left) / scale, (frame.top - top) / scale, frame.width / scale, frame.height / scale,
    ].join(' '));
    return true;
  }

  function update(stage) {
    const config = stages.get(stage);
    const image = registeredImage(stage, config);
    stage.toggleAttribute('data-editorial-visible', !document.hidden && visible.has(stage) && !!image && alignCrop(stage, image, config));
  }
  const resize = new ResizeObserver(entries => {
    for (const { target } of entries) update(target);
  });
  const intersection = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting) visible.add(target);
      else visible.delete(target);
      update(target);
    }
  });

  for (const stage of root.querySelectorAll('[data-editorial-scene]')) {
    const scene = editorialScenes[stage.dataset.editorialScene];
    if (!scene || !stage.querySelector('img')) continue;
    const video = stage.closest('.recipe-espresso')?.querySelector('[data-espresso-video]');
    stage.insertAdjacentHTML('beforeend', `<svg class="editorial-scene-art" viewBox="0 0 ${scene.width} ${scene.height}" aria-hidden="true" focusable="false">${scene.art}</svg>`);
    stages.set(stage, { scene, video, overlay: stage.lastElementChild });
    const refresh = () => update(stage);
    const source = new MutationObserver(refresh);
    source.observe(stage, { attributes: true, attributeFilter: ['src', 'srcset', 'sizes'], childList: true, subtree: true });
    if (video) source.observe(video, { childList: true, subtree: true });
    stage.addEventListener('load', refresh, true);
    stage.addEventListener('error', refresh, true);
    resize.observe(stage);
    intersection.observe(stage);
  }
  if (stages.size) document.addEventListener('visibilitychange', () => {
    for (const stage of stages.keys()) update(stage);
  });
}

const timedRecipes = {
  aeropress: {
    steps: [[0, 4], [30, 5], [120, 6]]
  },
  v60: {
    steps: [[0, 4], [30, 5], [90, 6], [150, 8]]
  },
  'french-press': {
    steps: [[0, 4], [240, 5], [270, 6]]
  },
  espresso: {
    duration: 30,
    cues: [
      [0, 'Start the pump and timer together.'],
      [20, 'Stop at 36g of espresso. Aim to reach this weight in 25–30 seconds.']
    ]
  }
};

const formatTime = seconds => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

function brewDuration(recipe) {
  const label = recipe.querySelector('.recipe-stats > div:last-child dd')?.textContent.trim();
  const clock = label?.match(/^(\d+):([0-5]\d)$/);
  if (clock) return 60 * Number(clock[1]) + Number(clock[2]);
  const minutes = label?.match(/^(\d+)\s+minutes?$/i);
  return minutes ? 60 * Number(minutes[1]) : 0;
}

function addTimer(recipe, config) {
  const duration = config.duration ?? brewDuration(recipe);
  if (!Number.isFinite(duration) || duration <= 0) return;

  const panel = document.createElement('div');
  panel.className = 'recipe-timer';
  panel.innerHTML = `
    <div class="recipe-timer-controls">
      <span class="recipe-timer-time" role="timer" aria-label="Time remaining"></span>
      <button class="button" type="button" data-brew-toggle>Start timer</button>
      <button class="button outline" type="button" data-brew-reset>Reset</button>
    </div>
    <progress aria-label="Brew time elapsed" value="0"></progress>
    <p class="recipe-timer-status" role="status"></p>`;
  const copy = recipe.querySelector('.recipe-copy');
  const details = copy.querySelector('.recipe-steps');
  const directions = [...copy.querySelectorAll('.brew-directions li')];
  copy.insertBefore(panel, details?.parentElement === copy ? details : copy.querySelector('.recipe-video'));

  const display = panel.querySelector('.recipe-timer-time');
  const progress = panel.querySelector('progress');
  const status = panel.querySelector('[role="status"]');
  const toggle = panel.querySelector('[data-brew-toggle]');
  const reset = panel.querySelector('[data-brew-reset]');
  const idleMessage = 'Start the timer as you begin brewing.';
  progress.max = duration;

  let started = null;
  let offset = 0;
  let interval;
  let active;

  const elapsed = () => Math.min(duration, offset + (started === null ? 0 : (Date.now() - started) / 1000));

  function render() {
    const time = elapsed();
    const complete = time >= duration;
    display.textContent = formatTime(Math.max(0, Math.ceil(duration - time)));
    progress.value = time;
    panel.classList.toggle('is-complete', complete);
    toggle.textContent = complete ? 'Brew again' : started !== null ? 'Pause' : time ? 'Resume' : 'Start timer';
    reset.setAttribute('aria-disabled', String(started === null && time === 0));
    const cue = !complete && (started !== null || time > 0)
      ? (config.steps ?? config.cues).findLast(([at]) => time >= at)?.[1]
      : undefined;
    const current = typeof cue === 'number' ? directions[cue] : undefined;
    if (current !== active) {
      active?.removeAttribute('aria-current');
      current?.setAttribute('aria-current', 'step');
      active = current;
    }
    const instruction = current?.textContent ?? (typeof cue === 'string' ? cue : idleMessage);
    const message = complete ? 'Brew complete.' : instruction;
    if (status.textContent !== message) status.textContent = message;
    if (complete) {
      offset = duration;
      started = null;
      clearInterval(interval);
    }
  }

  toggle.addEventListener('click', () => {
    clearInterval(interval);
    offset = elapsed();
    if (started !== null && offset < duration) {
      started = null;
    } else {
      if (offset >= duration) offset = 0;
      started = Date.now();
      if (details) details.open = true;
      interval = setInterval(render, 200);
    }
    render();
  });

  reset.addEventListener('click', () => {
    if (reset.getAttribute('aria-disabled') === 'true') return;
    clearInterval(interval);
    started = null;
    offset = 0;
    render();
  });

  window.addEventListener('pagehide', () => clearInterval(interval));
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    render();
    if (started !== null) interval = setInterval(render, 200);
  });
  render();
}

for (const [id, config] of Object.entries(timedRecipes)) {
  const recipe = document.querySelector(`.recipe#${id}`);
  if (recipe) addTimer(recipe, config);
}

const reading = document.querySelector('.storefront-reading');
if (reading) {
  enhanceEditorialScenes(reading);
  const recipes = reading.querySelector('.recipe-list');
  if (recipes?.querySelector('.recipe-image img')) {
    // A missing optional illustration must leave the photos and recipe controls usable.
    import('./brew-photo-motion.js').then(({ enhanceBrewPhotos }) => enhanceBrewPhotos(recipes)).catch(() => {});
  }

  const makeReturnLink = (target, label, className = 'reading-return') => {
    const link = document.createElement('a');
    link.href = '#' + target;
    link.textContent = label;
    link.className = className;
    return link;
  };

  for (const link of reading.querySelectorAll('.brew-shortcuts a[href^="#"]')) {
    const recipe = document.getElementById(link.hash.slice(1));
    if (!recipe) continue;
    const source = recipe.querySelector('.recipe-image img');
    const photo = document.createElement('img');
    photo.alt = '';
    photo.decoding = 'async';
    photo.width = 88;
    photo.height = 70;
    photo.src = source?.getAttribute('src') ?? '/consumer-preview/assets/extraction.webp';
    link.prepend(photo);
  }

  for (const recipe of reading.querySelectorAll('.recipe-copy')) {
    recipe.append(makeReturnLink('brew-page-title', 'All brew methods'));
  }
  reading.querySelector('.recipe-video a')?.classList.add('button', 'outline');

  for (const card of reading.querySelectorAll('.visit-card-copy')) {
    const directions = card.querySelector('.button');
    if (!directions) continue;
    const actions = document.createElement('div');
    actions.className = 'visit-actions';
    directions.before(actions);
    actions.append(directions, makeReturnLink('visit-page-title', 'All locations', 'button outline'));
  }

  const topics = reading.querySelector('.support-quick-links, .support-index');
  const policy = reading.querySelector('.support-policy-copy');
  if (topics && policy) {
    topics.id = 'policy-topics';
    policy.append(makeReturnLink(topics.id, 'Back to topics'));
  }

  const links = [...reading.querySelectorAll(
    ':is(.brew-shortcuts, .visit-shortcuts, .support-quick-links, .support-index) a[href^="#"]'
  )];
  function highlightTopic() {
    for (const link of links) {
      if (link.hash === location.hash) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    }
  }

  // Close the mobile contents list before the browser positions its destination.
  reading.addEventListener('click', event => {
    const link = event.target.closest('a[href^="#"]');
    if (!link || event.defaultPrevented || event.button !== 0 ||
        event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = document.getElementById(link.hash.slice(1));
    if (!target || !reading.contains(target)) return;
    const index = link.closest('.support-index-small');
    if (index) index.open = false;
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
  });
  window.addEventListener('hashchange', highlightTopic);
  highlightTopic();
}
