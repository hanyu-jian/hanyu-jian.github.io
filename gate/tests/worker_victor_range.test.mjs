// /ops/api/victor-range：Inarcs 的可发 / 实际功率（R2）。用假 R2 验证。
// 运行：node gate/tests/worker_victor_range.test.mjs
import fs from "node:fs";
import assert from "node:assert/strict";

const src = fs.readFileSync(new URL("../worker.js", import.meta.url), "utf-8").replace(/^export default/m, "const __default =");
const { handleVictorRange } = await import(new URL("data:text/javascript;base64," + Buffer.from(src + "\nexport { handleVictorRange };").toString("base64")));

const R2 = {
  "availablePW/inarcs-1/15min/2026.csv": "\ufeffDate,Available power [MW]\n2026-10-15 12:00:00,0.8\n2026-10-15 12:15:00,0.4\n2026-10-15 12:30:00,0.4\n2026-10-15 12:45:00,0.4\n2026-10-15 13:00:00,1\n",
  "GenActivePW/inarcs-1/15min/2026.csv": "\ufeffDate,Active power [MW]\n2026-10-15 12:00:00,0.6\n",
};
const env = { UST: { get: async (k) => (R2[k] ? { text: async () => R2[k] } : null) } };
const get = async (qs) => { const r = await handleVictorRange(new URL("https://x/ops/api/victor-range?" + qs), env); return [r.status, await r.json()]; };

let [st, j] = await get("site=Inarcs%201&start=2026-10-15");
assert.equal(st, 200);
assert.deepEqual(j.columns, ["Date", "available_kwh", "actual_kwh"]);
assert.deepEqual(j.rows.slice(0, 2), [["2026-10-15 12:00:00", 200, 150], ["2026-10-15 12:15:00", 100, null]]);
[, j] = await get("site=Inarcs%201&start=2026-10-15&resolution=hourly");
assert.deepEqual(j.rows, [["2026-10-15 12:00:00", 500, null]], "hourly 缺 15min 不算");

assert.equal((await get("site=Putnok&start=2026-10-15"))[0], 400, "只接受 Inarcs");
assert.equal((await get("site=Inarcs%201&start=2026-01-01&end=2026-06-01"))[0], 400, "超过 62 天");
assert.equal((await get("site=Inarcs%201&start=2026-10-16&end=2026-10-15"))[0], 400);
assert.equal((await get("site=Inarcs%201&start=2026-05-01"))[0], 404);
console.log("worker victor-range: ok");
