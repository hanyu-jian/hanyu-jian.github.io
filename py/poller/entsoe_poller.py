#!/usr/bin/env python3
"""ENTSO-E 定时抓取（跑在服务器上，Docker 里常驻）：每个周期按"各类数据什么时候有新数据"抓增量 → 更新清单和宽表缓存 → 把有变化的文件同步到 R2。
页面只读 R2，所以这个程序是 ENTSO-E 数据的唯一写入方（同一时间只能有一个在跑，搬服务器时先停旧的再起新的）。

数据流：    ENTSO-E API ──抓增量──▶ 本地 data/entsoe/ ──只传变化的文件──▶ R2（eu-market-data）──▶ Worker /r2/entsoe/ ──▶ 页面
（本地 data/ 只是工作副本：第一次启动时从 R2 拉下来，丢了也能再拉回来。）

各类数据的节奏（都可以用环境变量改，单位分钟）：
    imbalance   不平衡价          每 15 分钟，抓昨天 + 今天          POLL_IMBALANCE_MIN / POLL_RECENT_DAYS
    gen_load    发电 + 负荷       每 30 分钟，抓昨天 + 今天（并重建 15 分钟的光伏 / 风电）   POLL_GEN_LOAD_MIN
    price       日前价            每天中午发布窗口（布鲁塞尔时间 12:00–15:00）每 10 分钟，其余时间每小时；抓昨天到明天   POLL_PRICE_WINDOW_MIN / POLL_PRICE_IDLE_MIN
    backfill    补抓              每 7 天一次：把最近 8 天的上面三项再抓一遍（补缺口 / 吸收事后修正）   POLL_BACKFILL_DAYS
    afrr        aFRR 容量         每小时                          POLL_AFRR_MIN
    capacity    装机容量          每月 1 号 05:00 UTC 之后一次
    full_sync   完整同步（含很大、前端不读的 15 分钟发电文件）   每天 03:30 UTC 之后一次

环境变量：ENTSOE_TOKEN；R2_ACCOUNT_ID、R2_MARKET_ACCESS_KEY_ID、R2_MARKET_SECRET_ACCESS_KEY、R2_MARKET_BUCKET（同 sync_to_r2.py）。
用法：
    python py/poller/entsoe_poller.py                          # 常驻循环
    python py/poller/entsoe_poller.py --once imbalance price   # 只跑指定的几项（抓取 + 同步），跑完退出，用来手动补数据 / 测试
    python py/poller/entsoe_poller.py --once full_sync         # 完整同步一次
    python py/poller/entsoe_poller.py --no-pull                # 启动时不从 R2 拉数据（本地数据已经是最新的）
"""
from __future__ import annotations

import argparse
import json
import os
import signal
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "py" / "tools"))
sys.path.insert(0, str(ROOT / "py" / "fetch" / "entsoe"))

BRUSSELS = ZoneInfo("Europe/Brussels")
DATA = Path("data")
SUBDIR = "entsoe"
STATUS = DATA / "poller_status.json"
JOB_TIMEOUT = 40 * 60          # 单个抓取任务最长 40 分钟
AFRR_COUNTRIES = ["RO", "HU", "DE", "BG", "GR"]
# 平时不同步的对象：15 分钟分技术发电（很大、前端不读，只给构建脚本用），每天完整同步一次
BIG_EXCLUDE = [f"{SUBDIR}/generation/*/15min/*"]

PY = sys.executable
# 抓取窗口（布鲁塞尔当地日期）。抓取脚本的 --end 默认是"昨天"（沿用原来每天跑一次的设定），
# 实时更新必须显式给：不平衡价 / 发电 / 负荷抓到今天（当天已发布的部分），日前价抓到明天（每天中午发布次日价格）。
# price_only / gen_load 不带 --start 会从 2024-01-01 全量拉，所以也必须带 --start。
RECENT_START = "{RECENT_START}"      # 平时：今天 − POLL_RECENT_DAYS（默认 1，即昨天 + 今天）
BACKFILL_START = "{BACKFILL_START}"  # 每周补抓：今天 − (POLL_BACKFILL_DAYS + 1)（多 1 天作重叠，不留缝）
TODAY, TOMORROW = "{TODAY}", "{TOMORROW}"
FE, IMB, B15 = "py/fetch/entsoe/fetch_entsoe.py", "py/fetch/entsoe/fetch_imbalance.py", "py/build/build_15min.py"


def window_cmds(start: str) -> dict[str, list[list[str]]]:
    return {
        "imbalance": [[PY, IMB, "--mode", "incremental", "--start", start, "--end", TODAY]],
        "gen_load": [[PY, FE, "--mode", "gen_load", "--start", start, "--end", TODAY], [PY, B15]],
        "price": [[PY, FE, "--mode", "price_only", "--start", start, "--end", TOMORROW]],
    }


_recent, _backfill = window_cmds(RECENT_START), window_cmds(BACKFILL_START)
JOBS: dict[str, list[list[str]]] = {
    **_recent,
    "afrr": [[PY, "py/fetch/entsoe/fetch_afrr_capacity.py", "--country", c] for c in AFRR_COUNTRIES],
    "capacity": [[PY, "py/fetch/entsoe/fetch_capacity.py"]],
    # 每周一次：把最近 8 天的不平衡价 / 价格 / 发电负荷再抓一遍，补上平时窗口之外的缺口和 ENTSO-E 事后的修正
    "backfill": _backfill["imbalance"] + _backfill["price"] + _backfill["gen_load"],
}


def env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


def intervals() -> dict[str, int]:
    return {
        "imbalance": env_int("POLL_IMBALANCE_MIN", 15),
        "gen_load": env_int("POLL_GEN_LOAD_MIN", 30),
        "price_window": env_int("POLL_PRICE_WINDOW_MIN", 10),
        "price_idle": env_int("POLL_PRICE_IDLE_MIN", 60),
        "afrr": env_int("POLL_AFRR_MIN", 60),
        "backfill": env_int("POLL_BACKFILL_DAYS", 7) * 24 * 60,
    }


def due_jobs(now: datetime, last: dict[str, datetime], iv: dict[str, int] | None = None) -> list[str]:
    """现在该跑哪些任务（纯函数，方便测试）。now 是带时区的时间；last = {任务: 上次开始时间}，没有记录的任务算"从未跑过"，会立刻跑。"""
    iv = iv or intervals()
    out = []
    backfill_due = last.get("backfill") is None or now - last["backfill"] >= timedelta(minutes=iv.get("backfill", 7 * 24 * 60))

    def older_than(job: str, minutes: int) -> bool:
        t = last.get(job)
        return t is None or now - t >= timedelta(minutes=minutes)

    if backfill_due:                                                   # 每周补抓已经包含了这三项，这一轮就不再单独跑
        out.append("backfill")
    else:
        if older_than("imbalance", iv["imbalance"]):
            out.append("imbalance")
        if older_than("gen_load", iv["gen_load"]):
            out.append("gen_load")
        local = now.astimezone(BRUSSELS)
        in_window = 12 <= local.hour < 15                              # 日前价一般在 CET 12:45 前后发布
        if older_than("price", iv["price_window"] if in_window else iv["price_idle"]):
            out.append("price")
    if older_than("afrr", iv["afrr"]):
        out.append("afrr")
    utc = now.astimezone(timezone.utc)
    # 每月一次（1 号 05:00 UTC 以后，本月还没跑过）
    if utc.day == 1 and utc.hour >= 5 and (last.get("capacity") is None or last["capacity"].astimezone(timezone.utc).strftime("%Y-%m") != utc.strftime("%Y-%m")):
        out.append("capacity")
    # 每天一次完整同步（03:30 UTC 以后，今天还没跑过）
    if (utc.hour, utc.minute) >= (3, 30) and (last.get("full_sync") is None or last["full_sync"].astimezone(timezone.utc).date() != utc.date()):
        out.append("full_sync")
    return out


def log(msg: str) -> None:
    print(f"{datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M:%S')}Z {msg}", flush=True)


def window_dates(now: datetime | None = None) -> dict[str, str]:
    """命令里占位符对应的日期（布鲁塞尔当地日期）。"""
    today = (now or datetime.now(BRUSSELS)).astimezone(BRUSSELS).date()
    return {
        RECENT_START: (today - timedelta(days=env_int("POLL_RECENT_DAYS", 1))).isoformat(),
        BACKFILL_START: (today - timedelta(days=env_int("POLL_BACKFILL_DAYS", 7) + 1)).isoformat(),
        TODAY: today.isoformat(),
        TOMORROW: (today + timedelta(days=1)).isoformat(),
    }


def resolve(cmd: list[str], now: datetime | None = None) -> list[str]:
    d = window_dates(now)
    return [d.get(a, a) for a in cmd]


def run_cmd(cmd: list[str]) -> bool:
    cmd = resolve(cmd)
    log("运行 " + " ".join(cmd[1:]))
    try:
        r = subprocess.run(cmd, cwd=ROOT, timeout=JOB_TIMEOUT)
    except subprocess.TimeoutExpired:
        log(f"超时（{JOB_TIMEOUT // 60} 分钟）：{' '.join(cmd[1:])}")
        return False
    if r.returncode != 0:
        log(f"失败（退出码 {r.returncode}）：{' '.join(cmd[1:])}")
        return False
    return True


def run_job(job: str) -> bool:
    """跑一个任务的全部命令；中间有失败的继续往下跑（比如某个国家的 aFRR 失败不影响别的国家），最后只要有失败就返回 False。"""
    cmds = JOBS[job]
    if job == "afrr" and not (ROOT / "data" / "fx" / "MNB.csv").exists():
        log("没有 data/fx/MNB.csv（汇率），跳过罗马尼亚（RON→EUR 要用它）的 aFRR；其他国家照常")
        cmds = [c for c in cmds if c[-1] != "RO"]
    return all([run_cmd(c) for c in cmds])


def update_status(status: dict, job: str, ok: bool) -> None:
    status.setdefault(job, {})
    status[job]["last_run"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    if ok:
        status[job]["last_ok"] = status[job]["last_run"]
    try:
        STATUS.parent.mkdir(parents=True, exist_ok=True)
        STATUS.write_text(json.dumps(status, indent=1, sort_keys=True), encoding="utf-8")
    except OSError as e:
        log(f"写状态文件失败：{e}")


def sync_to_r2(s3, bucket: str, since: float | None, full: bool) -> bool:
    """把变化的文件同步到 R2。full=True：完整同步（含 15 分钟发电，核对全部文件）；否则只看这个周期里改过的文件，且不含大的 15 分钟发电文件。"""
    import sync_to_r2 as T
    try:
        code = T.sync(s3, bucket, DATA, SUBDIR, exclude=None if full else BIG_EXCLUDE, min_mtime=None if full else since)
        return code == 0
    except SystemExit as e:
        log(f"同步失败：{e}")
        return False
    except Exception as e:                                             # noqa: BLE001  网络抖动等：下个周期会重试（同步是幂等的）
        log(f"同步失败：{e!r}")
        return False


def cycle(jobs: list[str], s3, bucket: str, status: dict) -> None:
    started = time.time()
    ran = [j for j in jobs if j != "full_sync"]
    for j in ran:
        ok = run_job(j)
        update_status(status, j, ok)
    if ran:
        try:
            import entsoe_store as store
            store.write_manifest(DATA / SUBDIR)                         # 宽表缓存 + 清单（抓取脚本一般已更新过，没变的文件不会重写）
        except Exception as e:                                          # noqa: BLE001
            log(f"更新清单失败：{e!r}")
    full = "full_sync" in jobs
    if ran or full:
        ok = sync_to_r2(s3, bucket, since=started - 120, full=full)     # 往前多看 2 分钟，防止时钟 / 文件时间的小误差漏掉文件
        update_status(status, "sync", ok)
        if full:
            update_status(status, "full_sync", ok)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--once", nargs="+", choices=[*JOBS, "full_sync"], help="只跑这几项（抓取 + 同步），跑完退出")
    ap.add_argument("--no-pull", action="store_true", help="启动时不从 R2 拉数据")
    a = ap.parse_args()

    if not os.environ.get("ENTSOE_TOKEN"):
        raise SystemExit("请设置环境变量 ENTSOE_TOKEN")
    import sync_to_r2 as T
    s3, bucket = T.make_s3()
    os.chdir(ROOT)

    if not a.no_pull:
        log("从 R2 拉取数据（本地已有且相同的文件会跳过）...")
        for sub in (SUBDIR, "fx"):                                      # fx = 汇率（MNB.csv，罗马尼亚 aFRR 折算用）
            T.pull(s3, bucket, DATA, sub)

    status: dict = json.loads(STATUS.read_text(encoding="utf-8")) if STATUS.exists() else {}
    if a.once:
        cycle(list(a.once), s3, bucket, status)
        return 0

    stop = {"flag": False}
    signal.signal(signal.SIGTERM, lambda *_: stop.update(flag=True))
    signal.signal(signal.SIGINT, lambda *_: stop.update(flag=True))
    last: dict[str, datetime] = {}
    for job, st in status.items():                                     # 重启后接着上次的节奏，不会一起来就把所有任务全跑一遍
        try:
            last[job] = datetime.fromisoformat(st["last_run"])
        except (KeyError, ValueError):
            pass
    log("定时抓取已启动")
    while not stop["flag"]:
        now = datetime.now(timezone.utc)
        jobs = due_jobs(now, last)
        for j in jobs:
            last[j] = now
        if jobs:
            log("本轮任务：" + " ".join(jobs))
            cycle(jobs, s3, bucket, status)
        for _ in range(30):                                            # 每 30 秒看一次，同时能及时响应停止信号
            if stop["flag"]:
                break
            time.sleep(1)
    log("已停止")
    return 0


if __name__ == "__main__":
    sys.exit(main())
