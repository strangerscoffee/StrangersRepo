// Start the Admin shell, then load each section’s styles and scripts on its first visit.
(() => {
  "use strict";
  const definitions = [...document.querySelectorAll('script[type="application/x-sc-script"][src]')];
  const modules = new Map(definitions.map(definition => [definition.dataset.scModule, definition]));
  const templates = [...document.querySelectorAll("template[data-sc-group]")];
  const styleDefinitions = templates.flatMap(template => [...template.content.querySelectorAll('link[rel="stylesheet"][href]')]
    .map(definition => ({ template, definition })));
  const groups = new Map(), scripts = new Map(), styles = new Map(), preloads = new Map();

  function assetUrl(path, extension) {
    const url = new URL(path, location.href);
    const file = /^\/(?:_releases\/[a-f0-9]{20}\/)?(?:shared|admin)\/[\w-]+(\.js|\.css)$/.exec(url.pathname);
    if (url.origin !== location.origin || file?.[1] !== extension) throw new Error("Invalid Admin dependency.");
    return url;
  }
  // Styles are inserted at their original position in the head, preserving the cascade
  // whichever section is opened first. Scripts are only executed after a completed preload.
  function download(url, insert, type = "script") {
    const link = document.createElement("link");
    link.dataset.scManaged = "1";
    link.rel = type === "stylesheet" ? "stylesheet" : "preload";
    if (link.rel === "preload") link.as = type;
    link.href = url.href;
    return new Promise(resolve => {
      const finish = result => {
        clearTimeout(timer);
        if (result !== "ready") link.remove();
        resolve(result);
      };
      const timer = setTimeout(() => finish("timeout"), 8000);
      link.addEventListener("load", () => finish("ready"), { once: true });
      link.addEventListener("error", () => finish("failed"), { once: true });
      insert(link);
    });
  }
  async function execute(definition, url) {
    const script = document.createElement("script");
    script.dataset.scManaged = "1";
    script.async = false;
    script.src = url.href;
    let runtimeError;
    const onError = event => {
      if (event.filename === script.src) runtimeError = event.error || new Error(event.message);
    };
    window.addEventListener("error", onError);
    try {
      const loaded = await new Promise(resolve => {
        script.addEventListener("load", () => resolve(true), { once: true });
        script.addEventListener("error", () => resolve(false), { once: true });
        definition.after(script);
      });
      if (!loaded) { script.remove(); return false; }
    } finally {
      window.removeEventListener("error", onError);
      delete script.dataset.scManaged;
    }
    const exported = definition.dataset.scModule;
    if (runtimeError) {
      if (exported) delete window[exported];
      throw runtimeError;
    }
    if (exported && !window[exported]) throw new Error("Couldn't initialise " + url.pathname);
    return true;
  }
  async function loadScript(asset) {
    const { definition, url, ready } = asset;
    const result = await ready;
    if (result === "ready" && await execute(definition, url)) return;
    if (result !== "timeout" && navigator.onLine !== false) {
      await new Promise(resolve => setTimeout(resolve, 250));
      url.searchParams.set("sc-asset-retry", "1");
      if (await download(url, link => definition.after(link)) === "ready" && await execute(definition, url)) return;
    }
    throw new Error("Couldn't load " + url.pathname);
  }

  const belongsTo = (element, group) => (element.dataset.scGroup || "").split(/\s+/).includes(group);
  const needs = definition => (definition.dataset.scNeeds || "").split(/\s+/).filter(Boolean);
  function scriptDefinitions(group) {
    const selected = new Set(), ordered = [];
    function add(definition) {
      if (selected.has(definition)) return;
      selected.add(definition);
      for (const name of needs(definition)) if (modules.has(name)) add(modules.get(name));
      ordered.push(definition);
    }
    for (const definition of definitions) {
      if (belongsTo(definition, group)) add(definition);
    }

    return ordered;
  }

  // A preload only fetches bytes. Keep its promise so verified navigation can use
  // the same transfer. A failed speculative fetch must never poison a later visit.
  function warm(definition, url, insert, type) {
    if (preloads.has(definition)) return;
    const ready = download(url, insert, type);
    preloads.set(definition, ready);
    ready.then(result => { if (result !== "ready") preloads.delete(definition); });
  }
  function preloadGroup(group) {
    for (const definition of scriptDefinitions(group)) {
      if (!scripts.has(definition)) warm(definition, assetUrl(definition.getAttribute("src"), ".js"), link => definition.after(link), "script");
    }
    for (const { template, definition } of styleDefinitions) {
      if (belongsTo(template, group) && !styles.has(definition)) {
        warm(definition, assetUrl(definition.getAttribute("href"), ".css"), link => template.before(link), "style");
      }
    }
  }
  async function runScripts(group) {
    const ordered = scriptDefinitions(group);
    for (const definition of ordered) {
      if (scripts.has(definition)) continue;
      const url = assetUrl(definition.getAttribute("src"), ".js");
      scripts.set(definition, { definition, url, ready: preloads.get(definition) || download(url, link => definition.after(link)) });
    }
    for (const definition of ordered) {
      const asset = scripts.get(definition);
      if (needs(definition).some(name => !window[name])) {
        if (definition.hasAttribute("data-sc-required")) throw new Error("Missing a dependency for " + asset.url.pathname);
        continue;
      }
      // Concurrent sections may share a module. A script that threw may already have
      // installed listeners, so another navigation must never execute it a second time.
      asset.executed ??= loadScript(asset).catch(error => {
        if (definition.hasAttribute("data-sc-required")) throw error;
        window.SCReportError?.(error.message, error.stack || "", { quiet: true });
      });
      await asset.executed;
    }
  }

  function loadStyle(template, definition) {
    if (styles.has(definition)) return styles.get(definition);
    const url = assetUrl(definition.getAttribute("href"), ".css");
    const insert = link => template.before(link);
    const task = (async () => {
      const warm = preloads.get(definition);
      const preloaded = warm ? await warm : "ready";
      const result = preloaded === "ready" ? await download(url, insert, "stylesheet") : preloaded;
      if (result === "ready") return;
      if (result !== "timeout" && navigator.onLine !== false) {
        url.searchParams.set("sc-asset-retry", "1");
        if (await download(url, insert, "stylesheet") === "ready") return;
      }
      throw new Error("Couldn't load " + url.pathname);
    })().catch(error => {
      styles.delete(definition);
      window.SCReportError?.(error.message, error.stack || "");
      throw error;
    });
    styles.set(definition, task);
    return task;
  }
  function loadGroup(group) {
    if (groups.has(group)) return groups.get(group);
    const tasks = [runScripts(group)];
    for (const { template, definition } of styleDefinitions) {
      if (belongsTo(template, group)) tasks.push(loadStyle(template, definition));
    }
    const task = Promise.all(tasks).catch(error => {
      groups.delete(group);
      throw error;
    });
    groups.set(group, task);
    return task;
  }

  window.SCAdminAssets = Object.freeze({ preload: preloadGroup, load: loadGroup });
  (async () => {
    if (!modules.has("SC") || !modules.has("SCAdminStarted")) throw new Error("Admin core dependency is missing.");
    await loadGroup("");
  })().catch(error => {
    window.SCReportError?.(error.message, error.stack || "");
    if (window.SCAdminStartupFailed) window.SCAdminStartupFailed(error.message);
    else {
      const main = document.querySelector("#main");
      if (!main) return;
      const panel = document.createElement("section"), retry = document.createElement("button");
      panel.setAttribute("role", "alert");
      panel.textContent = "Admin couldn’t start. " + error.message;
      retry.type = "button";
      retry.className = "btn";
      retry.textContent = "Reload Admin";
      retry.addEventListener("click", () => location.reload());
      panel.append(retry);
      main.replaceChildren(panel);
    }
  });
})();
