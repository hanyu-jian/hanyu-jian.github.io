// 理论发电量和辐照改读 R2：key 命名（场站 slug）、原文转发、小时由 15min 相加（4 个齐全才算）、不再请求 vcom 仓库。
// 运行：node gate/tests/worker_r2_data.test.mjs
import fs from "node:fs";
import assert from "node:assert/strict";

const src = fs.readFileSync(new URL("../worker.js", import.meta.url), "utf-8").replace(/^export default/m, "const __default =");
const { handleTheoretical, handleVcomYearCsv, r2Slug } = await import(new URL("data:text/javascript;base64," + Buffer.from(src + "\nexport { handleTheoretical, handleVcomYearCsv, r2Slug };").toString("base64")));

assert.equal(r2Slug("Putnok"), "putnok");
assert.equal(r2Slug("Szuhakálló 1"), "szuhakallo-1");
assert.equal(r2Slug("Szuhakálló 2"), "szuhakallo-2");           // 和采集程序里的 slug() 一致，否则读不到文件

const BOM = "﻿";
const head = "Date,POA avg [W/m²],Theoretical production [MWh],Theoretical production [kWh],Theoretical power [MW]\n";
const row = (d, poa, kwh) => (kwh === "" ? `${d},${poa},,,` : `${d},${poa},${kwh / 1000},${kwh},${kwh / 250}`);
const theo = BOM + head + [
  row("2026-11-07 09:45:00", 100, 10),
  row("2026-11-07 10:00:00", 200, 100.25), row("2026-11-07 10:15:00", 300, 100.25), row("2026-11-07 10:30:00", 400, 100.25), row("2026-11-07 10:45:00", 500, 100.25),
  row("2026-11-07 11:00:00", 200, 50), row("2026-11-07 11:15:00", 200, 50), row("2026-11-07 11:30:00", 200, 50),                                  // 只有 3 个
  row("2026-11-07 12:00:00", 0, 0), row("2026-11-07 12:15:00", 0, 0), row("2026-11-07 12:30:00", 0, 0), row("2026-11-07 12:45:00", 0, 0),
  row("2026-11-07 13:00:00", 100, 5), row("2026-11-07 13:15:00", 100, ""), row("2026-11-07 13:30:00", 100, 5), row("2026-11-07 13:45:00", 100, 5),   // 有一个缺测
  row("2026-11-08 00:00:00", 1, 1),
].join("\n") + "\n";
const irr = BOM + "Date,Irradiance (Szuhakálló 1 TC05 GHI) [W/m²],Irradiance (Szuhakálló 1 TC05 POA) [W/m²]\n2026-11-07 10:00:00,1,2\n";
const R2 = { "theoretical-production/putnok/15min/2026.csv": theo, "irradiance/szuhakallo-1/15min/2026.csv": irr };
const reads = [], fetched = [];
const env = { UST: { get: async (k) => { reads.push(k); return R2[k] === undefined ? null : { text: async () => R2[k] }; } }, GITHUB_TOKEN: "x" };
globalThis.fetch = async (u) => { fetched.push(String(u)); return { ok: false, status: 404, text: async () => "" }; };

// /ops/api/theoretical：R2 原文（去掉 BOM），不请求 GitHub
let r = await handleTheoretical(new URL("https://x/ops/api/theoretical?site=Putnok&year=2026"), env);
assert.equal(r.status, 200);
assert.equal(await r.text(), theo.slice(1));
r = await handleTheoretical(new URL("https://x/ops/api/theoretical?site=Putnok&year=2025"), env);
assert.equal(r.status, 404, "没有这一年的文件");
// /ops/api/irradiance：R2 的 15min 辐照，场站名带重音符号也能找到
r = await handleVcomYearCsv("irradiance", new URL("https://x/ops/api/irradiance?site=" + encodeURIComponent("Szuhakálló 1") + "&year=2026"), env);
assert.equal(r.status, 200);
assert.equal(await r.text(), irr.slice(1));
assert.ok(reads.includes("irradiance/szuhakallo-1/15min/2026.csv"));
assert.deepEqual(fetched, [], "理论发电量和辐照不再请求 vcom 仓库");
r = await handleVcomYearCsv("irradiance", new URL("https://x/ops/api/irradiance?site=Putnok&year=2026"), env);
assert.equal(r.status, 404);

// 小时：直接读 R2 里算好的 hourly 文件（Worker 不聚合，免费版 CPU 额度很紧）
R2["theoretical-production/putnok/hourly/2026.csv"] = BOM + head + "2026-11-07 10:00:00,350,0.401,401,0.401\n";
const { loadTheory } = await import(new URL("data:text/javascript;base64," + Buffer.from(src + "\nexport { loadTheory };").toString("base64")));
assert.equal(await loadTheory(env, 2026, "hourly", "Putnok"), R2["theoretical-production/putnok/hourly/2026.csv"].slice(1));
assert.equal(await loadTheory(env, 2026, "15min", "Putnok"), theo.slice(1));
assert.equal(await loadTheory(env, 2025, "hourly", "Putnok"), null);
assert.deepEqual(fetched, [], "不请求 vcom 仓库");
console.log("全部通过（slug、原文转发、不请求 GitHub、15min / hourly 都读 R2）");
