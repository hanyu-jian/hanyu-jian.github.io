// /ops/api/axpo-deals：把服务器写进 R2 的 axpo/deals/<日期>.json 原样读出来；没有文件就是空列表；日期格式不对 400。
// 运行：node gate/tests/worker_axpo_deals.test.mjs
import fs from "node:fs";
import assert from "node:assert/strict";

const src = fs.readFileSync(new URL("../worker.js", import.meta.url), "utf-8").replace(/^export default/m, "const __default =");
const { handleAxpoDeals } = await import(new URL("data:text/javascript;base64," + Buffer.from(src + "\nexport { handleAxpoDeals };").toString("base64")));

const file = JSON.stringify({ portfolio: "Astroput", deals: [{ id: "d1", t: "2026-12-16 21:15", volume: 1, price: 105.92, confirmed: true }] });
const reads = [];
const env = { UST: { get: async (k) => { reads.push(k); return k === "axpo/deals/2026-12-16.json" ? { text: async () => file } : null; } } };

let r = await handleAxpoDeals(new URL("https://x/ops/api/axpo-deals?date=2026-12-16"), env);
assert.equal(r.status, 200);
assert.equal(await r.text(), file, "原样返回");
assert.match(r.headers.get("cache-control"), /no-store/);

r = await handleAxpoDeals(new URL("https://x/ops/api/axpo-deals?date=2026-12-17"), env);
assert.equal(r.status, 200);
assert.deepEqual(await r.json(), { deals: [] }, "没有这一天的文件 = 没有成交");

for (const bad of ["", "?date=2026-1-1", "?date=../x", "?date=2026-13-45"]) {
  r = await handleAxpoDeals(new URL("https://x/ops/api/axpo-deals" + bad), env);
  assert.equal(r.status, 400, bad);
}
assert.deepEqual(reads, ["axpo/deals/2026-12-16.json", "axpo/deals/2026-12-17.json"], "坏日期不会去读 R2");
console.log("worker_axpo_deals: ok");
