// Cloudflare Worker：静态网站前面的「门卫」。
// 普通看板由 Cloudflare Access（公司邮箱验证码）把关，Worker 本身没有登录页。
// 前提：Worker 的 workers.dev 地址（Production 和 Preview）必须关闭，只通过绑定了 Access 的自定义域名访问；
// 否则任何人可以绕过 Access 直接打开网站。
//
// 可选的额外保险（普通变量，Worker → Settings → Variables and Secrets）：
//   ACCESS_TEAM_DOMAIN = 团队域名，形如 xxx.cloudflareaccess.com
//   ACCESS_AUD         = Access 应用的 Application Audience (AUD) Tag
// 两个都配置后，Worker 会校验 Access 签发的 JWT（签名、有效期、iss、aud），绕过 Access 的请求一律 401；不配置则不校验。
//
// 运营数据（/ops/…，匈牙利五个场站的发电量）使用「完全独立」的另一套 token：
//   OPS_TOKENS = alice:optoken1,bob:optoken2   Secret；名字:token，逗号分隔。进 /ops/ 要先通过 Access 邮箱登录，再输入运营 token
//   GITHUB_TOKEN = 只读（Contents: Read-only）、只授权 vcom 仓库的 fine-grained token，Secret；用来读私有 vcom 仓库的发电量 CSV
//   GITHUB_REPO  = 可选变量，默认 hanyu-jian/vcom
// 运营 token 只能打开 /ops/ 下的页面和接口；通过 Access 登录的同事默认打不开 /ops/，必须另有运营 token。
// OPS_TOKENS 没配置时 /ops/ 一律拒绝，不影响其它页面。

const PAGES = new Set([
  "capacity", "capture-price", "generation-overview", "generation-type", "imbalance", "balancing-afrr-capacity", "energy-activation",
  "load", "price-intraday", "price-overview", "price-spread", "project",
]);
const OPS_COOKIE = "ops_token";
// 运营页面：对外地址 /ops/<name> → 文件 ops/ops-<name>.html。新增页面（如 capture-price）时把名字加进来即可。
const OPS_PAGE_NAMES = new Set(["overview", "capture-price", "imbalance", "go", "id-curtailment", "strategy", "trade", "victor"]);   // "trading" is only a redirect to /ops/trade
const OPS_HOME = "/ops/overview";
const MAX_AGE = 60 * 60 * 24 * 30;

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function eq(a, b) {
  // 常量时间比较，避免通过响应时间猜 token
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function whoIs(token, env, list) {
  if (!token) return null;
  let found = null;
  for (const pair of (list || "").split(",")) {
    const i = pair.indexOf(":");
    if (i > 0 && eq(pair.slice(i + 1).trim(), token)) found = pair.slice(0, i).trim();
  }
  return found;
}

function readCookie(request, name) {
  for (const part of (request.headers.get("Cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

const setCookie = (token, name, path = "/") =>
  `${name}=${encodeURIComponent(token)}; Path=${path}; HttpOnly; Secure; SameSite=Lax; Max-Age=${MAX_AGE}`;
const clearCookie = (name, path = "/") => `${name}=; Path=${path}; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

// 只允许站内相对路径，防止被利用做跳转到别的网站
const safeNext = (n) => (typeof n === "string" && n.startsWith("/") && !n.startsWith("//") ? n : "/");

function redirect(location, cookie) {
  const h = new Headers({ Location: location, "Cache-Control": "no-store" });
  if (cookie) h.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers: h });
}

function loginPage(message, next, status = 200, opts = {}) {
  const action = opts.action || "/login";
  const title = opts.title || "Access Required";
  const sub = opts.sub || "Enter your access token to continue";
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{display:flex;justify-content:center;align-items:center;min-height:100vh;background:#f0f2f5;font-family:'Segoe UI',Tahoma,Geneva,Verdana,sans-serif}
.box{background:#fff;padding:48px 40px;border-radius:20px;box-shadow:0 8px 30px rgba(0,0,0,.1);width:min(380px,92vw);text-align:center}
.lock{font-size:56px;margin-bottom:16px}h2{color:#2c3e50;font-size:1.6rem;margin-bottom:8px}
.sub{color:#6c757d;font-size:.95rem;margin-bottom:32px}
input{width:100%;padding:14px 16px;border:2px solid #e0e4e9;border-radius:10px;font-size:1rem;outline:none;margin-bottom:16px;color:#2c3e50}
input:focus{border-color:#2c3e50}
button{width:100%;padding:14px;background:#2c3e50;color:#fff;border:none;border-radius:10px;font-size:1rem;font-weight:600;cursor:pointer}
button:hover{background:#1e2b38}.err{color:#e74c3c;font-size:.9rem;margin-top:14px}
</style></head><body><form class="box" method="POST" action="${esc(action)}">
<div class="lock">🔒</div><h2>${esc(title)}</h2><p class="sub">${esc(sub)}</p>
<input type="password" name="token" placeholder="Access token" autocomplete="current-password" autofocus required>
<input type="hidden" name="next" value="${esc(next)}">
<button type="submit">Enter</button>${message ? `<p class="err">${esc(message)}</p>` : ""}
</form></body></html>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" },
  });
}

// ── 读取私有 vcom 仓库的发电量 CSV（用 Secret GITHUB_TOKEN，只读 Contents）──────────────
// 需要：Secret GITHUB_TOKEN（fine-grained，只授权 vcom 仓库，Contents: Read-only）；变量 GITHUB_REPO 可选，默认 hanyu-jian/vcom
const SITES = ["Putnok", "Serenyfalva", "Sajokaza", "Szuhakálló 1", "Szuhakálló 2"];
const FIRST_YEAR = 2024;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" },
  });

const nextDay = (d) => new Date(Date.parse(d + "T00:00:00Z") + 86400000).toISOString().slice(0, 10);
const daysBetween = (a, b) => (Date.parse(b) - Date.parse(a)) / 86400000;

// 第一个时间戳 >= key 的行的起始位置。CSV 按时间升序，直接对文本做二分，不用把整个文件解析成数组
// （免费版 Worker 每次请求只有约 10ms CPU，解析几万行会超）。
function lowerBound(text, key, lo) {
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    let ls = text.lastIndexOf("\n", mid - 1) + 1;
    if (ls < lo) ls = lo;
    if (text.substr(ls, 19) < key) {
      const nl = text.indexOf("\n", ls);
      lo = nl === -1 ? hi : nl + 1;
    } else {
      hi = ls;
    }
  }
  return lo;
}

async function loadFile(env, path, repo = env.GITHUB_REPO || "hanyu-jian/vcom", token = env.GITHUB_TOKEN) {
  const res = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github.raw+json",
      "User-Agent": "energy-dashboard",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    cf: { cacheEverything: true, cacheTtl: 600 }, // 数据一天才更新一次，边缘缓存 10 分钟
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub ${res.status}`);
  let text = await res.text();
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

// ── R2（binding UST，同一个存储桶）里的实测辐照和理论发电量 ───────────────────────────
// 服务器上的采集程序每 5 分钟从远景 SCADA 更新，历史部分是一次性从 vcom 仓库导入的（2024 年起）。网站只读 R2，不再读 vcom 仓库里的这两类数据。
//   irradiance/<场站>/{5min,15min}/<年>.csv                  辐照：5min 是区间终点标签，15min 是区间起点标签
//   theoretical-production/<场站>/{5min,15min}/<年>.csv      理论发电量：区间起点标签，列：Date, POA avg, MWh, kWh, Theoretical power [MW]
//   theoretical-production/<场站>/hourly/<年>.csv   小时（4 个 15min 相加，缺一不可；区间起点标签），由采集程序算好
const IRRADIANCE_PREFIX = "irradiance";
const THEORY_PREFIX = "theoretical-production";
const ACTUAL_PREFIX = "GenActivePW";               // 远景 SITE.GenActivePW（实际功率），15min 文件区间起点标签，列：Date, Active power [MW]
const AVAIL_PREFIX = "availablePW";               // 远景 SITE.AvailablePW（可发功率），15min 文件区间起点标签，列：Date, Available power [MW]
const r2Slug = (site) => site.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");   // Szuhakálló 1 -> szuhakallo-1，和采集程序一致

async function loadR2(env, key) {
  const o = await env.UST.get(key);
  if (!o) return null;
  let text = await o.text();
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

// 理论发电量：resolution = 15min 或 hourly，都是 R2 里现成的文件（小时文件由采集程序算好，Worker 不做聚合）
async function loadTheory(env, y, resolution, site) {
  return loadR2(env, `${THEORY_PREFIX}/${r2Slug(site)}/${resolution}/${y}.csv`);
}

// 可发功率 SITE.AvailablePW / 实际功率 SITE.GenActivePW（MW，15 分钟平均，两者的 R2 文件格式相同，第 2 列是功率）-> Map<区间起点, kWh per interval>；hourly 由 4 个 15min 相加（缺一不可）。读不到或还没有这个文件就返回空 Map，不影响其它数据。
async function loadAvailable(env, y0, y1, site, startKey, endKey, resolution, prefix = AVAIL_PREFIX) {
  const mw = new Map();
  for (let y = y0; y <= y1; y++) {
    try {
      const text = await loadR2(env, `${prefix}/${r2Slug(site)}/15min/${y}.csv`);
      if (text) sliceRows(text, startKey, endKey, [1], mw, 0, 1);
    } catch (e) { /* 可发功率只是参考线，读失败就不画 */ }
  }
  const q = new Map();
  for (const [t, r] of mw) if (r[0] !== null && !Number.isNaN(r[0])) q.set(t, r[0] * 250);      // MW 平均 × 0.25 h × 1000 = kWh
  if (resolution === "15min") return q;
  const hours = new Map();
  for (const [t, v] of q) { const k = t.slice(0, 13) + ":00:00"; const o = hours.get(k) || { sum: 0, n: 0 }; o.sum += v; o.n++; hours.set(k, o); }
  const out = new Map();
  for (const [k, o] of hours) if (o.n === 4) out.set(k, o.sum);
  return out;
}

// ── /production：理论发电量 + 预测发电量 ─────────────────────────────────────
// 两个目录的 15min / hourly 都是布达佩斯当地时间、区间起点标签，可以直接按时间戳对齐。
const PROD_RESOLUTIONS = ["15min", "hourly"];
const PROD_MAX_DAYS = { "15min": 100, hourly: 400 }; // 免费版 Worker CPU 很紧，15min 一次别查太久
const PROD_COLUMNS = ["theoretical_kwh", "da", "ida1", "ida2", "ida3", "id3_16_20", "id3_11_15"];

// 取出 [startKey, endKey) 的行，返回 Map<时间戳, 数值数组>；valueCols 是要取的列下标
function sliceRows(text, startKey, endKey, valueCols, into, slot, width) {
  const nl = text.indexOf("\n");
  const dataStart = nl + 1;
  const a = lowerBound(text, startKey, dataStart);
  const b = lowerBound(text, endKey, dataStart);
  if (b <= a) return;
  for (const line of text.slice(a, b).split("\n")) {
    if (!line) continue;
    const f = line.replace(/\r/g, "").split(",");
    let row = into.get(f[0]);
    if (!row) {
      row = new Array(width).fill(null);
      into.set(f[0], row);
    }
    valueCols.forEach((c, k) => {
      const v = f[c];
      row[slot + k] = v === undefined || v === "" ? null : Number(v);
    });
  }
}

async function handleProduction(url, env) {
  const q = url.searchParams;
  const site = q.get("site");
  const start = q.get("start");
  const end = q.get("end") || start;
  const resolution = q.get("resolution") || "15min";

  if (!SITES.includes(site)) return json({ error: `site must be one of ${SITES.join(" / ")}` }, 400);
  if (!PROD_RESOLUTIONS.includes(resolution)) return json({ error: "resolution must be 15min or hourly" }, 400);
  if (!DATE_RE.test(start || "") || !DATE_RE.test(end) || Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end)))
    return json({ error: "start / end must be YYYY-MM-DD" }, 400);
  if (end < start) return json({ error: "end must not be before start" }, 400);
  if (daysBetween(start, end) + 1 > PROD_MAX_DAYS[resolution])
    return json({ error: `${resolution} allows at most ${PROD_MAX_DAYS[resolution]} days per request` }, 400);

  const startKey = `${start} 00:00:00`;
  const endKey = `${nextDay(end)} 00:00:00`;
  const y0 = Math.max(FIRST_YEAR, Number(start.slice(0, 4)));
  const y1 = Number(end.slice(0, 4));
  const name = encodeURIComponent(site);

  const merged = new Map();
  let any = false;
  for (let y = y0; y <= y1; y++) {
    const [theo, fc] = await Promise.all([
      loadTheory(env, y, resolution, site),
      loadFile(env, `data/production forecast/${y}/${resolution}/${name}.csv`),
    ]);
    // theoretical 列：Date, POA, MWh, kWh → 取第 3 列；forecast 列：Date, I..N → 取第 1~6 列
    if (theo) { any = true; sliceRows(theo, startKey, endKey, [3], merged, 0, PROD_COLUMNS.length); }
    if (fc) { any = true; sliceRows(fc, startKey, endKey, [1, 2, 3, 4, 5, 6], merged, 1, PROD_COLUMNS.length); }
  }
  if (!any) return json({ error: "No data for this site / period" }, 404);

  const rows = [...merged.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([t, v]) => [t, ...v]);
  return json({
    site,
    resolution,
    unit: "kWh per interval",
    timezone: "Europe/Budapest (local time, interval start)",
    columns: ["Date", ...PROD_COLUMNS],
    rows,
  });
}



// ── /ust：理论发电量 + 超短期（UST）预测发电量 ───────────────────────────────────
// UST 数据在 R2（绑定名 UST，桶里 ust/view/<YYYY-MM>/<场站>.csv），是每个 15 分钟时段存了 16 档提前量的宽表。
// 用户选提前量 H（horizon，分钟），这里对每个时段取「提前量 >= H 里最小的那一档」的 kWh，那一档缺就退到更大的。
// 时间标签和 /production 一样：布达佩斯当地时间、区间起点。hourly 由 4 个 15 分钟相加（4 个齐全才算），起点标签。
const UST_HORIZONS = [15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195, 210, 225, 240];
const UST_DEFAULT_H = 60;
const UST_MAX_DAYS = 62; // 宽表一行 49 列，免费版 Worker CPU 很紧，单次别查太久
// da_kwh：原来的 DA（日前报量）预测，来自 vcom 仓库 data/production forecast 的第 I 列，页面上画成灰色虚线。
const UST_COLUMNS = ["theoretical_kwh", "ust_kwh", "ust_horizon_min", "da_kwh"];

// 三个来源的宽表格式完全一样，页面上合成一条橙线（不区分来源）：
//   live     = ust/          实时影子运行（2026-10-29 起）；实测输入有时陈旧
//   replay   = ust-replay/   乙方事后回放（2026-10-25 起）
//   hindcast = ust-hindcast/ 乙方回测（2026-01-01 ~ 2026-10-25）
// 同一个时段多个来源都有值时，按日期分段的顺序取第一个（见下面 UST_REPLAY_FIRST_UNTIL：分界日及以前事后版本优先，之后 live 优先），缺了才用后面的。
// 月份范围只用来少读 R2（范围外的月份肯定没有该来源的文件）。
const UST_SOURCES = {
  live: { prefix: "ust", from: "2026-10", to: "9999-12" },
  replay: { prefix: "ust-replay", from: "2026-10", to: "9999-12" },
  hindcast: { prefix: "ust-hindcast", from: "2024-01", to: "2026-10" },     // 乙方回测：2025 年已导入（2024 年有就读，没有就是读不到文件，不影响）
};
const UST_SOURCE_ORDER = ["live", "replay", "hindcast"];

// 前端展示的来源顺序，按日期分段（只改「展示时取哪个来源」，R2 里的 live / replay / hindcast 数据都不动，随时可以改回）：
//   <= UST_REPLAY_FIRST_UNTIL：事后版本优先——replay，没有 replay 的日期用 hindcast，live 垫底
//   >  UST_REPLAY_FIRST_UNTIL：live 优先，replay、hindcast 垫底
// 注意 live 只有 2026-10-29 起、replay 只有 2026-10-26 起，更早的日期本来就只有 hindcast。
const UST_REPLAY_FIRST_UNTIL = "2026-11-29";
const UST_ORDER_REPLAY_FIRST = ["replay", "hindcast", "live"];
const prevDay = (d) => new Date(Date.parse(d + "T00:00:00Z") - 86400000).toISOString().slice(0, 10);

// [startKey, endKey)（"YYYY-MM-DD HH:MM:SS"，endKey 不含）按分界日切成一到两段，每段带自己的来源顺序。
// order 给定（比如用户指定了单一来源）时，两段都用它。
function ustSegments(startKey, endKey, order = null) {
  const cut = `${nextDay(UST_REPLAY_FIRST_UNTIL)} 00:00:00`;
  const segs = [];
  if (startKey < cut) segs.push({ startKey, endKey: endKey < cut ? endKey : cut, order: order || UST_ORDER_REPLAY_FIRST });
  if (endKey > cut) segs.push({ startKey: startKey > cut ? startKey : cut, endKey, order: order || UST_SOURCE_ORDER });
  return segs;
}

// 按分段顺序依次把各来源的视图交给 fn(text, segStartKey, segEndKey)。同一个月份文件在一次请求里只读一次。
async function eachUstView(env, site, startKey, endKey, fn, order = null) {
  const cache = new Map();
  for (const seg of ustSegments(startKey, endKey, order)) {
    for (const src of seg.order) {
      const cfg = UST_SOURCES[src];
      for (const month of monthsBetween(seg.startKey.slice(0, 10), prevDay(seg.endKey.slice(0, 10)))) {
        if (month < cfg.from || month > cfg.to) continue;
        const ck = `${cfg.prefix}/${month}`;
        if (!cache.has(ck)) cache.set(ck, await loadUstView(env, month, site, cfg.prefix));
        const text = cache.get(ck);
        if (text) fn(text, seg.startKey, seg.endKey);
      }
    }
  }
}

async function loadUstView(env, month, site, prefix = "ust") {
  const obj = await env.UST.get(`${prefix}/view/${month}/${site}.csv`);
  if (!obj) return null;
  let text = await obj.text();
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

// 宽表 -> into: Map<时间戳, [theoretical, ust_kwh, 实际用到的提前量]>，只填 ust 两个槽
// fillOnly：该时段已经有值就不覆盖（多来源合并时，靠前的来源优先）
function sliceUst(text, startKey, endKey, minH, into, fillOnly = false) {
  const nl = text.indexOf("\n");
  const header = text.slice(0, nl).replace(/\r/g, "").split(",");
  const cand = UST_HORIZONS.filter((h) => h >= minH)
    .map((h) => [h, header.indexOf(`kWh h${h}`)])
    .filter(([, i]) => i > 0);
  const a = lowerBound(text, startKey, nl + 1);
  const b = lowerBound(text, endKey, nl + 1);
  if (b <= a) return;
  for (const line of text.slice(a, b).split("\n")) {
    if (!line) continue;
    const f = line.replace(/\r/g, "").split(",");
    let hit = null;
    for (const [h, i] of cand) {
      if (f[i] !== undefined && f[i] !== "") { hit = [Number(f[i]), h]; break; }
    }
    let row = into.get(f[0]);
    if (!row) { row = new Array(UST_COLUMNS.length).fill(null); into.set(f[0], row); }
    if (hit && !(fillOnly && row[1] !== null)) { row[1] = hit[0]; row[2] = hit[1]; }
  }
}

function monthsBetween(start, end) {
  const out = [];
  let y = Number(start.slice(0, 4)), m = Number(start.slice(5, 7));
  const y1 = Number(end.slice(0, 4)), m1 = Number(end.slice(5, 7));
  while (y < y1 || (y === y1 && m <= m1)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    if (++m > 12) { m = 1; y++; }
  }
  return out;
}

async function handleUst(url, env) {
  const q = url.searchParams;
  const site = q.get("site");
  const start = q.get("start");
  const end = q.get("end") || start;
  const resolution = q.get("resolution") || "15min";
  const horizon = q.get("horizon") === null ? UST_DEFAULT_H : Number(q.get("horizon"));
  const source = q.get("source") || "all";   // all = 按日期分段的顺序合并（<= 2026-11-29 为 replay > hindcast > live，之后 live > replay > hindcast）；也可单独指定一个来源（排查用）

  if (source !== "all" && !(source in UST_SOURCES)) return json({ error: `source must be all / ${Object.keys(UST_SOURCES).join(" / ")}` }, 400);
  if (!SITES.includes(site)) return json({ error: `site must be one of ${SITES.join(" / ")}` }, 400);
  if (!PROD_RESOLUTIONS.includes(resolution)) return json({ error: "resolution must be 15min or hourly" }, 400);
  if (!UST_HORIZONS.includes(horizon)) return json({ error: `horizon must be one of ${UST_HORIZONS.join(" / ")}` }, 400);
  if (!DATE_RE.test(start || "") || !DATE_RE.test(end) || Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end)))
    return json({ error: "start / end must be YYYY-MM-DD" }, 400);
  if (end < start) return json({ error: "end must not be before start" }, 400);
  if (daysBetween(start, end) + 1 > UST_MAX_DAYS) return json({ error: `at most ${UST_MAX_DAYS} days per request` }, 400);

  const startKey = `${start} 00:00:00`;
  const endKey = `${nextDay(end)} 00:00:00`;
  const y0 = Math.max(FIRST_YEAR, Number(start.slice(0, 4)));
  const y1 = Number(end.slice(0, 4));
  const name = encodeURIComponent(site);

  const merged = new Map();
  let any = false;
  // 理论发电量来自 R2（15min 或 hourly 文件），DA 预测来自 vcom 仓库
  for (let y = y0; y <= y1; y++) {
    const [theo, fc] = await Promise.all([
      loadTheory(env, y, resolution, site),
      loadFile(env, `data/production forecast/${y}/${resolution}/${name}.csv`),
    ]);
    // theoretical 列：Date, POA, MWh, kWh → 取第 3 列；production forecast 列：Date, I..N → 只取第 1 列（I = DA）
    if (theo) { any = true; sliceRows(theo, startKey, endKey, [3], merged, 0, UST_COLUMNS.length); }
    if (fc) { any = true; sliceRows(fc, startKey, endKey, [1], merged, 3, UST_COLUMNS.length); }
  }
  // 超短期：只有 15min 视图；hourly 在这里由 4 个 15min 相加
  const ust15 = new Map();
  await eachUstView(env, site, startKey, endKey, (text, a, b) => sliceUst(text, a, b, horizon, ust15, true),
    source === "all" ? null : [source]);
  if (resolution === "15min") {
    for (const [t, v] of ust15) {
      let row = merged.get(t);
      if (!row) { row = new Array(UST_COLUMNS.length).fill(null); merged.set(t, row); }
      row[1] = v[1]; row[2] = v[2];
    }
  } else {
    const hours = new Map(); // 小时起点 -> [和, 个数, 最大提前量]
    for (const [t, v] of ust15) {
      if (v[1] == null) continue;
      const k = t.slice(0, 13) + ":00:00";
      const h = hours.get(k) || [0, 0, 0];
      h[0] += v[1]; h[1] += 1; h[2] = Math.max(h[2], v[2]);
      hours.set(k, h);
    }
    for (const [k, h] of hours) {
      if (h[1] !== 4) continue;
      let row = merged.get(k);
      if (!row) { row = new Array(UST_COLUMNS.length).fill(null); merged.set(k, row); }
      row[1] = Math.round(h[0] * 1000) / 1000; row[2] = h[2];
    }
  }
  if (!any && ust15.size === 0) return json({ error: "No data for this site / period" }, 404);

  const rows = [...merged.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([t, v]) => [t, ...v]);
  return json({
    site,
    resolution,
    horizon_min: horizon,
    source,
    unit: "kWh per interval",
    timezone: "Europe/Budapest (local time, interval start)",
    columns: ["Date", ...UST_COLUMNS],
    rows,
  });
}


// ── /ust-range：一段日期的理论发电量 + DA + 16 档提前量的 UST 预测（给「滑块 + 热力图」用）──────────────
// 返回 columns = ["Date","theoretical_kwh","da_kwh","h15",...,"h240","available_kwh","actual_kwh"]（最后两列：远景 SITE.AvailablePW 可发功率 / SITE.GenActivePW 实际功率，R2 availablePW/ 和 GenActivePW/，没有则 null），kWh per interval，布达佩斯当地时间、区间起点。
// 每个 (时段, 提前量) 单元格独立取值，来源顺序按日期分段（<= 2026-11-29 为 replay > hindcast > live，之后 live > replay > hindcast），缺了才用后面的来源；不做「退到更大提前量」的回退，
// 因为热力图每一行就是一个确定的提前量。页面拖滑块时只在浏览器里换列，不再请求。
// hourly：理论发电量 / DA 取 hourly 文件；16 档由 15min 相加（4 个齐全才算），起点标签。
const UST_RANGE_MAX_DAYS = 62;

function ustRangeFill(text, startKey, endKey, into) {
  const nl = text.indexOf("\n");
  const header = text.slice(0, nl).replace(/\r/g, "").split(",");
  const cols = UST_HORIZONS.map((h) => header.indexOf(`kWh h${h}`));
  const a = lowerBound(text, startKey, nl + 1);
  const b = lowerBound(text, endKey, nl + 1);
  if (b <= a) return;
  for (const line of text.slice(a, b).split("\n")) {
    if (!line) continue;
    const f = line.replace(/\r/g, "").split(",");
    let row = into.get(f[0]);
    if (!row) { row = new Array(2 + UST_HORIZONS.length).fill(null); into.set(f[0], row); }
    cols.forEach((i, k) => {
      if (i > 0 && row[2 + k] === null && f[i] !== undefined && f[i] !== "") row[2 + k] = Number(f[i]);
    });
  }
}

// ── /victor-range：Victor 场站（Inarcs 1/2，没有预测数据）。布达佩斯当地时间、区间起点，kWh per interval。
// 列：Date, available_kwh, actual_kwh（远景 SITE.AvailablePW / GenActivePW，R2）；没有的值是 null。hourly 由 4 个 15min 相加（缺一不可）。
const VICTOR_SITES = ["Inarcs 1", "Inarcs 2"];
const VICTOR_MAX_DAYS = 62;

async function handleVictorRange(url, env) {
  const q = url.searchParams;
  const site = q.get("site");
  const start = q.get("start");
  const end = q.get("end") || start;
  const resolution = q.get("resolution") || "15min";
  if (!VICTOR_SITES.includes(site)) return json({ error: `site must be one of ${VICTOR_SITES.join(" / ")}` }, 400);
  if (!PROD_RESOLUTIONS.includes(resolution)) return json({ error: "resolution must be 15min or hourly" }, 400);
  if (!DATE_RE.test(start || "") || !DATE_RE.test(end) || Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end)))
    return json({ error: "start / end must be YYYY-MM-DD" }, 400);
  if (end < start) return json({ error: "end must not be before start" }, 400);
  if (daysBetween(start, end) + 1 > VICTOR_MAX_DAYS) return json({ error: `at most ${VICTOR_MAX_DAYS} days per request` }, 400);

  const startKey = `${start} 00:00:00`;
  const endKey = `${nextDay(end)} 00:00:00`;
  const y0 = Math.max(FIRST_YEAR, Number(start.slice(0, 4)));
  const y1 = Number(end.slice(0, 4));

  const [available, actual] = await Promise.all(
    [AVAIL_PREFIX, ACTUAL_PREFIX].map((p) => loadAvailable(env, y0, y1, site, startKey, endKey, resolution, p)));
  const times = [...new Set([...available.keys(), ...actual.keys()])].sort();
  if (!times.length) return json({ error: "No data for this site / period" }, 404);

  return json({
    site,
    resolution,
    unit: "kWh per interval",
    timezone: "Europe/Budapest (local time, interval start)",
    columns: ["Date", "available_kwh", "actual_kwh"],
    rows: times.map((t) => [t, available.get(t) ?? null, actual.get(t) ?? null]),
  });
}

// ── /company：项目公司信息（vcom 仓库 data/company/companies.json，含税号、账号，所以只放在私有仓库）。只返回所选项目的公司。
const COMPANY_PROJECTS = ["tokaj", "victor"];
async function handleCompany(url, env) {
  const project = url.searchParams.get("project");
  if (!COMPANY_PROJECTS.includes(project)) return json({ error: `project must be one of ${COMPANY_PROJECTS.join(" / ")}` }, 400);
  const text = await loadFile(env, "data/company/companies.json");
  if (text === null) return json({ error: "Company file not found" }, 404);
  const all = JSON.parse(text.replace(/^\ufeff/, ""));
  return json({ project, fields: all.fields, companies: all.projects[project] || [] });
}

// ── /axpo-deals：服务器上的 axpo-trader 把 Axpo 的成交按交割日写进 R2（UST 桶）axpo/deals/<日期>.json，这里读出来给 ops/trading ──
//   { portfolio, deals: [{ id, t "YYYY-MM-DD HH:MM"（15 分钟产品开始，布达佩斯时间）, tenor, volume（Axpo 的符号：负 = 卖出）, price EUR/MWh, side, product, confirmed, ... }] }
//   没有这一天的文件就返回 { deals: [] }（还没成交、或服务没跑）。
async function handleAxpoDeals(url, env) {
  const date = url.searchParams.get("date");
  if (!DATE_RE.test(date || "") || Number.isNaN(Date.parse(date))) return json({ error: "date must be YYYY-MM-DD" }, 400);
  const o = await env.UST.get(`axpo/deals/${date}.json`);
  if (!o) return json({ deals: [] });
  return new Response(await o.text(), { headers: { "content-type": "application/json; charset=utf-8", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" } });
}

// ── /axpo-quotes：axpo-trader 在滚动模式下把窗口内每次请求到的报价写进 R2 axpo/quotes/<日期>.json，页面读来画报价表和走势 ──
async function handleAxpoQuotes(url, env) {
  const date = url.searchParams.get("date");
  if (!DATE_RE.test(date || "") || Number.isNaN(Date.parse(date))) return json({ error: "date must be YYYY-MM-DD" }, 400);
  const o = await env.UST.get(`axpo/quotes/${date}.json`);
  if (!o) return json({ products: {} });
  return new Response(await o.text(), { headers: { "content-type": "application/json; charset=utf-8", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" } });
}

// ── /axpo-overrides：人工干预（个别产品「跳过」或「改量」）。默认全部按策略自动报价，只有这里有记录的产品才会被 trader 改动。
//   文件 axpo/overrides/<日期>.json：{ items: { "YYYY-MM-DD HH:MM": { mode: "skip" | "set", tr（页面口径 MW，正 = 卖，负 = 买）, by, at } }, updated }
//   POST { date, t, mode: "skip" | "set" | "clear", tr? }。这是页面第一个会写 R2 的接口，所以：只收同源、JSON、带自定义头的请求（挡跨站伪造）；
//   只能改还来得及的产品（离产品开始至少 62 分钟：关单前 60 分钟，trader 在关单前约 90 秒接受）；量不超过 OVERRIDE_MAX_MW；记录是谁改的。
const OVERRIDE_MAX_MW = 5;
const OVERRIDE_MIN_LEAD_MIN = 62;
const OVERRIDE_TAKE_LEAD_MIN = 61;          // 手动点成交：关单（60 分钟）前最后一分钟还允许，报价自己 2 分钟有效
const budapestNowMin = (now = new Date()) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Budapest", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    .formatToParts(now).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) / 60000;
};
const slotMin = (t) => { const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(t || ""); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 60000 : NaN; };

async function handleAxpoOverrides(request, url, env, who, now = new Date()) {
  if (request.method === "GET") {
    const date = url.searchParams.get("date");
    if (!DATE_RE.test(date || "") || Number.isNaN(Date.parse(date))) return json({ error: "date must be YYYY-MM-DD" }, 400);
    const o = await env.UST.get(`axpo/overrides/${date}.json`);
    return new Response(o ? await o.text() : JSON.stringify({ items: {} }), { headers: { "content-type": "application/json; charset=utf-8", "Cache-Control": "private, no-store" } });
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const origin = request.headers.get("Origin");
  if (!origin || origin !== url.origin) return json({ error: "cross-site request refused" }, 403);
  if (request.headers.get("X-Requested-With") !== "ops-trading") return json({ error: "missing X-Requested-With" }, 403);
  if (!(request.headers.get("Content-Type") || "").toLowerCase().startsWith("application/json")) return json({ error: "JSON body required" }, 415);
  let b;
  try { b = await request.json(); } catch { return json({ error: "bad JSON" }, 400); }
  const { date, t, mode } = b || {};
  if (!DATE_RE.test(date || "") || Number.isNaN(Date.parse(date))) return json({ error: "date must be YYYY-MM-DD" }, 400);
  const tm = slotMin(t);
  if (!String(t).startsWith(date) || Number.isNaN(tm) || tm % 15 !== 0) return json({ error: "t must be a 15-minute product start on that date, YYYY-MM-DD HH:MM" }, 400);
  if (!["skip", "set", "clear", "take"].includes(mode)) return json({ error: "mode must be skip, set, clear or take" }, 400);
  const offer = mode === "take" ? String(b.offer || "") : "";
  if (mode === "take" && !/^[A-Za-z0-9_-]{8,64}$/.test(offer)) return json({ error: "offer must be a quote offer id" }, 400);
  let tr;
  if (mode === "set") {
    tr = Number(b.tr);
    if (b.tr === null || b.tr === "" || !Number.isFinite(tr) || Math.abs(tr) > OVERRIDE_MAX_MW) return json({ error: `tr must be a number within ±${OVERRIDE_MAX_MW} MW` }, 400);
    tr = Math.round(tr * 1000) / 1000;
  }
  if (tm - budapestNowMin(now) < (mode === "take" ? OVERRIDE_TAKE_LEAD_MIN : OVERRIDE_MIN_LEAD_MIN)) return json({ error: "too late: this product is already closing or closed" }, 409);
  const key = `axpo/overrides/${date}.json`;
  for (let i = 0; i < 4; i++) {
    const cur = await env.UST.get(key);
    const doc = cur ? JSON.parse(await cur.text()) : { items: {} };
    doc.items = doc.items && typeof doc.items === "object" ? doc.items : {};
    const old = doc.items[t] && typeof doc.items[t] === "object" ? doc.items[t] : {};
    if (mode === "clear") delete doc.items[t];
    else if (mode === "take") doc.items[t] = { ...old, take: { offer, by: who, at: now.toISOString() } };        // 点成交：只告诉 trader 接受这一条报价，不改这个产品默认的计划量
    else doc.items[t] = { ...(old.take ? { take: old.take } : {}), ...(mode === "skip" ? { mode } : { mode, tr }), by: who, at: now.toISOString() };
    doc.updated = now.toISOString();
    const ok = await env.UST.put(key, JSON.stringify(doc), {
      httpMetadata: { contentType: "application/json", cacheControl: "no-cache" },
      onlyIf: cur ? { etagMatches: cur.etag } : { etagDoesNotMatch: "*" },
    });
    if (ok) return json(doc);
  }
  return json({ error: "conflicting update, try again" }, 409);
}

async function handleUstRange(url, env) {
  const q = url.searchParams;
  const site = q.get("site");
  const start = q.get("start");
  const end = q.get("end") || start;
  const resolution = q.get("resolution") || "15min";
  if (!SITES.includes(site)) return json({ error: `site must be one of ${SITES.join(" / ")}` }, 400);
  if (!PROD_RESOLUTIONS.includes(resolution)) return json({ error: "resolution must be 15min or hourly" }, 400);
  if (!DATE_RE.test(start || "") || !DATE_RE.test(end) || Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end)))
    return json({ error: "start / end must be YYYY-MM-DD" }, 400);
  if (end < start) return json({ error: "end must not be before start" }, 400);
  if (daysBetween(start, end) + 1 > UST_RANGE_MAX_DAYS) return json({ error: `at most ${UST_RANGE_MAX_DAYS} days per request` }, 400);

  const startKey = `${start} 00:00:00`;
  const endKey = `${nextDay(end)} 00:00:00`;
  const y0 = Math.max(FIRST_YEAR, Number(start.slice(0, 4)));
  const y1 = Number(end.slice(0, 4));
  const name = encodeURIComponent(site);
  const width = 2 + UST_HORIZONS.length;

  const merged = new Map();
  for (let y = y0; y <= y1; y++) {
    const [theo, fc] = await Promise.all([
      loadTheory(env, y, resolution, site),
      loadFile(env, `data/production forecast/${y}/${resolution}/${name}.csv`),
    ]);
    if (theo) sliceRows(theo, startKey, endKey, [3], merged, 0, width);
    if (fc) sliceRows(fc, startKey, endKey, [1], merged, 1, width);
  }
  const ust15 = new Map();
  await eachUstView(env, site, startKey, endKey, (text, a, b) => ustRangeFill(text, a, b, ust15));
  if (resolution === "15min") {
    for (const [t, v] of ust15) {
      let row = merged.get(t);
      if (!row) { row = new Array(width).fill(null); merged.set(t, row); }
      for (let k = 2; k < width; k++) row[k] = v[k];
    }
  } else {
    const hours = new Map(); // 小时起点 -> {sum[16], cnt[16]}
    for (const [t, v] of ust15) {
      const k = t.slice(0, 13) + ":00:00";
      let o = hours.get(k);
      if (!o) { o = { sum: new Array(UST_HORIZONS.length).fill(0), cnt: new Array(UST_HORIZONS.length).fill(0) }; hours.set(k, o); }
      for (let j = 0; j < UST_HORIZONS.length; j++) if (v[2 + j] !== null) { o.sum[j] += v[2 + j]; o.cnt[j]++; }
    }
    for (const [k, o] of hours) {
      let row = merged.get(k);
      if (!row) { row = new Array(width).fill(null); merged.set(k, row); }
      for (let j = 0; j < UST_HORIZONS.length; j++) if (o.cnt[j] === 4) row[2 + j] = o.sum[j];
    }
  }
  if (merged.size === 0) return json({ error: "No data for this site / period" }, 404);
  const [avail, actual] = await Promise.all([
    loadAvailable(env, y0, y1, site, startKey, endKey, resolution),
    loadAvailable(env, y0, y1, site, startKey, endKey, resolution, ACTUAL_PREFIX),
  ]);
  const r1 = (v) => (v === null || v === undefined ? null : Math.round(v * 10) / 10);
  const rows = [...merged.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([t, v]) => [t, ...v.map(r1), r1(avail.get(t)), r1(actual.get(t))]);   // 最后两列 = 可发功率、实际功率；只补在已有行上，不新增行
  return json({
    site,
    start,
    end,
    resolution,
    unit: "kWh per interval",
    timezone: "Europe/Budapest (local time, interval start)",
    columns: ["Date", "theoretical_kwh", "da_kwh", ...UST_HORIZONS.map((h) => `h${h}`), "available_kwh", "actual_kwh"],
    rows,
  });
}

// ── /imbalance：逐 15 分钟的结算输入（DA 预测、理论发电量、提前 L 分钟的超短期预测、三个价格）────────────────
// 结算本身（DA 报量百分比、剩余部分在 IDC 平仓还是留在不平衡里）在页面里算，这样改参数不用再请求；这里只负责把数据对齐：
//   H = DA 预测（vcom production forecast 的 I 列，kWh）   AH = 理论发电量（kWh）
//   F = 提前 L 分钟的超短期预测（提前量 >= L 里最小的一档，没有则为空；来源顺序按日期分段，逐单元格取，见 UST_REPLAY_FIRST_UNTIL）
//   P = 日前价，AA = ID3 指数价，PI = 不平衡价（单一价格），EUR/MWh；缺失为空。只返回 AH 和 H 都有值的时段。
// 价格来自 build_hu_combined.py 每天整合的 15 分钟表（福林已换算成欧元）：读 R2（eu-market-data）的 market/prices_HU_<年>.csv，列：
//   "DA Price (EUR/MWh)"、"ID3 Price (EUR/MWh)"、"Imbalance Price (EUR/MWh)"。
// 一次最多 62 天，列式 JSON（每个字段一个数组）。
const IMB_MAX_DAYS = 62;
const IMB_PRICE_COLS = ["DA Price (EUR/MWh)", "ID3 Price (EUR/MWh)", "Imbalance Price (EUR/MWh)"];
const IMB_DIRECTION_COL = "System direction (MWh)";      // 可选：R2 里的价格表重新上传之前还没有这一列，没有就是 null

// 价格表是「YYYY-MM-DD HH:MM」（没有秒），按字符串二分查找后只解析需要的那一段；夏令时回拨日重复的小时，后出现的覆盖先出现的（和理论发电量 / 预测文件的 96 行一致）。
function sliceImbalancePrices(text, startKey, endKey, into) {
  const nl = text.indexOf("\n");
  const header = text.slice(0, nl).replace(/\r/g, "").split(",");
  const cols = IMB_PRICE_COLS.map((c) => header.indexOf(c));
  if (cols.some((i) => i < 0)) throw new Error(`price table is missing a column (${IMB_PRICE_COLS.filter((c, k) => cols[k] < 0).join(", ")})`);
  cols.push(header.indexOf(IMB_DIRECTION_COL));            // 第 4 个：系统方向，-1 = 没有这一列
  const a = lowerBound(text, startKey.slice(0, 16), nl + 1);
  const b = lowerBound(text, endKey.slice(0, 16), nl + 1);
  if (b <= a) return;
  for (const line of text.slice(a, b).split("\n")) {
    if (!line) continue;
    const f = line.replace(/\r/g, "").split(",");
    into.set(f[0].slice(0, 16) + ":00", cols.map((i) => (i < 0 || f[i] === undefined || f[i] === "" ? null : Number(f[i]))));
  }
}

// 价格表：只读 R2 桶 eu-market-data 的 market/prices_HU_<年>.csv（服务器抓取程序的 combined 任务写；Worker 不需要 token）。
// 没有退回的来源：旧的 poa-forecast 里的 market/ 和 hu-market-data 仓库都不再更新，读它们只会悄悄给出过期的价格。
async function loadPriceTable(env, y) {
  if (!env.MARKET) return { error: "R2 binding MARKET is not configured" };
  const obj = await env.MARKET.get(`market/prices_HU_${y}.csv`);
  if (!obj) return { error: `Price table for ${y} is not in R2 (market/prices_HU_${y}.csv): it is written by the server poller (run it once with --once imbalance)` };
  let text = await obj.text();
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return { text };
}

// ── /idc-price：HUPX 日内连续（IDC）成交的加权平均价，窗口 = 交割开始前 from 到 to 分钟（逐 15 分钟产品）────────────
// 数据：R2（eu-market-data）enappsys/hupx_id/buckets/<年>/<日期>.csv（服务器 hupx-poller 写，py/fetch/enappsys/fetch_hupx_trades.py）。
// 每个产品一行：Delivery start、Volume [MW]、Price x Volume，后两列各是 72 个用 ; 隔开的数，第 j 个 = 成交时间在交割开始前 (5j, 5j+5] 分钟里
// 的 Σ每笔量 / Σ(价格×每笔量)。窗口 (to, from] 就是第 to/5 到 from/5-1 个桶：VWAP = ΣPV / ΣV，没有成交则为 null。
// 返回 { t: ["YYYY-MM-DD HH:MM"（布达佩斯当地，产品开始）], p: [EUR/MWh 或 null] }，一次最多 62 天。
const IDC_BUCKET_MIN = 5, IDC_N_BUCKETS = 72;
function idcWindow(q) {
  const from = Number(q.get("from") ?? 90), to = Number(q.get("to") ?? 60);
  const ok = (x) => Number.isInteger(x) && x % IDC_BUCKET_MIN === 0;
  if (!ok(from) || !ok(to) || to < 0 || from > IDC_BUCKET_MIN * IDC_N_BUCKETS || from <= to)
    return { error: `from / to must be multiples of ${IDC_BUCKET_MIN} minutes with 0 <= to < from <= ${IDC_BUCKET_MIN * IDC_N_BUCKETS}` };
  return { from, to };
}
function idcVwapOfDay(text, from, to, t, p) {
  const a = to / IDC_BUCKET_MIN, b = from / IDC_BUCKET_MIN;
  for (const line of text.split("\n").slice(1)) {
    if (!line) continue;
    const f = line.replace(/\r/g, "").split(",");
    if (f.length < 3) continue;
    const vol = f[1].split(";"), pv = f[2].split(";");
    let v = 0, s = 0;
    for (let j = a; j < b; j++) { v += Number(vol[j]) || 0; s += Number(pv[j]) || 0; }
    t.push(f[0].slice(0, 10) + " " + f[0].slice(11, 16));
    p.push(v > 0 ? Math.round((s / v) * 10000) / 10000 : null);
  }
}
async function handleIdcPrice(url, env) {
  const q = url.searchParams;
  const start = q.get("start");
  const end = q.get("end") || start;
  const w = idcWindow(q);
  if (w.error) return json({ error: w.error }, 400);
  if (!DATE_RE.test(start || "") || !DATE_RE.test(end) || Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end)))
    return json({ error: "start / end must be YYYY-MM-DD" }, 400);
  if (end < start) return json({ error: "end must not be before start" }, 400);
  if (daysBetween(start, end) + 1 > IMB_MAX_DAYS) return json({ error: `at most ${IMB_MAX_DAYS} days per request` }, 400);
  if (!env.MARKET) return json({ error: "R2 binding MARKET is not configured" }, 500);
  const days = [];
  for (let d = start; d <= end; d = nextDay(d)) days.push(d);
  const texts = await Promise.all(days.map(async (d) => {
    const obj = await env.MARKET.get(`enappsys/hupx_id/buckets/${d.slice(0, 4)}/${d}.csv`);
    return obj ? obj.text() : null;
  }));
  const t = [], p = [];
  texts.forEach((x) => { if (x) idcVwapOfDay(x.charCodeAt(0) === 0xfeff ? x.slice(1) : x, w.from, w.to, t, p); });
  return json({ start, end, from: w.from, to: w.to, unit: "EUR/MWh, volume-weighted average of the HUPX continuous intraday trades from `from` to `to` minutes before delivery start; t = Budapest local time, product start", t, p });
}

// ── /idc-trades：一个产品的 HUPX 连续日内逐笔成交（R2 enappsys/hupx_id/trades/<年>/<交割日>.csv.gz），Trade 页按每条 Axpo 报价的精确时刻取前 60 分钟算参考价 ──
// GET ?t=YYYY-MM-DD HH:MM（产品开始，布达佩斯当地）。返回 { t, trades: [[成交时刻 UTC 毫秒, 价格 EUR/MWh, 量 MW], ...] }（按成交先后）；没有文件或产品就返回空数组。
// 抓取程序从产品开始前 150 分钟起每分钟更新这个文件（含更早的全部成交），所以参考价最多比报价时刻晚约 1 分钟。
const tradesCache = new Map();               // 交割日 -> { at, lines }：同一个 isolate 里 30 秒内重复请求不再解压
async function handleIdcTrades(url, env) {
  const t = url.searchParams.get("t") || "";
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})$/.exec(t);
  if (!m || Number.isNaN(Date.parse(m[1]))) return json({ error: "t must be YYYY-MM-DD HH:MM" }, 400);
  if (!env.MARKET) return json({ error: "R2 binding MARKET is not configured" }, 500);
  let c = tradesCache.get(m[1]);
  if (!c || Date.now() - c.at > 30000) {
    const obj = await env.MARKET.get(`enappsys/hupx_id/trades/${m[1].slice(0, 4)}/${m[1]}.csv.gz`);
    let lines = [];
    if (obj) {
      const text = await new Response(new Blob([await obj.arrayBuffer()]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
      lines = text.split("\n");
    }
    c = { at: Date.now(), lines };
    tradesCache.set(m[1], c);
    if (tradesCache.size > 4) tradesCache.delete(tradesCache.keys().next().value);
  }
  const trades = [];
  for (const line of c.lines.slice(1)) {
    if (!line) continue;
    const f = line.replace(/\r/g, "").split(",");                      // Delivery start, Trade time (UTC), Price, Volume
    if (f.length < 4 || f[0].slice(0, 10) + " " + f[0].slice(11, 16) !== t) continue;
    const ms = Date.parse(f[1]), price = Number(f[2]), vol = Number(f[3]);
    if (Number.isFinite(ms) && Number.isFinite(price) && Number.isFinite(vol)) trades.push([ms, price, vol]);
  }
  return json({ t, trades });
}

// ── /idc-market：Trading 页用，一个交割日每个 15 分钟产品的价格：日前价、IDC 加权平均价（窗口 from~to，默认 90~60）、最新 / 最高 / 最低成交价 ──────
// 日前价读价格表（market/prices_HU_<年>.csv，和 /imbalance 同一份）；加权平均价读分桶文件（同 /idc-price）；最新 / 最高 / 最低价读 hupx-poller 每分钟更新的
// R2 enappsys/hupx_id/vwap/<年>/<日期>.csv（列 Last / High / Low price [EUR/MWh]，这个产品到现在为止所有成交）。任何一份没有就是 null，不报错。
// 返回列式 JSON：t（"YYYY-MM-DD HH:MM"，布达佩斯当地，产品开始）、da、vwap、last、high、low、trades（这个产品到现在的成交笔数）。
async function handleIdcMarket(url, env) {
  const q = url.searchParams;
  const date = q.get("date");
  const w = idcWindow(q);
  if (w.error) return json({ error: w.error }, 400);
  if (!DATE_RE.test(date || "") || Number.isNaN(Date.parse(date))) return json({ error: "date must be YYYY-MM-DD" }, 400);
  if (!env.MARKET) return json({ error: "R2 binding MARKET is not configured" }, 500);
  const y = date.slice(0, 4);
  const [bk, vw, pt] = await Promise.all([
    env.MARKET.get(`enappsys/hupx_id/buckets/${y}/${date}.csv`),
    env.MARKET.get(`enappsys/hupx_id/vwap/${y}/${date}.csv`),
    loadPriceTable(env, y),
  ]);
  const rows = new Map();                     // "YYYY-MM-DD HH:MM" -> { da, vwap, last, high, low, trades }
  const row = (t) => { let r = rows.get(t); if (!r) { r = { da: null, pi: null, vwap: null, last: null, high: null, low: null, trades: null }; rows.set(t, r); } return r; };
  if (bk) {
    const t = [], p = [];
    let text = await bk.text();
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    idcVwapOfDay(text, w.from, w.to, t, p);
    t.forEach((k, i) => { row(k).vwap = p[i]; });
  }
  if (vw) {
    let text = await vw.text();
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const lines = text.split("\n");
    const h = lines[0].replace(/\r/g, "").split(",");
    const ix = ["Delivery start", "Last price [EUR/MWh]", "High price [EUR/MWh]", "Low price [EUR/MWh]", "Product trades"].map((c) => h.indexOf(c));
    const num = (f, i) => (i < 0 || f[i] === undefined || f[i] === "" ? null : Number(f[i]));
    if (ix[0] >= 0) for (const line of lines.slice(1)) {
      if (!line) continue;
      const f = line.replace(/\r/g, "").split(",");
      const r = row(f[ix[0]].slice(0, 10) + " " + f[ix[0]].slice(11, 16));
      r.last = num(f, ix[1]); r.high = num(f, ix[2]); r.low = num(f, ix[3]); r.trades = num(f, ix[4]);
    }
  }
  if (!pt.error) {
    const prices = new Map();
    sliceImbalancePrices(pt.text, `${date} 00:00:00`, `${nextDay(date)} 00:00:00`, prices);
    for (const [k, v] of prices) { const r = row(k.slice(0, 16)); r.da = v[0]; r.pi = v[2]; }
  }
  const out = { t: [], da: [], pi: [], vwap: [], last: [], high: [], low: [], trades: [] };
  for (const k of [...rows.keys()].sort()) {
    const r = rows.get(k);
    out.t.push(k); out.da.push(r.da); out.pi.push(r.pi); out.vwap.push(r.vwap); out.last.push(r.last); out.high.push(r.high); out.low.push(r.low); out.trades.push(r.trades);
  }
  return json({ date, from: w.from, to: w.to, unit: "EUR/MWh; t = Budapest local time, product start; da = day-ahead price, pi = imbalance price; vwap = HUPX continuous trades from `from` to `to` minutes before delivery start; last / high / low = all trades of the product so far", ...out });
}

// ── /residual：Trading 页用，匈牙利一个交割日的系统剩余负荷（residual load = 负荷 − 光伏 − 风电）的原料：实际值 + 各种预测值（MW，15 分钟）──────────
// 数据：R2（eu-market-data）entsoe/load|solar|wind/HU/15min/HU_<年>.csv（实际值，服务器 gen_load 任务写）和 entsoe/forecast/HU/HU_<年>.csv
// （日前负荷预测、光伏 / 风电的日前 / 日内预测，py/fetch/entsoe/fetch_hu_forecast.py 写）。时间标签是当地时间带偏移量；文件按时间排序，
// 直接在文本里找当天的第一行，不解析整年。缺的文件 / 列就是 null，不报错。剩余负荷在页面里算（可以选用哪一种风光预测）。
// 返回列式 JSON：t（"YYYY-MM-DD HH:MM"，布达佩斯当地）、load / solar / wind（实际）、load_da、solar_da / solar_id、wind_da / wind_id（预测）。
const RESIDUAL_FILES = [
  ["entsoe/load/HU/15min/HU_{y}.csv", ["Load (MW)"], ["load"]],
  ["entsoe/solar/HU/15min/HU_{y}.csv", ["Solar (MW)"], ["solar"]],
  ["entsoe/wind/HU/15min/HU_{y}.csv", ["Wind (MW)"], ["wind"]],
  ["entsoe/forecast/HU/HU_{y}.csv", ["Load day-ahead forecast (MW)", "Solar day-ahead forecast (MW)", "Solar intraday forecast (MW)",
    "Wind day-ahead forecast (MW)", "Wind intraday forecast (MW)"], ["load_da", "solar_da", "solar_id", "wind_da", "wind_id"]],
];
function entsoeDayRows(text, date, colNames) {
  const nl = text.indexOf("\n");
  const header = text.slice(0, nl < 0 ? text.length : nl).replace(/\r/g, "").replace(/^\ufeff/, "").split(",");
  const cols = colNames.map((c) => header.indexOf(c));
  const out = new Map();
  let i = text.indexOf("\n" + date + "T");
  if (i < 0) return out;
  i += 1;
  while (i < text.length && text.startsWith(date + "T", i)) {
    let e = text.indexOf("\n", i);
    if (e < 0) e = text.length;
    const f = text.slice(i, e).replace(/\r/g, "").split(",");
    out.set(f[0].slice(0, 10) + " " + f[0].slice(11, 16), cols.map((c) => (c < 0 || f[c] === undefined || f[c] === "" ? null : Number(f[c]))));
    i = e + 1;
  }
  return out;
}
async function handleResidual(url, env) {
  const date = url.searchParams.get("date");
  if (!DATE_RE.test(date || "") || Number.isNaN(Date.parse(date))) return json({ error: "date must be YYYY-MM-DD" }, 400);
  if (!env.MARKET) return json({ error: "R2 binding MARKET is not configured" }, 500);
  const y = date.slice(0, 4);
  const names = RESIDUAL_FILES.flatMap((f) => f[2]);
  const rows = new Map();
  await Promise.all(RESIDUAL_FILES.map(async ([key, cols, out]) => {
    const obj = await env.MARKET.get(key.replace("{y}", y));
    if (!obj) return;
    const got = entsoeDayRows(await obj.text(), date, cols);
    for (const [t, v] of got) {
      let r = rows.get(t);
      if (!r) { r = {}; rows.set(t, r); }
      out.forEach((n, i) => { r[n] = v[i]; });
    }
  }));
  const res = { t: [] };
  names.forEach((n) => { res[n] = []; });
  for (const t of [...rows.keys()].sort()) {
    res.t.push(t);
    names.forEach((n) => res[n].push(rows.get(t)[n] ?? null));
  }
  return json({ date, unit: "MW per 15 min; t = Budapest local time, quarter start; residual load = load - solar - wind", ...res });
}

async function handleImbalance(url, env) {
  const q = url.searchParams;
  const site = q.get("site");
  const start = q.get("start");
  const end = q.get("end") || start;
  const lead = q.get("lead") === null ? UST_DEFAULT_H : Number(q.get("lead"));
  if (!SITES.includes(site)) return json({ error: `site must be one of ${SITES.join(" / ")}` }, 400);
  if (!UST_HORIZONS.includes(lead)) return json({ error: `lead must be one of ${UST_HORIZONS.join(" / ")}` }, 400);
  if (!DATE_RE.test(start || "") || !DATE_RE.test(end) || Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end)))
    return json({ error: "start / end must be YYYY-MM-DD" }, 400);
  if (end < start) return json({ error: "end must not be before start" }, 400);
  if (daysBetween(start, end) + 1 > IMB_MAX_DAYS) return json({ error: `at most ${IMB_MAX_DAYS} days per request` }, 400);

  const startKey = `${start} 00:00:00`;
  const endKey = `${nextDay(end)} 00:00:00`;
  const y0 = Math.max(FIRST_YEAR, Number(start.slice(0, 4)));
  const y1 = Number(end.slice(0, 4));
  const name = encodeURIComponent(site);
  const nl = UST_HORIZONS.length, width = 2 + nl;

  const merged = new Map();            // 时段 -> [理论, DA, h15..h240]
  for (let y = y0; y <= y1; y++) {
    const [theo, fc] = await Promise.all([
      loadTheory(env, y, "15min", site),
      loadFile(env, `data/production forecast/${y}/15min/${name}.csv`),
    ]);
    if (theo) sliceRows(theo, startKey, endKey, [3], merged, 0, width);
    if (fc) sliceRows(fc, startKey, endKey, [1], merged, 1, width);
  }
  await eachUstView(env, site, startKey, endKey, (text, a, b) => ustRangeFill(text, a, b, merged));
  const prices = new Map();            // 时段 -> [P, AA, PI]
  for (let y = y0; y <= y1; y++) {
    const got = await loadPriceTable(env, y);
    if (got.error) return json({ error: got.error }, 502);
    sliceImbalancePrices(got.text, startKey, endKey, prices);
  }

  const out = { t: [], H: [], AH: [], F: [], P: [], AA: [], PI: [], SD: [] };
  const li = UST_HORIZONS.indexOf(lead);
  const r3 = (x) => (x === null ? null : Math.round(x * 1000) / 1000);
  for (const [t, v] of [...merged.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (v[0] === null || v[1] === null) continue;            // 只返回理论发电量和 DA 都有值的时段
    let F = null;                                             // 提前量 >= L 里最小的一档
    for (let j = li; j < nl; j++) if (v[2 + j] !== null) { F = v[2 + j]; break; }
    const pr = prices.get(t) || [null, null, null, null];
    out.t.push(t.slice(0, 16)); out.AH.push(r3(v[0])); out.H.push(r3(v[1])); out.F.push(r3(F));
    out.P.push(pr[0]); out.AA.push(pr[1]); out.PI.push(pr[2] === null ? null : r3(pr[2])); out.SD.push(pr[3] === null ? null : r3(pr[3]));
  }
  return json({ site, start, end, lead, unit: "kWh per 15 min (H, AH, F); EUR/MWh (P, AA, PI); MWh (SD = system direction); t = Budapest local time, interval start", ...out });
}

// ── /theoretical：整年的 15 分钟理论发电量 CSV（原样转发，不解析，省 CPU）──────────────
// ── /meter：表计读数（vcom 仓库 data/meter/tokaj/<年>/15min|hourly/<场站>.csv）────────────
// 和 /production 一样是布达佩斯当地时间、区间起点标签，Overview 页用它叠一条「实测」线。
async function handleMeter(url, env) {
  const q = url.searchParams;
  const site = q.get("site");
  const start = q.get("start");
  const end = q.get("end") || start;
  const resolution = q.get("resolution") || "15min";
  if (!SITES.includes(site)) return json({ error: `site must be one of ${SITES.join(" / ")}` }, 400);
  if (!PROD_RESOLUTIONS.includes(resolution)) return json({ error: "resolution must be 15min or hourly" }, 400);
  if (!DATE_RE.test(start || "") || !DATE_RE.test(end) || Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end)))
    return json({ error: "start / end must be YYYY-MM-DD" }, 400);
  if (end < start) return json({ error: "end must not be before start" }, 400);
  if (daysBetween(start, end) + 1 > PROD_MAX_DAYS[resolution])
    return json({ error: `${resolution} allows at most ${PROD_MAX_DAYS[resolution]} days per request` }, 400);

  const startKey = `${start} 00:00:00`;
  const endKey = `${nextDay(end)} 00:00:00`;
  const y0 = Math.max(FIRST_YEAR, Number(start.slice(0, 4)));
  const y1 = Number(end.slice(0, 4));
  const name = encodeURIComponent(site);
  const merged = new Map();
  let any = false;
  for (let y = y0; y <= y1; y++) {
    const text = await loadFile(env, `data/meter/tokaj/${y}/${resolution}/${name}.csv`);
    // 列：Date, Meter [MWh], Meter [kWh] → 取第 3 列
    if (text) { any = true; sliceRows(text, startKey, endKey, [2], merged, 0, 1); }
  }
  if (!any) return json({ error: "No meter data for this site / period" }, 404);
  const rows = [...merged.entries()].filter(([, v]) => v[0] != null).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([t, v]) => [t, v[0]]);
  return json({
    site,
    resolution,
    unit: "kWh per interval",
    timezone: "Europe/Budapest (local time, interval start)",
    columns: ["Date", "metered_kwh"],
    rows,
  });
}

// Capture Price 页面用：vcom 仓库整年的 15 分钟表计 CSV 原文（列：Date, Meter [MWh], Meter [kWh]），和 /theoretical 一样不解析、直接转发。
// GO 页面按月汇总，只要小时值：加 resolution=hourly 取 hourly 文件（体积约 1/4），默认仍是 15min。
async function handleMetered(url, env) {
  const site = url.searchParams.get("site");
  const year = url.searchParams.get("year") || "";
  const resolution = url.searchParams.get("resolution") || "15min";
  if (!PROD_RESOLUTIONS.includes(resolution)) return json({ error: "resolution must be 15min or hourly" }, 400);
  if (!SITES.includes(site)) return json({ error: `site must be one of ${SITES.join(" / ")}` }, 400);
  if (!/^\d{4}$/.test(year) || Number(year) < FIRST_YEAR || Number(year) > FIRST_YEAR + 20)
    return json({ error: `year must be ${FIRST_YEAR} or later` }, 400);
  const text = await loadFile(env, `data/meter/tokaj/${year}/${resolution}/${encodeURIComponent(site)}.csv`);
  if (text === null) return json({ error: "No meter data for this site / year" }, 404);
  return new Response(text, {
    headers: { "content-type": "text/csv; charset=utf-8", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" },
  });
}

// GO 页面：Tokaj 五站的 GO 成交明细（vcom 仓库 data/go/tokaj_go_sales.csv，含价格和买家，所以放在私有仓库里），原样转发不解析。
async function handleGoSales(env, file = "tokaj_go_sales.csv") {
  const text = await loadFile(env, `data/go/${file}`);
  if (text === null) return json({ error: "GO sales file not found" }, 404);
  return new Response(text, {
    headers: { "content-type": "text/csv; charset=utf-8", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" },
  });
}

// Capture Price 页面需要 2024 年至今的全部 15 分钟数据，/production 单次最多 100 天，所以另开这个接口。
// 返回 R2 里 theoretical-production/<场站>/15min/<年>.csv 的原文（列：Date, POA, MWh, kWh, Theoretical power [MW]），边缘会自动压缩。
async function handleTheoretical(url, env) {
  const site = url.searchParams.get("site");
  const year = url.searchParams.get("year") || "";
  if (!SITES.includes(site)) return json({ error: `site must be one of ${SITES.join(" / ")}` }, 400);
  if (!/^\d{4}$/.test(year) || Number(year) < FIRST_YEAR || Number(year) > FIRST_YEAR + 20)
    return json({ error: `year must be ${FIRST_YEAR} or later` }, 400);
  const text = await loadR2(env, `${THEORY_PREFIX}/${r2Slug(site)}/15min/${year}.csv`);
  if (text === null) return json({ error: "No data for this site / year" }, 404);
  return new Response(text, {
    headers: { "content-type": "text/csv; charset=utf-8", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" },
  });
}

// ID Curtailment 页面：转发 vcom 仓库整年的 15 分钟 CSV 原文（不解析）。
//   inverter  → data/inverter settle point/<年>/15min/<场站>.csv（列：Date, Active power [%]，PPC 有功功率设定值）
//   id-inputs → data/id curtailment/<年>/<场站>.csv（手工输入：EB reference、aFRR、检修、历史 inverter 设定值）
const VCOM_YEAR_CSV = {
  inverter: (y, name) => `data/inverter settle point/${y}/15min/${name}.csv`,
  "id-inputs": (y, name) => `data/id curtailment/${y}/${name}.csv`,
};
// 页面参数（DC 容量、AC 限值、损耗、按月 PR）：data/id curtailment/parameters.csv，原样转发
async function handleIdParams(env) {
  const text = await loadFile(env, "data/id curtailment/parameters.csv");
  if (text === null) return json({ error: "parameters.csv not found" }, 404);
  return new Response(text, {
    headers: { "content-type": "text/csv; charset=utf-8", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" },
  });
}
async function handleVcomYearCsv(kind, url, env) {
  const site = url.searchParams.get("site");
  const year = url.searchParams.get("year") || "";
  if (!SITES.includes(site)) return json({ error: `site must be one of ${SITES.join(" / ")}` }, 400);
  if (!/^\d{4}$/.test(year) || Number(year) < FIRST_YEAR || Number(year) > FIRST_YEAR + 20)
    return json({ error: `year must be ${FIRST_YEAR} or later` }, 400);
  const text = kind === "irradiance" ? await loadR2(env, `${IRRADIANCE_PREFIX}/${r2Slug(site)}/15min/${year}.csv`)       // 辐照来自 R2（远景 SCADA + 导入的 VCOM 历史）
    : await loadFile(env, VCOM_YEAR_CSV[kind](year, encodeURIComponent(site)));
  if (text === null) return json({ error: "No data for this site / year" }, 404);
  return new Response(text, {
    headers: { "content-type": "text/csv; charset=utf-8", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" },
  });
}

// ── 运营数据（/ops/…）：独立的 token 和 Cookie，Cookie 只在 /ops 路径下发送 ──────────────
const OPS_LOGIN = { action: "/ops/login", title: "Operations Access", sub: "Enter your operations access token" };

const PRICE_FIRST_YEAR = 2024;      // R2 里 entsoe/price/HU/15min 最早的年份
async function handleOpsPrice(env) {
  if (!env.MARKET) return json({ error: "R2 binding MARKET is not configured" }, 500);
  const last = new Date().getUTCFullYear() + 1;   // 当地新年那几个小时 UTC 还在旧年，多探一年，没有的跳过
  const years = [];
  for (let y = PRICE_FIRST_YEAR; y <= last; y++) years.push(y);
  const parts = await Promise.all(years.map(async (y) => {
    const o = await env.MARKET.get(`entsoe/price/HU/15min/HU_${y}.csv`);
    return o ? o.arrayBuffer() : null;
  }));
  const ok = parts.filter(Boolean);
  if (!ok.length) return json({ error: "Price data unavailable" }, 502);
  return new Response(new Blob(ok), {
    headers: { "content-type": "text/csv; charset=utf-8", "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" },
  });
}

async function handleOps(request, env, url, path) {
  if (!env.OPS_TOKENS) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });

  if (path === "/ops/logout") return redirect("/ops/login", clearCookie(OPS_COOKIE, "/ops"));

  if (path === "/ops/login") {
    if (request.method === "POST") {
      const form = await request.formData();
      const token = String(form.get("token") || "").trim();
      const next = safeNext(form.get("next"));
      const to = next.startsWith("/ops") ? next : OPS_HOME;
      return whoIs(token, env, env.OPS_TOKENS)
        ? redirect(to, setCookie(token, OPS_COOKIE, "/ops"))
        : loginPage("Invalid token. Please try again.", to, 401, OPS_LOGIN);
    }
    const next = safeNext(url.searchParams.get("next"));
    const to = next.startsWith("/ops") ? next : OPS_HOME;
    return whoIs(readCookie(request, OPS_COOKIE), env, env.OPS_TOKENS) ? redirect(to) : loginPage("", to, 200, OPS_LOGIN);
  }

  // 链接直达：/ops/overview?token=xxx
  const linkToken = url.searchParams.get("token");
  if (linkToken !== null) {
    url.searchParams.delete("token");
    const clean = url.pathname + (url.search || "");
    return whoIs(linkToken, env, env.OPS_TOKENS)
      ? redirect(clean, setCookie(linkToken, OPS_COOKIE, "/ops"))
      : loginPage("Invalid token. Please try again.", clean, 401, OPS_LOGIN);
  }

  const opsWho = whoIs(readCookie(request, OPS_COOKIE), env, env.OPS_TOKENS);
  if (!opsWho) {
    if ((request.headers.get("Accept") || "").includes("text/html")) {
      return redirect("/ops/login?next=" + encodeURIComponent(url.pathname + url.search));
    }
    return new Response("Unauthorized", { status: 401, headers: { "Cache-Control": "no-store" } });
  }

  // 数据接口：直接用服务端的 GITHUB_TOKEN 读私有 vcom 仓库，token 不会发给浏览器
  if (path === "/ops/api/production") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (!env.GITHUB_TOKEN) return json({ error: "GITHUB_TOKEN is not configured" }, 500);
    try {
      return await handleProduction(url, env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  // Trading 页：系统剩余负荷（实际 + 预测的原料）
  if (path === "/ops/api/residual") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    try {
      return await handleResidual(url, env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  // Trade 页：一个产品的 HUPX 逐笔成交
  if (path === "/ops/api/idc-trades") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    try {
      return await handleIdcTrades(url, env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  // Trading 页：每个产品的日前价、IDC 加权平均价、最新 / 最高 / 最低成交价
  if (path === "/ops/api/idc-market") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    try {
      return await handleIdcMarket(url, env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  // HUPX IDC 成交加权平均价（窗口可调）
  if (path === "/ops/api/idc-price") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    try {
      return await handleIdcPrice(url, env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  // 结算（DA + IDC 滚动）：按天 × 16 档提前量
  if (path === "/ops/api/imbalance") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (!env.GITHUB_TOKEN) return json({ error: "GITHUB_TOKEN is not configured" }, 500);
    if (!env.UST) return json({ error: "R2 binding UST is not configured" }, 500);
    try {
      return await handleImbalance(url, env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  // 一段日期：理论发电量 + DA + 16 档提前量（热力图 / 滑块）
  if (path === "/ops/api/axpo-quotes") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (!env.UST) return json({ error: "R2 binding UST is not configured" }, 500);
    try {
      return await handleAxpoQuotes(url, env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  if (path === "/ops/api/axpo-overrides") {
    if (!env.UST) return json({ error: "R2 binding UST is not configured" }, 500);
    try {
      return await handleAxpoOverrides(request, url, env, typeof opsWho === "string" ? opsWho : (opsWho && opsWho.name) || "ops");
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  if (path === "/ops/api/axpo-deals") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (!env.UST) return json({ error: "R2 binding UST is not configured" }, 500);
    try {
      return await handleAxpoDeals(url, env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  if (path === "/ops/api/ust-range") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (!env.GITHUB_TOKEN) return json({ error: "GITHUB_TOKEN is not configured" }, 500);
    if (!env.UST) return json({ error: "R2 binding UST is not configured" }, 500);
    try {
      return await handleUstRange(url, env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  if (path === "/ops/api/company") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (!env.GITHUB_TOKEN) return json({ error: "GITHUB_TOKEN is not configured" }, 500);
    try {
      return await handleCompany(url, env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  // Victor 场站页面：可发 / 实际功率
  if (path === "/ops/api/victor-range") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (!env.UST) return json({ error: "R2 binding UST is not configured" }, 500);
    try {
      return await handleVictorRange(url, env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  // 超短期预测：理论发电量来自 vcom 仓库（GITHUB_TOKEN），UST 视图来自 R2（绑定 UST）
  if (path === "/ops/api/ust") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (!env.GITHUB_TOKEN) return json({ error: "GITHUB_TOKEN is not configured" }, 500);
    if (!env.UST) return json({ error: "R2 binding UST is not configured" }, 500);
    try {
      return await handleUst(url, env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  if (path === "/ops/api/meter" || path === "/ops/api/metered") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (!env.GITHUB_TOKEN) return json({ error: "GITHUB_TOKEN is not configured" }, 500);
    try {
      return await (path === "/ops/api/meter" ? handleMeter(url, env) : handleMetered(url, env));
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  if (path === "/ops/api/go-transactions") {      // delivery detail (transaction date / volume / buyer) of the GO deliveries
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (!env.GITHUB_TOKEN) return json({ error: "GITHUB_TOKEN is not configured" }, 500);
    try {
      return await handleGoSales(env, "tokaj_go_transactions.csv");
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  if (path === "/ops/api/go-sales") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (!env.GITHUB_TOKEN) return json({ error: "GITHUB_TOKEN is not configured" }, 500);
    try {
      return await handleGoSales(env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  if (path === "/ops/api/theoretical") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (!env.GITHUB_TOKEN) return json({ error: "GITHUB_TOKEN is not configured" }, 500);
    try {
      return await handleTheoretical(url, env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  if (path === "/ops/api/inverter" || path === "/ops/api/id-inputs" || path === "/ops/api/id-params" || path === "/ops/api/irradiance") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    if (!env.GITHUB_TOKEN) return json({ error: "GITHUB_TOKEN is not configured" }, 500);
    try {
      if (path === "/ops/api/id-params") return await handleIdParams(env);
      return await handleVcomYearCsv(path === "/ops/api/inverter" ? "inverter" : path === "/ops/api/irradiance" ? "irradiance" : "id-inputs", url, env);
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  }

  // 日前价（HU，15 分钟）：运营 Cookie 只在 /ops 下发送，页面拿不到 /r2/ 下的文件，所以在这里转发。
  // 数据按年存放在 R2（entsoe/price/HU/15min/HU_<年>.csv，列：Date, Price (EUR/MWh)），这里只是把各年文件按先后顺序原样拼起来，不解析，几乎不占 CPU；
  // 每个文件自带一行表头，页面解析时会跳过非数据行。
  if (path === "/ops/api/price") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    return handleOpsPrice(env);
  }

  // 云量预报（Open-Meteo，小时值，Budapest 本地时间）：model=<模型 id>、src=day1（提前 24 小时的预报，DA 用）或 hist（Historical Forecast，IDC 用）；
  // /ops/api/cloud?index=1 返回有哪些模型（R2 里的 weather/models.json）。数据由服务器抓取程序（py/fetch/weather/fetch_cloud.py）写进 R2 桶 eu-market-data 的 weather/ 下；
  // 只读 R2，没有退回仓库静态文件的路径。和日前价一样原样转发，不在 Worker 里解析，几乎不占 CPU
  if (path === "/ops/api/cloud") {
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });
    let file;
    if (url.searchParams.get("index")) file = "models.json";
    else {
      const src = url.searchParams.get("src"), model = url.searchParams.get("model") || "ifs025";
      if (src !== "day1" && src !== "hist") return json({ error: "src must be day1 or hist" }, 400);
      if (!/^[a-z0-9_]{1,32}$/.test(model)) return json({ error: "invalid model" }, 400);
      file = `cloud_${model}_${src}.csv`;
    }
    if (!env.MARKET) return json({ error: "R2 binding MARKET is not configured" }, 500);
    const obj = await env.MARKET.get(`weather/${file}`);
    if (!obj) return json({ error: "Cloud cover data unavailable" }, 404);
    return new Response(obj.body, {
      headers: { "content-type": file.endsWith(".json") ? "application/json; charset=utf-8" : "text/csv; charset=utf-8", "Cache-Control": "private, max-age=900", "X-Robots-Tag": "noindex" },
    });
  }

  const clean = path.replace(/\/+$/, "");
  if (clean === "/ops" || clean === "/ops/hungary") return redirect(OPS_HOME + url.search); // 旧地址
  if (clean === "/ops/trading") return redirect("/ops/trade" + url.search); // 旧地址：运营页面导航栏的 Trading 入口直接进入交易平台
  const m = clean.match(/^\/ops\/([a-z-]+)$/);
  let file = null;
  if (clean === "/ops/nav.js") file = "/html/nav.js"; // 和主看板共用同一个导航脚本
  else if (clean === "/ops/trading-core.js" || clean === "/ops/trading-dark.css" || clean === "/ops/echarts.min.js") file = clean; // 交易平台（Trade / Strategy）共用的脚本、暗色样式和本地图表库（不依赖外部 CDN）
  else if (clean === "/ops/company.js") file = "/html/company.js"; // Overview 页的公司信息弹窗
  else if (m && OPS_PAGE_NAMES.has(m[1])) file = "/ops/ops-" + m[1];
  if (!file) return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  let res = await env.ASSETS.fetch(new Request(new URL(file, url), request));
  if (res.status >= 300 && res.status < 400 && res.headers.get("Location")) {
    res = await env.ASSETS.fetch(new Request(new URL(res.headers.get("Location"), url), request));
  }
  const out = new Response(res.body, res);
  out.headers.set("Cache-Control", clean === "/ops/echarts.min.js" ? "private, max-age=86400" : "private, no-store");
  out.headers.set("X-Robots-Tag", "noindex");
  return out;
}

// ── Cloudflare Access：校验请求头 Cf-Access-Jwt-Assertion（RS256）──────────────────
// 正常情况下请求已经被 Access 拦在前面；这里再验一次签名、有效期、iss 和 aud，
// 这样即使有人绕过 Access 直接打到 Worker（例如 workers.dev 预览地址），也进不来。
const teamHost = (env) => String(env.ACCESS_TEAM_DOMAIN || "").replace(/^https?:\/\//, "").replace(/\/+$/, "");
let certCache = { at: 0, keys: [] };

const b64urlToBytes = (s) => {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(s + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
};
const b64urlJson = (s) => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

async function accessKeys(env, force = false) {
  const age = Date.now() - certCache.at;
  if (certCache.keys.length && age < 3600e3 && !(force && age > 60e3)) return certCache.keys;
  const res = await fetch(`https://${teamHost(env)}/cdn-cgi/access/certs`, { cf: { cacheEverything: true, cacheTtl: 3600 } });
  if (!res.ok) throw new Error(`Access certs ${res.status}`);
  certCache = { at: Date.now(), keys: (await res.json()).keys || [] };
  return certCache.keys;
}

// 通过返回邮箱（或 sub），否则返回 null
async function accessUser(request, env) {
  const jwt = request.headers.get("Cf-Access-Jwt-Assertion");
  const parts = jwt ? jwt.split(".") : [];
  if (parts.length !== 3) return null;
  try {
    const header = b64urlJson(parts[0]);
    const claims = b64urlJson(parts[1]);
    if (header.alg !== "RS256") return null;
    let jwk = (await accessKeys(env)).find((k) => k.kid === header.kid);
    if (!jwk) jwk = (await accessKeys(env, true)).find((k) => k.kid === header.kid); // 密钥轮换后刷新一次
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5", key, b64urlToBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
    );
    if (!ok) return null;
    const now = Date.now() / 1000;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== `https://${teamHost(env)}` || !aud.includes(env.ACCESS_AUD)) return null;
    if (!claims.exp || claims.exp < now || (claims.nbf && claims.nbf > now + 60)) return null;
    return claims.email || claims.sub || "access-user";
  } catch {
    return null;
  }
}

// /r2/entsoe/<路径>、/r2/fx/<路径>、/r2/weather/<路径>、/r2/enappsys/<路径>：只读地把 R2 桶 eu-market-data 里的 ENTSO-E 数据、汇率（MNB）、云量预报和 EnAppSys（IDA / ID3）原样转发（对象键 = 请求路径去掉 /r2/）。页面读这些数据只走这条路径。
// 只转发字节（不解析），省 Worker CPU；支持 If-None-Match（ETag）→ 304。
const R2_DATA_KEY = /^(?:entsoe|fx|weather|enappsys)\/[A-Za-z0-9_./-]+\.(csv|json)$/;
async function handleR2Data(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  if (!env.MARKET) return json({ error: "R2 binding MARKET is not configured" }, 500);
  let key = url.pathname.slice("/r2/".length);
  try { key = decodeURIComponent(key); } catch { return new Response("Bad Request", { status: 400 }); }
  if (!R2_DATA_KEY.test(key) || key.includes("..") || key.includes("//")) return new Response("Not Found", { status: 404 });
  const obj = await env.MARKET.get(key, { onlyIf: request.headers });
  if (!obj) return new Response("Not Found", { status: 404 });
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("ETag", obj.httpEtag);
  headers.set("Cache-Control", "private, no-cache");
  headers.set("X-Robots-Tag", "noindex");
  if (!("body" in obj)) return new Response(null, { status: 304, headers });      // If-None-Match 命中
  return new Response(request.method === "HEAD" ? null : obj.body, { status: 200, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (teamHost(env) && env.ACCESS_AUD && !(await accessUser(request, env))) {
      return new Response("Unauthorized: please sign in through Cloudflare Access.", {
        status: 401,
        headers: { "Cache-Control": "no-store" },
      });
    }

    // /ops 下的一切（含大小写、重复斜杠、编码变体）只走运营这套 token；仅通过 Access 登录而没有运营 token 的人进不去
    let norm = url.pathname;
    try { norm = decodeURIComponent(norm); } catch {}
    norm = norm.replace(/\/+/g, "/").toLowerCase();
    if (norm === "/ops" || norm.startsWith("/ops/")) {
      return handleOps(request, env, url, norm === "/ops" ? "/ops/" : norm);
    }

    if (url.pathname.startsWith("/r2/entsoe/") || url.pathname.startsWith("/r2/fx/") || url.pathname.startsWith("/r2/weather/") || url.pathname.startsWith("/r2/enappsys/")) return handleR2Data(request, env, url);

    // 页面文件放在 html/ 里，但对外网址保持 /price-overview、/load.html 这样（不带 /html/）：
    // 在服务器内部把请求映射到 html/ 下的文件，浏览器地址栏不变。
    let assetReq = request;
    const page = url.pathname.match(/^\/(?:html\/)?([a-z-]+?)(?:\.html)?$/);
    if (url.pathname === "/nav.js") {
      assetReq = new Request(new URL("/html/nav.js", url), request);
    } else if (page && PAGES.has(page[1])) {
      if (url.pathname.startsWith("/html/")) return redirect("/" + page[1] + url.search); // 旧的带 /html/ 地址 → 去掉前缀
      assetReq = new Request(new URL("/html/" + page[1], url), request);
    }

    // 通过验证：交给静态资源（HTML/CSV/JS……）
    let res = await env.ASSETS.fetch(assetReq);
    // 静态资源层可能把 /html/x 再重定向一次，这里在内部跟随，避免把 /html/ 地址暴露给浏览器
    if (assetReq !== request && res.status >= 300 && res.status < 400 && res.headers.get("Location")) {
      res = await env.ASSETS.fetch(new Request(new URL(res.headers.get("Location"), url), request));
    }
    const out = new Response(res.body, res);
    out.headers.set("Cache-Control", "private, no-cache");
    out.headers.set("X-Robots-Tag", "noindex");
    return out;
  },
};
