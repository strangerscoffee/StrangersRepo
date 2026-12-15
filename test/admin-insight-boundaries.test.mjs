import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { verifyReleaseAssets } from "../scripts/verify-release-assets.mjs";

async function load(file) {
  const {outputFiles:[bundle]} = await build({entryPoints:[fileURLToPath(new URL("../src/"+file+".ts", import.meta.url))],
    bundle:true,write:false,format:"esm",platform:"node"});
  return import("data:text/javascript;base64,"+Buffer.from(bundle.contents).toString("base64"));
}

test("each six-week period uses complete London days across both clock changes",async () => {
  const { intelligenceWindow } = await load("crmIntelligence");
  const spring = intelligenceWindow(Date.parse("2026-04-02T23:15:00Z"));
  assert.equal(spring.days[12],"2026-04-03");
  assert.equal(spring.days[6],"2026-02-20");
  assert.equal(spring.bounds[12],Date.parse("2026-04-02T23:00:00Z"));
  assert.equal((spring.bounds[12]-spring.bounds[6])/3600000,42*24-1);
  const autumn = intelligenceWindow(Date.parse("2026-10-25T23:15:00Z"));
  assert.equal(autumn.days[12],"2026-10-25");
  assert.equal(autumn.bounds[12],Date.parse("2026-10-24T23:00:00Z"));
  const after = intelligenceWindow(Date.parse("2026-10-26T00:01:00Z"));
  assert.equal((after.bounds[12]-after.bounds[6])/3600000,42*24+1);
});

test("release checks distinguish missing, malformed and unavailable files and use the selected Admin profile", async () => {
  const { releaseEvidence } = await load("reliability");
  const url = new URL("https://admin.example.test/api/admin/reliability?query=ignored");
  const id = "a".repeat(20), other = "b".repeat(20);
  const files = ["/admin/admin.js","/orders/orders.js","/diary/shell.js","/rota/rota.js","/shop/shop.js"];
  const archived = {id:other,source:"3".repeat(40),version:"2026.12.10.1230"};
  const manifest = {current:id,files,source:"2".repeat(40),version:"2026.12.15.1345",verifiedFiles:120,
    byAdmin:{[files[0]]:other}, retained:[other], history:[archived,{...archived,id:"d".repeat(20)},{...archived,source:"invalid"}]};
  const calls = [];
  const env = {ASSETS:{async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path.endsWith("manifest.json")) return Response.json(manifest);
    calls.push([request.method,request.url]);
    if (path.endsWith(files[1])) return new Response(null,{status:404});
    if (path.endsWith(files[2])) return new Response(null,{headers:{"content-type":"text/html"}});
    if (path.endsWith(files[3])) throw new Error("no response");
    return new Response(null,{headers:{"content-type":"text/javascript","content-length":path.endsWith(files[4]) ? "0" : "200"}});
  }}};
  const result = await releaseEvidence(env,url);
  assert.equal(result.verifiedFiles,120);
  assert.deepEqual(result.assets.map(a=>a.state),["current","invalid","invalid","unavailable","missing","invalid","missing"]);
  assert.deepEqual(result.history,[archived]);
  assert.deepEqual(calls[0],["HEAD",url.origin+"/_releases/"+other+files[0]]);
  assert.equal(calls.length,files.length);
  assert.equal(await releaseEvidence({ASSETS:{fetch:async()=>new Response(null,{status:404})}},url),null);
});

test("packaging rejects missing, empty or unlisted Admin dependencies before release",async t => {
  const root = await mkdtemp(join(tmpdir(),"asset-check-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const id = "b".repeat(20);
  const page = join(root,"index.html");
  const file = join(root,id,"admin","boot.js");
  const check = files => verifyReleaseAssets(root,{current:id,files},{adminPage:page});
  const files = ["/admin/boot.js"];
  await mkdir(join(root,id,"admin"),{recursive:true});
  await writeFile(page,'<script src="/admin/boot.js"></script>');
  await assert.rejects(check([]), /unpackaged/);
  await assert.rejects(check(files),/ENOENT/);
  await writeFile(file,"");
  await assert.rejects(check(files),/Empty or invalid/);
  await writeFile(file,"window.ready=true");
  assert.equal(await check(files),1);
});
