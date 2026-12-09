// 宽表缓存（data/entsoe/wide/）与"拼各国文件"两条路径的输出必须逐字节一致。运行：node tests/entsoe_loader_wide.mjs
import fs from "node:fs";
import assert from "node:assert/strict";
const factory = (await import(new URL("../html/entsoe-data.js", import.meta.url))).default;
const root = new URL("../", import.meta.url).pathname;
const toFile = (u) => root + u.replace(/^\/(r2|data)\//, "data/");            // /r2/entsoe/x 和 /data/entsoe/x 是同一份文件
const serve = async (u) => (fs.existsSync(toFile(u)) ? new Response(fs.readFileSync(toFile(u))) : new Response("", { status: 404 }));

const withCache = factory(serve, Response);
const mf = JSON.parse(fs.readFileSync(root + "data/entsoe/manifest.json", "utf-8"));
const noCache = factory(async (u) => {
  if (u.endsWith("manifest.json")) { const m = JSON.parse(JSON.stringify(mf)); delete m.wide; return new Response(JSON.stringify(m)); }
  return serve(u);
}, Response);

let n = 0;
for (const kind of Object.keys(mf.wide)) for (const res of Object.keys(mf.wide[kind])) {
  const a = await withCache.wideText(kind, res), b = await noCache.wideText(kind, res);
  assert.equal(a.length, b.length, `${kind}/${res} 长度不同`);
  assert.ok(a === b, `${kind}/${res} 内容不同`);
  n++;
}
console.log(`${n} 张宽表两条路径逐字节一致`);

// 来源：只读 R2（/r2/entsoe/…），没有退回；读不到就报错（502），不去读静态文件
const seen = [];
const L = factory(async (u) => { seen.push(u); return serve(u); }, Response);
await L.wideText("price", "hourly", 2026);
await L.generationText("HU", "hourly");
await L.fetchCapacity();
assert.ok(seen.length > 0 && seen.every((u) => u.startsWith("/r2/entsoe/")), "所有请求都只走 /r2/entsoe/");
seen.length = 0;
const broken = factory(async (u) => { seen.push(u); return new Response("boom", { status: 500 }); }, Response);
assert.equal((await broken.fetchWide("price", "hourly")).status, 502, "R2 读不到：报 502");
assert.equal((await broken.fetchCapacity()).status, 502);
assert.ok(seen.every((u) => u.startsWith("/r2/entsoe/")), "失败时也不会去读 /data/");
console.log("来源：只走 /r2/entsoe/，R2 读不到报 502、不读静态文件 —— 全部通过");
