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

// 来源：默认读 R2，R2 出错 / 404 自动退回静态文件；两边都不行才报错
const seen = [];
const track = (r2) => factory(async (u) => { seen.push(u); return u.startsWith("/r2/") ? r2(u) : serve(u); }, Response);
let L = track(serve);
await L.wideText("price", "hourly", 2026);
assert.ok(seen.length > 0 && seen.every((u) => u.startsWith("/r2/")), "默认只读 R2");
seen.length = 0;
L = track(async () => new Response("boom", { status: 500 }));
const viaFallback = await L.wideText("price", "hourly", 2026);
assert.equal(viaFallback, await withCache.wideText("price", "hourly", 2026), "R2 出错时退回静态，结果相同");
assert.ok(seen.some((u) => u.startsWith("/r2/")) && seen.some((u) => u.startsWith("/data/")));
L = track(async () => { throw new Error("network"); });                          // R2 连不上（抛异常）也退回
assert.equal(await L.wideText("load", "hourly", 2026), await withCache.wideText("load", "hourly", 2026));
const cap = await track(async () => new Response("", { status: 404 })).fetchCapacity();
assert.equal(cap.ok, true, "装机容量也能退回静态");
const bothBad = factory(async () => new Response("", { status: 500 }), Response);
assert.equal((await bothBad.fetchWide("price", "hourly")).status, 502, "两边都读不到：报 502");
console.log("来源：默认 R2、R2 出错 / 连不上自动退回静态、两边都失败报 502 —— 全部通过");
