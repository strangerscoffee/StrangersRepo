// Runs one copy of the project on this machine for the picture check: every address on one Worker, made-up data, a
// clock that stands still and "random" numbers that come out the same each time. Nothing leaves the machine: requests
// to outside services are answered here (outside.mjs).
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startEditorFixture } from "../../test/editor-integration-fixture.mjs";
import { PICTURE_TIME } from "./clock.mjs";
import { answerOutside } from "./outside.mjs";
import { seed } from "./seed.mjs";

export const HOSTS = {
  diary: "https://staffstrangerscoffee.com",
  rota: "https://rota.staffstrangerscoffee.com",
  admin: "https://admin.staffstrangerscoffee.com",
  wholesale: "https://strangerscoffee.trade",
  shop: "https://preview.staffstrangerscoffee.com",
};

/** Pictures come from their own copy of the project, so files being edited meanwhile can't change a run halfway.
 * ref: photograph a committed version ("HEAD", "origin/main"); without one, the files as they are now. */
export function copyProject(root, ref) {
  const folder = mkdtempSync(join(tmpdir(), "strangers-pictures-"));
  if (ref) {
    const archive = execFileSync("git", ["-C", root, "archive", "--format=tar", ref, "public", "src", "package.json", "tsconfig.json"], { maxBuffer: 1024 ** 3 });
    execFileSync("tar", ["-x", "-C", folder], { input: archive });
  } else {
    for (const name of ["public", "src", "package.json", "tsconfig.json"]) {
      cpSync(join(root, name), join(folder, name), { recursive: true, filter: (from) => !/[\\/]\.?_releases(-build)?$/.test(from) });
    }
  }
  const modules = join(root, "node_modules");
  if (existsSync(modules)) symlinkSync(resolve(modules), join(folder, "node_modules"), "dir");
  return { folder, remove: () => rmSync(folder, { recursive: true, force: true }) };
}

// Runs before any of the Worker's own code. The seed moves the clock with x-picture-now, so records have sensible
// ages; the pages then all see PICTURE_TIME.
// In a block of its own, so its names never clash with the Worker's.
const steady = `{
const RealDate = Date;
globalThis.pictureNow = ${PICTURE_TIME};
globalThis.Date = class Date extends RealDate {
  constructor(...parts) { if (parts.length) super(...parts); else super(globalThis.pictureNow); }
  static now() { return globalThis.pictureNow; }
};
let step = 20261110;
const nextByte = () => {
  step = step + 0x6D2B79F5 | 0;
  let n = Math.imul(step ^ step >>> 15, 1 | step);
  n = n + Math.imul(n ^ n >>> 7, 61 | n) ^ n;
  return (n ^ n >>> 14) & 255;
};
const fill = view => { const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength); for (let i = 0; i < bytes.length; i++) bytes[i] = nextByte(); return view; };
Object.defineProperty(crypto, "getRandomValues", { configurable: true, value: fill });
Object.defineProperty(crypto, "randomUUID", { configurable: true, value: () => {
  const bytes = fill(new Uint8Array(16)); bytes[6] = bytes[6] & 15 | 64; bytes[8] = bytes[8] & 63 | 128;
  const hex = [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
} });
}`;
const entry = `
import site from "./src/index.ts";
export * from "./src/index.ts";
// The database has its own clock: give it the same fixed time. Table and trigger definitions stay as written.
const fixed = sql => /^\\s*(CREATE|DROP|ALTER)\\b/i.test(sql) ? sql : sql
  .replace(/unixepoch\\(\\)/g, "unixepoch('now')")
  .replace(/'now'/g, "'" + new Date().toISOString().replace("T", " ").replace("Z", "") + "'");
let steadyEnv;
const withSteadyClock = env => steadyEnv ??= { ...env, DB: new Proxy(env.DB, { get(db, name) {
  if (name === "prepare") return sql => db.prepare(fixed(sql));
  const value = db[name];
  return typeof value === "function" ? value.bind(db) : value;
} }) };
export default { ...site, fetch(request, env, ctx) {
  const now = request.headers.get("x-picture-now");
  if (now) globalThis.pictureNow = Number(now);
  return site.fetch(request, withSteadyClock(env), ctx);
} };
`;

/** Start the site from a folder and fill it with the made-up records. */
export async function startSite(folder) {
  const { products } = await import(pathToFileURL(join(folder, "public/consumer-preview/assets/products.js")).href);
  const text = (value) => ({ type: "text", value });
  const fixture = await startEditorFixture({
    root: folder, setupAdmin: false, outbound: (request) => answerOutside(request, products),
    buildOptions: { entryPoints: undefined, stdin: { contents: entry, resolveDir: folder, sourcefile: "picture-entry.js", loader: "js" }, banner: { js: steady } },
    bindings: { ROTA_HOST: text(new URL(HOSTS.rota).host), WRITE_LIMIT_PER_15_MIN: text("100000") },
  });
  try {
    return { ...fixture, ...await seed(fixture, HOSTS, PICTURE_TIME) };
  } catch (error) {
    await fixture.stop();
    throw error;
  }
}
