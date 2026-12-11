// /r2/entsoe/...：只读转发 R2 桶 eu-market-data。运行：node gate/tests/worker_r2_market.test.mjs
import fs from "node:fs";
import assert from "node:assert/strict";

const src = fs.readFileSync(new URL("../worker.js", import.meta.url), "utf-8").replace(/^export default/m, "const __default =");
const { handleR2Data } = await import(new URL("data:text/javascript;base64," + Buffer.from(src + "\nexport { handleR2Data };").toString("base64")));

const store = { "entsoe/price/HU/15min/HU_2026.csv": { text: "Date,Price\n2026-01-01T00:00+01:00,1\n", type: "text/csv; charset=utf-8", etag: "abc" },
                "entsoe/manifest.json": { text: "{}\n", type: "application/json", etag: "m1" },
                "fx/MNB.csv": { text: "Date,EUR\n2026/9/30,366.31\n", type: "text/csv; charset=utf-8", etag: "f1" } };
const asked = [];
const env = { MARKET: { get: async (k, opts) => {
  asked.push(k);
  const o = store[k]; if (!o) return null;
  const meta = { httpEtag: `"${o.etag}"`, writeHttpMetadata: (h) => h.set("Content-Type", o.type) };
  const inm = opts && opts.onlyIf && opts.onlyIf.get && opts.onlyIf.get("If-None-Match");
  if (inm && inm === `"${o.etag}"`) return meta;                      // 条件不满足：只返回元数据，没有 body
  return { ...meta, body: new Response(o.text).body };
} } };
const call = (path, init) => handleR2Data(new Request("https://x" + path, init), env, new URL("https://x" + path));

let r = await call("/r2/entsoe/price/HU/15min/HU_2026.csv");
assert.equal(r.status, 200);
assert.equal(await r.text(), store["entsoe/price/HU/15min/HU_2026.csv"].text);                // 原文
assert.match(r.headers.get("content-type"), /text\/csv/);
assert.equal(r.headers.get("etag"), '"abc"');
assert.equal(r.headers.get("cache-control"), "private, no-cache");
assert.equal(asked.at(-1), "entsoe/price/HU/15min/HU_2026.csv");                               // 键 = entsoe/<路径>

r = await call("/r2/entsoe/manifest.json");
assert.equal(r.status, 200); assert.match(r.headers.get("content-type"), /application\/json/);

r = await call("/r2/entsoe/price/HU/15min/HU_2026.csv", { headers: { "If-None-Match": '"abc"' } });
assert.equal(r.status, 304); assert.equal(await r.text(), "");

r = await call("/r2/entsoe/price/HU/15min/HU_2026.csv", { method: "HEAD" });
assert.equal(r.status, 200); assert.equal(await r.text(), "");

r = await call("/r2/fx/MNB.csv");
assert.equal(r.status, 200); assert.equal(asked.at(-1), "fx/MNB.csv"); assert.match(await r.text(), /366\.31/);          // 汇率也能读

assert.equal((await call("/r2/entsoe/nope.csv")).status, 404);                                // 没有这个对象
const before = asked.length;
for (const bad of ["/r2/entsoe/../x.csv", "/r2/entsoe/%2e%2e/x.csv", "/r2/other/x.csv", "/r2/fx/a.txt", "/r2/entsoe/a.txt", "/r2/entsoe//x.csv", "/r2/entsoe/%zz.csv"]) {
  const s = (await call(bad)).status;
  assert.ok(s === 404 || s === 400, `${bad} -> ${s}`);
}
assert.equal(asked.length, before, "非法路径不应该去读 R2");
assert.equal((await call("/r2/entsoe/manifest.json", { method: "POST" })).status, 405);
r = await handleR2Data(new Request("https://x/r2/entsoe/manifest.json"), {}, new URL("https://x/r2/entsoe/manifest.json"));
assert.equal(r.status, 500);                                                                  // 没配绑定时给出明确错误
console.log("全部通过（原文转发、ETag / 304、HEAD、键 = entsoe/<路径>、非法路径不读 R2、只读、没配绑定报 500）");
