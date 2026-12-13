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
