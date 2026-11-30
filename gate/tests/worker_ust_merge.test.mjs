// /ops/api/ust 把 live / replay / hindcast 三个来源合成一条线，来源顺序按日期分段：
//   <= 2026-11-29：事后版本优先——replay，没有 replay 用 hindcast，live 垫底
//   >  2026-11-29：live 优先，缺了依次用 replay、hindcast
// 范围外的月份不读 R2，同一个月份文件一次请求只读一次。用假 R2 + 假 GitHub 验证。运行：node gate/tests/worker_ust_merge.test.mjs
import fs from "node:fs";
import assert from "node:assert/strict";

const src = fs.readFileSync(new URL("../worker.js", import.meta.url), "utf-8").replace(/^export default/m, "const __default =");
const mod = new URL("data:text/javascript;base64," + Buffer.from(src + "\nexport { handleUst, ustSegments };").toString("base64"));
const { handleUst, ustSegments } = await import(mod);

const H = [15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195, 210, 225, 240];
const cols = ["Date", ...H.map((h) => `POA h${h} [W/m²]`), ...H.map((h) => `kWh h${h}`), ...H.map((h) => `Lvl h${h}`)];
const view = (rows) => "﻿" + [cols.join(","), ...rows.map(([d, kwh60]) => [d, ...H.map(() => ""), ...H.map((h) => (h === 60 && kwh60 !== null ? kwh60 : "")), ...H.map(() => "")].join(","))].join("\n") + "\n";

const R2 = {
  "ust/view/2026-10/Putnok.csv": view([["2026-10-29 12:00:00", 900], ["2026-10-30 12:00:00", 930]]),
  "ust-replay/view/2026-10/Putnok.csv": view([["2026-10-28 12:00:00", 710], ["2026-10-29 12:00:00", 720]]),
  "ust-hindcast/view/2026-10/Putnok.csv": view([["2026-10-20 12:00:00", 444], ["2026-10-27 12:00:00", 800], ["2026-10-28 12:00:00", 810]]),
  "ust/view/2026-11/Putnok.csv": view([["2026-11-01 12:00:00", 111], ["2026-11-01 12:15:00", null], ["2026-11-29 12:00:00", 119], ["2026-11-30 12:00:00", 130]]),
  "ust-replay/view/2026-11/Putnok.csv": view([["2026-11-01 12:00:00", 222], ["2026-11-01 12:15:00", 333], ["2026-11-29 12:00:00", 229], ["2026-11-30 12:00:00", 230]]),
  "ust/view/2026-12/Putnok.csv": view([["2026-12-01 12:00:00", 121]]),
  "ust-replay/view/2026-12/Putnok.csv": view([["2026-12-01 12:00:00", 221]]),
  "ust-hindcast/view/2026-01/Putnok.csv": view([["2026-01-15 12:00:00", 555]]),
  "ust-hindcast/view/2025-06/Putnok.csv": view([["2025-06-15 12:00:00", 666]]),
};
const reads = [];
const env = { UST: { get: async (k) => { reads.push(k); return R2[k] ? { text: async () => R2[k] } : null; } }, GITHUB_TOKEN: "x" };
globalThis.fetch = async () => ({ ok: false, status: 404, text: async () => "" });

async function run(start, end, source = "") {
  reads.length = 0;
  const r = await handleUst(new URL(`https://x/ops/api/ust?site=Putnok&start=${start}&end=${end}&horizon=60${source}`), env);
  const j = await r.json();
  if (!j.columns) return { status: r.status, vals: {}, reads: [] };
  const i = j.columns.indexOf("ust_kwh");
  return { status: r.status, vals: Object.fromEntries((j.rows || []).filter((x) => x[i] != null).map((x) => [x[0], x[i]])), reads: [...reads].filter((k) => k.includes("/view/")) };
}

// ── 分段规则本身 ──
const KEY = (d) => `${d} 00:00:00`;
let sg = ustSegments(KEY("2026-11-01"), KEY("2026-11-02"));
assert.equal(sg.length, 1); assert.deepEqual(sg[0].order, ["replay", "hindcast", "live"], "分界日及以前：事后优先");
sg = ustSegments(KEY("2026-12-01"), KEY("2026-12-02"));
assert.equal(sg.length, 1); assert.deepEqual(sg[0].order, ["live", "replay", "hindcast"], "分界日之后：live 优先");
sg = ustSegments(KEY("2026-11-29"), KEY("2026-12-02"));
assert.equal(sg.length, 2, "跨分界日切成两段");
assert.equal(sg[0].endKey, KEY("2026-11-30")); assert.equal(sg[1].startKey, KEY("2026-11-30"), "11-29 当天算事后优先，11-30 起算 live 优先");
sg = ustSegments(KEY("2026-11-29"), KEY("2026-11-30"));
assert.equal(sg.length, 1); assert.equal(sg[0].order[0], "replay", "11-29 当天整天都是事后优先");
sg = ustSegments(KEY("2026-11-29"), KEY("2026-12-02"), ["live"]);
assert.deepEqual(sg.map((x) => x.order), [["live"], ["live"]], "指定单一来源时两段都用它");

// ── 分界日及以前：replay > hindcast > live ──
let t = await run("2026-11-01", "2026-11-01");
assert.equal(t.vals["2026-11-01 12:00:00"], 222, "replay 优先于 live");
assert.equal(t.vals["2026-11-01 12:15:00"], 333, "live 缺时 replay 也有");
t = await run("2026-10-27", "2026-10-30");
assert.equal(t.vals["2026-10-27 12:00:00"], 800, "replay 没有的日期用 hindcast");
assert.equal(t.vals["2026-10-28 12:00:00"], 710, "replay 优先于 hindcast");
assert.equal(t.vals["2026-10-29 12:00:00"], 720, "replay 优先于 live");
assert.equal(t.vals["2026-10-30 12:00:00"], 930, "replay、hindcast 都没有时才用 live");
t = await run("2026-11-29", "2026-11-29");
assert.equal(t.vals["2026-11-29 12:00:00"], 229, "分界日当天仍是 replay");

// ── 分界日之后：live > replay > hindcast ──
t = await run("2026-11-30", "2026-11-30");
assert.equal(t.vals["2026-11-30 12:00:00"], 130, "分界日之后 live 优先");
t = await run("2026-12-01", "2026-12-01");
assert.equal(t.vals["2026-12-01 12:00:00"], 121, "分界日之后 live 优先（跨月）");
t = await run("2026-11-29", "2026-12-01");
assert.equal(t.vals["2026-11-29 12:00:00"], 229); assert.equal(t.vals["2026-11-30 12:00:00"], 130); assert.equal(t.vals["2026-12-01 12:00:00"], 121, "跨分界日合成一条线");
assert.equal(new Set(t.reads).size, t.reads.length, "同一个月份文件一次请求只读一次");

// ── 其余：只有 hindcast 的老日期、少读 R2、跨月、来源参数 ──
t = await run("2026-10-20", "2026-10-20");
assert.equal(t.vals["2026-10-20 12:00:00"], 444, "只有 hindcast 的时段");
t = await run("2026-01-15", "2026-01-15");
assert.equal(t.vals["2026-01-15 12:00:00"], 555);
assert.deepEqual(t.reads, ["ust-hindcast/view/2026-01/Putnok.csv"], "1 月只读 hindcast，不读 live / replay");
t = await run("2025-06-15", "2025-06-15");
assert.equal(t.vals["2025-06-15 12:00:00"], 666, "2025 年的 hindcast 也读（已导入 R2）");
assert.deepEqual(t.reads, ["ust-hindcast/view/2025-06/Putnok.csv"], "2025 年只读 hindcast");
t = await run("2026-10-20", "2026-11-01");
assert.equal(t.vals["2026-10-20 12:00:00"], 444); assert.equal(t.vals["2026-11-01 12:00:00"], 222, "跨月合成一条线");
t = await run("2026-11-01", "2026-11-01", "&source=live");
assert.equal(t.vals["2026-11-01 12:00:00"], 111, "可单独指定 live");
t = await run("2026-11-01", "2026-11-01", "&source=replay");
assert.equal(t.vals["2026-11-01 12:00:00"], 222, "可单独指定 replay");
t = await run("2026-11-01", "2026-11-01", "&source=bad");
assert.equal(t.status, 400);
console.log("全部通过（按日期分段的来源顺序、replay 没有时退到 hindcast、分界日边界、跨分界日、按月份少读 R2、来源参数校验）");
