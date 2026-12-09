// 宽表缓存（data/entsoe/wide/）与"拼各国文件"两条路径的输出必须逐字节一致。运行：node tests/entsoe_loader_wide.mjs
import fs from "node:fs";
import assert from "node:assert/strict";
const factory = (await import(new URL("../html/entsoe-data.js", import.meta.url))).default;
const root = new URL("../", import.meta.url).pathname;
const serve = async (u) => (fs.existsSync(root + u.slice(1)) ? new Response(fs.readFileSync(root + u.slice(1))) : new Response("", { status: 404 }));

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
console.log(`全部通过：${n} 张宽表两条路径逐字节一致`);
