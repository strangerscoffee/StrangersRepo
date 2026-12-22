# Shop editor: fixed names

Every word, link and photograph an admin can edit in the shop preview has one fixed name, in its HTML:

```html
<h1 data-edit="home.hero-title">Norwich coffee roasters</h1>
```

Saved edits are found by that name and nothing else. Pages can be reordered, wrapped in new elements or given other tags, and every saved edit still shows.

## The names

- `<page>.<name>`: `home`, `shop`, `about`, `guides`, `product` and so on. Every coffee and gift page uses the `product.` names.
- `shared.<name>` is the header and footer. They're the same on every page.
- A link has its words as `<name>` and its address as `<name>-link`; a photo's description is `<name>-alt`. One attribute covers both.
- A place shown more than once on a page keeps its name and adds an ending: `shared.header-shop@menu`. An edit changes them all.
- `<page>.section-<id>` is a section that can be moved, hidden or styled.

Names say what the thing is, not where it sits: `visit-photo`, never `photo-3`.

## Changing a page

Move, wrap or restyle anything, and keep its `data-edit`. Then:

| Change | What to do |
|---|---|
| New place | Add `data-edit`, then run the two commands below |
| New name | Change it on the page and add `'old-name': 'new-name'` at the end of its page in `RENAMED` (`public/consumer-preview/assets/editor-names.js`) |
| Place removed | Add its name to `RETIRED` in the same file |
| Words become a photo, or the other way round | It's a new place: a new name, with the old one in `RETIRED` |

```sh
python3 scripts/consumer-editor-inventory.py
node scripts/editor-names-check.mjs --add
```

The first reads the pages into `editor-inventory.js`. It stops at words, a link or a photo with no name in any element, a repeated or invalid name, or a header or footer that differs between pages. Words admins aren't meant to edit go in `FIXED_WORDS` in the script.

The second records new names, and what each holds, in `scripts/editor-names.json`. It stops when a recorded name has gone without being listed, when one now holds something else (words, a link, a photo), or when a name is somewhere the editor doesn't offer, such as outside the sections or in a status message. It records nothing until those are put right, never removes a name, and an old name is never used again. Both run in the tests.

**Swapped names can't be detected.** If two places of the same kind exchange names, each shows the other's saved edit and no check stops it. Move the name with its element, and look at the names in the diff.

Names drawn by scripts (finder, cart, checkout, account, product pages) are listed in `editor-model.js`. The tests draw every view and check each name is there once. They don't look for unnamed words in those views.

## Edits saved before names

The editor used to find most places by position, under coded keys such as `text-dccb6dfc47de`. `RENAMED` starts with what each key pointed at on 22 December 2026. It's a record: never edit it or work it out again. Old keys are translated when a design is read, by the editor, the shop and Restore.

Designs are always stored in this first filing: each edit under the first name its place ever had. Every version of the site can read it, and works out its own names as it reads. So going back to an earlier version, saving there and going forward again keeps every edit, and an edit to a place that version doesn't have waits under its own name until the place is back. A published version is never rewritten.

Two limits when going back:

- This covers words, links and photos. A version that doesn't have a section or a page can't save a design that uses it, so never change a section's id, and take care when adding one.
- Versions from before names refuse to save a design with an edit to a place they don't have.

The editor is sent the first filing too, and sends it back (`documentBeforeNames` and `namedDocument`). A tab left open while a new version goes live can carry on saving. `GET /api/admin/consumer/editor` and its save, publish and restore replies have:

- `draft`: the design in the first filing, only with edits that have a place.
- `unplaced`: the rest, by page.

## Edits with no place

An edit whose place is unknown or retired, or a second one for the same place, is kept and never put anywhere else. The editor lists them under "saved edits have no place on the page". Customers never receive them. Second edits are named `<name>~1` and kept in `spare_edits` (`src/consumerEditorStore.ts`), since the first filing has room for one edit a place.

Saving, publishing and restoring never drop one. **Remove** in the list does, after a confirmation (`POST /api/admin/consumer/editor/remove-unplaced {revision, page, name}`). It stays in versions already published, so restoring one of those brings it back.
