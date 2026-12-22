// The picture check on one real page (the staff sign-in): the same site photographed twice gives the same picture,
// and a one-pixel move and a small colour change in a temporary copy are both caught.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { choose, takeSet } from "../scripts/picture-check.mjs";
import { compareSets } from "../scripts/pictures/compare.mjs";
import { copyProject } from "../scripts/pictures/site.mjs";

test("two runs match, and a one-pixel move and a small colour change don't get past", { timeout: 180000 }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), "picture-check-")), copy = copyProject(resolve(import.meta.dirname, ".."));
  t.after(() => { copy.remove(); rmSync(base, { recursive: true, force: true }); });
  const chosen = choose({ page: "staff/sign-in", size: "phone", mode: "light" });
  const take = async (when) => {
    const { taken } = await takeSet({ when, base, chosen, root: copy.folder, jobs: 1, say() {} });
    assert.deepEqual(taken.map(({ steady, faults }) => [steady, faults]), [[true, []]]);
  };
  await take("before");
  await take("after");
  assert.equal(compareSets(base).same.length, 1, "nothing changed");

  const styles = join(copy.folder, "public/theme.css");
  appendFileSync(styles, "\n#username { position: relative; left: 1px; }\n");
  await take("after");
  const [moved] = compareSets(base).changed;
  assert.ok(moved, "a one-pixel move is caught");
  assert.ok(moved.change.box.height < 80, "and only around the box that moved");

  appendFileSync(styles, "\n#username { left: 0; background-color: #fcfcff !important; }\n");
  await take("after");
  const [tinted] = compareSets(base).changed;
  assert.ok(tinted, "a small colour change is caught");
  assert.ok(tinted.change.largest < 20, `it was a small one (${tinted.change.largest} of 255)`);
});
