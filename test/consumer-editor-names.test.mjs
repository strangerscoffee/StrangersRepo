import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { namesToday, nameProblems, unofferedNames } from "../scripts/editor-names-check.mjs";
import { RENAMED, currentName, firstName } from "../public/consumer-preview/assets/editor-names.js";
import { PAGES, documentBeforeNames, emptyDocument, keepUnplaced, namedDocument, placedDocument, referencedMedia,
  spareEdits, validateDocument } from "../public/consumer-preview/assets/editor-model.js";
import { admin, editorPath, retail, startEditorFixture } from "./editor-integration-fixture.mjs";
import { ROOT } from "./harness.mjs";
import { codedKey, codedNames, editsFor, filedTheOldWay, laterRelease, nasty, savedRows, savedRowsPlugin, viewsWithNoSample } from "./shop-names-fixture.mjs";

const doc = pages => ({ ...emptyDocument(), pages });
const uuid = "00000000-0000-4000-8000-000000000001";
let fixture, rows;
before(async () => {
  fixture = await startEditorFixture({ buildOptions: { plugins: [savedRowsPlugin] } });
  rows = await savedRows(fixture);
});
after(async () => { await fixture?.stop(); });
const api = (path = "", method = "GET", body) => fixture.request(admin, editorPath + path, method, body, fixture.cookie);
async function expect(response, status = 200) {
  const result = await response, text = await result.text();
  assert.equal(result.status, status, text);
  return JSON.parse(text);
}
/** A reply as the editor opens it: every edit under its place's name today. */
async function opens(response) {
  const reply = await expect(response);
  return { ...reply, pages: namedDocument(reply.draft).pages };
}

test("every name ever used is still on its page, or listed as renamed or retired", async () => {
  const recorded = JSON.parse(await readFile(new URL("../scripts/editor-names.json", import.meta.url), "utf8"));
  assert.deepEqual(nameProblems(recorded, namesToday()), { problems: [], fresh: [] });
  assert.deepEqual(unofferedNames(), []);
  const now = { home: { "hero-title": "text", "hero-text": "text" } }, old = kind => ({ home: { ...now.home, "hero-old": kind } });
  const problems = (...lists) => nameProblems(...lists).problems;
  assert.match(problems(old("text"), now, {}, {})[0], /home\.hero-old has gone/);
  assert.deepEqual(problems(old("text"), now, {}, { home: ["hero-old"] }), []);
  assert.deepEqual(problems(old("text"), now, { home: { "hero-old": "hero-text" } }, {}), []);
  assert.match(problems(old("text"), now, { home: { "hero-old": "hero-gone" } }, {}).join(), /isn’t on the page/);
  assert.match(nameProblems({ home: { "hero-title": "text" } }, now, {}, {}).fresh[0], /hero-text is new/);
  assert.match(problems(now, now, {}, { home: ["hero-title"] })[0], /never used again/);
  assert.match(problems(now, now, { home: { a: "hero-title", b: "hero-title" } }, {})[0], /two earlier names/);
  assert.match(problems(now, now, { home: { a: "b", b: "a" } }, {}).join(), /circle/);
  // Words can't become a photograph under the same name, nor under a new one that takes over their edits.
  const photo = { home: { "hero-title": "text", "hero-text": "image", "hero-text-alt": "alt" } };
  assert.match(problems(now, photo, {}, {}).join(), /home\.hero-text held words and now holds a photo/);
  assert.match(problems(old("text"), photo, { home: { "hero-old": "hero-text" } }, {}).join(), /home\.hero-old held words and now holds a photo/);
});

test("the map from the editor's earlier coded names is a record that never changes", () => {
  const coded = codedNames();
  assert.equal(coded.length, 487);
  assert.equal(createHash("sha256").update(coded.join("\n")).digest("hex"), "e292a37c869779952daa1a65039ef6a941ca33b29d08e5c1797ae402781e3de6");
  for (const [page, names] of Object.entries(RENAMED)) {
    const today = new Set(PAGES[page].fields.map(field => field.id));
    for (const old of Object.keys(names)) assert.ok(today.has(currentName(page, old)), page + " " + old);
  }
  for (const [page, { fields }] of Object.entries(PAGES)) for (const { id } of fields) {
    assert.ok(!codedKey.test(id), page + "." + id + " is a readable name");
    assert.equal(currentName(page, firstName(page, id)), id);
  }
});

test("the check stops for a missing, repeated, misplaced or invalid name, or one the editor would never offer", async t => {
  const work = await mkdtemp(join(tmpdir(), "strangers-names-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  for (const path of ["scripts/consumer-editor-inventory.py", "scripts/editor-names-check.mjs", "scripts/editor-names.json", "public/consumer-preview", "package.json"]) {
    await cp(join(ROOT, path), join(work, path), { recursive: true });
  }
  const python = (...options) => spawnSync("python3", [join(work, "scripts/consumer-editor-inventory.py"), ...options], { encoding: "utf8" });
  const add = () => spawnSync(process.execPath, [join(work, "scripts/editor-names-check.mjs"), "--add"], { encoding: "utf8" });
  const check = () => python("--check");
  assert.equal(check().status, 0);
  const home = join(work, "public/consumer-preview/index.html"), about = join(work, "public/consumer-preview/about/index.html");
  const inventory = join(work, "public/consumer-preview/assets/editor-inventory.js"), register = join(work, "scripts/editor-names.json");
  const original = await readFile(home, "utf8"), originalAbout = await readFile(about, "utf8");
  const originalInventory = await readFile(inventory, "utf8"), originalRegister = await readFile(register, "utf8");
  async function problem(change, expected, run = check) {
    const changed = change(original);
    assert.notEqual(changed, original);
    await writeFile(home, changed);
    const result = run();
    assert.equal(result.status, 1, String(change));
    assert.match(result.stderr, expected);
    await writeFile(home, original);
  }
  await problem(html => html.replace(' data-edit="home.hero-text"', ""), /home: <p> .* has no name/);
  await problem(html => html.replace('data-edit="home.hero-text"', 'data-edit="home.hero-title"'), /"home\.hero-title" is used 2 times/);
  await problem(html => html.replace('data-edit="home.hero-text"', 'data-edit="Hero text"'), /"Hero text" isn't a valid name/);
  await problem(html => html.replace('data-edit="home.hero-text"', 'data-edit="shop.hero-text"'), /isn't a valid name for this page/);
  await problem(html => html.replace('data-edit="home.hero-text"', 'data-edit="home.hero-shop-link"'), /two places would both save as "hero-shop-link"/);
  await problem(html => html.replace('data-edit="home.hero-text"', 'data-edit="home.hero-subtitle"'), /inventory is stale/);
  await problem(html => html.replace('data-edit="home.section-hero"', ""), /section hero appears 0 times/);
  const section = /(<\w+[^>]*data-edit="home\.section-visit"[^>]*>)/;
  for (const [html, tag] of [["<div>Fresh words</div>", "div"], ["<div><span>Fresh words</span></div>", "span"], ['<div>Fresh words <a href="/about/" data-edit="home.fresh-action">a link</a></div>', "div"]]) {
    await problem(page => page.replace(section, "$1" + html), new RegExp(`home: <${tag}> 'Fresh words.* has no name`));
  }

  // Both steps of the guide, with the list of places made again first.
  const guide = () => { assert.equal(python().status, 0); return add(); };
  await problem(html => html.replace(section, '$1<div role="status"><p data-edit="home.lost-words">Lost</p></div>'), /index\.html: "home\.lost-words" is on the page, but the editor doesn’t offer it/, guide);
  await problem(html => html.replace("</main>", '</main><p data-edit="home.outside-words">Outside</p>'), /"home\.outside-words" is on the page, but the editor doesn’t offer it/, guide);
  await problem(html => html.replace(/<p([^>]*data-edit="home\.hero-text"[^>]*)>[^<]*<\/p>/, '<img src="/consumer-preview/assets/cup.webp" alt=""$1>'), /home\.hero-text held words and now holds a photo/, guide);
  assert.equal(await readFile(register, "utf8"), originalRegister, "--add records nothing while something else needs attention");
  await writeFile(home, original.replace(section, '$1<div data-edit="home.fresh-words">Fresh words</div>'));
  assert.equal(guide().status, 0, "and does once it's right");
  assert.equal(JSON.parse(await readFile(register, "utf8")).home["fresh-words"], "text");
  await writeFile(home, original);
  await writeFile(inventory, originalInventory);

  await writeFile(about, originalAbout.replace(' data-edit="shared.footer-name"', ""));
  assert.match(check().stderr, /about: "shared\.footer-name" is in the home page's header or footer but not this one's/);
});

test("every name drawn by the shop is one the editor knows, used once on its page, and every place is drawn somewhere", async () => {
  const known = new Set(), sections = new Set(), seen = new Set();
  for (const [key, page] of Object.entries(PAGES)) {
    for (const field of page.fields) known.add(field.place);
    for (const section of page.sections) sections.add(/^\[data-edit="(.+)"\]$/.exec(section.selector)[1]);
  }
  function read(where, html, whole = true) {
    const names = [...html.matchAll(/ data-edit="([^"]*)"/g)].map(match => match[1]);
    if (whole) assert.deepEqual(names.filter((name, i) => names.indexOf(name) !== i), [], where + " repeats a name");
    for (const name of names) {
      const place = name.replace(/@[a-z0-9]+(?:-[a-z0-9]+)*$/, "");
      assert.ok(known.has(place) || sections.has(place), where + ": " + name);
      seen.add(place);
    }
    return names;
  }
  const states = { finder: ["brew", "taste", "match"], cart: ["items", "empty"], account: ["login", "register", "forgot", "reset", "setup", "orders", "details"],
    checkout: ["delivery", "collection", "express", "review", "processing", "recovery", "confirmation", "empty"] };
  const header = PAGES.shared.fields.map(field => field.place);
  for (const scope of Object.keys(PAGES).filter(key => key !== "shared")) for (const state of states[scope] ?? [""]) {
    const response = await fixture.request(admin, `${editorPath}/canvas?page=${encodeURIComponent(scope)}&state=${state}`, "GET", undefined, fixture.cookie);
    const names = read(scope + " " + state, await response.text());
    for (const place of header) assert.ok(names.includes(place), scope + " has " + place);
  }
  for (const [scope, markup] of await viewsWithNoSample()) read("another view of " + scope, markup);
  assert.deepEqual([...known, ...sections].filter(place => !seen.has(place)), []);
});

test("a design saved under earlier names reads as the same design, and back again, without losing anything", () => {
  const saved = doc(Object.fromEntries(Object.keys(PAGES).map(key => [key, { fields: filedTheOldWay(key, editsFor(key)) }])));
  const before = JSON.stringify(saved);
  const named = namedDocument(saved);
  assert.equal(JSON.stringify(saved), before, "what was saved isn't touched");
  for (const key of Object.keys(PAGES)) {
    assert.deepEqual(named.pages[key], { fields: editsFor(key) }, key);
    assert.deepEqual(Object.keys(named.pages[key].fields), PAGES[key].fields.map(field => field.id), key + " keeps its order");
  }
  assert.deepEqual(namedDocument(named), named);
  assert.equal(JSON.stringify(documentBeforeNames(named)), before);
  assert.deepEqual(validateDocument({ ...saved, pages: { home: saved.pages.home } }).pages.home, named.pages.home);
});

test("an edit with no place, or a second one for the same place, is kept apart and never put on the page", () => {
  const saved = doc({
    home: { theme: "oat", fields: { "text-dccb6dfc47de": "Earlier words", "hero-text": "Today's words", "text-ffffffffffff": "From an unknown place", "hero-title": "Title" } },
    account: { fields: { "text-598be641325f": "Good morning", "login-heading": "Hello" } },
    "product:bom-jesus": { fields: { "gallery-9": "media:" + uuid, "product-title": "Bom" } },
    "product:retired-coffee": { fields: { "product-title": "Gone but kept", "provenance-value-1": "Minas Gerais" } },
  });
  const named = namedDocument(saved);
  assert.deepEqual(named.pages.home, { theme: "oat", fields: { "hero-text": "Today's words", "hero-title": "Title" },
    unplaced: { "text-dccb6dfc47de~1": "Earlier words", "text-ffffffffffff": "From an unknown place" } });
  assert.deepEqual(named.pages.account.unplaced, { "text-598be641325f": "Good morning" });
  assert.deepEqual(named.pages["product:bom-jesus"].unplaced, { "gallery-9": "media:" + uuid });
  assert.deepEqual(named.pages["product:retired-coffee"].unplaced, { "provenance-value-1": "Minas Gerais" });
  assert.deepEqual(validateDocument(named), named);
  assert.deepEqual(referencedMedia(named), [uuid], "a kept photograph can't be deleted from the library");
  assert.ok(!JSON.stringify(placedDocument(named)).includes("unplaced"));
  assert.deepEqual(documentBeforeNames(named).pages.account.fields, { "login-heading": "Hello", "text-598be641325f": "Good morning" });
  // The first filing has room for one edit a place. The other is kept beside it, and both come back.
  assert.deepEqual(documentBeforeNames(named).pages.home.fields, { "text-dccb6dfc47de": "Today's words", "hero-title": "Title", "text-ffffffffffff": "From an unknown place" });
  assert.deepEqual(spareEdits(named), { home: { "text-dccb6dfc47de~1": "Earlier words" } });
  assert.deepEqual(namedDocument(documentBeforeNames(named), spareEdits(named)), named);
  // A place that's put back to its original words doesn't take the other edit instead.
  const cleared = structuredClone(named);
  delete cleared.pages.home.fields["hero-text"];
  assert.deepEqual(namedDocument(documentBeforeNames(cleared), spareEdits(cleared)).pages.home.fields, { "hero-title": "Title" });
  // A tab that dropped a whole page still keeps the edits that had no place on it.
  assert.deepEqual(keepUnplaced(named, doc({})).pages.account, { unplaced: { "text-598be641325f": "Good morning" } });
  assert.deepEqual(keepUnplaced(named, doc({ account: { unplaced: { "text-598be641325f": "Another" } } })).pages.account,
    { unplaced: { "text-598be641325f": "Another", "text-598be641325f~1": "Good morning" } }, "nor is either of two under one name");
});

test("names in a request are checked, and what's saved is only ever text", () => {
  for (const id of ["text-ffffffffffff", "hero-title\"]", "constructor", "", "home.hero-title", "section-hero"]) {
    assert.throws(() => validateDocument(doc({ home: { fields: { [id]: "x" } } })), /Unknown content field/, id);
  }
  assert.throws(() => validateDocument(JSON.parse('{"schema":1,"theme":"heritage","pages":{"home":{"fields":{"__proto__":"x"}}}}')), TypeError);
  assert.throws(() => validateDocument(doc({ home: { unplaced: { "<b>": "x" } } })), TypeError);
  assert.throws(() => validateDocument(doc({ home: { unplaced: { "old-words": { a: 1 } } } })), TypeError);
  assert.throws(() => validateDocument(doc({ home: { fields: { "link-21858a6b4b7c": "javascript:alert(1)" } } })), TypeError, "earlier names get the same checks");
  assert.equal(validateDocument(doc({ home: { fields: { "text-dccb6dfc47de": nasty } } })).pages.home.fields["hero-text"], nasty);
});

test("designs left by the earlier version open, publish, restore and can go back to it", async () => {
  const draft = doc({ home: { fields: { "text-dccb6dfc47de": "Draft words", "hero-title": "Draft title" } }, account: { fields: { "text-598be641325f": "Good morning" } } });
  const published = doc({ home: { fields: { "text-dccb6dfc47de": nasty, "link-21858a6b4b7c": "/contact/" } }, shared: { fields: { announcement: "Open today" } } });
  await rows.leaveOldDesign(draft, published);
  const storedRelease = await rows.release(6);

  const opened = await opens(api());
  assert.deepEqual([opened.revision, opened.publishedRevision, opened.hasUnpublishedChanges], [7, 6, true]);
  assert.deepEqual(opened.pages, { home: { fields: { "hero-text": "Draft words", "hero-title": "Draft title" } } });
  assert.deepEqual(opened.unplaced, { account: { "text-598be641325f": "Good morning" } });
  assert.deepEqual(namedDocument((await expect(api("/published"))).document).pages.home.fields, { "hero-text": nasty, "hero-shop-link": "/contact/" });
  assert.equal((await rows.state()).draft, JSON.stringify(draft), "opening the editor writes nothing");
  assert.deepEqual(await rows.run("SELECT * FROM spare_edits"), []);
  const live = await fixture.request(retail, "/").then(response => response.text());
  assert.ok(live.includes('data-edit="home.hero-text">&lt;/script&gt;&lt;script&gt;window.changedByAnEdit=1'), "the published edit is on the page as words");
  assert.ok(!live.includes("<script>window.changedByAnEdit"), "and never as HTML");

  // Two tabs: the second save is refused, and nothing of the first is lost.
  const next = doc(structuredClone(opened.pages));
  next.pages.home.fields["hero-text"] = "Saved by name";
  next.pages.home.unplaced = { "made-up": "Not allowed in" };
  assert.equal((await expect(api("", "PUT", { revision: 6, document: next }), 409)).code, "editor_conflict");
  const saved = await opens(api("", "PUT", { revision: 7, document: next }));
  assert.equal(saved.revision, 8);
  assert.deepEqual(saved.pages, { home: { fields: { "hero-text": "Saved by name", "hero-title": "Draft title" } } });
  assert.deepEqual(saved.unplaced, opened.unplaced);
  assert.equal((await expect(api("", "PUT", { revision: 7, document: opened.draft }), 409)).code, "editor_conflict");
  assert.equal((await expect(api("/publish", "POST", { revision: 7 }), 409)).code, "editor_conflict");
  assert.equal((await expect(api("/restore", "POST", { revision: 7, version: 6 }), 409)).code, "editor_conflict");
  assert.match((await expect(api("", "PUT", { revision: 8, document: doc({ home: { fields: { nonsense: "x" } } }) }), 400)).message, /Unknown content field/);

  assert.deepEqual(JSON.parse((await rows.state()).draft), doc({ home: { fields: { "text-dccb6dfc47de": "Saved by name", "hero-title": "Draft title" } },
    account: { fields: { "text-598be641325f": "Good morning" } } }), "still filed so the version of the site before names can read it");

  const release = await expect(api("/publish", "POST", { revision: 8 }));
  assert.equal(release.hasUnpublishedChanges, false);
  assert.equal(await rows.release(6), storedRelease, "an earlier published version is never rewritten");
  assert.equal(await rows.release(release.publishedRevision), (await rows.state()).draft);
  const page = await fixture.request(retail, "/").then(response => response.text());
  assert.ok(page.includes('data-edit="home.hero-text">Saved by name<'));
  assert.ok(!(await fixture.request(retail, "/account/").then(response => response.text())).includes("Good morning"), "an edit with no place is never sent to customers");

  const back = await opens(api("/restore", "POST", { revision: release.revision, version: 6 }));
  assert.deepEqual(back.pages.home.fields, { "hero-text": nasty, "hero-shop-link": "/contact/" });
  assert.deepEqual(back.unplaced, { account: { "text-598be641325f": "Good morning" } });
  assert.equal(back.hasUnpublishedChanges, true);
  const again = await expect(api("/restore", "POST", { revision: back.revision, version: release.publishedRevision }));
  assert.equal(again.hasUnpublishedChanges, false);

  // Going back to the earlier version of the site, saving there, then coming forward again.
  const { revision } = await rows.state();
  await rows.run("UPDATE editor_state SET revision=?,draft=? WHERE id=1", revision + 1, JSON.stringify(doc({ home: { fields: { "text-dccb6dfc47de": "Saved while back" } } })));
  assert.deepEqual((await opens(api())).pages, { home: { fields: { "hero-text": "Saved while back" } } });
});

test("a tab left open from before names is answered in its own filing, so it can keep saving", async () => {
  await rows.leaveOldDesign(doc({ home: { fields: { "text-dccb6dfc47de": "Before", "hero-title": "Title" } }, account: { fields: { "text-598be641325f": "Good morning" } } }));
  let state = await expect(api());
  // That version refuses a page setting or a name it doesn't know, so nothing new can be in what it's sent.
  const known = reply => {
    for (const page of Object.values(reply.draft.pages)) {
      assert.deepEqual(Object.keys(page), ["fields"]);
      for (const id of Object.keys(page.fields)) assert.ok(id === "hero-title" || codedKey.test(id), id);
    }
    return reply;
  };
  for (const words of ["First edit", "Second edit"]) {
    const document = structuredClone(known(state).draft);
    document.pages.home.fields["text-dccb6dfc47de"] = words;
    state = known(await expect(api("", "PUT", { revision: state.revision, document })));
    assert.equal(state.draft.pages.home.fields["text-dccb6dfc47de"], words);
  }
  state = known(await expect(api("/publish", "POST", { revision: state.revision })));
  assert.equal((await expect(api("/published"))).document.pages.home.fields["text-dccb6dfc47de"], "Second edit");
  known(await expect(api("/restore", "POST", { revision: state.revision, version: 6 })));
  assert.deepEqual((await expect(api())).unplaced, { account: { "text-598be641325f": "Good morning" } });
});

test("a save with two edits for one place keeps the second, and only Remove takes a kept edit away", async () => {
  const { media } = await expect(api("/media", "POST", { name: "Old.png", type: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGNkYPjPwMDAxMDAgKAAEkIBBfDTKTsAAAAASUVORK5CYII=" }), 201);
  await rows.leaveOldDesign(doc({ home: { fields: { "text-dccb6dfc47de": "v0", "text-ffffffffffff": "media:" + media.id } }, account: { fields: { "text-598be641325f": "Good morning" } } }));
  const both = { "hero-text": "v0", "text-dccb6dfc47de": "newer edit" };
  let state = await opens(api("", "PUT", { revision: 7, document: doc({ home: { fields: both } }) }));
  assert.deepEqual(state.pages, { home: { fields: { "hero-text": "v0" } } });
  const kept = { "text-dccb6dfc47de~1": "newer edit", "text-ffffffffffff": "media:" + media.id };
  assert.deepEqual(state.unplaced.home, kept);
  assert.deepEqual((await opens(api("", "PUT", { revision: state.revision, document: doc({ home: { fields: both } }) }))).unplaced.home, kept, "sending it again adds nothing");
  const deletePhoto = () => fixture.request(admin, editorPath + "/media/" + media.id, "DELETE", undefined, fixture.cookie, { origin: admin });
  assert.equal((await expect(deletePhoto(), 409)).code, "editor_media_referenced");

  // Ordinary saves never drop one, publishing doesn't either, and customers are never sent any.
  state = await opens(api());
  state = await opens(api("", "PUT", { revision: state.revision, document: doc({}) }));
  assert.deepEqual([state.pages, state.unplaced], [{}, { home: kept, account: { "text-598be641325f": "Good morning" } }]);
  state = await opens(api("/publish", "POST", { revision: state.revision }));
  assert.equal(state.hasUnpublishedChanges, false);
  assert.ok(!(await fixture.request(retail, "/").then(response => response.text())).includes("newer edit"));

  const remove = (page, name, revision = state.revision) => api("/remove-unplaced", "POST", { revision, page, name });
  assert.equal((await expect(remove("home", "text-ffffffffffff", state.revision - 1), 409)).code, "editor_conflict");
  for (const [page, name] of [["home", "hero-text"], ["home", "constructor"], ["__proto__", "x"], ["shop", "x"], [null, null]]) await expect(remove(page, name), 404);
  assert.equal((await fixture.request(admin, editorPath + "/remove-unplaced", "POST", { revision: state.revision, page: "home", name: "text-ffffffffffff" })).status, 401);
  for (const [page, name] of [["home", "text-dccb6dfc47de~1"], ["home", "text-ffffffffffff"], ["account", "text-598be641325f"]]) {
    state = await opens(remove(page, name));
    assert.equal(state.unplaced[page]?.[name], undefined);
    assert.equal(state.hasUnpublishedChanges, false, "customers saw none of them");
    await expect(remove(page, name), 404);
  }
  assert.deepEqual(state.unplaced, {});
  assert.deepEqual(JSON.parse((await rows.state()).draft), doc({}));
});

test("going back from a later release that renames and adds places, saving there, and going forward again loses nothing", async t => {
  const project = await laterRelease();
  t.after(project.remove);
  const later = await startEditorFixture({ root: project.root, buildOptions: { plugins: [savedRowsPlugin] } });
  t.after(() => later.stop());
  const laterRows = await savedRows(later);
  const model = await import(pathToFileURL(join(project.root, "public/consumer-preview/assets/editor-model.js")));
  const laterApi = (path = "", method = "GET", body) => later.request(admin, editorPath + path, method, body, later.cookie);
  const page = async (site, path) => (await site.request(retail, path)).text();

  // The later release: "intro-text" is now "opening-words", and "new-words" is new. Both are edited and published.
  await laterRows.leaveOldDesign(doc({ about: { fields: { "text-80d19d43c369": "Before either" } } }));
  let state = await expect(laterApi("", "PUT", { revision: 7, document: doc({ about: { fields: { "opening-words": "Our saved intro", "intro-text": "A second edit", "new-words": "Words for the new place" } } }) }));
  const spare = { "intro-text~1": "A second edit" };
  assert.deepEqual(state.unplaced, { about: spare });
  state = await expect(laterApi("/publish", "POST", { revision: state.revision }));
  assert.match(await page(later, "/about/"), /data-edit="about\.opening-words">Our saved intro</);

  // This release, given the same rows.
  await laterRows.moveTo(rows);
  assert.match(await page(fixture, "/about/"), /data-edit="about\.intro-text">Our saved intro</, "still on the shop, with nobody doing anything");
  let opened = await opens(api());
  assert.deepEqual(opened.pages.about.fields, { "intro-text": "Our saved intro" });
  assert.deepEqual(opened.unplaced, { about: { "new-words": "Words for the new place", ...spare } });
  assert.equal(opened.hasUnpublishedChanges, false);
  const changed = doc({ ...opened.pages, home: { fields: { "hero-title": "Changed while back" } } });
  opened = await opens(api("", "PUT", { revision: opened.revision, document: changed }));
  opened = await opens(api("/publish", "POST", { revision: opened.revision }));
  assert.deepEqual(JSON.parse((await rows.state()).draft).pages.about.fields, { "text-80d19d43c369": "Our saved intro", "new-words": "Words for the new place" });

  // Forward again.
  await rows.moveTo(laterRows);
  state = await expect(laterApi());
  assert.deepEqual(model.namedDocument(state.draft).pages, { about: { fields: { "opening-words": "Our saved intro", "new-words": "Words for the new place" } },
    home: { fields: { "hero-title": "Changed while back" } } });
  assert.deepEqual(state.unplaced, { about: spare });
  const live = await page(later, "/about/");
  assert.match(live, /data-edit="about\.opening-words">Our saved intro</);
  assert.match(live, /data-edit="about\.new-words">Words for the new place</);

  // A tab left open on this release, over the later one, sends back every edit, even one it has no place for.
  const document = documentBeforeNames(validateDocument(namedDocument(state.draft)));
  document.pages.about.fields["text-80d19d43c369"] = "From the open tab";
  state = await expect(laterApi("", "PUT", { revision: state.revision, document }));
  assert.deepEqual(model.namedDocument(state.draft).pages.about.fields, { "opening-words": "From the open tab", "new-words": "Words for the new place" });
});
