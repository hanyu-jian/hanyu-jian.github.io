// /ops/api/axpo-quotes 和 /ops/api/axpo-overrides：读、写、校验、防跨站、乐观锁。运行：node gate/tests/worker_axpo_overrides.test.mjs
import fs from "node:fs";
import assert from "node:assert/strict";

const src = fs.readFileSync(new URL("../worker.js", import.meta.url), "utf-8").replace(/^export default/m, "const __default =");
const { handleAxpoQuotes, handleAxpoOverrides } = await import(new URL("data:text/javascript;base64," + Buffer.from(src + "\nexport { handleAxpoQuotes, handleAxpoOverrides };").toString("base64")));

// 内存版 R2（etag + onlyIf）
function bucket(init = {}) {
  const m = new Map(Object.entries(init).map(([k, v]) => [k, { body: v, etag: "e0" }]));
  let n = 0, raceOnce = null;
  return {
    m, race: (fn) => { raceOnce = fn; },
    get: async (k) => { const o = m.get(k); return o ? { text: async () => o.body, etag: o.etag } : null; },
    put: async (k, body, opt) => {
      if (raceOnce) { const f = raceOnce; raceOnce = null; f(m); }
      const cur = m.get(k);
      if (opt?.onlyIf?.etagMatches && (!cur || cur.etag !== opt.onlyIf.etagMatches)) return null;
      if (opt?.onlyIf?.etagDoesNotMatch === "*" && cur) return null;
      m.set(k, { body, etag: "e" + ++n });
      return { etag: "e" + n };
    },
  };
}
const ORIGIN = "https://dash.example";
const post = (body, h = {}) => new Request(ORIGIN + "/ops/api/axpo-overrides", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body),
  headers: { Origin: ORIGIN, "X-Requested-With": "ops-trading", "Content-Type": "application/json", ...h } });
const NOW = new Date("2026-12-16T14:00:00Z");           // 15:00 Budapest
const T_OK = "2026-12-16 16:15", T_LATE = "2026-12-16 15:45";   // 75 min ahead / 45 min ahead
const call = (env, req, now = NOW) => handleAxpoOverrides(req, new URL(req.url), env, "alice", now);

// quotes
let env = { UST: bucket({ "axpo/quotes/2026-12-16.json": '{"products":{"x":1}}' }) };
let r = await handleAxpoQuotes(new URL(ORIGIN + "/ops/api/axpo-quotes?date=2026-12-16"), env);
assert.equal(await r.text(), '{"products":{"x":1}}');
assert.deepEqual(await (await handleAxpoQuotes(new URL(ORIGIN + "/ops/api/axpo-quotes?date=2026-12-17"), env)).json(), { products: {} });
assert.equal((await handleAxpoQuotes(new URL(ORIGIN + "/ops/api/axpo-quotes?date=../x"), env)).status, 400);

// overrides: 读
env = { UST: bucket() };
assert.deepEqual(await (await call(env, new Request(ORIGIN + "/ops/api/axpo-overrides?date=2026-12-16"))).json(), { items: {} });

// 写：skip / set / clear
r = await call(env, post({ date: "2026-12-16", t: T_OK, mode: "skip" }));
assert.equal(r.status, 200);
let doc = await r.json();
assert.equal(doc.items[T_OK].mode, "skip");
assert.equal(doc.items[T_OK].by, "alice");
r = await call(env, post({ date: "2026-12-16", t: "2026-12-16 16:30", mode: "set", tr: -1.23456 }));
doc = await r.json();
assert.equal(doc.items["2026-12-16 16:30"].tr, -1.235);
assert.equal(Object.keys(doc.items).length, 2, "第二笔不覆盖第一笔");
r = await call(env, post({ date: "2026-12-16", t: T_OK, mode: "clear" }));
assert.deepEqual(Object.keys((await r.json()).items), ["2026-12-16 16:30"]);
assert.equal(JSON.parse(env.UST.m.get("axpo/overrides/2026-12-16.json").body).items["2026-12-16 16:30"].tr, -1.235, "已写进 R2");

// take：点成交一条报价 = 量定为这条报价自己的量 + 接受这一条
r = await call(env, post({ date: "2026-12-16", t: "2026-12-16 16:30", mode: "take", offer: "c66f8588-5757-45ca", tr: 1 }));
doc = await r.json();
assert.equal(r.status, 200);
assert.deepEqual([doc.items["2026-12-16 16:30"].mode, doc.items["2026-12-16 16:30"].tr, doc.items["2026-12-16 16:30"].take.offer], ["set", 1, "c66f8588-5757-45ca"]);
r = await call(env, post({ date: "2026-12-16", t: "2026-12-16 16:30", mode: "set", tr: 2 }));
assert.equal((await r.json()).items["2026-12-16 16:30"].take.offer, "c66f8588-5757-45ca", "改量不会丢掉点成交的记录");
assert.equal((await call(env, post({ date: "2026-12-16", t: "2026-12-16 16:30", mode: "take", offer: "c66f8588-5757-45ca" }))).status, 400, "点成交必须带量");
assert.equal((await call(env, post({ date: "2026-12-16", t: "2026-12-16 16:30", mode: "take", offer: "x", tr: 1 }))).status, 400);
assert.equal((await call(env, post({ date: "2026-12-16", t: "2026-12-16 16:30", mode: "take", offer: "../../etc/passwd", tr: 1 }))).status, 400);
assert.equal((await call(env, post({ date: "2026-12-16", t: "2026-12-16 16:30", mode: "take", offer: "c66f8588-5757-45ca", tr: 9 }))).status, 400);
assert.equal((await call(env, post({ date: "2026-12-16", t: "2026-12-16 15:45", mode: "take", offer: "c66f8588-5757-45ca", tr: 1 }))).status, 409);
r = await call(env, post({ date: "2026-12-16", t: "2026-12-16 16:00", mode: "take", offer: "c66f8588-5757-45ca", tr: 1 }), new Date("2026-12-16T13:58:30Z"));      // 61.5 分钟前：还来得及
assert.equal(r.status, 200);
r = await call(env, post({ date: "2026-12-16", t: "2026-12-16 16:00", mode: "take", offer: "c66f8588-5757-45ca", tr: 1 }), new Date("2026-12-16T14:00:30Z"));      // 59.5 分钟前：已过 61 分钟线
assert.equal(r.status, 409);

// 防护
const bad = async (req, status, now) => assert.equal((await call(env, req, now)).status, status, "expected " + status);
await bad(post({ date: "2026-12-16", t: T_OK, mode: "skip" }, { Origin: "https://evil.example" }), 403);
await bad(post({ date: "2026-12-16", t: T_OK, mode: "skip" }, { Origin: "" }), 403);
await bad(post({ date: "2026-12-16", t: T_OK, mode: "skip" }, { "X-Requested-With": "" }), 403);
await bad(post({ date: "2026-12-16", t: T_OK, mode: "skip" }, { "Content-Type": "text/plain" }), 415);
await bad(post("not json"), 400);
await bad(post({ date: "2026-12-16", t: "2026-12-16 16:20", mode: "skip" }), 400);       // 不是 15 分钟边界
await bad(post({ date: "2026-12-17", t: T_OK, mode: "skip" }), 400);                    // 日期和产品不是同一天
await bad(post({ date: "2026-12-16", t: T_OK, mode: "delete" }), 400);
await bad(post({ date: "2026-12-16", t: T_OK, mode: "set", tr: 9 }), 400);              // 超过上限
await bad(post({ date: "2026-12-16", t: T_OK, mode: "set", tr: "abc" }), 400);
await bad(post({ date: "2026-12-16", t: T_OK, mode: "set" }), 400);
await bad(post({ date: "2026-12-16", t: T_LATE, mode: "skip" }), 409);                  // 已经来不及
await bad(new Request(ORIGIN + "/ops/api/axpo-overrides", { method: "PUT" }), 405);
// 夏令时/冬令时：用布达佩斯当地时间比较，UTC 14:00 = 当地 15:00（冬令时）
await bad(post({ date: "2026-12-16", t: "2026-12-16 16:00", mode: "skip" }), 409);       // 60 分钟：太晚（要求至少 62 分钟）
assert.equal((await call(env, post({ date: "2026-12-16", t: "2026-12-16 16:15", mode: "skip" }))).status, 200);

// 并发写：第一次 put 前别人改了文件 → 重试后两边的修改都在
env = { UST: bucket({ "axpo/overrides/2026-12-16.json": '{"items":{}}' }) };
env.UST.race((m) => m.set("axpo/overrides/2026-12-16.json", { body: JSON.stringify({ items: { "2026-12-16 17:00": { mode: "skip" } } }), etag: "other" }));
r = await call(env, post({ date: "2026-12-16", t: T_OK, mode: "skip" }));
assert.equal(r.status, 200);
assert.deepEqual(Object.keys((await r.json()).items).sort(), ["2026-12-16 16:15", "2026-12-16 17:00"]);
console.log("worker_axpo_overrides: ok");
