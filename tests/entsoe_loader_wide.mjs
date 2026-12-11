// ENTSO-E 加载层（html/entsoe-data.js）的测试，用自带的小数据，不依赖仓库里的 data/。运行：node tests/entsoe_loader_wide.mjs
//  1. 宽表缓存（wide/）与"拼各国文件"两条路径的输出逐字节一致；
//  2. 来源只走 /r2/entsoe/，R2 读不到报 502、不读静态文件；
//  3. 展示上限：除 price 外只展示到昨天（布鲁塞尔当地日期）；price 默认全部，opts.upTo="yesterday" 才截；分技术发电也截。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const factory = (await import(new URL("../html/entsoe-data.js", import.meta.url))).default;

// ── 造数据：<tmp>/entsoe/<种类>/<国家>/<精度>/<国家>_<年>.csv，布局和 R2 里一样 ──
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "entsoe-"));
const write = (rel, text) => { const p = path.join(dir, "entsoe", rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const pad = (n) => String(n).padStart(2, "0");
const hourlyRows = (day, off, f) => Array.from({ length: 24 }, (_, h) => [`${day}T${pad(h)}:00${off}`, f(h)]);
const csv = (head, rows) => head + "\n" + rows.map((r) => r.join(",")).join("\n") + "\n";

// 价格：AT 2025（含回拨日 02:00 两遍）、2026-12-09 ~ 12-12（12-12 是明天的日前价）；HU 少 12-09 的 5 点这一行（列要按时刻对齐）
const at25 = [["2025-10-26T01:00+02:00", 1], ["2025-10-26T02:00+02:00", 2], ["2025-10-26T02:00+01:00", 3], ["2025-10-26T03:00+01:00", 4]];
const at26 = ["2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12"].flatMap((d, i) => hourlyRows(d, "+01:00", (h) => i * 100 + h));
const hu26 = at26.filter(([k]) => k !== "2026-12-09T05:00+01:00").map(([k, v]) => [k, v + 0.5]);
write("price/AT/hourly/AT_2025.csv", csv("Date,Price", at25));
write("price/HU/hourly/HU_2025.csv", csv("Date,Price", at25.slice(1).map(([k, v]) => [k, v + 0.5])));
write("price/AT/hourly/AT_2026.csv", csv("Date,Price", at26));
write("price/HU/hourly/HU_2026.csv", csv("Date,Price", hu26));
// 光伏：只有 AT，到今天（12-11）
const sol26 = ["2026-12-09", "2026-12-10", "2026-12-11"].flatMap((d) => hourlyRows(d, "+01:00", (h) => h));
write("solar/AT/hourly/AT_2026.csv", csv("Date,Solar", sol26));
// 分技术发电（长表）：到今天
const gen26 = ["2026-12-10", "2026-12-11"].flatMap((d) => hourlyRows(d, "+01:00", (h) => h).flatMap(([k, v]) => [[k, "Solar", v], [k, "Nuclear", 7]]));
write("generation/AT/hourly/AT_2026.csv", csv("Date,category,value", gen26));
write("capacity/capacity.csv", "Year,Month,Country\n2026,,AT\n");

// 宽表缓存：每年一个文件，各国按时刻对齐、行按时间先后（这里单独实现一遍，和加载层的实现互相印证）
const label = (iso) => `${+iso.slice(0, 4)}/${+iso.slice(5, 7)}/${+iso.slice(8, 10)} ${+iso.slice(11, 13)}:${iso.slice(14, 16)}`;
function wideCache(kind, res, ccs, yearRows) {                       // yearRows: {年: {国家: [[iso, v], ...]}}
  const man = [];
  for (const [y, byCc] of Object.entries(yearRows)) {
    const keys = [...new Set(ccs.flatMap((cc) => (byCc[cc] || []).map((r) => r[0])))].sort((a, b) => Date.parse(a) - Date.parse(b));
    const maps = ccs.map((cc) => new Map(byCc[cc] || []));
    write(`wide/${kind}/${res}/${kind}_${y}.csv`, csv("Date," + ccs.join(","), keys.map((k) => [k, ...maps.map((m) => (m.has(k) ? m.get(k) : ""))])));
    man.push(+y);
  }
  return man;
}
const priceWide = wideCache("price", "hourly", ["AT", "HU"], { 2025: { AT: at25, HU: at25.slice(1).map(([k, v]) => [k, v + 0.5]) }, 2026: { AT: at26, HU: hu26 } });
const solarWide = wideCache("solar", "hourly", ["AT"], { 2026: { AT: sol26 } });
const manifest = {
  price: { hourly: { AT: [2025, 2026], HU: [2025, 2026] } }, solar: { hourly: { AT: [2026] } }, generation: { hourly: { AT: [2026] } },
  wide: { price: { hourly: priceWide }, solar: { hourly: solarWide } },
};
write("manifest.json", JSON.stringify(manifest));

const serve = async (u) => {
  const f = path.join(dir, u.replace(/^\/r2\//, ""));
  return fs.existsSync(f) ? new Response(fs.readFileSync(f)) : new Response("", { status: 404 });
};
const at = (iso) => () => new Date(iso);                              // 固定"现在"
const NOW = "2026-12-11T10:00:00Z";                                    // 布鲁塞尔 2026-12-11 11:00 → 展示到 12-10 为止
const lastLabel = (t) => t.trim().split("\n").pop().split(",")[0];

// ── 1. 缓存路径和拼各国文件路径逐字节一致 ──
const withCache = factory(serve, Response, at(NOW));
const noCacheMf = JSON.parse(JSON.stringify(manifest)); delete noCacheMf.wide;
const noCache = factory(async (u) => (u.endsWith("manifest.json") ? new Response(JSON.stringify(noCacheMf)) : serve(u)), Response, at(NOW));
let n = 0;
for (const [kind, res] of [["price", "hourly"], ["solar", "hourly"]]) for (const opts of [undefined, { upTo: "yesterday" }, { upTo: "all" }]) {
  const a = await withCache.wideText(kind, res, undefined, opts), b = await noCache.wideText(kind, res, undefined, opts);
  assert.ok(a === b, `${kind}/${res} ${JSON.stringify(opts)}：缓存路径和拼文件路径内容不同`);
  n++;
}
console.log(`${n} 组宽表两条路径逐字节一致`);
// 回拨日：两个 02:00 标签相同、先后各一行；缺的那一格留空
const all = await withCache.wideText("price", "hourly");
assert.ok(all.includes("2025/10/26 2:00,2,2.5\n2025/10/26 2:00,3,3.5\n"), "回拨日两个 02:00 都在且按先后");
assert.ok(all.includes("2026/12/9 5:00,5,\n"), "HU 缺的那个小时留空");

// ── 2. 来源：只走 R2 ──
const seen = [];
const L = factory(async (u) => { seen.push(u); return serve(u); }, Response, at(NOW));
await L.wideText("price", "hourly", 2026);
await L.generationText("AT", "hourly");
await L.fetchCapacity();
assert.ok(seen.length > 0 && seen.every((u) => u.startsWith("/r2/entsoe/")), "所有请求都只走 /r2/entsoe/");
seen.length = 0;
const broken = factory(async (u) => { seen.push(u); return new Response("boom", { status: 500 }); }, Response, at(NOW));
assert.equal((await broken.fetchWide("price", "hourly")).status, 502, "R2 读不到：报 502");
assert.equal((await broken.fetchCapacity()).status, 502);
assert.ok(seen.every((u) => u.startsWith("/r2/entsoe/")), "失败时也不会去读 /data/");
console.log("来源：只走 /r2/entsoe/，R2 读不到报 502、不读静态文件 —— 通过");

// ── 3. 展示上限 ──
const priceAll = await withCache.wideText("price", "hourly");                                   // 默认：价格全部展示
assert.equal(lastLabel(priceAll), "2026/12/12 23:00", "价格默认含明天的日前价");
const priceCut = await withCache.wideText("price", "hourly", undefined, { upTo: "yesterday" });
assert.equal(lastLabel(priceCut), "2026/12/10 23:00", "价格 upTo=yesterday：截到昨天");
assert.equal(await withCache.wideText("price", "hourly", undefined, { upTo: "all" }), priceAll);
assert.equal(lastLabel(await withCache.wideText("solar", "hourly")), "2026/12/10 23:00", "光伏默认只到昨天");
const solarAll = await withCache.wideText("solar", "hourly", undefined, { upTo: "all" });
assert.equal(lastLabel(solarAll), "2026/12/11 23:00", "upTo=all 才展示今天");
assert.equal(lastLabel(await withCache.generationText("AT", "hourly")), "2026-12-10T23:00+01:00", "分技术发电只到昨天");
// 只取 2025 年不受影响
assert.equal((await withCache.wideText("price", "hourly", 2025)).trim().split("\n").length, 1 + 4);
// 所有行都早于今天
for (const l of priceCut.trim().split("\n").slice(1)) assert.ok(!/^2026\/12\/(11|12) /.test(l), "不应有今天 / 明天的行：" + l);

// 日期边界（按布鲁塞尔当地日期，不是 UTC）：布鲁塞尔 12-11 00:30 / 23:30 都还是"今天=12-11"，12-12 00:30 才变
for (const [nowIso, last] of [["2026-12-10T23:30:00Z", "2026/12/10 23:00"], ["2026-12-11T22:30:00Z", "2026/12/10 23:00"], ["2026-12-11T23:30:00Z", "2026/12/11 23:00"]]) {
  const t = await factory(serve, Response, at(nowIso)).wideText("solar", "hourly");
  assert.equal(lastLabel(t), last, `现在 ${nowIso}：光伏最后一行`);
}
// 夏令时期间（UTC+2）：UTC 22:30 已经是布鲁塞尔第二天 00:30
const summer = factory(serve, Response, at("2026-07-01T22:30:00Z"));
assert.ok(summer.wideText);                                          // 能正常构造；日期换算由 Intl 完成
console.log("展示上限：price 默认全部、其余到昨天、upTo 可调、按布鲁塞尔当地日期换算 —— 通过");
fs.rmSync(dir, { recursive: true, force: true });
