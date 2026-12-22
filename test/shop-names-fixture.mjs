// Helpers for the shop's fixed names: a design saved the way the editor filed it before names existed, direct access
// to the saved rows, and a copy of the project whose pages have been rearranged.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { RENAMED, firstName } from "../public/consumer-preview/assets/editor-names.js";
import { assetFiles } from "../public/consumer-preview/assets/editor-inventory.js";
import { PAGES } from "../public/consumer-preview/assets/editor-model.js";
import { ROOT } from "./harness.mjs";

const photos = assetFiles.filter(name => name.endsWith(".webp"));
export const nasty = "</script><script>window.changedByAnEdit=1</script><img src=x onerror=window.changedByAnEdit=1> & “quotes”";

/** One saved edit for every place on a page, by its name today. Every value can be told apart from the others. */
export function editsFor(key, pages = PAGES) {
  let n = 0;
  return Object.fromEntries(pages[key].fields.map(({ id, kind }) => {
    n += 1;
    const value = kind === "link" ? `/contact/?saved=${key.replaceAll(":", "-")}-${n}`
      : kind === "image" ? "asset:" + photos[n % photos.length]
        : `Saved ${kind} ${n} for ${key} <b>&amp;</b>` + (n === 1 ? nasty : "");
    return [id, value];
  }));
}
/** The same edits under the names the editor used before places had fixed ones. */
export const filedTheOldWay = (key, fields) =>
  Object.fromEntries(Object.entries(fields).map(([id, value]) => [firstName(key, id), value]));

export const codedKey = /^(?:text|link|image|alt)-[0-9a-f]{12}$/;
export const codedNames = () => Object.entries(RENAMED).flatMap(([page, names]) =>
  Object.entries(names).filter(([old]) => codedKey.test(old)).map(([old, now]) => `${page} ${old} ${now}`));

/** What shoppers can see that the editor's preview has no sample of: [page, markup]. */
export async function viewsWithNoSample(root = ROOT) {
  const load = name => import(pathToFileURL(join(root, "public/consumer-preview/assets", name + ".js")));
  const [{ reviewStage }, { receiptMarkup }, { cafes, products }, { createStore }, { cartView }] =
    await Promise.all(["checkout", "order-confirmation", "products", "store", "storefront-views"].map(load));
  const store = createStore(products, null);
  store.add("bom-jesus", "250g", "Whole bean", 1);
  const contact = { name: "Jamie Reed", email: "jamie@example.com", phone: "", address: "", town: "", postcode: "" };
  const collection = { ...cafes[0], date: "2026-11-26", opens: "09:00", closes: "17:00" };
  return [
    ["cart", `<dialog id="dialog" data-view="bag">${cartView(store, true).actions}</dialog>`],
    ["checkout", reviewStage({ contact, method: "collection", cafe: cafes[0], collection }, "")],
    ["checkout", receiptMarkup({ reference: "SC-00000000", createdAt: "2026-11-25T10:00:00Z", status: "placed", paymentMode: "test",
      method: "collection", contact, cafe: cafes[0], collection, lines: store.cart(), pricing: store.totals("collection") },
    { confirmed: true, guest: true, trackingLink: "https://example.com/" })],
  ];
}

/** Opens the editor's own database to a test. The live Worker has no such route. */
export const savedRowsPlugin = {
  name: "saved-rows",
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]consumerEditorStore\.ts$/ }, async ({ path }) => {
      const source = await readFile(path, "utf8");
      const before = "    const path = new URL(req.url).pathname;\n";
      assert.equal(source.split(before).length, 2, "the editor store still reads its path here");
      return { loader: "ts", contents: source.replace(before, before +
        `    if (path === "/test-rows") {
          const { query, values } = await req.json() as { query: string; values: (string | number)[] };
          return json(this.sql.exec(query, ...values).toArray());
        }\n`) };
    });
  },
};
export async function savedRows(fixture) {
  const editor = await fixture.runtime.getDurableObjectNamespace("CONSUMER_EDITOR");
  const store = editor.get(editor.idFromName("consumer-storefront"));
  const run = async (query, ...values) => {
    const response = await store.fetch("https://consumer-editor.internal/test-rows", { method: "POST", body: JSON.stringify({ query, values }) });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  return {
    run,
    /** Writes what the version of the site before names would have left: a draft and its published version. */
    async leaveOldDesign(draft, published = draft, revision = 7, publishedRevision = 6) {
      await run("DELETE FROM spare_edits");
      await run("DELETE FROM releases");
      await run("INSERT OR REPLACE INTO releases(version,document,published_at) VALUES(?,?,?)", publishedRevision, JSON.stringify(published), "2026-12-20T10:00:00.000Z");
      await run("UPDATE editor_state SET revision=?,draft=?,published_revision=? WHERE id=1", revision, JSON.stringify(draft), publishedRevision);
    },
    /** Hands these saved rows to another copy of the site, as a release does. */
    async moveTo(other) {
      for (const table of ["editor_state", "releases", "spare_edits"]) {
        await other.run(`DELETE FROM ${table}`);
        for (const row of await run(`SELECT * FROM ${table}`)) {
          await other.run(`INSERT INTO ${table}(${Object.keys(row)}) VALUES(${Object.keys(row).map(() => "?")})`, ...Object.values(row));
        }
      }
    },
    state: async () => (await run("SELECT * FROM editor_state"))[0],
    release: async version => (await run("SELECT document FROM releases WHERE version=?", version))[0]?.document,
  };
}

/** Runs in a browser page: moves, wraps and retags everything on a shop page that a redesign might. */
function rearrange(scope) {
  const doc = document;
  const wrap = (node, ...tags) => {
    const outer = doc.createElement(tags[0]);
    outer.className = "moved";
    let inner = outer;
    for (const tag of tags.slice(1)) { inner.append(doc.createElement(tag)); inner = inner.firstChild; }
    node.before(outer);
    inner.append(node);
    return outer;
  };
  const tags = { H1: "h2", H2: "h3", H3: "h4", H4: "h5", P: "div", SPAN: "b", FIGCAPTION: "div" };
  const named = [...doc.querySelectorAll("[data-edit]")].filter(node => !node.dataset.edit.includes(".section-"));
  for (let node of named) {
    if (tags[node.tagName]) {
      const next = doc.createElement(tags[node.tagName]);
      for (const { name, value } of node.attributes) next.setAttribute(name, value);
      next.append(...node.childNodes);
      node.replaceWith(next);
      node = next;
    }
    if (["H2", "H3", "H4", "H5", "DIV"].includes(node.tagName)) wrap(node, "div", "div");
    else if (["A", "IMG", "BUTTON"].includes(node.tagName)) wrap(node, "span", "span");
  }
  // Lists, menus and columns run the other way round.
  for (const list of new Set(named.map(node => node.closest("ul,nav,dl,.container")).filter(Boolean))) {
    if (!list.matches("dl") && !list.querySelector("[data-edit*='.section-'],form")) list.append(...[...list.children].reverse());
  }
  const sections = [...doc.querySelectorAll("[data-edit*='.section-']")];
  sections.forEach((section, index) => {
    // New words, a new link and a new photograph come first, exactly where the first ones used to be.
    const place = `${scope}.new-place-${index + 1}`;
    section.insertAdjacentHTML("afterbegin", `<p data-edit="${place}-words">New words</p>` +
      `<a href="/about/" data-edit="${place}-action">New link</a><img src="/consumer-preview/assets/cup.webp" alt="" data-edit="${place}-photo">`);
  });
  const parent = sections[0]?.parentNode;
  if (parent) parent.append(...sections.map(section => wrap(section, "div", "div")).reverse());
  for (const area of doc.querySelectorAll(".site-header,.site-footer")) wrap(area, "div", "div");
  return "<!doctype html>\n" + doc.documentElement.outerHTML;
}

const folders = { home: "", shop: "coffee", locations: "location", about: "about", guides: "brewguides", contact: "contact",
  shipping: "shipping", privacy: "privacy-policy", terms: "terms-conditions", account: "account", checkout: "checkout", product: "product" };
// What app code draws: headings and words change tag and gain wrappers, photographs and links gain wrappers.
const drawn = ["home", "finder", "storefront-views", "checkout", "collection", "order-confirmation", "product-page"];
function rearrangeCode(source) {
  const attributes = String.raw`[^<>\`]*? data-edit="[^"]*"[^<>\`]*`;
  const tags = { h1: "h2", h2: "h3", h3: "h4", h5: "h4", p: "div", span: "b", strong: "em", small: "b" };
  let count = 0;
  const changed = source
    .replace(new RegExp(`<(h1|h2|h3|h5|p|span|strong|small)(${attributes})>([^<>\`]*)</\\1>`, "g"), (_, tag, rest, words) => {
      count += 1;
      const block = /^[hp]/.test(tag);
      return block ? `<div class="moved"><div><${tags[tag]}${rest}>${words}</${tags[tag]}></div></div>` : `<i class="moved"><${tags[tag]}${rest}>${words}</${tags[tag]}></i>`;
    })
    .replace(new RegExp(`<(legend|dt|button)(${attributes})>([^<>\`]*)</\\1>`, "g"), (_, tag, rest, words) => {
      // The name moves with the words to a new element inside.
      count += 1;
      const name = / data-edit="[^"]*"/.exec(rest)[0];
      return `<${tag}${rest.replace(name, "")}><span class="moved"><b${name}>${words}</b></span></${tag}>`;
    })
    .replace(new RegExp(`<a(${attributes})>((?:(?!</?a\\b)[^\`])*)</a>`, "g"), (_, rest, words) => { count += 1; return `<span class="moved"><a${rest}>${words}</a></span>`; })
    .replace(new RegExp(`<img(${attributes})>`, "g"), (_, rest) => { count += 1; return `<span class="moved"><img${rest}></span>`; });
  return { changed, count };
}
function swap(source, before, after) {
  assert.equal(source.split(before).length, 2, "expected once: " + before);
  return source.replace(before, () => after);
}

/** A copy of the project to change. */
async function projectCopy(change) {
  const root = await mkdtemp(join(tmpdir(), "strangers-shop-names-"));
  const remove = () => rm(root, { recursive: true, force: true });
  try {
    for (const path of ["src", "public", "scripts", "package.json", "tsconfig.json"]) await cp(join(ROOT, path), join(root, path), { recursive: true });
    await symlink(join(ROOT, "node_modules"), join(root, "node_modules"), "dir");
    return { root, remove, ...await change(root, join(root, "public", "consumer-preview")) };
  } catch (error) {
    await remove();
    throw error;
  }
}

/** A later release, made by following docs/shop-editor.md: one place on About has a new name, and one is new. */
export const laterRelease = () => projectCopy(async (root, shop) => {
  const file = join(shop, "about", "index.html"), names = join(shop, "assets", "editor-names.js");
  const html = swap(await readFile(file, "utf8"), 'data-edit="about.intro-text"', 'data-edit="about.opening-words"');
  await writeFile(file, html.replace(/(<\w+[^>]*data-edit="about\.section-story"[^>]*>)/, '$1<p data-edit="about.new-words">New words</p>'));
  await writeFile(names, swap(await readFile(names, "utf8"), "    'text-6ec7ce7673f8': 'more-brew-guides',\n", "    'text-6ec7ce7673f8': 'more-brew-guides',\n    'intro-text': 'opening-words',\n"));
  execFileSync("python3", [join(root, "scripts/consumer-editor-inventory.py")]);
  execFileSync(process.execPath, [join(root, "scripts/editor-names-check.mjs"), "--add"], { stdio: "pipe" });
});

/** A copy of the project with every shop page rearranged, one place renamed and one retired. */
export const rearrangedProject = browser => projectCopy(async (root, shop) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  await context.route("**/*", route => route.abort());
  const page = await context.newPage();
  for (const [scope, folder] of Object.entries(folders)) {
    const file = join(shop, folder, "index.html");
    await page.setContent(await readFile(file, "utf8"), { waitUntil: "commit" });
    let html = await page.evaluate(rearrange, scope);
    if (scope === "about") html = swap(html, 'data-edit="about.intro-text"', 'data-edit="about.opening-words"');
    if (scope === "contact") html = swap(html, 'data-edit="contact.contact-text"', 'data-edit="contact.other-words"');
    await writeFile(file, html);
  }
  await context.close();
  let count = 0;
  for (const name of drawn) {
    const file = join(shop, "assets", name + ".js");
    const result = rearrangeCode(await readFile(file, "utf8"));
    assert.ok(result.count, name + " draws editable places");
    count += result.count;
    if (name === "product-page") {
      const story = "    ${productStory(product, producer, catalogue, filters)}\n";
      result.changed = swap(result.changed, story, "");
      result.changed = swap(result.changed, "</div></section>` : ''}`;\n\n  return { markup, description: intro",
        "</div></section>` : ''}\n    <div class=\"moved\"><div>${productStory(product, producer, catalogue, filters)}</div></div>`;\n\n  return { markup, description: intro");
    }
    await writeFile(file, result.changed);
  }
  const names = join(shop, "assets", "editor-names.js");
  let list = await readFile(names, "utf8");
  list = swap(list, "  about: Object.freeze({\n", "  about: Object.freeze({\n    'intro-text': 'opening-words',\n");
  list = swap(list, "  account: Object.freeze(['text-598be641325f'", "  contact: Object.freeze(['contact-text']),\n  account: Object.freeze(['text-598be641325f'");
  await writeFile(names, list);
  // The names check runs on the rearranged pages before anything reads them.
  execFileSync("python3", [join(root, "scripts", "consumer-editor-inventory.py")], { encoding: "utf8" });
  return { count };
});
