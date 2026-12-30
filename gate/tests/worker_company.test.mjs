// /ops/api/company：只返回所选项目的公司。用假 GitHub 和虚构数据验证（真实公司信息只在私有仓库）。
// 运行：node gate/tests/worker_company.test.mjs
import fs from "node:fs";
import assert from "node:assert/strict";

const src = fs.readFileSync(new URL("../worker.js", import.meta.url), "utf-8").replace(/^export default/m, "const __default =");
const { handleCompany } = await import(new URL("data:text/javascript;base64," + Buffer.from(src + "\nexport { handleCompany };").toString("base64")));

const file = JSON.stringify({ fields: ["Company name", "Tax number"], projects: { victor: [{ "Company name": "A" }], tokaj: [{ "Company name": "B" }], other: [{ "Company name": "C" }] } });
globalThis.fetch = async (u) => {
  assert.ok(String(u).includes("data/company/companies.json"), String(u));
  return { ok: true, status: 200, text: async () => file };
};
const get = async (qs) => { const r = await handleCompany(new URL("https://x/ops/api/company?" + qs), { GITHUB_TOKEN: "x" }); return [r.status, await r.json()]; };

let [st, j] = await get("project=victor");
assert.equal(st, 200);
assert.deepEqual(j.companies, [{ "Company name": "A" }]);
[, j] = await get("project=tokaj");
assert.deepEqual(j.companies, [{ "Company name": "B" }]);
assert.equal((await get("project=other"))[0], 400, "不属于两个项目的公司不提供");
assert.equal((await get(""))[0], 400);
console.log("worker company: ok");
