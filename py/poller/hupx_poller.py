#!/usr/bin/env python3
"""HUPX 日内连续交易（QH）成交的窗口 VWAP：每分钟更新「窗口正在进行」的产品（约两三个），有变化就同步到 R2。
单独一个常驻进程（不放进 entsoe_poller 的大循环里）：那个循环里的发电 / 不平衡价任务一跑就是几分钟，会让这里的更新晚。
数据流：EnAppSys 成交 ──每分钟增量──▶ 本地 data/enappsys/hupx_id/vwap/<年>/<交割日>.csv ──只传变化的文件──▶ R2（eu-market-data）hupx_id/
（计算规则、输出格式见 py/fetch/enappsys/fetch_hupx_trades.py）。

环境变量：ENAPPSYS_USER / ENAPPSYS_PASS；R2_ACCOUNT_ID、R2_MARKET_ACCESS_KEY_ID、R2_MARKET_SECRET_ACCESS_KEY、R2_MARKET_BUCKET（同 sync_to_r2.py）；
可选 HUPX_POLL_SEC（默认 60）。第一次启动会从 R2 拉 enappsys/hupx_id/ 接着往后写。
用法：
    python py/poller/hupx_poller.py                 # 常驻
    python py/poller/hupx_poller.py --once          # 只更新一轮就退出（测试用）
"""
from __future__ import annotations

import argparse
import os
import signal
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "py" / "tools"))
sys.path.insert(0, str(ROOT / "py" / "fetch" / "enappsys"))
import fetch_hupx_trades as F  # noqa: E402
import sync_to_r2 as T  # noqa: E402

DATA = Path("data")
SUBDIR = "enappsys/hupx_id"


def log(msg: str) -> None:
    print(f"{datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M:%S')}Z {msg}", flush=True)


def one_round(s3, bucket: str, user: str, secret: str, now: datetime | None = None, sync=None) -> int:
    """更新一轮：抓窗口开着的产品，有变化就把刚改过的文件同步到 R2。返回变化的产品数。"""
    now = now or datetime.now(timezone.utc)
    started = time.time()
    n = F.update_products(F.open_products(now), now, user, secret, F.OUT_DIR, log=log, trades_dir=F.TRADES_DIR)
    if n:
        sync = sync or T.sync
        try:
            sync(s3, bucket, DATA, SUBDIR, min_mtime=started - 120)
        except SystemExit as e:
            log(f"同步失败：{e}")
        except Exception as e:                                  # noqa: BLE001  网络抖动：下一轮会重试（文件时间在 2 分钟内就会再传一次）
            log(f"同步失败：{type(e).__name__}")
    return n


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--once", action="store_true")
    a = ap.parse_args()
    user, secret = F.credentials()
    s3, bucket = T.make_s3()
    os.chdir(ROOT)
    log("从 R2 拉取 enappsys/hupx_id/ ...")
    T.pull(s3, bucket, DATA, SUBDIR)
    if a.once:
        one_round(s3, bucket, user, secret)
        return 0
    stop = {"flag": False}
    signal.signal(signal.SIGTERM, lambda *_: stop.update(flag=True))
    signal.signal(signal.SIGINT, lambda *_: stop.update(flag=True))
    period = max(int(os.environ.get("HUPX_POLL_SEC", "60") or 60), 15)
    log(f"HUPX 成交 VWAP 更新已启动（每 {period} 秒）")
    while not stop["flag"]:
        t0 = time.time()
        try:
            one_round(s3, bucket, user, secret)
        except Exception as e:                                  # noqa: BLE001  任何意外都不能让常驻进程退出；异常文字可能带下载地址，只记类型
            log(f"本轮失败：{type(e).__name__}")
        while not stop["flag"] and time.time() - t0 < period:
            time.sleep(1)
    log("已停止")
    return 0


if __name__ == "__main__":
    sys.exit(main())
