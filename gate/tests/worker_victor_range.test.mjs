// /ops/api/victor-range：Inarcs 的可发 / 实际功率、辐照（R2）和表计（vcom 仓库）。用假 GitHub + 假 R2 验证。
// 运行：node gate/tests/worker_victor_range.test.mjs
import fs from "node:fs";
import assert from "node:assert/strict";

const src = fs.readFileSync(new URL("../worker.js", import.meta.url), "utf-8").replace(/^export default/m, "const __default =");
const { handleVictorRange } = await import(new URL("data:text/javascript;base64," + Buffer.from(src + "\nexport { handleVictorRange };").toString("base64")));

const R2 = {
  "availablePW/inarcs-1/15min/2026.csv": "\ufeffDate,Available power [MW]\n2026-10-15 12:00:00,0.8\n2026-10-15 12:15:00,0.4\n",
  "GenActivePW/inarcs-1/15min/2026.csv": "\ufeffDate,Active power [MW]\n2026-10-15 12:00:00,0.6\n",
  "irradiance/inarcs-1/15min/2026.csv": "\ufeffDate,Irradiance (Inarcs 1 02B GHI) [W/m²],Irradiance (Inarcs 1 02B POA) [W/m²],Irradiance (Inarcs 1 06D POA) [W/m²]\n2026-10-15 12:00:00,300,400,500\n2026-10-15 12:15:00,,,410\n2026-10-16 00:00:00,1,1,1\n",
};
let github = "Date,Meter [MWh],Meter [kWh]\n2026-10-15 12:00:00,0.149,149\n2026-10-15 12:15:00,,\n";
globalThis.fetch = async (u) => {
  assert.ok(decodeURIComponent(String(u)).includes("data/meter/victor/2026/15min/Inarcs 1.csv"), String(u));
  if (github instanceof Error) throw github;
  return { ok: true, status: 200, text: async () => github };
};
const env = { UST: { get: async (k) => (R2[k] ? { text: async () => R2[k] } : null) }, GITHUB_TOKEN: "x" };
const get = async (qs) => { const r = await handleVictorRange(new URL("https://x/ops/api/victor-range?" + qs), env); return [r.status, await r.json()]; };

let [st, j] = await get("site=Inarcs%201&start=2026-10-15");
assert.equal(st, 200);
assert.deepEqual(j.columns, ["Date", "available_kwh", "actual_kwh", "poa_wm2", "ghi_wm2", "metered_kwh"]);
assert.deepEqual(j.rows, [
  ["2026-10-15 12:00:00", 200, 150, 450, 300, 149],
  ["2026-10-15 12:15:00", 100, null, 410, null, null],
]);
assert.equal(j.meter_error, null);

github = new Error("boom");
[st, j] = await get("site=Inarcs%201&start=2026-10-15");
assert.equal(st, 200, "表计读不到时其它列照常返回");
assert.equal(j.meter_error, "boom");
assert.equal(j.rows[0][5], null);
assert.equal(j.rows[0][1], 200);

github = "Date,Meter [MWh],Meter [kWh]\n";
assert.equal((await get("site=Putnok&start=2026-10-15"))[0], 400, "只接受 Inarcs");
assert.equal((await get("site=Inarcs%201&start=2026-01-01&end=2026-06-01"))[0], 400, "超过 62 天");
assert.equal((await get("site=Inarcs%201&start=2026-10-16&end=2026-10-15"))[0], 400);
assert.equal((await get("site=Inarcs%201&start=2026-05-01"))[0], 404);
console.log("worker victor-range: ok");
