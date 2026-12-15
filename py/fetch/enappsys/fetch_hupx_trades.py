#!/usr/bin/env python3
"""
HUPX 日内连续交易（QH 产品）成交 → 每个产品「交割前 90~60 分钟」成交量加权平均价（VWAP）。

数据源：EnAppSys 的成交下载接口 apxdownload（code=hu/elec/hupx/tradeevo/download）。
  start=end=<交割开始时间 YYYYMMDDHHMM，当地时间> 时返回这一个产品的全部成交（每笔一行，时间精确到秒）。
  表里有 HR（小时产品）和 QH 两组列，只用 QH PRICE / QH VOLUME。
  QH VOLUME 是**累计**成交量（MW，只增不减），每笔的量 = 相邻两行之差，不能直接当权重。
凭证只从环境变量读：ENAPPSYS_USER，以及 ENAPPSYS_PASS（或 ENAPPSYS_SECRET）。下载地址里带密码，
所以任何日志 / 报错都不输出地址（requests 的异常信息里会带地址，这里一律只记异常类型）。

计算：产品 D（交割开始，当地时间，如 16:00）→ 窗口 [D−90 分钟, D−60 分钟)（左闭右开，按真实时间）：
    VWAP = Σ(成交价 × 每笔量) / Σ(每笔量)；窗口内没有成交 -> VWAP 留空。
    窗口随时可以换（改 WIN_FROM / WIN_TO，或用 data/enappsys/hupx_id/trades 里的逐笔成交重算，不用再请求接口）。
    同时把这个产品的**逐笔成交**原样存下来：从窗口开始（D−90）一直抓到交割开始后 2 分钟（成交已全部结束）才定稿
    （Final = true），之后不再请求；定稿前每轮覆盖。

输出一：data/enappsys/hupx_id/vwap/<交割日年>/<交割日>.csv，每个交割日一个文件，每个产品一行（最多 100 行）。
  列：Delivery start（带偏移的 ISO 时间）、Settlement period、Window start、Window end、VWAP [EUR/MWh]、
      Window volume [MW]、Window trades、Product volume [MW]、Product trades、Last / High / Low price [EUR/MWh]
      （这个产品到现在为止所有成交的最新价 / 最高价 / 最低价）、Final、Updated (UTC)
输出二：data/enappsys/hupx_id/trades/<交割日年>/<交割日>.csv.gz（gzip 压缩，一天约 100~300 KB），每笔成交一行：
  Delivery start、Trade time (UTC)、Price [EUR/MWh]、Volume [MW]（每笔量 = 累计量相邻两行之差）。
输出三：data/enappsys/hupx_id/buckets/<交割日年>/<交割日>.csv —— 由逐笔成交汇总出来的「提前量分桶」表，给页面（Worker）按任意窗口现场算 VWAP：
  每个产品一行：Delivery start；Volume [MW]、Price x Volume 两列各是 72 个用 ; 隔开的数，第 j 个（j=0..71）= 成交时间落在
  交割开始前 (5j, 5j+5] 分钟里的 Σ每笔量、Σ(价格×每笔量)。提前 from 到 to 分钟（to < 提前量 <= from，5 的倍数）的 VWAP
  = 第 to/5 到 from/5−1 个桶的 ΣPV / ΣV，和 summarize 的左闭右开窗口完全一致。逐笔文件每写一次就重新汇总；
  旧数据用 --rebuild-buckets 从逐笔文件重新生成（不请求接口）。
  夏令时：春季那天只有 92 个产品，秋季回拨那天 100 个（02:00~02:59 出现两遍，接口按「当地时间」查询分不出是哪一遍，
  这 8 个产品跳过并在日志里说明）。成交时间戳是没有偏移的当地时间，回拨那天按行的先后顺序判定第一遍 / 第二遍。

用法：
    python py/fetch/enappsys/fetch_hupx_trades.py                          # 更新「窗口正在进行」的产品（常驻程序每分钟调一次）
    python py/fetch/enappsys/fetch_hupx_trades.py --start 2026-12-01 --end 2026-12-03   # 补历史：这些交割日的全部产品（已定稿的跳过）
"""
from __future__ import annotations

import argparse
import csv
import gzip
import io
import os
import sys
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import requests

URL = "https://app.enappsys.com/apxdownload"
CODE = "hu/elec/hupx/tradeevo/download"
TZ = ZoneInfo("Europe/Budapest")
UTC = timezone.utc
OUT_DIR = Path("data/enappsys/hupx_id/vwap")
TRADES_DIR = Path("data/enappsys/hupx_id/trades")
BUCKETS_DIR = Path("data/enappsys/hupx_id/buckets")
BUCKET_MIN, N_BUCKETS = 5, 72                                         # 每桶 5 分钟，覆盖交割前 0~360 分钟
BUCKET_COLUMNS = ["Delivery start", "Volume [MW]", "Price x Volume"]
TRADE_COLUMNS = ["Delivery start", "Trade time (UTC)", "Price [EUR/MWh]", "Volume [MW]"]
WIN_FROM, WIN_TO = timedelta(minutes=90), timedelta(minutes=60)      # 窗口 = [D−90, D−60)
GRACE = timedelta(minutes=2)                                         # 交割开始后再抓一轮（成交上报有延迟），然后定稿
COLUMNS = ["Delivery start", "Settlement period", "Window start", "Window end", "VWAP [EUR/MWh]", "Window volume [MW]",
           "Window trades", "Product volume [MW]", "Product trades", "Last price [EUR/MWh]", "High price [EUR/MWh]", "Low price [EUR/MWh]",
           "Final", "Updated (UTC)"]


class FetchError(RuntimeError):
    """抓取失败。信息里绝不带下载地址（地址里有密码）。"""


# ───────────── 时间 / 产品 ─────────────
def is_ambiguous(naive: datetime) -> bool:
    """当地时间落在秋季回拨重复的那一小时（有两个真实时刻）。"""
    return naive.replace(tzinfo=TZ, fold=0).utcoffset() != naive.replace(tzinfo=TZ, fold=1).utcoffset()


def local_to_utc(naive: datetime, second_pass: bool = False) -> datetime:
    return naive.replace(tzinfo=TZ, fold=1 if second_pass else 0).astimezone(UTC)


def settlement_period(d_utc: datetime) -> int:
    """当地时间当天的第几个 15 分钟（1 起；夏令时当天最多 92 / 100）。"""
    local = d_utc.astimezone(TZ)
    midnight = datetime(local.year, local.month, local.day, tzinfo=TZ).astimezone(UTC)
    return int((d_utc - midnight) / timedelta(minutes=15)) + 1


def products_of_day(day: date) -> list[datetime]:
    """某个交割日的全部产品（UTC 开始时间，按真实时间排序；春季 92 个、秋季 100 个）。"""
    start = datetime(day.year, day.month, day.day, tzinfo=TZ).astimezone(UTC)
    end = datetime(*(day + timedelta(days=1)).timetuple()[:3], tzinfo=TZ).astimezone(UTC)
    out, t = [], start
    while t < end:
        out.append(t)
        t += timedelta(minutes=15)
    return out


def open_products(now: datetime) -> list[datetime]:
    """还没定稿的产品：窗口已开始、交割开始后不到 GRACE：D−90 <= 现在 < D+GRACE。"""
    now = now.astimezone(UTC)
    first = now - GRACE
    t = datetime.fromtimestamp((int(first.timestamp()) // 900) * 900, UTC)
    out = []
    while t <= now + WIN_FROM:
        if t - WIN_FROM <= now < t + GRACE:
            out.append(t)
        t += timedelta(minutes=15)
    return out


# ───────────── 下载 / 解析 ─────────────
def fetch_csv(d_utc: datetime, user: str, secret: str, session=requests) -> str:
    stamp = d_utc.astimezone(TZ).strftime("%Y%m%d%H%M")
    params = {"code": CODE, "start": stamp, "end": stamp, "delimiter": "comma", "maxpoints": "all", "res": "qh",
              "tag": "CSV", "timezone": "CET", "user": user, "pass": secret}
    try:
        r = session.get(URL, params=params, timeout=60)
    except requests.RequestException as e:                      # 异常文字里带地址（含密码），只记类型
        raise FetchError(f"request failed ({type(e).__name__})") from None
    if r.status_code in (401, 403):
        raise FetchError(f"EnAppSys refused the credentials (HTTP {r.status_code})")
    if r.status_code != 200:
        raise FetchError(f"EnAppSys answered HTTP {r.status_code}")
    text = r.content.decode("utf-8-sig", errors="replace")
    if not text.startswith("Time"):
        raise FetchError("unexpected response (not the trade table)")
    return text


def parse_qh_trades(text: str):
    """[(UTC 时间, 价格 EUR/MWh, 每笔量 MW)]，按文件顺序（即成交先后）。累计量相邻相减得到每笔的量。"""
    rows = list(csv.reader(io.StringIO(text.lstrip("﻿"))))
    header = rows[0]
    ip, iv = header.index("QH PRICE"), header.index("QH VOLUME")
    out, prev_cum, prev_t, second = [], 0.0, None, False
    for r in rows[1:]:
        if len(r) <= max(ip, iv) or not r[0].startswith("[") or r[ip] == "" or r[iv] == "":
            continue
        naive = datetime.strptime(r[0].strip("[]"), "%d/%m/%Y %H:%M:%S")
        if prev_t is not None and naive < prev_t - timedelta(minutes=30):
            second = True                                        # 时间往回跳了约一小时：秋季回拨，之后是第二遍
        prev_t = naive
        cum = float(r[iv])
        out.append((local_to_utc(naive, second), float(r[ip]), max(round(cum - prev_cum, 6), 0.0)))
        prev_cum = max(cum, prev_cum)
    return out


def price_stats(trades) -> tuple[str, str, str]:
    """(最新成交价, 最高价, 最低价)：这个产品到现在为止所有成交（量 > 0 的）。没有成交 -> 三个都是空。"""
    prices = [t[1] for t in trades if t[2] > 0]
    if not prices:
        return "", "", ""
    return f"{prices[-1]:.2f}", f"{max(prices):.2f}", f"{min(prices):.2f}"


def summarize(d_utc: datetime, trades, now: datetime) -> dict:
    """一个产品的一行结果。"""
    lo, hi = d_utc - WIN_FROM, d_utc - WIN_TO
    w = [t for t in trades if lo <= t[0] < hi]
    vol = sum(t[2] for t in w)
    vwap = sum(t[1] * t[2] for t in w) / vol if vol > 0 else None
    now = now.astimezone(UTC)
    d_local = d_utc.astimezone(TZ)
    last, high, low = price_stats(trades)
    return {
        "Delivery start": d_local.isoformat(),
        "Settlement period": settlement_period(d_utc),
        "Window start": lo.astimezone(TZ).isoformat(), "Window end": hi.astimezone(TZ).isoformat(),
        "VWAP [EUR/MWh]": "" if vwap is None else f"{vwap:.4f}",
        "Window volume [MW]": f"{vol:.1f}", "Window trades": len(w),
        "Product volume [MW]": f"{sum(t[2] for t in trades):.1f}", "Product trades": len(trades),
        "Last price [EUR/MWh]": last, "High price [EUR/MWh]": high, "Low price [EUR/MWh]": low,
        "Final": "true" if now >= d_utc + GRACE else "false",         # 交割开始后抓到的这一轮就是定稿（逐笔成交也已完整）
        "Updated (UTC)": now.strftime("%Y-%m-%d %H:%M:%S"),
    }


# ───────────── 存储 ─────────────
def day_file(d_utc: datetime, out_dir: Path = OUT_DIR) -> Path:
    d = d_utc.astimezone(TZ).date()
    return out_dir / str(d.year) / f"{d.isoformat()}.csv"


def read_day(path: Path) -> dict[str, dict]:
    if not path.exists():
        return {}
    with open(path, newline="", encoding="utf-8-sig") as f:
        return {r["Delivery start"]: r for r in csv.DictReader(f)}


def write_day(path: Path, rows: dict[str, dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.part")   # per-process name: the poller and a manual rebuild may write the same file at once
    with open(tmp, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=COLUMNS, lineterminator="\n")
        w.writeheader()
        for k in sorted(rows, key=lambda k: datetime.fromisoformat(k).astimezone(UTC)):
            w.writerow(rows[k])
    tmp.replace(path)                                           # 整个文件写完才换上


def trades_file(d_utc: datetime, trades_dir: Path = TRADES_DIR) -> Path:
    d = d_utc.astimezone(TZ).date()
    return trades_dir / str(d.year) / f"{d.isoformat()}.csv.gz"


def read_trades(path: Path) -> dict[str, list[list[str]]]:
    """{Delivery start: [[时间, 价, 量], ...]}（文本原样，读写不改数）。"""
    if not path.exists():
        return {}
    out: dict[str, list[list[str]]] = {}
    with gzip.open(path, "rt", newline="", encoding="utf-8") as f:
        for r in csv.DictReader(f):
            out.setdefault(r["Delivery start"], []).append([r["Trade time (UTC)"], r["Price [EUR/MWh]"], r["Volume [MW]"]])
    return out


def write_trades(path: Path, by_product: dict[str, list[list[str]]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.part")   # per-process name: the poller and a manual rebuild may write the same file at once
    with gzip.open(tmp, "wt", newline="", encoding="utf-8", compresslevel=6) as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(TRADE_COLUMNS)
        for k in sorted(by_product, key=lambda k: datetime.fromisoformat(k).astimezone(UTC)):
            for t in by_product[k]:
                w.writerow([k, *t])
    tmp.replace(path)


def trade_rows(trades) -> list[list[str]]:
    return [[t[0].strftime("%Y-%m-%dT%H:%M:%SZ"), f"{t[1]:g}", f"{t[2]:g}"] for t in trades]


def bucket_row(d_utc: datetime, raw: list[list[str]]) -> tuple[list[float], list[float]]:
    """一个产品的 72 个桶：(Σ每笔量, Σ价格×每笔量)。桶 j = 成交时间在交割开始前 (5j, 5j+5] 分钟。"""
    vol, pv = [0.0] * N_BUCKETS, [0.0] * N_BUCKETS
    for ts, price, v in raw:
        a = (d_utc - datetime.strptime(ts, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC)).total_seconds()
        if a <= 0 or a > N_BUCKETS * BUCKET_MIN * 60:
            continue
        j = int(-(-a // (BUCKET_MIN * 60))) - 1
        vol[j] += float(v)
        pv[j] += float(price) * float(v)
    return vol, pv


def buckets_file(d_utc: datetime, buckets_dir: Path = BUCKETS_DIR) -> Path:
    d = d_utc.astimezone(TZ).date()
    return buckets_dir / str(d.year) / f"{d.isoformat()}.csv"


def write_buckets(path: Path, by_product: dict[str, list[list[str]]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.part")   # per-process name: the poller and a manual rebuild may write the same file at once
    with open(tmp, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(BUCKET_COLUMNS)
        for k in sorted(by_product, key=lambda k: datetime.fromisoformat(k).astimezone(UTC)):
            vol, pv = bucket_row(datetime.fromisoformat(k).astimezone(UTC), by_product[k])
            w.writerow([k, ";".join(f"{x:.3f}".rstrip("0").rstrip(".") or "0" for x in vol),
                        ";".join(f"{x:.3f}".rstrip("0").rstrip(".") or "0" for x in pv)])
    tmp.replace(path)


def rebuild_buckets(trades_dir: Path, buckets_dir: Path, log=print, out_dir: Path | None = None) -> int:
    """从已存的逐笔文件重新生成全部分桶文件，并把最新 / 最高 / 最低成交价补进 VWAP 文件（不请求接口）。"""
    out_dir = out_dir if out_dir is not None else trades_dir.parent / "vwap"
    n = 0
    for tf in sorted(trades_dir.glob("*/*.csv.gz")):
        by_product = read_trades(tf)
        if not by_product:
            continue
        first = datetime.fromisoformat(next(iter(by_product))).astimezone(UTC)
        write_buckets(buckets_file(first, buckets_dir), by_product)
        vp = day_file(first, out_dir)
        rows = read_day(vp)
        for k, raw in by_product.items():
            if k in rows:
                tr = [(None, float(r[1]), float(r[2])) for r in raw]
                rows[k]["Last price [EUR/MWh]"], rows[k]["High price [EUR/MWh]"], rows[k]["Low price [EUR/MWh]"] = price_stats(tr)
        if rows:
            write_day(vp, rows)
        n += 1
    log(f"重新生成 {n} 个分桶文件，并补全 VWAP 文件里的最新 / 最高 / 最低价")
    return n


class DayBuffer:
    """同一个交割日的 VWAP 行和逐笔成交先攒在内存里，换天 / 结束时一起写盘（补历史时避免每个产品都重写整天的压缩文件）。"""

    def __init__(self, out_dir: Path, trades_dir: Path, buckets_dir: Path):
        self.out_dir, self.trades_dir, self.buckets_dir = out_dir, trades_dir, buckets_dir
        self.cur = None            # (vwap_path, trades_path, rows, trades)
        self.dirty = False

    def load(self, d_utc: datetime):
        vp, tp = day_file(d_utc, self.out_dir), trades_file(d_utc, self.trades_dir)
        if self.cur is None or self.cur[0] != vp:
            self.flush()
            self.cur = (vp, tp, read_day(vp), read_trades(tp), buckets_file(d_utc, self.buckets_dir))
        return self.cur[2], self.cur[3]

    def flush(self):
        if self.cur and self.dirty:
            vp, tp, rows, trades, bp = self.cur
            write_trades(tp, trades)                         # 先写逐笔，再写分桶，最后写 VWAP 行：中途断了，没写 VWAP 行的产品下次会重抓
            write_buckets(bp, trades)
            write_day(vp, rows)
        self.dirty = False


# ───────────── 主流程 ─────────────
def credentials():
    user, secret = os.environ.get("ENAPPSYS_USER"), os.environ.get("ENAPPSYS_PASS") or os.environ.get("ENAPPSYS_SECRET")
    if not user or not secret:
        sys.exit("ENAPPSYS_USER / ENAPPSYS_PASS not set")
    return user, secret


def update_products(products, now: datetime, user: str, secret: str, out_dir: Path = OUT_DIR, session=requests,
                    pause: float = 0.0, log=print, trades_dir: Path = TRADES_DIR, buckets_dir: Path | None = None) -> int:
    """抓这些产品、算窗口 VWAP、存逐笔成交、写进各交割日文件；返回新增或变化的产品数。已定稿的跳过。"""
    changed = 0
    buf = DayBuffer(out_dir, trades_dir, buckets_dir if buckets_dir is not None else trades_dir.parent / "buckets")
    try:
        for d in products:
            if is_ambiguous(d.astimezone(TZ).replace(tzinfo=None)):
                log(f"跳过 {d.astimezone(TZ):%Y-%m-%d %H:%M}：秋季回拨重复的那一小时，接口按当地时间查询分不出是哪一遍")
                continue
            rows, by_product = buf.load(d)
            key = d.astimezone(TZ).isoformat()
            if rows.get(key, {}).get("Final") == "true" and key in by_product:
                continue
            try:
                trades = parse_qh_trades(fetch_csv(d, user, secret, session))
            except FetchError as e:
                log(f"{d.astimezone(TZ):%Y-%m-%d %H:%M}：{e}")
                continue
            row = summarize(d, trades, now)
            raw = trade_rows(trades)
            old = rows.get(key)
            if old and by_product.get(key) == raw and all(str(old.get(c, "")) == str(row[c]) for c in COLUMNS if c != "Updated (UTC)"):
                continue                                       # 没变化：不改文件，也就不会触发同步
            rows[key] = {c: row[c] for c in COLUMNS}
            by_product[key] = raw
            buf.dirty = True
            changed += 1
            log(f"{row['Delivery start']} period {row['Settlement period']}: VWAP {row['VWAP [EUR/MWh]'] or '-'} "
                f"({row['Window trades']} trades, {row['Window volume [MW]']} MW; {len(raw)} stored){' final' if row['Final'] == 'true' else ''}")
            if pause:
                time.sleep(pause)
    finally:
        buf.flush()
    return changed


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--start", help="补历史：第一个交割日 YYYY-MM-DD")
    ap.add_argument("--end", help="补历史：最后一个交割日（含），缺省 = --start")
    ap.add_argument("--out-dir", type=Path, default=OUT_DIR)
    ap.add_argument("--trades-dir", type=Path, default=TRADES_DIR)
    ap.add_argument("--rebuild-buckets", action="store_true", help="不请求接口：从已存的逐笔文件重新生成全部分桶文件")
    ap.add_argument("--pause", type=float, default=0.3, help="补历史时每个请求之间等几秒（默认 %(default)s）")
    a = ap.parse_args(argv)
    if a.rebuild_buckets:
        rebuild_buckets(a.trades_dir, a.trades_dir.parent / "buckets")
        return 0
    user, secret = credentials()
    now = datetime.now(UTC)
    if a.start:
        d0 = date.fromisoformat(a.start)
        d1 = date.fromisoformat(a.end) if a.end else d0
        products = []
        while d0 <= d1:
            products += [p for p in products_of_day(d0) if now >= p + GRACE]        # 还没交割完的留给常驻程序
            d0 += timedelta(days=1)
        print(f"补历史：{len(products)} 个产品")
        update_products(products, now, user, secret, a.out_dir, pause=a.pause, trades_dir=a.trades_dir)
    else:
        products = open_products(now)
        update_products(products, now, user, secret, a.out_dir, trades_dir=a.trades_dir)
    return 0


if __name__ == "__main__":
    sys.exit(main())
