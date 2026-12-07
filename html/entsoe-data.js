/*
 * ENTSO-E 数据加载层。
 *
 * 数据按   /data/entsoe/<种类>/<国家>/<精度>/<国家>_<年>.csv   存放（说明见 README 和 py/fetch/entsoe/entsoe_store.py），
 * 文件里的时间是 CET/CEST 当地时间，带偏移量，如 "2026-10-25T02:00+02:00"；冬夏令时不做任何特殊处理：
 * 回拨日 02:00~02:59 的两个小时都在（偏移量不同），跳时那天缺的那一小时没有数据。
 * 页面的图表代码按"一张 13 国宽表 + 时间标签 'YYYY/M/D H:MM'"处理数据，这里负责：
 *   1. 把按国家 / 年拆开的文件拼回宽表（各国按真实时刻对齐，行按时间先后）；
 *   2. 把时间写回原来的标签格式（只是改写字符串，不做时区计算）：回拨日的两个 02:00 标签相同、先后各一行。
 * 页面的解析、图表代码不用改——页面只是把原来读整张宽表的 fetch 换成 ENTSOE.fetchWide('price', 'hourly')。
 *
 *   ENTSOE.fetchWide(kind, res[, year])    宽表（Date,AT,BG,...）。kind = price | load | solar | wind | imbalance_price，res = hourly | 15min；
 *                                          不给 year 就是所有年份拼在一起，给了就只要那一年（按标签的年份）
 *   ENTSOE.fetchGeneration(cc[, res])      分技术发电长表（date,category,value），所有年份拼在一起，res 默认 hourly
 *   ENTSOE.fetchCapacity()                 装机容量
 *
 * 返回的都是 Promise<Response>（text/csv），和 fetch() 用法一样（r.ok / r.text()）。
 * 每个种类有哪些国家、哪些年份，由 /data/entsoe/manifest.json 告诉（抓取脚本每次运行后更新），所以不会有多余的 404 请求。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory;
  else root.ENTSOE = factory(function (u) { return root.fetch(u); }, root.Response);
})(typeof self !== "undefined" ? self : this, function (fetchFn, ResponseCls) {
  "use strict";
  var BASE = "/data/entsoe";
  var manifestPromise = null;

  function getText(url) {
    return fetchFn(url).then(function (r) {
      if (!r.ok) throw new Error(url + " → HTTP " + r.status);
      return r.text();
    });
  }
  function manifest() {
    if (!manifestPromise) {
      manifestPromise = getText(BASE + "/manifest.json").then(JSON.parse);
      manifestPromise.catch(function () { manifestPromise = null; });   // 失败后允许重试
    }
    return manifestPromise;
  }
  function csvResponse(text) {
    return new ResponseCls(text, { status: 200, headers: { "Content-Type": "text/csv; charset=utf-8" } });
  }
  function fail(e) { return new ResponseCls(String(e && e.message || e), { status: 502 }); }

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

  function wideText(kind, res, only) {
    return manifest().then(function (mf) {
      var perCc = (mf[kind] && mf[kind][res]) || {};
      var ccs = Object.keys(perCc).sort();
      var years = {};
      ccs.forEach(function (cc) { perCc[cc].forEach(function (y) { years[y] = true; }); });
      var ys = Object.keys(years).map(Number).sort(function (a, b) { return a - b; });
      if (only != null) ys = ys.filter(function (y) { return y === Number(only); });
      if (!ccs.length || !ys.length) throw new Error("no data: " + kind + "/" + res + (only != null ? "/" + only : ""));
      return Promise.all(ys.map(function (y) {
        var have = ccs.filter(function (cc) { return perCc[cc].indexOf(y) >= 0; });
        return Promise.all(have.map(function (cc) {
          return getText(BASE + "/" + kind + "/" + cc + "/" + res + "/" + cc + "_" + y + ".csv");
        })).then(function (texts) {
          // 没有这一年文件的国家整列留空
          var full = ccs.map(function (cc) { var i = have.indexOf(cc); return i >= 0 ? texts[i] : "Date,v\n"; });
          return assembleYear(ccs, full);
        });
      })).then(function (perYear) {
        var out = ["Date," + ccs.join(",")];
        perYear.forEach(function (list) {
          for (var i = 0; i < list.length; i++) out.push(localLabel(list[i][0]) + "," + list[i][1].join(","));
        });
        return out.join("\n") + "\n";
      });
    });
  }

  function generationText(cc, res) {
    return manifest().then(function (mf) {
      var ys = ((mf.generation && mf.generation[res] && mf.generation[res][cc]) || []).slice().sort(function (a, b) { return a - b; });
      if (!ys.length) throw new Error("no data: generation/" + cc + "/" + res);
      return Promise.all(ys.map(function (y) {
        return getText(BASE + "/generation/" + cc + "/" + res + "/" + cc + "_" + y + ".csv");
      })).then(function (texts) {
        var out = ["date,category,value"], lastUtc = "", lastLocal = "";
        texts.forEach(function (t) {
          var lines = t.split("\n");
          for (var i = 1; i < lines.length; i++) {
            var ln = lines[i];
            if (!ln) continue;
            var k = ln.indexOf(",");
            var utc = ln.slice(0, k);
            if (utc !== lastUtc) { lastUtc = utc; lastLocal = localLabel(utc); }     // 同一时刻有很多行（每种技术一行），只改写一次
            out.push(lastLocal + ln.slice(k));
          }
        });
        return out.join("\n") + "\n";
      });
    });
  }

  return {
    wideText: wideText,
    generationText: generationText,
    localLabel: localLabel,
    fetchWide: function (kind, res, year) { return wideText(kind, res, year).then(csvResponse, fail); },
    fetchGeneration: function (cc, res) { return generationText(cc, res || "hourly").then(csvResponse, fail); },
    fetchCapacity: function () { return fetchFn(BASE + "/capacity/capacity.csv"); },
    manifest: manifest,
  };
});
