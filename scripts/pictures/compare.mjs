// Compares two sets of pictures point by point and writes a page showing what changed.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readPng, writePng } from "./png.mjs";

/** A colour one step out of 256 away is the same to anyone looking (the browser's own rounding); two steps isn't. */
export const ROUNDING = 1;

/** Compare two PNG files' bytes. Returns null when they look the same, else what changed and a picture of where:
 * the page faded to grey, with every changed point in red. */
export function comparePictures(before, after) {
  if (before.equals(after)) return null;
  const a = readPng(before), b = readPng(after);
  const width = Math.max(a.width, b.width), height = Math.max(a.height, b.height);
  const data = Buffer.alloc(width * height * 4, 255);
  let points = 0, left = width, top = height, right = -1, bottom = -1, largest = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const inA = x < a.width && y < a.height, inB = x < b.width && y < b.height;
    const i = (y * a.width + x) * 4, j = (y * b.width + x) * 4, k = (y * width + x) * 4;
    let off = 255;
    if (inA && inB) off = Math.max(Math.abs(a.data[i] - b.data[j]), Math.abs(a.data[i + 1] - b.data[j + 1]), Math.abs(a.data[i + 2] - b.data[j + 2]), Math.abs(a.data[i + 3] - b.data[j + 3]));
    if (off > ROUNDING) {
      points++; largest = Math.max(largest, off);
      if (x < left) left = x; if (x > right) right = x; if (y < top) top = y; if (y > bottom) bottom = y;
      data[k] = 220; data[k + 1] = 0; data[k + 2] = 40;
    } else if (inB) {
      const grey = 200 + Math.round((b.data[j] * 3 + b.data[j + 1] * 6 + b.data[j + 2]) / 10 * 55 / 255);
      data[k] = data[k + 1] = data[k + 2] = grey;
    }
  }
  if (!points) return null;
  return { points, share: points / (width * height), largest, box: { left, top, width: right - left + 1, height: bottom - top + 1 },
    sizeBefore: [a.width, a.height], sizeAfter: [b.width, b.height], picture: () => writePng({ width, height, data }) };
}

const escape = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export function readSet(folder) {
  const file = join(folder, "pictures.json");
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Compare <base>/before with <base>/after, for the pictures `wanted` allows, and write <base>/report/index.html. */
export function compareSets(base, wanted = () => true) {
  const sets = {};
  for (const name of ["before", "after"]) {
    sets[name] = readSet(join(base, name));
    if (!sets[name]) throw new Error(`There are no "${name}" pictures in ${base}. Take them first: npm run pictures -- ${name}`);
  }
  const { before, after } = sets, results = [], warnings = [];
  const report = join(base, "report");
  rmSync(report, { recursive: true, force: true });
  mkdirSync(report, { recursive: true });
  if (before.browser !== after.browser) warnings.push(`The two sets were taken with different browsers (${before.browser} and ${after.browser}), so small differences may only be the browser.`);
  const names = Object.keys(after.pictures).filter(wanted).sort();
  const versions = new Set(names.map((name) => before.pictures[name]?.version).filter(Boolean));
  if (versions.size > 1) warnings.push(`The before pictures come from ${versions.size} different versions of the site (${[...versions].join(", ")}). Take them all again if that isn't what you meant.`);
  for (const name of names) {
    const notes = [];
    for (const [when, set] of Object.entries(sets)) {
      const taken = set.pictures[name];
      if (taken && !taken.steady && !taken.missing) notes.push(`The ${when} picture never settled, so a difference may not be real.`);
      for (const fault of taken?.faults || []) notes.push(`${when === "before" ? "Before" : "After"}: ${fault}`);
    }
    const gaps = Object.entries(sets).filter(([, set]) => set.pictures[name]?.missing).map(([when]) => when);
    if (gaps.length) { results.push({ name, state: "missing", notes: [`There is no ${gaps.join(" or ")} picture, because that run didn't finish or couldn't take it. Take it again.`, ...notes] }); continue; }
    if (!before.pictures[name]) { results.push({ name, state: "new", notes }); copyFileSync(join(base, "after", name + ".png"), join(report, name + ".after.png")); continue; }
    const files = ["before", "after"].map((when) => join(base, when, name + ".png"));
    const change = comparePictures(readFileSync(files[0]), readFileSync(files[1]));
    if (!change) { results.push({ name, state: "same", notes }); continue; }
    copyFileSync(files[0], join(report, name + ".before.png"));
    copyFileSync(files[1], join(report, name + ".after.png"));
    writeFileSync(join(report, name + ".difference.png"), change.picture());
    results.push({ name, state: "changed", notes, change });
  }
  const left = Object.keys(before.pictures).filter((name) => wanted(name) && !after.pictures[name]);
  const file = join(report, "index.html");
  writeFileSync(file, reportPage(results, left, warnings, before, after));
  return { file, results, notRetaken: left, warnings, changed: results.filter((r) => r.state === "changed"), added: results.filter((r) => r.state === "new"), same: results.filter((r) => r.state === "same"), missing: results.filter((r) => r.state === "missing") };
}

export function describeChange({ points, share, largest, box, sizeBefore, sizeAfter }) {
  const size = sizeBefore.join() === sizeAfter.join() ? "" : ` The picture went from ${sizeBefore.join(" × ")} to ${sizeAfter.join(" × ")}.`;
  return `${points.toLocaleString("en-GB")} points changed (${share < 0.0001 ? "under 0.01" : (share * 100).toFixed(2)}%), in an area ${box.width} × ${box.height} starting ${box.left} across and ${box.top} down. Largest colour change: ${largest} of 255.${size}`;
}

function reportPage(results, left, warnings, before, after) {
  const changed = results.filter((r) => r.state === "changed"), added = results.filter((r) => r.state === "new"), same = results.filter((r) => r.state === "same"), missing = results.filter((r) => r.state === "missing");
  const title = changed.length ? `${changed.length} of ${results.length} pictures changed` : missing.length ? `${missing.length} of ${results.length} pictures are missing` : added.length ? "Nothing changed, and there are new pictures" : `All ${results.length} pictures are the same`;
  const words = (name) => name.split("--").map((part) => part.replaceAll("-", " ")).join(" · ");
  const notes = (list) => list.length ? `<ul class="notes">${list.map((n) => `<li>${escape(n)}</li>`).join("")}</ul>` : "";
  const figure = (name, kind, label) => `<figure><figcaption>${label}</figcaption><a href="${escape(name)}.${kind}.png"><img loading="lazy" src="${escape(name)}.${kind}.png" alt="${label}: ${escape(words(name))}"></a></figure>`;
  return `<!DOCTYPE html>
<html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Picture check: ${escape(title)}</title>
<style>
:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;margin:0 auto;max-width:1600px;padding:24px}
h1{font-size:26px;margin:0 0 4px}h2{font-size:18px;margin:32px 0 4px}p{margin:4px 0}
.three{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:12px}figure{margin:0}figcaption{font-weight:600}
img{width:100%;max-height:900px;object-fit:contain;object-position:top;border:1px solid #8886;background:#fff}.notes{color:#a40}
@media (prefers-color-scheme:dark){.notes{color:#fb8}}@media (max-width:700px){.three{grid-template-columns:1fr}}
</style></head><body>
<h1>${escape(title)}</h1>
<p>Before: ${escape(before.version)}. After: ${escape(after.version)}. Browser: ${escape(after.browser)}.</p>
<p>In the difference pictures, every changed point is red. Click a picture to see it full size.</p>
${notes(warnings)}
${missing.map((r) => `<section><h2>${escape(words(r.name))} (missing)</h2>${notes(r.notes)}</section>`).join("\n")}
${changed.map((r) => `<section><h2>${escape(words(r.name))}</h2><p>${escape(describeChange(r.change))}</p>${notes(r.notes)}<div class="three">${figure(r.name, "before", "Before")}${figure(r.name, "after", "After")}${figure(r.name, "difference", "Difference")}</div></section>`).join("\n")}
${added.map((r) => `<section><h2>${escape(words(r.name))} (new)</h2><p>There is no before picture to compare this with.</p>${notes(r.notes)}<div class="three">${figure(r.name, "after", "After")}</div></section>`).join("\n")}
${same.length ? `<details><summary>The same (${same.length})</summary><ul>${same.map((r) => `<li>${escape(words(r.name))}${r.notes.length ? ": " + escape(r.notes.join(" ")) : ""}</li>`).join("")}</ul></details>` : ""}
${left.length ? `<details><summary>Not taken again (${left.length})</summary><ul>${left.map((name) => `<li>${escape(words(name))}</li>`).join("")}</ul></details>` : ""}
</body></html>
`;
}
