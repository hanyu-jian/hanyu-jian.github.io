// /ops/api/price：把 data/entsoe/price/HU/15min/HU_<年>.csv 各年文件按先后顺序原样拼起来转发，没有的年份跳过，一个都没有就 502。
// 运行：node gate/tests/worker_price.test.mjs
import fs from "node:fs";
import assert from "node:assert/strict";

const src = fs.readFileSync(new URL("../worker.js", import.meta.url), "utf-8").replace(/^export default/m, "const __default =");
const { handleOpsPrice } = await import(new URL("data:text/javascript;base64," + Buffer.from(src + "\nexport { handleOpsPrice };").toString("base64")));

const files = {
  "/data/entsoe/price/HU/15min/HU_2024.csv": "Date,Price (EUR/MWh)\n2024-12-31T23:45+01:00,1.5\n",
  "/data/entsoe/price/HU/15min/HU_2025.csv": "Date,Price (EUR/MWh)\n2025-10-26T02:00+02:00,2.5\n2025-10-26T02:00+01:00,3.5\n",
};
const asked = [];
const env = { ASSETS: { fetch: async (req) => { const p = new URL(req.url).pathname; asked.push(p); return files[p] === undefined ? new Response("", { status: 404 }) : new Response(files[p]); } } };

let r = await handleOpsPrice(new URL("https://x/ops/api/price"), env);
assert.equal(r.status, 200);
assert.match(r.headers.get("content-type"), /text\/csv/);
assert.equal(await r.text(), files["/data/entsoe/price/HU/15min/HU_2024.csv"] + files["/data/entsoe/price/HU/15min/HU_2025.csv"]);
assert.ok(asked.includes("/data/entsoe/price/HU/15min/HU_2024.csv") && asked.every((p) => p.startsWith("/data/entsoe/price/HU/15min/HU_")));

r = await handleOpsPrice(new URL("https://x/ops/api/price"), { ASSETS: { fetch: async () => new Response("", { status: 404 }) } });
assert.equal(r.status, 502);
console.log("worker_price: ok");
