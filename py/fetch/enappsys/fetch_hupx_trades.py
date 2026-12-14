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
    一个产品同一时刻只有窗口正在进行的约两个产品需要更新；窗口结束后再抓一次就定稿（Final = true），之后不再请求。

输出：data/hupx_id/vwap/<交割日年>/<交割日>.csv，每个交割日一个文件，每个产品一行（最多 100 行）。
  列：Delivery start（带偏移的 ISO 时间）、Settlement period、Window start、Window end、VWAP [EUR/MWh]、
      Window volume [MW]、Window trades、Product volume [MW]、Product trades、Final、Updated (UTC)
  夏令时：春季那天只有 92 个产品，秋季回拨那天 100 个（02:00~02:59 出现两遍，接口按「当地时间」查询分不出是哪一遍，
  这 8 个产品跳过并在日志里说明）。成交时间戳是没有偏移的当地时间，回拨那天按行的先后顺序判定第一遍 / 第二遍。

用法：
    python py/fetch/enappsys/fetch_hupx_trades.py                          # 更新「窗口正在进行」的产品（常驻程序每分钟调一次）
    python py/fetch/enappsys/fetch_hupx_trades.py --start 2026-12-01 --end 2026-12-03   # 补历史：这些交割日的全部产品（已定稿的跳过）
"""
from __future__ import annotations

import argparse
import csv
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
OUT_DIR = Path("data/hupx_id/vwap")
WIN_FROM, WIN_TO = timedelta(minutes=90), timedelta(minutes=60)      # 窗口 = [D−90, D−60)
GRACE = timedelta(minutes=2)                                         # 窗口结束后再抓一轮（成交上报有延迟），然后定稿
COLUMNS = ["Delivery start", "Settlement period", "Window start", "Window end", "VWAP [EUR/MWh]", "Window volume [MW]",
           "Window trades", "Product volume [MW]", "Product trades", "Final", "Updated (UTC)"]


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
    """窗口正在进行（或刚结束、还要再抓一轮定稿）的产品：D−90 <= 现在 < D−60+GRACE。"""
    now = now.astimezone(UTC)
    first = now + WIN_TO - GRACE                       # D > 现在 + 60 − GRACE
    t = datetime.fromtimestamp((int(first.timestamp()) // 900) * 900, UTC)
    out = []
    while t <= now + WIN_FROM:
        if t - WIN_FROM <= now < t - WIN_TO + GRACE:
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


def summarize(d_utc: datetime, trades, now: datetime) -> dict:
    """一个产品的一行结果。"""
    lo, hi = d_utc - WIN_FROM, d_utc - WIN_TO
    w = [t for t in trades if lo <= t[0] < hi]
    vol = sum(t[2] for t in w)
    vwap = sum(t[1] * t[2] for t in w) / vol if vol > 0 else None
    now = now.astimezone(UTC)
    d_local = d_utc.astimezone(TZ)
    return {
        "Delivery start": d_local.isoformat(),
        "Settlement period": settlement_period(d_utc),
        "Window start": lo.astimezone(TZ).isoformat(), "Window end": hi.astimezone(TZ).isoformat(),
        "VWAP [EUR/MWh]": "" if vwap is None else f"{vwap:.4f}",
        "Window volume [MW]": f"{vol:.1f}", "Window trades": len(w),
        "Product volume [MW]": f"{sum(t[2] for t in trades):.1f}", "Product trades": len(trades),
        "Final": "true" if now >= hi + GRACE else "false",           # 窗口结束后抓到的这一轮就是定稿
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
    tmp = path.with_name(path.name + ".part")
    with open(tmp, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=COLUMNS, lineterminator="\n")
        w.writeheader()
        for k in sorted(rows, key=lambda k: datetime.fromisoformat(k).astimezone(UTC)):
            w.writerow(rows[k])
    tmp.replace(path)                                           # 整个文件写完才换上


# ───────────── 主流程 ─────────────
def credentials():
    user, secret = os.environ.get("ENAPPSYS_USER"), os.environ.get("ENAPPSYS_PASS") or os.environ.get("ENAPPSYS_SECRET")
    if not user or not secret:
        sys.exit("ENAPPSYS_USER / ENAPPSYS_PASS not set")
    return user, secret


def update_products(products, now: datetime, user: str, secret: str, out_dir: Path = OUT_DIR, session=requests,
                    pause: float = 0.0, log=print) -> int:
    """抓这些产品、算窗口 VWAP、写进各交割日文件；返回写入（新增或变化）的产品数。已定稿的跳过。"""
    changed = 0
    for d in products:
        if is_ambiguous(d.astimezone(TZ).replace(tzinfo=None)):
            log(f"跳过 {d.astimezone(TZ):%Y-%m-%d %H:%M}：秋季回拨重复的那一小时，接口按当地时间查询分不出是哪一遍")
            continue
        path = day_file(d, out_dir)
        rows = read_day(path)
        key = d.astimezone(TZ).isoformat()
        if rows.get(key, {}).get("Final") == "true":
            continue
        try:
            trades = parse_qh_trades(fetch_csv(d, user, secret, session))
        except FetchError as e:
            log(f"{d.astimezone(TZ):%Y-%m-%d %H:%M}：{e}")
            continue
        row = summarize(d, trades, now)
        old = rows.get(key)
        if old and all(str(old.get(c, "")) == str(row[c]) for c in COLUMNS if c != "Updated (UTC)"):
            continue                                           # 没变化：不改文件，也就不会触发同步
        rows[key] = {c: row[c] for c in COLUMNS}
        write_day(path, rows)
        changed += 1
        log(f"{row['Delivery start']} period {row['Settlement period']}: VWAP {row['VWAP [EUR/MWh]'] or '-'} "
            f"({row['Window trades']} trades, {row['Window volume [MW]']} MW){' final' if row['Final'] == 'true' else ''}")
        if pause:
            time.sleep(pause)
    return changed


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--start", help="补历史：第一个交割日 YYYY-MM-DD")
    ap.add_argument("--end", help="补历史：最后一个交割日（含），缺省 = --start")
    ap.add_argument("--out-dir", type=Path, default=OUT_DIR)
    ap.add_argument("--pause", type=float, default=0.3, help="补历史时每个请求之间等几秒（默认 %(default)s）")
    a = ap.parse_args(argv)
    user, secret = credentials()
    now = datetime.now(UTC)
    if a.start:
        d0 = date.fromisoformat(a.start)
        d1 = date.fromisoformat(a.end) if a.end else d0
        products = []
        while d0 <= d1:
            products += [p for p in products_of_day(d0) if now >= p - WIN_TO]       # 窗口还没结束的留给常驻程序
            d0 += timedelta(days=1)
        print(f"补历史：{len(products)} 个产品")
        update_products(products, now, user, secret, a.out_dir, pause=a.pause)
    else:
        products = open_products(now)
        update_products(products, now, user, secret, a.out_dir)
    return 0


if __name__ == "__main__":
    sys.exit(main())
