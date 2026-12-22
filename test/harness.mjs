// Starts `wrangler dev` on a fresh local D1/R2 (in a temp dir) for the tests.
import { spawn, execFile, execFileSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createServer } from "node:net";
import { DatabaseSync } from "node:sqlite";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** wrangler.jsonc without bindings that only exist on Cloudflare (Workers AI has no local simulator, so Wrangler's
 *  test harness would try to sign in to Cloudflare for it). Email orders tests stand in for the AI themselves. */
export function localConfig() {
  const file = ".wrangler.test-local.jsonc";
  const text = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8").replace(/^\s*"ai":\s*\{[^}]*\},?\s*$/m, "");
  writeFileSync(join(ROOT, file), text);
  return file;
}
export const SETUP_CODE = "test-setup-code-0123456789abcdef0123456789abcdef";
const WRANGLER = join(ROOT, "node_modules", ".bin", "wrangler");
const execFileAsync = promisify(execFile);

function freePort() {
  return new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

export async function startServer({ writeLimit, preSql, scheduled, vars = {}, host, config, readyPath = config ? "/shop/" : "/robots.txt", readyStatus } = {}) {
  const state = mkdtempSync(join(tmpdir(), "kitchen-diary-test-"));
  // Optional SQL to run on the empty local database before the Worker starts (e.g. an older schema).
  if (preSql) {
    execFileSync(WRANGLER, ["d1", "execute", "kitchen-diary", "--local", "--persist-to", state, "--command", preSql], {
      cwd: ROOT, stdio: "pipe", env: { ...process.env, CI: "1" },
    });
  }
  // A released ephemeral port can be claimed by another concurrent fixture before Wrangler binds it.
  // Retry only a confirmed bind collision; application errors and failed assertions are never retried.
  for (let attempt = 0; attempt < 3; attempt++) {
    const port = await freePort();
    // Let the OS allocate the inspector socket too: parallel Workers must not race for 9229.
    const args = ["dev", "--local", "--port", String(port), "--inspector-port", "0", "--ip", "127.0.0.1", "--persist-to", state,
      "--show-interactive-dev-session=false"];
    if (config) args.push("--config", config);
    else args.push("--var", `SETUP_CODE:${SETUP_CODE}`);
    if (host) args.push("--host", host);
    if (writeLimit) args.push("--var", `WRITE_LIMIT_PER_15_MIN:${writeLimit}`);
    // Wholesale tests place small orders: the 6 kg minimum is off unless a test sets WHOLESALE_MINIMUM_ORDER_GRAMS.
    // The admin section's own address is for the real site: here it's at /admin on the diary's (unless a test sets it).
    const defaults = config ? {} : { ADMIN_HOST: "", PREVIEW_HOST: "", WHOLESALE_MINIMUM_ORDER_GRAMS: "0", WHOLESALE_ROYAL_MAIL_PUBLIC_TRACKING: "no" };
    for (const [k, v] of Object.entries({ ...defaults, ...(typeof vars === "function" ? vars({ port, base: `http://127.0.0.1:${port}` }) : vars) })) args.push("--var", `${k}:${v}`);
    if (scheduled) args.push("--test-scheduled"); // GET /__scheduled runs the Worker's scheduled() handler
    const proc = spawn(WRANGLER, args, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" } });
    let log = "";
    proc.stdout.on("data", (d) => (log += d));
    proc.stderr.on("data", (d) => (log += d));
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 60000;
    try {
      for (;;) {
        if (/Address already in use/i.test(log)) throw new Error("wrangler dev port collision:\n" + log);
        if (proc.exitCode != null) throw new Error("wrangler dev exited:\n" + log);
        // Do not mistake the process that stole the port for this fixture.
        if (/Ready on https?:\/\//.test(log)) try {
          const r = await fetch(base + readyPath);
          if (readyStatus === undefined ? r.ok : r.status === readyStatus) break;
        } catch {}
        if (Date.now() > deadline) throw new Error("wrangler dev didn't start:\n" + log);
        await new Promise((r) => setTimeout(r, 300));
      }
    } catch (error) {
      if (proc.exitCode == null) {
        proc.kill("SIGINT");
        await new Promise(resolve => proc.exitCode != null ? resolve() : proc.once("exit", resolve));
      }
      if (attempt < 2 && /Address already in use/i.test(log)) continue;
      rmSync(state, { recursive: true, force: true });
      throw error;
    }
    const sqlArgs = command => ["d1", "execute", "kitchen-diary", "--local", "--persist-to", state, "--json", "--command", command];
    const sqlOptions = () => ({ cwd: ROOT, env: { ...process.env, CI: "1" } });
    return {
      base,
      log: () => log,
      /** Runs SQL on this server's local database and returns the rows (for checking schema and query plans). */
      sql(command) {
        // The running server can hold the database for a moment. A locked database ran nothing, so asking again is safe.
        for (let attempt = 0; ; attempt++) {
          try { return JSON.parse(execFileSync(WRANGLER, sqlArgs(command), { ...sqlOptions(), stdio: "pipe" }).toString())[0].results; }
          catch (error) { if (attempt === 3 || !/SQLITE_BUSY/.test(String(error.stdout) + error.stderr)) throw error; }
        }
      },
      /** Inspects the running fixture's D1 database without starting another writable Wrangler instance. */
      readSql(command) {
        const paths = globSync("v3/d1/*/*.sqlite", { cwd: state }).filter(path => basename(path) !== "metadata.sqlite");
        if (paths.length !== 1) throw new Error(`Expected one local D1 database in ${state}, found ${paths.length}.`);
        const db = new DatabaseSync(join(state, paths[0]), { readOnly: true });
        try { return db.prepare(command).all(); }
        finally { db.close(); }
      },
      /** Longer seed operations can keep the HTTP client’s socket timers and close events running. */
      async sqlAsync(command) {
        const { stdout } = await execFileAsync(WRANGLER, sqlArgs(command), sqlOptions());
        return JSON.parse(stdout)[0].results;
      },
      async stop() {
        proc.kill("SIGINT");
        await new Promise((r) => (proc.exitCode != null ? r() : proc.once("exit", r)));
        rmSync(state, { recursive: true, force: true });
      },
    };
  }
  throw new Error("wrangler dev could not acquire a port.");
}

/** Pages run on the server's clock (public/shared/core.js): for a test that needs "now" to be a set time, every
 *  response to this page or context says the server's time is `ms` (pin the device's clock too, with page.clock). */
export async function serverTimeIs(target, ms) {
  // Only the site's API answers (where pages read the server's time): routing the page itself would make Chromium
  // treat it as coming from elsewhere and refuse its live connection to this local server.
  await target.route("**/api/**", async (route) => {
    try {
      const res = await route.fetch();
      await route.fulfill({ response: res, headers: { ...res.headers(), "x-now": String(ms) } });
    } catch { /* the page closed while this was on its way */ }
  });
}

// Seed a week through the same review contract as the planner.
export async function reviewedWeekWrite(request, path, input, ...auth) {
  const params = path.endsWith("/copy") ? { from: input.from, to: input.to } : { week: input.week };
  const review = await request("GET", path + "?" + new URLSearchParams(params), undefined, ...auth);
  const detail = review instanceof Response ? await review.json() : review.token ? review : review.body ?? review.data;
  if (!detail?.token) throw new Error(`Could not review ${path}: ${JSON.stringify(detail)}`);
  return request("POST", path, { ...input, token: detail.token }, ...auth);
}
