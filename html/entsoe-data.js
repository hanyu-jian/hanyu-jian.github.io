/*
 * ENTSO-E 数据加载层。
 *
 * 数据按   /r2/entsoe/<种类>/<国家>/<精度>/<国家>_<年>.csv   存放（R2 桶里的 entsoe/…；说明见 README 和 py/fetch/entsoe/entsoe_store.py），
 * 文件里的时间是 CET/CEST 当地时间，带偏移量，如 "2026-10-25T02:00+02:00"；冬夏令时不做任何特殊处理：
 * 回拨日 02:00~02:59 的两个小时都在（偏移量不同），跳时那天缺的那一小时没有数据。
 * 页面的图表代码按"一张 13 国宽表 + 时间标签 'YYYY/M/D H:MM'"处理数据，这里负责：
 *   1. 把按国家 / 年拆开的文件拼回宽表（各国按真实时刻对齐，行按时间先后）；
 *   2. 宽表：把时间写回原来的标签格式（只是改写字符串，不做时区计算）：回拨日的两个 02:00 标签相同、先后各一行。
 *      优先读 /data/entsoe/wide/ 下按年拼好的宽表缓存（请求少），没有才拼各国文件。
 * 页面的解析、图表代码不用改——页面只是把原来读整张宽表的 fetch 换成 ENTSOE.fetchWide('price', 'hourly')。
 *
 *   ENTSOE.fetchWide(kind, res[, year[, opts]])
 *                                          宽表（Date,AT,BG,...）。kind = price | load | solar | wind | imbalance_price，res = hourly | 15min；
 *                                          不给 year 就是所有年份拼在一起，给了就只要那一年（按标签的年份）
 *                                          展示上限：服务器每 15~30 分钟就把当天已发布的部分抓进来（日前价还会抓到明天），
 *                                          但当天的发电 / 负荷 / 不平衡价还不完整，拿来和价格一起算（capture price 等）会算错，所以：
 *                                            · price 默认全部展示（抓到什么展示什么，含明天的日前价）；
 *                                            · 其余种类默认只展示到昨天（布鲁塞尔当地日期）；
 *                                            · opts.upTo = "yesterday" 把 price 也截到昨天——页面把价格和发电 / 负荷放在一起算时要这样读，
 *                                              这样几条序列结束在同一天；opts.upTo = "all" 则不截。
 *   ENTSOE.fetchGeneration(cc[, res])      分技术发电长表（date,category,value），所有年份拼在一起，res 默认 hourly，只展示到昨天；
 *                                          date 保持文件里的 ISO 格式（如 2026-10-25T02:00+02:00），不改写
 *   ENTSOE.fetchCapacity()                 装机容量

 *
 * 返回的都是 Promise<Response>（text/csv），和 fetch() 用法一样（r.ok / r.text()）。
 * 每个种类有哪些国家、哪些年份，由 /data/entsoe/manifest.json 告诉（抓取脚本每次运行后更新），所以不会有多余的 404 请求。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory;
  else root.ENTSOE = factory(function (u) { return root.fetch(u); }, root.Response);
})(typeof self !== "undefined" ? self : this, function (fetchFn, ResponseCls, nowFn) {
  "use strict";
  nowFn = nowFn || function () { return new Date(); };
  // 数据来源：R2（桶 eu-market-data，由 Worker 的 /r2/entsoe/ 路径只读转发）；没有退回的来源。
  var BASE = "/r2/entsoe";

  var manifestPromise = null;

  function fetchOk(path) {
    return Promise.resolve(fetchFn(BASE + path)).then(function (r) {
      if (!r.ok) throw new Error(BASE + path + " → HTTP " + r.status);
      return r;
    });
  }
  function getText(path) {
    return fetchOk(path).then(function (r) { return r.text(); });
  }
  function manifest() {
    if (!manifestPromise) {
      manifestPromise = getText("/manifest.json").then(JSON.parse);
      manifestPromise.catch(function () { manifestPromise = null; });   // 失败后允许重试
    }
    return manifestPromise;
  }
  function csvResponse(text) {
    return new ResponseCls(text, { status: 200, headers: { "Content-Type": "text/csv; charset=utf-8" } });
  }
  function fail(e) { return new ResponseCls(String(e && e.message || e), { status: 502 }); }

  // 今天的日期（布鲁塞尔当地，"YYYY-MM-DD"）：展示上限 = 这一天之前的数据；带偏移量的 ISO 时间的前 10 位就是当地日期，直接按字符串比较
  function todayLocal() {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Brussels", year: "numeric", month: "2-digit", day: "2-digit" }).format(nowFn());
  }
  // 行按时间先后排，所以只要从末尾往前删掉日期 >= cutoff 的行（每个文件末尾那一小段，很快）
  function cutRows(body, cutoff) {
    if (!body) return body;
    if (body.charAt(body.length - 1) !== "\n") body += "\n";
    var end = body.length;
    while (end > 0) {
      var ls = body.lastIndexOf("\n", end - 2) + 1;
      if (body.slice(ls, ls + 10) < cutoff) break;
      end = ls;
    }
    return body.slice(0, end);
  }

  // "2026-10-25T02:00+02:00" → "2026/10/25 2:00"（月、日、时不补零，分钟补零，和以前的文件格式一致）。只改写字符串。
  function localLabel(iso) {
    return +iso.slice(0, 4) + "/" + +iso.slice(5, 7) + "/" + +iso.slice(8, 10) + " " + +iso.slice(11, 13) + ":" + iso.slice(14, 16);
  }

  // 一年的宽表：各国按真实时刻对齐（键是带偏移量的完整字符串），行按真实时间先后排
  function assembleYear(ccs, texts) {
    var rows = new Map();
    ccs.forEach(function (cc, ci) {
      var lines = texts[ci].split("\n");
      for (var i = 1; i < lines.length; i++) {
        var ln = lines[i];
        if (!ln) continue;
        var k = ln.indexOf(",");
        var key = ln.slice(0, k);
        var row = rows.get(key);
        if (!row) { row = new Array(ccs.length).fill(""); rows.set(key, row); }
        row[ci] = ln.slice(k + 1);
      }
    });
    var keys = Array.from(rows.keys()).map(function (k) { return [Date.parse(k), k]; });
    keys.sort(function (a, b) { return a[0] - b[0]; });
    return keys.map(function (e) { return [e[1], rows.get(e[1])]; });
  }

  // 带偏移量的行首时间 → 页面用的标签；整段正则替换 + 缓存（同一时刻只算一次），比逐行拆开快得多
  var ISO_HEAD = /^(\d{4}-\d\d-\d\dT\d\d:\d\d)[+-]\d\d:\d\d/gm;
  function relabel(body, cache) {
    return body.replace(ISO_HEAD, function (m, p) { return cache[p] || (cache[p] = localLabel(p)); });
  }

  // 优先读 /data/entsoe/wide/<种类>/<精度>/<种类>_<年>.csv（抓取脚本每次运行后由各国文件生成的宽表缓存：每年一个文件，请求少、不用在浏览器里拼表）；
  // 清单里没有这一年的缓存时，退回读各国文件并拼表
  function wideText(kind, res, only, opts) {
    var upTo = (opts && opts.upTo) || (kind === "price" ? "all" : "yesterday");
    var cutoff = upTo === "yesterday" ? todayLocal() : null;
    return manifest().then(function (mf) {
      var perCc = (mf[kind] && mf[kind][res]) || {};
      var ccs = Object.keys(perCc).sort();
      var years = {};
      ccs.forEach(function (cc) { perCc[cc].forEach(function (y) { years[y] = true; }); });
      var ys = Object.keys(years).map(Number).sort(function (a, b) { return a - b; });
      if (only != null) ys = ys.filter(function (y) { return y === Number(only); });
      if (!ccs.length || !ys.length) throw new Error("no data: " + kind + "/" + res + (only != null ? "/" + only : ""));
      var cached = (mf.wide && mf.wide[kind] && mf.wide[kind][res]) || [];
      var header = "Date," + ccs.join(",");
      var cache = {};
      return Promise.all(ys.map(function (y) {
        if (cached.indexOf(y) >= 0) {
          return getText("/wide/" + kind + "/" + res + "/" + kind + "_" + y + ".csv").then(function (t) {
            var head = t.slice(0, t.indexOf("\n"));
            if (head !== header) throw new Error("wide cache out of date: " + kind + "/" + res + "/" + y);   // 列和清单对不上就别用
            var body = t.slice(t.indexOf("\n") + 1);
            return relabel(cutoff ? cutRows(body, cutoff) : body, cache);
          });
        }
        var have = ccs.filter(function (cc) { return perCc[cc].indexOf(y) >= 0; });
        return Promise.all(have.map(function (cc) {
          return getText("/" + kind + "/" + cc + "/" + res + "/" + cc + "_" + y + ".csv");
        })).then(function (texts) {
          // 没有这一年文件的国家整列留空
          var full = ccs.map(function (cc) { var i = have.indexOf(cc); return i >= 0 ? texts[i] : "Date,v\n"; });
          var list = assembleYear(ccs, full);
          if (cutoff) list = list.filter(function (e) { return e[0].slice(0, 10) < cutoff; });
          var out = new Array(list.length);
          for (var i = 0; i < list.length; i++) out[i] = localLabel(list[i][0]) + "," + list[i][1].join(",");
          return out.length ? out.join("\n") + "\n" : "";
        });
      })).then(function (parts) { return header + "\n" + parts.join(""); });
    });
  }

  // 分技术发电长表：把各年文件原样拼起来（Date 保持带偏移量的 ISO 格式，页面的 parseDate 直接认；不再逐行改写，省掉几秒的浏览器计算）
  function generationText(cc, res) {
    return manifest().then(function (mf) {
      var ys = ((mf.generation && mf.generation[res] && mf.generation[res][cc]) || []).slice().sort(function (a, b) { return a - b; });
      if (!ys.length) throw new Error("no data: generation/" + cc + "/" + res);
      var cutoff = todayLocal();
      return Promise.all(ys.map(function (y) {
        return getText("/generation/" + cc + "/" + res + "/" + cc + "_" + y + ".csv");
      })).then(function (texts) {
        return "date,category,value\n" + texts.map(function (t) { return cutRows(t.slice(t.indexOf("\n") + 1), cutoff); }).join("");
      });
    });
  }

  return {
    wideText: wideText,
    generationText: generationText,
    localLabel: localLabel,
    fetchWide: function (kind, res, year, opts) { return wideText(kind, res, year, opts).then(csvResponse, fail); },
    fetchGeneration: function (cc, res) { return generationText(cc, res || "hourly").then(csvResponse, fail); },
    fetchCapacity: function () { return fetchOk("/capacity/capacity.csv").catch(fail); },
    manifest: manifest,
  };
});
