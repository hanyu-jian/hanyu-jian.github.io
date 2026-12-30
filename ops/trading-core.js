const SITES = ["Putnok"];        // only Putnok for now; add sites here and the site selector and the "All sites" sum come back
const HORIZONS = [15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195, 210, 225, 240];
const DEFAULT_AHEAD = 90;        // the intraday volume = the forecast issued this many minutes before the quarter starts
const IDC_FROM = 90, IDC_TO = 60; // the intraday price = volume-weighted average price of the HUPX trades made 90-60 min before the quarter starts (same as Imbalance)
const REFRESH_MS = 60000;
// Shared by the Trade page (/ops/trade) and the Trading analysis page (/ops/trading): each page only contains the elements of its own sections;
// $() hands out a detached dummy for an id the page does not have, so shared code can fill it harmlessly, and has() tells the sections apart.
const DARK = document.documentElement.dataset.theme === "dark";          // the trading platform pages are dark; chart colours follow
const INK = DARK ? "#d7dde6" : "#2c3e50", GRID = DARK ? "#4a5365" : "#eef0f3", ON_INK = DARK ? "#2b303b" : "#fff", EDGE = DARK ? "#343a47" : "#fff";
const GHOST = {};
const has = id => !!document.getElementById(id);
const $ = id => document.getElementById(id) || (GHOST[id] || (GHOST[id] = document.createElement("div")));
const URLQ = new URLSearchParams(location.search);
const qget = (k, ok) => { const v = URLQ.get(k); return v != null && ok(v) ? v : null; };
const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v;
function syncUrl() {
  try { const p = new URLSearchParams({ site: selected, date: $("date").value, ahead: $("ahead").value, dapct: $("dapct").value.trim(), idpct: $("idpct").value.trim() });
    if (userPicked && pick) p.set("t", pick);                       // the selected product travels with the link, also to the other page
    history.replaceState(null, "", location.pathname + "?" + p.toString() + location.hash);
    document.querySelectorAll("a[data-xlink]").forEach(a => { a.href = a.dataset.xlink + "?" + p.toString(); });
  } catch (e) { /* only a convenience */ }
}

let trend = {}, trendBusy = {}, axpo = {}, axpoLive = false, dealRows = [], quotes = {}, ovr = {}, detChart = null,  detCtlKey = null, ovrMsg = "", scrolledFor = null, scrolledRevFor = null, selected = SITES[0], store = {}, prices = {}, charts = [], loadSeq = 0, timer = null, pick = null, userPicked = false, view = [], lastMinute = null;

// Budapest wall clock as "YYYY-MM-DD HH:MM:SS" (data timestamps are Budapest local time, so "now" must be too)
function budapestNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Budapest", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}
const budapestToday = () => budapestNow().slice(0, 10);
const addDays = (iso, n) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const TRADE_DEADLINE_MIN = 60;                                  // order deadline: Axpo takes intraday orders until this many minutes before the product starts (the axpo-trader stops then; the countdown and the 'not traded' rule use it)
const minutes = s => Date.parse(s.replace(" ", "T") + "Z") / 60000;      // wall-clock string -> minutes (a wall-clock difference, not real elapsed time on DST days)
const hm = m => new Date(m * 60000).toISOString().slice(11, 16);
const nf = (v, d = 2) => v == null || isNaN(v) ? "–" : v.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d });
// Product code as in the Axpo portal: the hour the quarter ends in + Q1..Q4 (21:15-21:30 = 22Q2, 00:00-00:15 = 1Q1); the HUPX contract name stays as the tooltip.
const code = t => `${+t.slice(11, 13) + 1}Q${Math.floor(+t.slice(14, 16) / 15) + 1}`;
const hupxCode = t => `HU${t.slice(2, 4)}${t.slice(5, 7)}${t.slice(8, 10)}.${t.slice(11, 13)}${t.slice(14, 16)}Q`;
// "DA bid %" and "Intraday settlement %": 0-150 %, empty or invalid = 100 % (same clamp as the Imbalance page)
const pctOf = id => { const v = parseFloat(String($(id).value).replace(",", ".")); return isFinite(v) ? Math.min(Math.max(v, 0), 150) / 100 : 1; };
function setStatus(text, err = false) { $("status").className = err ? "status err" : "status"; $("status").textContent = text; }
const tick = () => { const t = budapestNow().slice(11, 19); $("clock").textContent = t; $("clock2").textContent = t; };
// the floating clock (top right of the window) appears once the one in the controls has scrolled out of view
const clockVisibility = () => $("clockFloat").classList.toggle("show", window.scrollY > 140);
window.addEventListener("scroll", clockVisibility, { passive: true });

// ───────────── data ─────────────
async function getJson(url) {
  const r = await fetch(url, { credentials: "same-origin" });
  if (r.status === 401) { location.href = "/ops/login?next=" + encodeURIComponent(location.pathname + location.search); throw new Error("Session expired"); }
  return r;
}
async function fetchDay(site, date) {
  const r = await getJson(`/ops/api/ust-range?site=${encodeURIComponent(site)}&start=${date}&end=${date}&resolution=15min`);
  if (r.status === 404) return null;
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${site}: ${j.error || r.status}`);
  return j;       // rows: [Date, theoretical_kwh, da_kwh, h15 ... h240]
}
async function fetchPrices(date) {
  const r = await getJson(`/ops/api/idc-market?date=${date}&from=${IDC_FROM}&to=${IDC_TO}`);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`prices: ${j.error || r.status}`);
  const m = {};
  j.t.forEach((t, i) => { m[t] = { da: j.da[i], pi: j.pi ? j.pi[i] : null, vwap: j.vwap[i], last: j.last[i], high: j.high[i], low: j.low[i] }; });
  return m;
}

// Axpo deals of the day (the intraday trades through the Axpo DMA API, written to R2 by the axpo-trader on the server): { deals: [{ t: "YYYY-MM-DD HH:MM" product start, volume (MW, Axpo sign: - sell / + buy), price (EUR/MWh), confirmed }] }.
// The feed does not exist everywhere yet: a missing or unreadable one just leaves the Axpo column empty. Result: { prices: product start -> volume-weighted deal price, live: the trader was ordering on this day }.
// live = true: a product whose order deadline has passed and that has no confirmed deal was NOT traded in the intraday market, its correction stays in the imbalance. Without it (days before the trader existed) the page stays a backtest.
async function fetchAxpo(date) {
  const r = await getJson(`/ops/api/axpo-deals?date=${date}`);
  if (!r.ok) return { prices: {}, live: false, deals: [] };
  const j = await r.json().catch(() => null);
  const w = {};
  ((j && j.deals) || []).forEach(d => { if (d.t && d.confirmed !== false && isFinite(d.price) && isFinite(d.volume) && d.volume !== 0) { const o = w[d.t] || (w[d.t] = { v: 0, pv: 0 }); o.v += Math.abs(d.volume); o.pv += Math.abs(d.volume) * d.price; } });
  return { prices: Object.fromEntries(Object.entries(w).map(([t, o]) => [t, o.pv / o.v])), live: !!(j && j.live === true), deals: (j && j.deals) || [] };
}
// Rolling quotes of the day { product start -> { product, volume, side, status, quotes: [{ t, price, vol, until, offer }], chosen } } and the manual decisions { product start -> { mode: skip | set, tr } }
// HUPX continuous intraday trades of one product in 5-minute buckets (bucket j = (5j, 5j+5] minutes before the product starts): the market price to compare the Axpo quotes with
async function fetchTrend(t) {
  const r = await getJson(`/ops/api/idc-trend?t=${encodeURIComponent(t)}`);
  if (!r.ok) throw new Error("idc-trend " + r.status);
  const j = await r.json();
  return { at: Date.now(), vol: j.vol || [], pv: j.pv || [] };
}
function loadTrend(t) {                                               // at most one request per product per minute; repaints the detail when it arrives
  const c = trend[t];
  if (trendBusy[t] || (c && Date.now() - c.at < 60000)) return;
  trendBusy[t] = true;
  fetchTrend(t).then(v => { trend[t] = v; }, () => { trend[t] = trend[t] || { at: Date.now(), vol: [], pv: [] }; trend[t].at = Date.now(); })
    .finally(() => { trendBusy[t] = false; if (pick === t) paintDetail(); });
}
// HUPX VWAP of the 60 minutes before the wall-clock time tauMs, from the 5-minute buckets: a bucket that is only partly inside the window counts pro rata, and the newest
// (not yet finished) bucket is not in the data, so the window ends at the last finished bucket (at most 5 minutes before tauMs). null when nothing traded
function hupxRef(tr, startMs, tauMs, spanMin = 60) {
  if (!tr || !tr.vol.length) return null;
  const endMs = startMs - Math.ceil((startMs - tauMs) / 300000 - 1e-9) * 300000, fromMs = tauMs - spanMin * 60000;
  let v = 0, pv = 0;
  for (let j = 0; j < tr.vol.length; j++) {
    const b1 = startMs - j * 300000, b0 = b1 - 300000;                    // bucket j = (5j, 5j+5] minutes before the start
    const w = Math.min(b1, endMs) - Math.max(b0, fromMs);
    if (w > 0) { v += tr.vol[j] * w / 300000; pv += tr.pv[j] * w / 300000; }
  }
  return v > 0 ? pv / v : null;
}
async function fetchQuotes(date) {
  const r = await getJson(`/ops/api/axpo-quotes?date=${date}`);
  const j = r.ok ? await r.json().catch(() => null) : null;
  return (j && j.products) || {};
}
async function fetchOverrides(date) {
  const r = await getJson(`/ops/api/axpo-overrides?date=${date}`);
  const j = r.ok ? await r.json().catch(() => null) : null;
  return (j && j.items) || {};
}
async function sendOverride(t, mode, tr, offer) {
  const r = await fetch("/ops/api/axpo-overrides", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-Requested-With": "ops-trading" },
    body: JSON.stringify({ date: $("date").value, t, mode, tr, offer }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { ovrMsg = j.error || ("HTTP " + r.status); detCtlKey = null; paintDetail(); return; }
  ovrMsg = ""; ovr = j.items || {}; detCtlKey = null; paint();
}
// One site -> the 96 quarters [{t, da, id, sell, buy, price...}] in MW (HUPX local quarterly product, volume = average power of the quarter; MWh = MW x 0.25).
// The data are kWh per 15 min, so MW = kWh / 250. Intraday = the forecast of the quarter issued L min before it starts (null until that issue exists).
// Sell = the intraday volume above the DA bid, Buy (back) = the part of the DA bid that the intraday forecast no longer covers.
function siteSeries(payload, L) {
  const j = HORIZONS.indexOf(L);
  return payload.rows.map(r => {
    const t = r[0].slice(0, 16);
    const da = r[2] == null ? null : r[2] / 250;
    const id = j < 0 || r[3 + j] == null ? null : r[3 + j] / 250;
    const act = r[r.length - 1] == null ? null : r[r.length - 1] / 250;   // last column = actual_kwh (GenActivePW)
    return { t, da, id, act };
  });
}
// All sites: sum per quarter; a value counts only if every site has it.
function series() {
  const sites = selected === "ALL" ? SITES : [selected];
  if (sites.some(s => !store[s])) return null;
  const L = +$("ahead").value, m = new Map(), dp = pctOf("dapct"), ip = pctOf("idpct");
  sites.forEach(s => siteSeries(store[s], L).forEach(x => {
    let o = m.get(x.t); if (!o) { o = { t: x.t, da: 0, id: 0, act: 0, nd: 0, ni: 0, na: 0 }; m.set(x.t, o); }
    if (x.da != null) { o.da += x.da; o.nd++; }
    if (x.id != null) { o.id += x.id; o.ni++; }
    if (x.act != null) { o.act += x.act; o.na++; }
  }));
  const need = sites.length;
  const out = [...m.values()].sort((a, b) => a.t < b.t ? -1 : 1).map(o => {
    const daF = o.nd === need ? o.da : null;                       // DA forecast; the DA bid is the share dp of it
    const x = { t: o.t, daF, da: daF == null ? null : daF * dp, id: o.ni === need ? o.id : null, act: o.na === need ? o.act : null };
    const p = prices[x.t] || {};
    // correction = intraday forecast - DA bid; the share ip of it is traded intraday (NOT a share of the final position), the rest stays in imbalance
    x.diff = x.da != null && x.id != null ? x.id - x.da : null;
    x.axpo = axpo[x.t] ?? null;                                    // Axpo deal price of this product, if there is one
    // On a day the axpo-trader was live, a product whose order deadline has passed and that has no confirmed Axpo deal was not traded: nothing is sold or bought back, the whole correction stays in the imbalance
    x.untraded = axpoLive && x.axpo == null && minutes(x.t) - TRADE_DEADLINE_MIN <= minutes(budapestNow().slice(0, 16));
    x.tr = x.diff == null ? null : x.untraded ? 0 : x.diff * ip;   // traded volume, + = sell, - = buy back (the strategy volume; only the price comes from Axpo)
    x.auto = x.tr;                                                  // the default (strategy) volume
    x.ov = ovr[x.t] || null;                                        // manual decision for this product: not traded, or another volume (page sign: + sell, - buy back)
    if (x.ov && !x.untraded && x.ov.mode === "skip") x.tr = 0;      // the only decision besides Trade: don't trade this product (a typed volume only asks for more quotes, it never changes the result)
    const dealVol = dealRows.filter(d => d.t === x.t && d.confirmed !== false && isFinite(d.volume)).reduce((a, d) => a + d.volume, 0);
    // Trade clicked and a deal exists = a real manual decision. On a quote of the volume you typed in, the page keeps your own number (UAT lifts decimals to whole MW); on any other quote the deal volume is used (page sign is the opposite of Axpo's).
    x.manual = !!(x.ov && x.ov.take && dealVol !== 0);
    if (x.manual) { const tq = ((quotes[x.t] && quotes[x.t].quotes) || []).find(q => q.offer === x.ov.take.offer); x.tr = tq && tq.x && x.ov.mode === "set" && isFinite(x.ov.tr) ? +x.ov.tr : -dealVol; }
    x.sell = x.tr == null ? null : Math.max(x.tr, 0);
    x.buy = x.tr == null ? null : Math.max(-x.tr, 0);
    x.pos = x.da != null && x.tr != null ? x.da + x.tr : null;     // position after the intraday trades
    x.dev = x.act != null && x.pos != null ? x.act - x.pos : null;
    x.pda = p.da ?? null; x.pimb = p.pi ?? null; x.vwap = p.vwap ?? null; x.last = p.last ?? null; x.high = p.high ?? null; x.low = p.low ?? null;
    // Revenue (EUR), MWh = MW x 0.25.  DA = DA volume x DA price.  Intraday result = traded volume (intraday - DA bid, times the settlement %) x intraday price (Axpo deal price where there is one, else the intraday VWAP) (sold = income, bought back = cost;
    // null while the VWAP of a changed contract is not known yet).  Imbalance = (actual - position) x imbalance price, the same formula as the Imbalance page
    // with the actual generation (GenActivePW) as the produced volume and the intraday volume as the position; produced more than the position = income.
    // Total = DA + intraday result + imbalance, only for contracts where all three are known.
    const dMWh = x.tr == null ? null : x.tr / 4;
    x.revDa = x.da != null && x.pda != null ? x.da / 4 * x.pda : null;
    x.pid = x.axpo ?? x.vwap;                                      // intraday price used: the Axpo deal price where there is one, else the HUPX VWAP
    x.revId = dMWh == null ? null : dMWh === 0 ? 0 : x.pid == null ? null : dMWh * x.pid;
    x.revImb = x.act != null && x.pos != null && x.pimb != null ? (x.act - x.pos) / 4 * x.pimb : null;
    x.rev = x.revDa != null && x.revId != null && x.revImb != null ? x.revDa + x.revId + x.revImb : null;
    // The Imbalance page's columns, same formulas: Imbalance % = imbalance cost / (DA + intraday revenue); PV revenue = what the plant is paid = actual generation x DA price (here the real generation, GenActivePW);
    // Profit = total revenue - PV revenue; Profit % = profit / PV revenue.
    x.impct = x.revDa != null && x.revId != null && x.revImb != null && x.revDa + x.revId !== 0 ? x.revImb / (x.revDa + x.revId) * 100 : null;
    x.revPv = x.act != null && x.pda != null ? x.act / 4 * x.pda : null;
    x.profit = x.rev != null && x.revPv != null ? x.rev - x.revPv : null;
    x.ppct = x.profit != null && x.revPv > 0 ? x.profit / x.revPv * 100 : null;
    x.now = false;
    return x;
  });
  // highlighted (orange) = the next contract whose order deadline has not passed yet (Axpo: 60 min before the quarter starts); today only
  if ($("date").value === budapestToday()) {
    const nowMin = minutes(budapestNow().slice(0, 16)), next = out.find(x => minutes(x.t) - TRADE_DEADLINE_MIN > nowMin);
    if (next) next.now = true;
  }
  return out;
}

// ───────────── paint ─────────────
function paint() {
  view = series() || [];
  if (!Object.keys(store).length) { $("tbl").innerHTML = ""; $("tblRev").innerHTML = ""; charts.forEach(c => c.clear()); if (detChart) detChart.clear(); return; }
  if (!view.some(x => x.t === pick)) { pick = null; userPicked = false; }
  if (!pick) { const n = view.find(x => x.now); pick = n ? n.t : null; }
  tick(); paintHead(view); paintRevHead(view);
  if (has("chPos")) { paintPos(view); paintCharts(view); }
  if (has("tbl")) paintTable(view);
  if (has("tblRev")) paintRevenue(view);
  paintDetail();
}
function paintHead(rows) {
  const both = rows.filter(x => x.da != null && x.id != null);
  const mwh = f => both.reduce((a, x) => a + f(x), 0) / 4;                     // MW per quarter -> MWh
  const n = both.length;
  $("sDa").textContent = n ? `${nf(mwh(x => x.da))} MWh` : "–";
  $("sId").textContent = n ? `${nf(mwh(x => x.id))} MWh` : "–";
  $("sSell").textContent = n ? `${nf(mwh(x => x.sell))} MWh` : "–";
  $("sBuy").textContent = n ? `${nf(mwh(x => x.buy))} MWh` : "–";
}
const eur = v => `${v < 0 ? "−" : ""}€${nf(Math.abs(v), 0)}`;
function paintRevHead(rows) {
  const ok = rows.filter(x => x.rev != null), sum = f => ok.reduce((a, x) => a + f(x), 0);
  const put = (id, f, signed) => { const e = $(id); if (!ok.length) { e.textContent = "–"; e.className = ""; return; } const v = sum(f); e.textContent = eur(v); e.className = signed ? (v < 0 ? "r" : v > 0 ? "g" : "") : (v < 0 ? "r" : ""); };
  put("sRevDa", x => x.revDa); put("sRevId", x => x.revId, true); put("sRevImb", x => x.revImb, true); put("sRev", x => x.rev);
}
// Order deadline of the Axpo intraday orders: TRADE_DEADLINE_MIN (60) min before the quarter starts (Budapest time; "-1d" = the evening before the delivery day)
function gateClose(t) {
  const m = +t.slice(11, 13) * 60 + +t.slice(14, 16) - TRADE_DEADLINE_MIN, d = m < 0 ? m + 1440 : m;
  return `${String(Math.floor(d / 60)).padStart(2, "0")}:${String(d % 60).padStart(2, "0")}${m < 0 ? ' <small class="m">-1d</small>' : ""}`;
}
// live countdown to the order deadline of every contract (updated every second)
function tickGate() {
  const now = budapestNow(), nowS = minutes(now.slice(0, 16)) * 60 + +now.slice(17, 19);
  document.querySelectorAll("#tbl .gcd").forEach(e => {
    const left = (minutes(e.dataset.t) - TRADE_DEADLINE_MIN) * 60 - nowS;
    if (left <= 0) { e.textContent = "closed"; e.className = "gcd closed"; return; }
    const h = Math.floor(left / 3600), m = Math.floor(left % 3600 / 60), sec = left % 60, p2 = n => String(n).padStart(2, "0");
    e.textContent = "closes in " + (h ? `${h}h ${p2(m)}m ${p2(sec)}s` : m ? `${m}m ${p2(sec)}s` : `${sec}s`);
    e.className = "gcd" + (left <= 300 ? " soon" : "");
  });
}
function paintTable(rows) {
  const L = $("ahead").value;
  const body = rows.map(x => `<tr data-t="${x.t}" class="${x.now ? "now" : ""} ${x.t === pick ? "sel" : ""}">
    <td class="code" title="${hupxCode(x.t)} · ${x.t.slice(11, 16)}–${hm(minutes(x.t) + 15)}">${code(x.t)}<span class="rng">${x.t.slice(11, 16)}–${hm(minutes(x.t) + 15)}</span><span class="gcd" data-t="${x.t}" title="Order deadline ${gateClose(x.t).replace(/<[^>]*>/g, "")} (${TRADE_DEADLINE_MIN} min before delivery)"></span>${x.ov && x.ov.mode === "skip" ? '<span class="bdg skip" title="You decided not to trade this product">skip</span>' : x.manual ? '<span class="bdg man" title="Traded by hand on a quote you clicked">manual</span>' : ""}</td>
    <td class="da">${nf(x.da)}</td><td class="idc">${nf(x.id)}</td><td class="g">${x.sell ? "+" + nf(x.sell) : x.sell === 0 ? "" : "–"}</td><td class="r">${x.buy ? "−" + nf(x.buy) : x.buy === 0 ? "" : "–"}</td><td><b>${nf(x.pos)}</b></td>
    <td class="sep da">${nf(x.pda)}</td><td class="ax idc" title="${x.axpo == null ? (x.untraded ? "No Axpo deal: not traded, the correction stays in the imbalance" : "No Axpo deal for this product") : "Price of the Axpo deal(s) of this product: used for the intraday result"}">${x.axpo == null ? "–" : `<b>${nf(x.axpo)}</b>`}</td><td class="idc"><b>${nf(x.vwap)}</b></td><td class="idc">${nf(x.last)}</td><td class="idc">${nf(x.high)}</td><td class="idc">${nf(x.low)}</td></tr>`).join("");
  const keepTop = $("tbl").parentElement.scrollTop;
  $("tbl").innerHTML = `<thead><tr><th rowspan="2">Product</th><th class="grp" colspan="5">Volume, MW</th><th class="grp" colspan="6">Price, EUR/MWh</th></tr>
    <tr><th class="sub da">DA bid</th><th class="sub idc">Intraday forecast (${L} min ahead)</th><th class="sub" title="The traded part of the correction (intraday forecast − DA bid), times the intraday settlement %">Sell</th><th class="sub">Buy</th><th class="sub" title="DA bid + sell − buy">Position</th><th class="sub sep da">DA</th><th class="sub idc" title="Price of the Axpo deal(s) of the product, shown where there is one. It is the price the intraday result is calculated with; otherwise the intraday VWAP is used">Axpo deal</th><th class="sub idc">Intraday VWAP ${IDC_FROM}–${IDC_TO} min</th><th class="sub idc">Last</th><th class="sub idc">High</th><th class="sub idc">Low</th></tr></thead>
    <tbody>${body || `<tr><td colspan="12" class="empty">No products to show.</td></tr>`}</tbody>`;
  tickGate();
  const box = $("tbl").parentElement, tr = $("tbl").querySelector("tr.sel");
  if (scrolledFor !== $("date").value + selected && tr) { box.scrollTop = Math.max(0, tr.offsetTop - 140); scrolledFor = $("date").value + selected; }
  else box.scrollTop = keepTop;
}
// Revenue of the same products (EUR): DA, intraday, imbalance and total, with the day total at the bottom (settled products only, like the head).
function paintRevenue(rows) {
  const sg = v => v == null ? "–" : (v > 0 ? "+" : v < 0 ? "−" : "") + nf(Math.abs(v), 0);
  const cl = v => v > 0 ? "g" : v < 0 ? "r" : "";
  const pc = v => v == null ? "–" : (v > 0 ? "+" : v < 0 ? "−" : "") + nf(Math.abs(v), 1) + "%";
  const body = rows.map(x => `<tr data-t="${x.t}" class="${x.now ? "now" : ""} ${x.t === pick ? "sel" : ""}">
    <td class="code" title="${hupxCode(x.t)} · ${x.t.slice(11, 16)}–${hm(minutes(x.t) + 15)}">${code(x.t)}<span class="rng">${x.t.slice(11, 16)}–${hm(minutes(x.t) + 15)}</span></td>
    <td class="da">${nf(x.revDa, 0)}</td><td class="idc ${cl(x.revId)}">${sg(x.revId)}</td><td class="${cl(x.revImb)}">${sg(x.revImb)}</td><td><b>${nf(x.rev, 0)}</b></td>
    <td>${pc(x.impct)}</td><td class="pv">${nf(x.revPv, 0)}</td><td class="${cl(x.profit)}"><b>${sg(x.profit)}</b></td><td class="hl ${cl(x.ppct)}">${pc(x.ppct)}</td></tr>`).join("");
  const ok = rows.filter(x => x.rev != null), sum = f => ok.reduce((a, x) => a + f(x), 0);
  const tDaId = sum(x => x.revDa) + sum(x => x.revId), tPv = sum(x => x.revPv || 0), tProfit = sum(x => x.profit || 0);
  const tImp = tDaId ? sum(x => x.revImb) / tDaId * 100 : null, tPct = tPv > 0 ? tProfit / tPv * 100 : null;
  const foot = ok.length ? `<tr class="tot"><td>Day total (${ok.length} settled)</td><td class="da">${nf(sum(x => x.revDa), 0)}</td><td class="${cl(sum(x => x.revId))}">${sg(sum(x => x.revId))}</td><td class="${cl(sum(x => x.revImb))}">${sg(sum(x => x.revImb))}</td><td><b>${nf(sum(x => x.rev), 0)}</b></td><td>${pc(tImp)}</td><td class="pv">${nf(tPv, 0)}</td><td class="${cl(tProfit)}"><b>${sg(tProfit)}</b></td><td class="hl ${cl(tPct)}">${pc(tPct)}</td></tr>` : "";
  const keepTop = $("tblRev").parentElement.scrollTop;
  $("tblRev").innerHTML = `<thead><tr><th rowspan="2">Product</th><th class="grp" colspan="8">Revenue, EUR</th></tr>
    <tr><th class="sub da" title="DA bid x DA price">DA</th><th class="sub idc" title="Traded volume (sell − buy) x intraday price: the Axpo deal price where there is one, otherwise the intraday VWAP">Intraday</th><th class="sub" title="(Actual − position) x imbalance price">Imbalance</th><th class="sub" title="DA + intraday + imbalance">Total</th>
      <th class="sub" title="Imbalance cost / (DA + intraday revenue), as on the Imbalance page">Imbalance %</th><th class="sub" title="What the plant is paid: actual generation x DA price">PV revenue</th><th class="sub" title="Total revenue − PV revenue">Profit</th><th class="sub hl" title="Profit / PV revenue">Profit %</th></tr></thead>
    <tbody>${body || `<tr><td colspan="9" class="empty">No products to show.</td></tr>`}${foot}</tbody>`;
  const box = $("tblRev").parentElement, tr = $("tblRev").querySelector("tr.sel");
  if (scrolledRevFor !== $("date").value + selected && tr) { box.scrollTop = Math.max(0, tr.offsetTop - 140); scrolledRevFor = $("date").value + selected; }
  else box.scrollTop = keepTop;
}
// Four charts like the reference: top = DA bid vs intraday (MW) and DA price vs intraday VWAP (EUR/MWh), bottom = the two differences as bars.
// Bars: red = intraday above DA (volume to sell / price higher), green = below (volume to buy back / price lower). Dashed lines = average of the day.
function paintCharts(rows) {
  const cat = rows.map(x => x.t.slice(11, 16)), L = $("ahead").value;
  const dV = rows.map(x => x.diff), dP = rows.map(x => x.vwap != null && x.pda != null ? x.vwap - x.pda : null);
  const nowHM = budapestNow().slice(11, 16), isToday = $("date").value === budapestToday();
  let nowIdx = -1; rows.forEach((x, i) => { if (x.t.slice(11, 16) <= nowHM) nowIdx = i; });
  const nowLine = isToday && nowIdx >= 0 ? [{ xAxis: nowIdx, lineStyle: { color: "#e67e22", type: "dotted", width: 2 }, label: { show: true, formatter: "now", color: "#e67e22" } }] : [];
  const pickIdx = pick ? rows.findIndex(x => x.t === pick) : -1;
  const pickArea = pickIdx >= 0 ? { silent: true, itemStyle: { color: "rgba(44,62,80,.10)" }, data: [[{ xAxis: pickIdx }, { xAxis: pickIdx }]] } : undefined;
  const grid = { left: 56, right: 24, top: 44, bottom: 34 };
  const xAxis = { type: "category", data: cat, axisLabel: { interval: 7 }, axisTick: { alignWithLabel: true } };
  const title = t => ({ text: t, left: 10, top: 6, textStyle: { fontSize: 13, fontWeight: 500, color: INK } });
  const yAxis = (extra = {}) => ({ type: "value", splitLine: { lineStyle: { color: GRID } }, ...extra });
  const bar = (name, vals, fmt) => ({ name, type: "bar", barCategoryGap: "20%", data: vals.map(d => d == null ? null : { value: Math.round(d * 100) / 100, itemStyle: { color: d > 0 ? "#e84545" : d < 0 ? "#2fb36d" : "#c3c9d0" } }),
    markArea: pickArea, markLine: { silent: true, symbol: "none", data: [{ yAxis: 0, lineStyle: { color: INK, width: 1 }, label: { show: false } }, ...nowLine] } });
  const dots = (name, vals) => ({ name, type: "line", symbol: "diamond", symbolSize: 10, showSymbol: true, showAllSymbol: true, clip: false, lineStyle: { width: 0 }, itemStyle: { color: "#d35400", borderColor: EDGE, borderWidth: 1 }, z: 5, data: vals });   // sparse: only products with an Axpo deal get a marker
  const line = (name, vals, color, extra = {}) => ({ name, type: "line", showSymbol: false, data: vals, lineStyle: { color, width: 2 }, itemStyle: { color }, ...extra });
  const tip = x => `<b>${code(x.t)}</b><br>DA bid ${nf(x.da)} MW · intraday forecast ${nf(x.id)} MW (${L} min ahead) · position ${nf(x.pos)} MW<br>DA price ${nf(x.pda)} · VWAP ${nf(x.vwap)} EUR/MWh` + (x.axpo != null ? ` · <b>Axpo deal ${nf(x.axpo)}</b>` : "") + `<br>Last ${nf(x.last)} · high ${nf(x.high)} · low ${nf(x.low)}`;
  const base = { backgroundColor: "transparent", animation: false, grid, xAxis, dataZoom: [{ type: "inside" }] };
  const [cPrice, cDiff] = charts;
  const dA = rows.map(x => x.axpo != null && x.pda != null ? x.axpo - x.pda : null);          // Axpo deal price - DA price (only where there is a deal)
  cPrice.setOption({ ...base, title: title("DA price vs intraday VWAP (EUR/MWh)"), legend: { top: 6, right: 10, data: ["DA", "Intraday VWAP", "Axpo deal"] },
    tooltip: { confine: true, extraCssText: "white-space:normal;max-width:440px;", trigger: "axis", formatter: ps => tip(rows[ps[0].dataIndex]) }, yAxis: yAxis({ scale: true }),
    series: [line("DA", rows.map(x => x.pda), "#8e7cc3", { markLine: { silent: true, symbol: "none", data: [...nowLine] }, markArea: pickArea }),
             line("Intraday VWAP", rows.map(x => x.vwap), "#27ae60"),
             dots("Axpo deal", rows.map(x => x.axpo))] }, true);
  cDiff.setOption({ ...base, title: title("Price difference (intraday VWAP − DA, EUR/MWh)"), yAxis: yAxis(), legend: { top: 6, right: 10, data: ["Intraday VWAP − DA", "Axpo deal − DA"] },
    tooltip: { confine: true, extraCssText: "white-space:normal;max-width:440px;", trigger: "axis", axisPointer: { type: "line" }, formatter: ps => { const x = rows[ps[0].dataIndex], d = dP[ps[0].dataIndex];
      return `<b>${code(x.t)}</b><br>Intraday VWAP − DA: <b>${d == null ? "–" : (d > 0 ? "+" : "") + nf(d) + " EUR/MWh"}</b>` + (dA[ps[0].dataIndex] != null ? `<br>Axpo deal − DA: <b>${(dA[ps[0].dataIndex] > 0 ? "+" : "") + nf(dA[ps[0].dataIndex])} EUR/MWh</b>` : "") + `<br>DA ${nf(x.pda)} · VWAP ${nf(x.vwap)}<br>Last ${nf(x.last)} · high ${nf(x.high)} · low ${nf(x.low)}`; } },
    series: [bar("Intraday VWAP − DA", dP), dots("Axpo deal − DA", dA)] }, true);
}

// Position (intraday forecast) vs what the plant really delivers. Red = delivering more than the position (long, sell it), green = less (short, buy it).
function paintPos(rows) {
  const L = $("ahead").value, sgn = (v, d = 2) => (v > 0 ? "+" : "") + nf(v, d);
  const cat = rows.map(x => x.t.slice(11, 16));
  const title = t => ({ text: t, left: 10, top: 6, textStyle: { fontSize: 13, fontWeight: 500, color: INK } });
  const base = { backgroundColor: "transparent", animation: false, grid: { left: 56, right: 24, top: 44, bottom: 34 }, dataZoom: [{ type: "inside" }],
    xAxis: { type: "category", data: cat, axisLabel: { interval: 7 }, axisTick: { alignWithLabel: true } },
    yAxis: { type: "value", splitLine: { lineStyle: { color: GRID } } } };
  const nowHM = budapestNow().slice(11, 16); let ni = -1; rows.forEach((x, i) => { if (x.t.slice(11, 16) <= nowHM) ni = i; });
  const nowLine = $("date").value === budapestToday() && ni >= 0 ? [{ xAxis: ni, lineStyle: { color: "#e67e22", type: "dotted", width: 2 }, label: { show: true, formatter: "now", color: "#e67e22" } }] : [];
  const line = (name, vals, color, extra = {}) => ({ name, type: "line", showSymbol: false, data: vals, lineStyle: { color, width: 2.5 }, itemStyle: { color }, ...extra });
  charts[2].setOption({ ...base, title: title(`DA bid, position and actual generation (MW)`), legend: { top: 6, right: 10, data: ["DA bid", `Position (intraday, ${L} min ahead)`, "Actual"] },
    tooltip: { confine: true, extraCssText: "white-space:normal;max-width:440px;", trigger: "axis", valueFormatter: v => v == null ? "–" : nf(v) + " MW" },
    series: [line("DA bid", rows.map(x => x.da), "#5470c6", { lineStyle: { color: "#5470c6", width: 2, type: "dashed" } }),
             line(`Position (intraday, ${L} min ahead)`, rows.map(x => x.pos), "#e67e22", { areaStyle: { color: "rgba(230,126,34,.10)" }, markLine: { silent: true, symbol: "none", data: nowLine } }),
             line("Actual", rows.map(x => x.act), INK)] }, true);
  charts[3].setOption({ ...base, title: title("Imbalance (actual − position, MW)"),
    tooltip: { confine: true, extraCssText: "white-space:normal;max-width:440px;", trigger: "axis", axisPointer: { type: "line" }, formatter: ps => { const x = rows[ps[0].dataIndex];
      return `<b>${code(x.t)}</b><br>Imbalance: <b>${x.dev == null ? "–" : sgn(x.dev) + " MW (" + sgn(x.dev / 4, 3) + " MWh)"}</b><br>Position ${nf(x.pos)} · actual ${nf(x.act)} MW<br>Imbalance price ${nf(x.pimb)} EUR/MWh · <b>${x.revImb == null ? "–" : (x.revImb < 0 ? "−" : "+") + "€" + nf(Math.abs(x.revImb), 0)}</b>`; } },
    series: [{ name: "Imbalance", type: "bar", barCategoryGap: "20%", data: rows.map(x => x.dev == null ? null : { value: Math.round(x.dev * 100) / 100, itemStyle: { color: x.dev > 0 ? "#e84545" : x.dev < 0 ? "#2fb36d" : "#c3c9d0" } }),
      markLine: { silent: true, symbol: "none", data: [{ yAxis: 0, lineStyle: { color: INK, width: 1 }, label: { show: false } }, ...nowLine] } }] }, true);
}


// ───────────── product detail: your decision, the rolling quotes, the Axpo deals ─────────────
const bpTime = iso => new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Budapest", hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(iso));
const bpStamp = iso => { if (!iso) return "–"; const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Budapest", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(iso)).map(v => [v.type, v.value])); return `${p.year}/${p.month}/${p.day} ${p.hour}:${p.minute}`; };
const esc = v => String(v == null ? "" : v).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const sideOf = v => v > 0 ? "sell" : v < 0 ? "buy" : null;      // page sign
const bestNow = (qs, side) => { const now = Date.now(), ok = qs.filter(q => Date.parse(q.until) > now + 15000); if (!ok.length) return null;
  return ok.reduce((a, q) => (side === "sell" ? q.price > a.price : q.price < a.price) ? q : a); };       // buy: lowest price, sell: highest, the earlier one on a tie

function paintDetail() {
  if (!has("detCard")) return;
  const x = view.find(v => v.t === pick), card = $("detCard");
  if (!x) { card.style.display = "none"; return; }
  loadTrend(x.t);
  if (card.style.display === "none") { card.style.display = ""; if (detChart) detChart.resize(); }
  $("detTtl").innerHTML = `${code(x.t)} <small>${x.t.slice(11, 16)}–${hm(minutes(x.t) + 15)} · ${x.t.slice(0, 10)}</small>`;
  const dir = v => v == null ? "–" : v === 0 ? "no trade" : `${v > 0 ? "sell" : "buy back"} ${nf(Math.abs(v))} MW`;
  $("detStat").innerHTML = `Strategy: <b>${dir(x.auto)}</b> &nbsp; Now used: <b>${dir(x.tr)}</b>` + (x.axpo != null ? ` &nbsp; Axpo price: <b>${nf(x.axpo)}</b>` : "");

  // ── your decision. Everything runs by the default strategy; this only changes ONE product.
  const nowMin = minutes(budapestNow().slice(0, 16)), editable = minutes(x.t) - 62 > nowMin;
  const mode = x.ov ? x.ov.mode : "auto", setSide = x.ov && x.ov.mode === "set" ? (x.ov.tr >= 0 ? "sell" : "buy") : (x.auto != null && x.auto < 0 ? "buy" : "sell");
  const key = [x.t, mode, x.ov && x.ov.tr, editable, ovrMsg, x.auto == null ? "" : x.auto.toFixed(3)].join("|");
  if (key !== detCtlKey) {
    detCtlKey = key;
    const val = x.ov && x.ov.mode === "set" ? Math.abs(x.ov.tr) : (x.auto ? Math.abs(x.auto).toFixed(3) : "");
    $("detCtl").innerHTML = `<div class="det-row">
      <button data-a="skip" class="xbtn ${mode === "skip" ? "on" : ""}" ${editable ? "" : "disabled"} title="${mode === "skip" ? "Not trading this product: click to undo" : "Don't trade this product"}">✕</button>
      <span style="color:#888">or ask quotes for</span>
      <select id="ovSide" ${editable ? "" : "disabled"}><option value="sell"${setSide === "sell" ? " selected" : ""}>sell</option><option value="buy"${setSide === "buy" ? " selected" : ""}>buy back</option></select>
      <input id="ovMw" type="text" inputmode="decimal" value="${esc(val)}" ${editable ? "" : "disabled"}> MW
      <button data-a="set" class="${mode === "set" ? "on" : ""}" ${editable ? "" : "disabled"} title="Shows the quotes for this volume. Nothing is traded until you click Trade on a quote">Show quotes</button>${mode === "set" && editable ? '<button data-a="clear">Reset</button>' : ""}
      <span class="det-msg">${esc(ovrMsg)}</span></div>
      ${editable ? "" : '<div class="det-note">Can no longer be changed.</div>'}`;
  }

  // ── rolling quotes
  const e = quotes[x.t], allq = e && Array.isArray(e.quotes) ? e.quotes : [];
  // default quotes (the ones the server picks from at the close), or, once you asked for another volume, the quotes of that volume
  const xq = allq.filter(q => q.x), xv = xq.length ? Math.abs(xq[xq.length - 1].vol) : null, wantX = x.ov && x.ov.mode === "set" && xq.length;
  const qs = wantX ? xq.filter(q => Math.abs(q.vol) === xv) : allq.filter(q => !q.x), side = wantX ? (x.ov.tr > 0 ? "sell" : "buy") : e && e.side ? (e.side === "sell" ? "sell" : "buy") : sideOf(x.tr);
  const best = qs.length ? bestNow(qs, side) : null, now = Date.now(), validN = qs.filter(q => Date.parse(q.until) > now).length;
  const chosen = e && e.chosen ? e.chosen.offer : null;
  if (!qs.length) {
    $("detSum").textContent = e && e.note ? e.note : "No quotes.";
    $("detQuotes").innerHTML = "";
  } else {
    const prices = qs.map(q => q.price), minP = Math.min(...prices), maxP = Math.max(...prices);
    const refs = qs.map(q => hupxRef(trend[x.t], minutes(x.t) * 60000, bpMs(Date.parse(q.t)))), known = refs.filter(r => r != null).length, ins = qs.filter((q, i) => refs[i] != null && Math.abs(q.price / refs[i] - 1) <= 0.03).length;
    $("detSum").innerHTML = `${qs.length} quotes · <b>${validN} valid now</b> · range ${nf(minP)}–${nf(maxP)} EUR/MWh` + (best ? ` · best valid quote now (${side === "sell" ? "highest" : "lowest"}): <b>${nf(best.price)}</b>, requested ${bpTime(best.t)}` : " · no valid quote right now") + (known ? ` · <b>${ins} of ${known}</b> quotes inside the ±3% HUPX band` : "") + (e.status === "collecting" ? "" : ` · ${esc(e.status)}`) + (e.take_note ? ` · <span class="det-msg">${esc(e.take_note)}</span>` : "");
    // a quote can be traded by hand while it is still valid (20 s margin), the product is more than 61 min from its start and nothing is accepted yet; the volume is the quote's own
    const tradable = minutes(x.t) - 61 > nowMin && !chosen && !(x.ov && x.ov.mode === "skip") && !dealRows.some(d => d.t === x.t);
    const fits = q => tradable;
    const taking = x.ov && x.ov.take ? x.ov.take.offer : null;
    const rows = qs.slice().reverse().map(q => { const left = (Date.parse(q.until) - now) / 1000, valid = left > 0, isBest = best && q.offer === best.offer, isCh = chosen && q.offer === chosen;
      return `<tr class="${isCh ? "chosen" : isBest ? "best" : valid ? "" : "exp"}"><td>${bpTime(q.t)}</td><td>${nf(q.price)}</td>${devCell(x, q)}<td>${nf(Math.abs(q.vol), 3)}</td><td>${bpTime(q.until)}</td><td>${isCh ? "✓ accepted" : isBest ? "★ best now" : valid ? `valid ${Math.floor(left / 60)}:${String(Math.floor(left % 60)).padStart(2, "0")}` : "expired"}</td>
      <td>${valid && left > 20 && fits(q) ? (taking === q.offer ? '<span class="m">sent…</span>' : `<button class="tbtn" data-o="${esc(q.offer)}" data-p="${q.price}" data-v="${q.vol}">Trade</button>`) : ""}</td></tr>`; }).join("");
    $("detQuotes").innerHTML = `<table><thead><tr><th>Requested</th><th>Price EUR/MWh</th><th title="Quote price against the HUPX volume-weighted price of the 60 minutes before the quote was requested (market reference). ✓ = inside the ±3% band, ✗ = outside (amber). Display only: nothing is decided by it">in ±3% band?</th><th>MW covered</th><th>Valid until</th><th>State</th><th></th></tr></thead><tbody>${rows}</tbody></table>`;
  }
  paintDetailChart(x, qs, best, chosen);

  // ── deals of this product, same columns as the Axpo portal
  const ds = dealRows.filter(d => d.t === x.t);
  $("detDeals").innerHTML = ds.length ? `<table><thead><tr><th>ID</th><th>Accepted at</th><th>Trader</th><th>Product</th><th>Direction</th><th>Quantity</th><th>Price</th><th>Confirmed</th></tr></thead><tbody>` +
    ds.map(d => `<tr><td><b>${esc(d.id)}</b></td><td>${bpStamp(d.acceptedAt)}</td><td>${esc(d.trader || "–")}</td><td>${esc(d.product || code(x.t))}${d.tenor && d.tenor !== 0.25 ? ` <small class="m">(${d.tenor} h contract)</small>` : ""}</td>
      <td><span class="pill ${d.volume < 0 ? "sell" : "buy"}">${d.volume < 0 ? "↓ Sell" : "↑ Buy"}</span></td><td>${nf(Math.abs(d.volume), 3).replace(/\.?0+$/, "")} MW</td><td>${nf(d.price)} EUR/MWh</td><td><span class="pill ok">${d.confirmed ? "True" : "False"}</span></td></tr>`).join("") + "</tbody></table>"
    : `<div class="det-note" style="margin:0">${axpoLive && minutes(x.t) - TRADE_DEADLINE_MIN <= nowMin ? "Not traded." : "No deal yet."}</div>`;
}
const devCell = (x, q) => {
  const ref = hupxRef(trend[x.t], minutes(x.t) * 60000, bpMs(Date.parse(q.t)));
  if (ref == null) return '<td class="m">–</td>';
  const d = (q.price / ref - 1) * 100;
  const out = Math.abs(d) > 3;
  return `<td class="dv${out ? " out" : " in"}" title="HUPX 60-min VWAP ${nf(ref)} EUR/MWh, band ${nf(ref * 0.97)} – ${nf(ref * 1.03)}">${d > 0 ? "+" : ""}${nf(d, 1)}% ${out ? "✗ out" : "✓ in"}</td>`;
};
const bpFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Budapest", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const bpMs = ms => { const p = Object.fromEntries(bpFmt.formatToParts(new Date(ms)).map(v => [v.type, v.value])); return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) + ((ms % 1000) + 1000) % 1000; };   // real time -> Budapest wall clock as a UTC value (the chart runs in UTC)
const p2 = n => String(n).padStart(2, "0"), clockUtc = v => { const d = new Date(v); return `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`; };
// HUPX market reference next to the quotes: for every quote the VWAP of the 60 minutes before it was requested, and ±3 % around it (display only: nothing is decided by it)
function hupxSeries(x, qs) {
  const tr = trend[x.t];
  if (!tr || !tr.vol.length || !qs.length) return [];
  const startMs = minutes(x.t) * 60000, sixty = [];
  for (const q of qs) { const t = bpMs(Date.parse(q.t)), r = hupxRef(tr, startMs, t); if (r != null) sixty.push([t, r]); }
  const lo = sixty.map(([t, r]) => [t, r * 0.97]), band = sixty.map(([t, r]) => [t, r * 0.06, r * 0.97, r * 1.03]);
  return [{ name: "±3% base", type: "line", step: "end", stack: "band", showSymbol: false, silent: true, data: lo, lineStyle: { opacity: 0 }, areaStyle: { opacity: 0 }, tooltip: { show: false } },
          { name: "±3% band", type: "line", step: "end", stack: "band", showSymbol: false, silent: true, data: band, lineStyle: { opacity: 0 }, itemStyle: { color: "#4aa3ff" }, areaStyle: { color: "rgba(74,163,255,.16)" } },
          { name: "HUPX 60-min VWAP", type: "line", step: "end", showSymbol: false, data: sixty, lineStyle: { color: "#4aa3ff", width: 1.5, type: "dashed" }, itemStyle: { color: "#4aa3ff" } }];
}
function paintDetailChart(x, qs, best, chosen) {
  if (!detChart) return;
  if (!qs.length) { detChart.clear(); return; }
  // time axis up to now; the green band is always the last 2 minutes = the quotes that can still be accepted
  const now = Date.now(), last = qs[qs.length - 1];
  const refs = [x.pda != null ? { yAxis: x.pda, name: "DA", lineStyle: { color: "#8e7cc3", type: "dashed" }, label: { formatter: "DA {c}", position: "insideStartTop", color: "#8e7cc3" } } : null,
                x.vwap != null ? { yAxis: x.vwap, name: "VWAP", lineStyle: { color: "#27ae60", type: "dashed" }, label: { formatter: "VWAP {c}", position: "insideStartTop", color: "#27ae60" } } : null,
                best ? { yAxis: best.price, name: "best", lineStyle: { color: "#1e8449", type: "dotted" }, label: { formatter: "★ best {c}", position: "insideStartBottom", color: "#1e8449" } } : null].filter(Boolean);
  const lastTag = { yAxis: last.price, lineStyle: { color: INK, type: "solid", width: 1 }, label: { formatter: nf(last.price), position: "end", color: ON_INK, backgroundColor: INK, padding: [2, 6], borderRadius: 3 } };
  const pt = q => [bpMs(Date.parse(q.t)), q.price], nowX = bpMs(now);
  const series = [{ name: "Axpo quote", type: "line", step: "end", showSymbol: false, data: qs.map(pt), lineStyle: { color: "#e84545", width: 2 }, itemStyle: { color: "#e84545" },
      areaStyle: { color: { type: "linear", x: 0, y: 0, x2: 0, y2: 1, colorStops: [{ offset: 0, color: "rgba(232,69,69,.22)" }, { offset: 1, color: "rgba(232,69,69,0)" }] } },
      markArea: { silent: true, itemStyle: { color: "rgba(39,174,96,.07)" }, label: { show: true, position: "insideTopRight", color: "#27ae60", formatter: "valid now" }, data: [[{ xAxis: nowX - 120000 }, { xAxis: nowX }]] },
      markLine: { silent: true, symbol: "none", data: [...refs, lastTag] } },
    ...hupxSeries(x, qs),
    { name: "Accepted", type: "scatter", symbol: "diamond", symbolSize: 15, itemStyle: { color: "#d35400", borderColor: EDGE, borderWidth: 1 }, z: 6, data: qs.filter(q => chosen && q.offer === chosen).map(pt) }];
  detChart.setOption({ backgroundColor: "transparent", animation: false, useUTC: true, grid: { left: 56, right: 70, top: 40, bottom: 34 },
    legend: { top: 6, right: 70, itemWidth: 18, itemHeight: 8, textStyle: { color: INK, fontSize: 11 }, data: ["Axpo quote", "HUPX 60-min VWAP", "±3% band"] },
    title: { text: "Rolling quote prices (EUR/MWh)", left: 10, top: 6, textStyle: { fontSize: 13, fontWeight: 500, color: INK } },
    tooltip: { confine: true, extraCssText: "white-space:normal;max-width:440px;", trigger: "axis", axisPointer: { type: "cross" }, formatter: ps => { if (!ps.length) return "";
      return clockUtc(ps[0].value[0]) + ps.filter(v => v.seriesName !== "Accepted" && v.seriesName !== "±3% base").map(v => v.seriesName === "±3% band" ? `<br>${v.marker}±3% band: <b>${nf(v.value[2])} – ${nf(v.value[3])}</b> EUR/MWh` : `<br>${v.marker}${v.seriesName}: <b>${nf(v.value[1])}</b> EUR/MWh`).join(""); } },
    xAxis: { type: "time", max: nowX, axisLabel: { formatter: clockUtc } },
    yAxis: { type: "value", scale: true, position: "right", splitLine: { lineStyle: { color: GRID } }, axisLabel: { formatter: v => nf(v) } }, series }, true);
}

// ───────────── load ─────────────
async function load(silent = false) {
  const seq = ++loadSeq, date = $("date").value;
  if (!isDate(date)) return setStatus("Pick a delivery day.", true);
  if (!silent) setStatus("Loading…");
  try {
    const [out, pr, ax, qt, ov] = await Promise.all([
      Promise.all(SITES.map(async s => [s, await fetchDay(s, date)])),
      fetchPrices(date).then(v => ({ v }), e => ({ e })),
      fetchAxpo(date).catch(() => ({})),
      fetchQuotes(date).catch(() => ({})),
      fetchOverrides(date).catch(() => ({})),
    ]);
    if (seq !== loadSeq) return;
    store = Object.fromEntries(out.filter(([, j]) => j));
    prices = pr.v || {}; axpo = (ax && ax.prices) || {}; axpoLive = !!(ax && ax.live); dealRows = (ax && ax.deals) || []; quotes = qt || {}; ovr = ov || {};
    if (!Object.keys(store).length) setStatus("No data for this day.", true);
    else if (pr.e) setStatus("Prices are not available: " + pr.e.message, true);
    else setStatus("");
    paint();
  } catch (e) {
    if (seq === loadSeq) setStatus("Failed to load: " + e.message, true);
  }
}
function schedule(delay = 200) { syncUrl(); clearTimeout(timer); timer = setTimeout(load, delay); }
const repaint = () => { syncUrl(); paint(); };
const choose = t => { pick = pick === t && userPicked ? pick : t; userPicked = true; syncUrl(); paint(); };

function init() {
  $("siteBox").style.display = SITES.length > 1 ? "" : "none";
  $("sites").innerHTML = (SITES.length > 1 ? ["ALL", ...SITES] : SITES).map(s => `<button data-s="${s}">${s === "ALL" ? "All sites" : s}</button>`).join("");
  const markSite = () => document.querySelectorAll("#sites button").forEach(b => b.classList.toggle("active", b.dataset.s === selected));
  $("sites").onclick = e => { const b = e.target.closest("button"); if (!b) return; selected = b.dataset.s; markSite(); repaint(); };
  const qs = qget("site", v => (SITES.length > 1 && v === "ALL") || SITES.includes(v)); if (qs) selected = qs; markSite();
  $("ahead").innerHTML = HORIZONS.map(h => `<option value="${h}"${h === DEFAULT_AHEAD ? " selected" : ""}>${h} min ahead${h === DEFAULT_AHEAD ? " (default)" : ""}</option>`).join("");
  const qa = qget("ahead", v => HORIZONS.includes(+v)); if (qa) $("ahead").value = qa;
  const qt = qget("t", v => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(v)); if (qt && qt.slice(0, 10) === qget("date", isDate)) { pick = qt; userPicked = true; }
  $("date").value = qget("date", isDate) || budapestToday();
  const newDay = () => { pick = null; userPicked = false; schedule(0); };
  $("date").onchange = () => { pick = null; userPicked = false; schedule(); };
  $("prev").onclick = () => { $("date").value = addDays($("date").value, -1); newDay(); };
  $("next").onclick = () => { $("date").value = addDays($("date").value, 1); newDay(); };
  $("today").onclick = () => { $("date").value = budapestToday(); newDay(); };
  const qd = qget("dapct", v => isFinite(parseFloat(v))); if (qd) $("dapct").value = qd;
  const qi = qget("idpct", v => isFinite(parseFloat(v))); if (qi) $("idpct").value = qi;
  $("ahead").onchange = repaint; $("dapct").oninput = repaint; $("idpct").oninput = repaint;
  $("tbl").onclick = e => { const tr = e.target.closest("tr[data-t]"); if (tr) choose(tr.dataset.t); };
  $("tblRev").onclick = e => { const tr = e.target.closest("tr[data-t]"); if (tr) choose(tr.dataset.t); };
  charts = has("chPos") ? ["chPrice", "chDiff", "chPos", "chPosDiff"].map(id => echarts.init($(id), DARK ? "dark" : null)) : [];
  charts.forEach(c => c.getZr().on("click", e => {                 // clicking anywhere in a chart selects the contract under the pointer
    const p = [e.offsetX, e.offsetY];
    if (!c.containPixel("grid", p)) return;
    const i = c.convertFromPixel({ gridIndex: 0 }, p)[0];
    const x = view[Math.round(i)]; if (x) choose(x.t);
  }));
  detChart = has("detChart") ? echarts.init($("detChart"), DARK ? "dark" : null) : null;
  $("detQuotes").onclick = e => { const b = e.target.closest("button.tbtn"); if (!b) return; const x = view.find(v => v.t === pick); if (!x) return;
    const v = +b.dataset.v, side = v < 0 ? "Sell" : "Buy";                        // Axpo sign: negative = sell; the page sign is the opposite
    if (confirm(`${side} ${nf(Math.abs(v), 3)} MW of ${code(x.t)} at ${nf(+b.dataset.p)} EUR/MWh now?\n\nThe trader accepts exactly this quote within a few seconds (Axpo UAT). The automatic order for this product is then not placed.`)) sendOverride(x.t, "take", undefined, b.dataset.o); };
  $("detCtl").onclick = e => { const b = e.target.closest("button[data-a]"); if (!b || b.disabled) return; const t = pick, a = b.dataset.a;
    if (a === "set") { const mw = parseFloat(String($("ovMw").value).replace(",", ".")); if (!isFinite(mw) || mw <= 0) { ovrMsg = "Enter a volume above 0 MW"; detCtlKey = null; paintDetail(); return; } sendOverride(t, "set", ($("ovSide").value === "sell" ? 1 : -1) * mw); }
    else sendOverride(t, a === "skip" && b.classList.contains("on") ? "clear" : a, undefined); };
  window.addEventListener("resize", () => { charts.forEach(c => c.resize()); if (detChart) detChart.resize(); });
  tick();
  setInterval(() => {                                          // the clock ticks every second; when the minute changes the highlighted (current) contract moves
    tick(); tickGate(); if (view.length) paintDetail();
    const m = budapestNow().slice(0, 16);
    if (lastMinute !== null && m !== lastMinute && Object.keys(store).length) paint();
    lastMinute = m;
  }, 1000);
  // reload quietly every minute (today only): the hupx-poller updates the prices every minute, the forecast comes in every 15 min
  setInterval(() => { if ($("date").value === budapestToday() && !document.hidden) load(true); }, REFRESH_MS);
  // rolling quotes, manual decisions and deals refresh every 5 s (today only); the whole page only repaints if a decision or a deal changed
  setInterval(async () => {
    if ($("date").value !== budapestToday() || document.hidden || !Object.keys(store).length) return;
    const date = $("date").value, [qt, ov, ax] = await Promise.all([fetchQuotes(date).catch(() => null), fetchOverrides(date).catch(() => null), fetchAxpo(date).catch(() => null)]);
    if (date !== $("date").value) return;
    const changed = (ov && JSON.stringify(ov) !== JSON.stringify(ovr)) || (ax && JSON.stringify(ax.deals) !== JSON.stringify(dealRows));
    if (qt) quotes = qt; if (ov) ovr = ov;
    if (ax) { axpo = ax.prices; axpoLive = ax.live; dealRows = ax.deals; }
    if (changed) paint(); else paintDetail();
  }, 5000);
  syncUrl();
  load();
}
init();
