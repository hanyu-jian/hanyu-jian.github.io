// /ops/api/idc-price：从 R2 的分桶文件（enappsys/hupx_id/buckets）按任意窗口算 IDC 成交加权平均价
// 运行：node gate/tests/worker_idc_price.test.mjs
import fs from "node:fs";
import assert from "node:assert/strict";

const src = fs.readFileSync(new URL("../worker.js", import.meta.url), "utf-8").replace(/^export default/m, "const __default =");
const { handleIdcPrice } = await import(new URL("data:text/javascript;base64," + Buffer.from(src + "\nexport { handleIdcPrice };").toString("base64")));

// 一个产品：桶 j = 交割前 (5j, 5j+5] 分钟。桶 6（30~35 分钟前）：量 2，PV 400（均价 200）；桶 13（65~70 分钟前）：量 3，PV 900（300）；桶 17（85~90）：量 1，PV 100
const buck = (entries) => { const v = new Array(72).fill(0), pv = new Array(72).fill(0); for (const [j, a, b] of entries) { v[j] = a; pv[j] = b; } return [v.join(";"), pv.join(";")]; };
const [v1, p1] = buck([[6, 2, 400], [13, 3, 900], [17, 1, 100]]);
const [v2, p2] = buck([]);
const file = "Delivery start,Volume [MW],Price x Volume\n"
  + `2026-12-04T16:00:00+01:00,${v1},${p1}\n2026-12-04T16:15:00+01:00,${v2},${p2}\n`;
const env = { MARKET: { get: async (k) => (k === "enappsys/hupx_id/buckets/2026/2026-12-04.csv" ? { text: async () => file } : null) } };
const call = async (qs, e = env) => handleIdcPrice(new URL("https://x/ops/api/idc-price?" + qs), e);

let r = await call("start=2026-12-04&end=2026-12-05&from=90&to=60");           // 默认窗口：桶 12..17 → 3 笔 900 + 1 笔 100 → 1000 / 4 = 250
let j = await r.json();
assert.equal(r.status, 200);
assert.deepEqual(j.t, ["2026-12-04 16:00", "2026-12-04 16:15"]);               // 12-05 没有文件：跳过
assert.deepEqual(j.p, [250, null]);                                              // 没有成交的产品是 null
j = await (await call("start=2026-12-04&from=135&to=75")).json();                // 桶 15..26：只有桶 17（量 1，PV 100）
assert.deepEqual(j.p, [100, null]);
j = await (await call("start=2026-12-04&from=70&to=30")).json();                 // 桶 6..13 → (400 + 900) / 5 = 260
assert.deepEqual(j.p, [260, null]);
j = await (await call("start=2026-12-04&from=35&to=30")).json();                 // 只有桶 6 → 200
assert.deepEqual(j.p, [200, null]);
j = await (await call("start=2026-12-04")).json();                               // 不给 from / to：90 / 60
assert.equal(j.from, 90) && assert.equal(j.to, 60);

for (const bad of ["from=60&to=90", "from=90&to=62", "from=400&to=60", "from=90&to=-5", "from=90.5&to=60"])
  assert.equal((await call("start=2026-12-04&" + bad)).status, 400, bad);
assert.equal((await call("start=2026-12-04&end=2026-02-01")).status, 400);
assert.equal((await call("start=2026-01-01&end=2026-12-31")).status, 400, "at most 62 days");
assert.equal((await call("start=2026-12-04", {})).status, 500, "no MARKET binding");
console.log("worker_idc_price: ok");

// ── /idc-market（Trading 页）：日前价 + 加权平均价 + 最新 / 最高 / 最低价 ──
const { handleIdcMarket } = await import(new URL("data:text/javascript;base64," + Buffer.from(src + "\nexport { handleIdcMarket };").toString("base64")));
const vwapCsv = "Delivery start,Settlement period,Window start,Window end,VWAP [EUR/MWh],Window volume [MW],Window trades,Product volume [MW],Product trades,Last price [EUR/MWh],High price [EUR/MWh],Low price [EUR/MWh],Final,Updated (UTC)\n"
  + "2026-12-04T16:00:00+01:00,65,,,250,4,2,6,3,101.5,150,90,true,\n2026-12-04T16:15:00+01:00,66,,,,0,0,0,0,,,,false,\n";
const priceCsv = "Date,DA Price (EUR/MWh),ID3 Price (EUR/MWh),Imbalance Price (EUR/MWh)\n2026-12-04 16:00,120.5,,300\n2026-12-04 16:15,118,,\n2026-12-04 16:30,117,,\n";
const mktFiles = { "enappsys/hupx_id/buckets/2026/2026-12-04.csv": file, "enappsys/hupx_id/vwap/2026/2026-12-04.csv": vwapCsv, "market/prices_HU_2026.csv": priceCsv };
const mkt = { MARKET: { get: async (k) => (mktFiles[k] === undefined ? null : { text: async () => mktFiles[k] }) } };
let m = await (await handleIdcMarket(new URL("https://x/ops/api/idc-market?date=2026-12-04"), mkt)).json();
assert.deepEqual(m.t, ["2026-12-04 16:00", "2026-12-04 16:15", "2026-12-04 16:30"]);
assert.deepEqual(m.da, [120.5, 118, 117]);
assert.deepEqual(m.pi, [300, null, null]);
assert.deepEqual(m.vwap, [250, null, null]);
assert.deepEqual([m.last, m.high, m.low, m.trades], [[101.5, null, null], [150, null, null], [90, null, null], [3, 0, null]]);
m = await (await handleIdcMarket(new URL("https://x/ops/api/idc-market?date=2026-12-04&from=70&to=30"), mkt)).json();
assert.deepEqual(m.vwap, [260, null, null]);
m = await (await handleIdcMarket(new URL("https://x/ops/api/idc-market?date=2026-12-05"), mkt)).json();      // 没有任何数据：空列表，不报错
assert.deepEqual(m.t, []);
assert.equal((await handleIdcMarket(new URL("https://x/ops/api/idc-market?date=nope"), mkt)).status, 400);
console.log("worker_idc_market: ok");

// ── /residual（Trading 页）：实际 + 预测的负荷 / 光伏 / 风电 ──
const { handleResidual } = await import(new URL("data:text/javascript;base64," + Buffer.from(src + "\nexport { handleResidual };").toString("base64")));
const resFiles = {
  "entsoe/load/HU/15min/HU_2026.csv": "Date,Load (MW)\n2026-12-03T23:45+01:00,5000\n2026-12-04T00:00+01:00,5789.72\n2026-12-04T00:15+01:00,5648.05\n2026-12-05T00:00+01:00,1\n",
  "entsoe/solar/HU/15min/HU_2026.csv": "Date,Solar (MW)\n2026-12-04T00:00+01:00,13.04\n2026-12-04T00:15+01:00,\n",
  "entsoe/forecast/HU/HU_2026.csv": "Date,Load day-ahead forecast (MW),Solar day-ahead forecast (MW),Wind day-ahead forecast (MW)\n2026-12-04T00:00+01:00,5643.2,0,100.5\n2026-12-04T00:15+01:00,5562.39,0,\n",
};
const resEnv = { MARKET: { get: async (k) => (resFiles[k] === undefined ? null : { text: async () => resFiles[k] }) } };
let rs = await (await handleResidual(new URL("https://x/ops/api/residual?date=2026-12-04"), resEnv)).json();
assert.deepEqual(rs.t, ["2026-12-04 00:00", "2026-12-04 00:15"]);                // 只取这一天，别的天不要
assert.deepEqual(rs.load, [5789.72, 5648.05]);
assert.deepEqual(rs.solar, [13.04, null]);
assert.deepEqual(rs.wind, [null, null]);                                          // 没有这个文件：null
assert.deepEqual([rs.load_da, rs.solar_da, rs.wind_da, rs.solar_id], [[5643.2, 5562.39], [0, 0], [100.5, null], [null, null]]);
rs = await (await handleResidual(new URL("https://x/ops/api/residual?date=2026-12-07"), resEnv)).json();
assert.deepEqual(rs.t, []);
assert.equal((await handleResidual(new URL("https://x/ops/api/residual?date=x"), resEnv)).status, 400);
console.log("worker_residual: ok");

// ── /idc-trades（Trade 页）：一个产品的逐笔成交（gzip 文件） ──
import zlib from "node:zlib";
const { handleIdcTrades } = await import(new URL("data:text/javascript;base64," + Buffer.from(src + "\nexport { handleIdcTrades };").toString("base64")));
const tradesCsv = "Delivery start,Trade time (UTC),Price [EUR/MWh],Volume [MW]\n"
  + "2026-12-04T16:00:00+01:00,2026-12-04T13:10:05Z,101.5,2\n2026-12-04T16:00:00+01:00,2026-12-04T14:20:00Z,99,1\n2026-12-04T16:15:00+01:00,2026-12-04T14:00:00Z,120,3\n";
const gz = zlib.gzipSync(Buffer.from(tradesCsv));
const trEnv = { MARKET: { get: async (k) => (k === "enappsys/hupx_id/trades/2026/2026-12-04.csv.gz" ? { arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) } : null) } };
let tr = await (await handleIdcTrades(new URL("https://x/ops/api/idc-trades?t=2026-12-04 16:00"), trEnv)).json();
assert.deepEqual(tr.trades, [[Date.parse("2026-12-04T13:10:05Z"), 101.5, 2], [Date.parse("2026-12-04T14:20:00Z"), 99, 1]]);
tr = await (await handleIdcTrades(new URL("https://x/ops/api/idc-trades?t=2026-12-04 17:00"), trEnv)).json();       // 没有这个产品：空数组
assert.deepEqual(tr.trades, []);
tr = await (await handleIdcTrades(new URL("https://x/ops/api/idc-trades?t=2026-12-05 16:00"), trEnv)).json();       // 没有这个交割日的文件：空数组
assert.deepEqual(tr.trades, []);
assert.equal((await handleIdcTrades(new URL("https://x/ops/api/idc-trades?t=nope"), trEnv)).status, 400);
assert.equal((await handleIdcTrades(new URL("https://x/ops/api/idc-trades?t=2026-12-04 16:00"), {})).status, 500);
console.log("worker_idc_trades: ok");
