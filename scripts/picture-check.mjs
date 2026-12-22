// The picture check: photographs the site's main pages before and after a change and shows exactly what moved.
//
//   npm run pictures -- before      photograph the site as it was (the last version shared with main)
//   npm run pictures -- after       photograph the files as they are now
//   npm run pictures -- compare     compare the two and write a report; ends with an error if anything changed
//   npm run pictures -- list        every page it knows
//
// Choose part of it, because a full run takes a while:
//   --site shop,rota   --page today,wholesale/review   --size phone,ipad,desktop   --mode light,dark
//   --out <folder>     where pictures go (default: strangers-pictures, beside the project)
//   --ref <version>    photograph a committed version instead (a commit, branch or tag)
//   --jobs 3           pages open at once
//
// It runs the site on this machine with made-up records, a clock that stands still and no outside services
// (scripts/pictures/). Two runs of the same version give the same pictures.
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { compareSets, describeChange, readSet } from "./pictures/compare.mjs";
import { MODES, PAGES, pictureName, SITES, SIZES } from "./pictures/pages.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...args) => execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const tryGit = (...args) => { try { return git(...args); } catch { return ""; } };

/** The last version this branch shares with main: the site before the change. */
function versionBefore() {
  for (const main of ["origin/main", "main"]) {
    const shared = tryGit("merge-base", "HEAD", main);
    if (shared) return shared;
  }
  return "HEAD";
}

/** Turn the choices into a list of pictures. Unknown names are refused, so a typing slip never checks nothing. */
export function choose({ site, page, size, mode } = {}) {
  const parts = (value) => value ? value.split(",").map((part) => part.trim()).filter(Boolean) : null;
  const check = (label, chosen, known) => {
    const wrong = chosen?.filter((name) => !known.includes(name));
    if (wrong?.length) throw new Error(`There's no ${label} called ${wrong.join(" or ")}. Choose from: ${known.join(", ")}.`);
  };
  const sites = parts(site), pages = parts(page), sizes = parts(size), modes = parts(mode);
  check("site", sites, SITES); check("size", sizes, Object.keys(SIZES)); check("mode", modes, MODES);
  check("page", pages, [...new Set(PAGES.flatMap((p) => [p.name, `${p.site}/${p.name}`]))]);
  const list = PAGES.filter((p) => (!sites || sites.includes(p.site)) && (!pages || pages.includes(p.name) || pages.includes(`${p.site}/${p.name}`)));
  const chosen = list.flatMap((p) => (sizes || Object.keys(SIZES)).flatMap((s) => (modes || MODES).map((m) => ({ page: p, size: s, mode: m, name: pictureName(p, s, m) }))));
  if (!chosen.length) throw new Error("Those choices leave no pictures to take. Run: npm run pictures -- list");
  return chosen;
}

/** Take one set of pictures. root: the project to photograph; ref: a committed version of it. */
export async function takeSet({ when, base, chosen, root = ROOT, ref, jobs = 3, say = console.log }) {
  const folder = join(base, when);
  const way = relative(ROOT, folder);
  if (!way.startsWith("..") && !isAbsolute(way)) throw new Error("Save the pictures outside the project, so they're never committed.");
  // Loaded here, so comparing pictures needs neither the site nor a browser.
  const [{ copyProject, startSite }, { openBrowser, takePicture }] = await Promise.all([import("./pictures/site.mjs"), import("./pictures/camera.mjs")]);
  const version = ref ? tryGit("rev-parse", "--short=8", ref) || ref : (tryGit("rev-parse", "--short=8", "HEAD") || "these files") + " with the files as they are now";
  // The before set can be built up a part at a time. The after set always starts empty, so old pictures never look new.
  const kept = when === "before" ? readSet(folder)?.pictures : null;
  if (!kept) rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  const copy = copyProject(root, ref);
  let site, browser;
  const stopEarly = () => { copy.remove(); process.exit(130); };
  process.once("SIGINT", stopEarly);
  process.once("SIGTERM", stopEarly);
  try {
    say(`Starting the site (${version}) with made-up records…`);
    // Both are waited for, so if one fails the other is still closed below.
    await Promise.allSettled([startSite(copy.folder).then((started) => { site = started; }), openBrowser().then((opened) => { browser = opened; })])
      .then((both) => { for (const { reason } of both) if (reason) throw reason; });
    const set = { version, browser: "Chromium " + browser.version(), pictures: { ...kept } };
    const queue = [...chosen], total = queue.length;
    let done = 0;
    const save = () => writeFileSync(join(folder, "pictures.json"), JSON.stringify({ ...set, pictures: Object.fromEntries(Object.entries(set.pictures).sort(([a], [b]) => a < b ? -1 : 1)) }, null, 1) + "\n");
    // Each picture counts as missing until it's saved, so a run that stops early can't pass for a finished one.
    for (const { name } of chosen) { set.pictures[name] = { version, missing: true, steady: false, faults: [] }; rmSync(join(folder, name + ".png"), { force: true }); }
    save();
    const worker = async () => {
      for (let next; next = queue.shift();) {
        const { name } = next;
        const take = () => takePicture(browser, site, next.page, next.size, next.mode, folder);
        // A busy computer can make the browser give up on a picture: have one more go before reporting it.
        const { steady, faults, missing } = await take().catch(take).catch((error) => ({ missing: true, steady: false, faults: ["no picture: " + error.message.split("\n")[0]] }));
        set.pictures[name] = { version, steady, faults, ...(missing ? { missing } : {}) };
        save();
        say(`${String(++done).padStart(String(total).length)} of ${total}  ${name}${steady ? "" : "  NEVER SETTLED"}${faults.length ? "  PROBLEM: " + faults.join("; ") : ""}`);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, jobs) }, worker));
    return { folder, taken: chosen.map(({ name }) => ({ name, ...set.pictures[name] })) };
  } finally {
    process.off("SIGINT", stopEarly); process.off("SIGTERM", stopEarly);
    await browser?.close().catch(() => {});
    await site?.stop().catch(() => {});
    copy.remove();
  }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: Object.fromEntries(["site", "page", "size", "mode", "out", "ref", "jobs"].map((name) => [name, { type: "string" }])) });
  const [job] = positionals;
  const base = resolve(values.out || join(ROOT, "..", "strangers-pictures"));
  if (job === "list") {
    for (const site of SITES) console.log(`${site}: ${PAGES.filter((p) => p.site === site).map((p) => p.name).join(", ")}`);
    console.log(`\nSizes: ${Object.entries(SIZES).map(([name, { viewport }]) => `${name} (${viewport.width} × ${viewport.height})`).join(", ")}. Modes: ${MODES.join(", ")}. ${PAGES.length * Object.keys(SIZES).length * MODES.length} pictures in all.`);
    return 0;
  }
  if (job === "before" || job === "after") {
    const jobs = Number(values.jobs || 3);
    if (!Number.isInteger(jobs) || jobs < 1 || jobs > 8) throw new Error("--jobs is a number from 1 to 8.");
    const { folder, taken } = await takeSet({ when: job, base, chosen: choose(values), ref: values.ref || (job === "before" ? versionBefore() : undefined), jobs });
    const troubled = taken.filter((picture) => !picture.steady || picture.faults.length);
    console.log(`\n${taken.length} pictures saved in ${folder}.`);
    if (troubled.length) console.log(`${troubled.length} need a look, because the page had a problem or never settled:\n${troubled.map((p) => "  " + p.name).join("\n")}`);
    if (job === "before") console.log("Next, make your change and run: npm run pictures -- after"); else console.log("Next: npm run pictures -- compare");
    return troubled.length ? 1 : 0;
  }
  if (job === "compare") {
    const names = new Set(choose(values).map(({ name }) => name));
    const { file, changed, added, same, missing, notRetaken, warnings } = compareSets(base, (name) => names.has(name));
    for (const warning of warnings) console.log(warning);
    for (const { name, change } of changed) console.log(`Changed: ${name}\n  ${describeChange(change)}`);
    for (const { name } of added) console.log(`New: ${name}`);
    for (const { name, notes } of missing) console.log(`Missing: ${name}. ${notes.join(" ")}`);
    console.log(`\n${changed.length} changed, ${added.length} new, ${same.length} the same${missing.length ? `, ${missing.length} missing` : ""}${notRetaken.length ? `, ${notRetaken.length} not taken again` : ""}. Report: ${file}`);
    if (!changed.length && !added.length && !same.length && !missing.length) throw new Error("There was nothing to compare.");
    return changed.length || added.length || missing.length ? 1 : 0;
  }
  throw new Error("Say which: before, after, compare or list. For example: npm run pictures -- before --site shop");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The local site's background work can outlive it, so end explicitly.
  main().then((code) => process.exit(code), (error) => { console.error(error.message); process.exit(2); });
}
