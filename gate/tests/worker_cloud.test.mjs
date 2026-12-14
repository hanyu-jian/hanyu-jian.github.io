// 云量预报只读 R2（weather/）：/ops/api/cloud 不读静态文件；/r2/weather/、/r2/enappsys/ 原样转发；参数校验。
// 运行：node gate/tests/worker_cloud.test.mjs
import fs from "node:fs";
import assert from "node:assert/strict";

const src = fs.readFileSync(new URL("../worker.js", import.meta.url), "utf-8").replace(/^export default/m, "const __default =");
const { handleOps, handleR2Data } = await import(new URL("data:text/javascript;base64," + Buffer.from(src + "\nexport { handleOps, handleR2Data };").toString("base64")));

const R2 = { "weather/cloud_ifs025_day1.csv": "time,cloud_cover_west\n2026-12-14 01:00,10\n", "weather/models.json": '{"models":[]}' };
const reads = [], assets = [];
const obj = (k) => (R2[k] === undefined ? null : { body: R2[k], httpEtag: '"e"', writeHttpMetadata() {} });
const env = {
  OPS_TOKENS: "me:secret",
  MARKET: { get: async (k) => { reads.push(k); return obj(k); } },
  ASSETS: { fetch: async (req) => { assets.push(new URL(req.url).pathname); return new Response("time,cloud_cover_west\nstatic,1\n", { status: assets.length > 5 ? 404 : 200 }); } },
};
const get = (q) => handleOps(new Request("https://x/ops/api/cloud?" + q, { headers: { Cookie: "ops_token=secret" } }), env, new URL("https://x/ops/api/cloud?" + q), "/ops/api/cloud");

let r = await get("model=ifs025&src=day1");
assert.equal(r.status, 200);
assert.equal(await r.text(), R2["weather/cloud_ifs025_day1.csv"]);
assert.deepEqual(assets, [], "R2 有就不读静态文件");
assert.equal(r.headers.get("content-type"), "text/csv; charset=utf-8");

r = await get("index=1");
assert.equal(await r.text(), R2["weather/models.json"]);
assert.equal(r.headers.get("content-type"), "application/json; charset=utf-8");

r = await get("model=arpege_europe&src=hist");                       // R2 里没有 -> 404，不读仓库静态文件
assert.equal(r.status, 404);
assert.deepEqual(assets, [], "不读静态文件");

assert.equal((await get("model=ifs025&src=bad")).status, 400);
assert.equal((await get("model=../x&src=day1")).status, 400);
assert.equal((await handleOps(new Request("https://x/ops/api/cloud?index=1"), env, new URL("https://x/ops/api/cloud?index=1"), "/ops/api/cloud")).status, 401, "没有运营 token 不能读");

// /r2/weather/...：和 entsoe 一样原样转发，只允许 csv / json
r = await handleR2Data(new Request("https://x/r2/weather/models.json"), env, new URL("https://x/r2/weather/models.json"));
assert.equal(r.status, 200);
assert.equal(await r.text(), R2["weather/models.json"]);
r = await handleR2Data(new Request("https://x/r2/weather/../secret.csv"), env, new URL("https://x/r2/weather/..%2Fsecret.csv"));
assert.equal(r.status, 404);
r = await handleR2Data(new Request("https://x/r2/weather/x.exe"), env, new URL("https://x/r2/weather/x.exe"));
assert.equal(r.status, 404);
// /r2/enappsys/...：price-intraday 读 IDA / ID3
R2["enappsys/ID3/HU_2026.csv"] = "Date\tID3\tVol\n";
r = await handleR2Data(new Request("https://x/r2/enappsys/ID3/HU_2026.csv"), env, new URL("https://x/r2/enappsys/ID3/HU_2026.csv"));
assert.equal(r.status, 200);
assert.equal(await r.text(), R2["enappsys/ID3/HU_2026.csv"]);
r = await handleR2Data(new Request("https://x/r2/enappsys/IDA/HU_2030.csv"), env, new URL("https://x/r2/enappsys/IDA/HU_2030.csv"));
assert.equal(r.status, 404);
console.log("全部通过（只读 R2、没有时 404 不读静态文件、参数校验、需要运营 token、/r2/weather/ 和 /r2/enappsys/ 转发）");
