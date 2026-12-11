import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "poller"))
import entsoe_poller as P  # noqa: E402

IV = {"imbalance": 15, "gen_load": 30, "price_window": 10, "price_idle": 60, "afrr": 60, "backfill": 7 * 24 * 60}
UTC = timezone.utc


def at(s):                       # 'YYYY-MM-DD HH:MM' 当 UTC
    return datetime.strptime(s, "%Y-%m-%d %H:%M").replace(tzinfo=UTC)


def all_recent(now, **over):     # 所有周期性任务刚跑过，每月 / 每天的任务今天也已经跑过
    last = {k: now - timedelta(minutes=1) for k in ("imbalance", "gen_load", "price", "afrr", "backfill")}
    last["full_sync"] = now - timedelta(minutes=1)
    last["capacity"] = now - timedelta(minutes=1)
    last.update(over)
    return last


def test_first_start_runs_everything_periodic():
    jobs = P.due_jobs(at("2026-12-09 10:00"), {}, IV)
    assert {"backfill", "afrr", "full_sync"} <= set(jobs) and "capacity" not in jobs     # 9 号不跑装机容量
    assert not {"imbalance", "gen_load", "price"} & set(jobs)       # 补抓已经包含这三项，第一轮不重复跑


def test_intervals_per_job():
    now = at("2026-12-09 20:00")                                   # 布鲁塞尔 21:00，不在日前价窗口
    last = all_recent(now, imbalance=now - timedelta(minutes=16), gen_load=now - timedelta(minutes=20), price=now - timedelta(minutes=30), afrr=now - timedelta(minutes=59))
    assert P.due_jobs(now, last, IV) == ["imbalance"]              # 不平衡价 15 分钟到了，发电 30 分钟没到，日前价平时每小时、aFRR 差 1 分钟
    last = all_recent(now, gen_load=now - timedelta(minutes=30), price=now - timedelta(minutes=60), afrr=now - timedelta(minutes=60))
    assert P.due_jobs(now, last, IV) == ["gen_load", "price", "afrr"]


def test_price_polled_often_only_in_publication_window():
    # 冬令时 CET = UTC+1：UTC 11:30 = 布鲁塞尔 12:30（窗口内）；夏令时 CEST = UTC+2：UTC 10:30 = 12:30
    for now in (at("2026-12-09 11:30"), at("2026-07-09 10:30")):
        last = all_recent(now, price=now - timedelta(minutes=10))
        assert "price" in P.due_jobs(now, last, IV), now
    now = at("2026-12-09 17:30")                                   # 布鲁塞尔 18:30，窗口外
    assert "price" not in P.due_jobs(now, all_recent(now, price=now - timedelta(minutes=10)), IV)


def test_capacity_once_a_month_and_full_sync_once_a_day():
    now = at("2026-12-01 05:10")
    assert "capacity" in P.due_jobs(now, all_recent(now, capacity=at("2026-11-01 05:20")), IV)
    assert "capacity" not in P.due_jobs(now, all_recent(now, capacity=at("2026-12-01 05:05")), IV)     # 本月跑过了
    assert "capacity" not in P.due_jobs(at("2026-12-01 04:00"), all_recent(at("2026-12-01 04:00"), capacity=at("2026-11-01 05:20")), IV)   # 05:00 UTC 之前不跑
    now = at("2026-12-09 03:40")
    assert "full_sync" in P.due_jobs(now, all_recent(now, full_sync=at("2026-12-08 03:35")), IV)
    assert "full_sync" not in P.due_jobs(now, all_recent(now, full_sync=at("2026-12-09 03:31")), IV)    # 今天跑过了
    assert "full_sync" not in P.due_jobs(at("2026-12-09 03:00"), all_recent(at("2026-12-09 03:00"), full_sync=at("2026-12-08 03:35")), IV)


def test_cycle_runs_jobs_then_syncs_only_changed_files(monkeypatch, tmp_path):
    calls = []
    monkeypatch.setattr(P, "STATUS", tmp_path / "status.json")
    monkeypatch.setattr(P, "run_job", lambda j: (calls.append(("job", j)), j != "afrr")[1])    # aFRR 失败，其余成功
    import entsoe_store
    monkeypatch.setattr(entsoe_store, "write_manifest", lambda root: calls.append(("manifest", str(root))))
    import sync_to_r2
    monkeypatch.setattr(sync_to_r2, "sync", lambda s3, b, src, sub, **kw: (calls.append(("sync", kw["exclude"], kw["min_mtime"] is not None)), 0)[1])
    status = {}
    P.cycle(["imbalance", "afrr"], object(), "b", status)
    assert [c for c in calls if c[0] == "job"] == [("job", "imbalance"), ("job", "afrr")]
    assert ("sync", P.BIG_EXCLUDE, True) in calls                  # 平时：排除大文件、只看刚改过的
    assert status["imbalance"].get("last_ok") and "last_ok" not in status["afrr"] and status["afrr"]["last_run"]
    assert status["sync"]["last_ok"]
    calls.clear()
    P.cycle(["full_sync"], object(), "b", status)
    assert calls == [("sync", None, False)]                         # 完整同步：不排除、核对全部文件；没有抓取任务就不更新清单
    assert status["full_sync"]["last_ok"]


def test_failed_sync_is_reported_not_raised(monkeypatch, tmp_path):
    monkeypatch.setattr(P, "STATUS", tmp_path / "status.json")
    monkeypatch.setattr(P, "run_job", lambda j: True)
    import entsoe_store
    monkeypatch.setattr(entsoe_store, "write_manifest", lambda root: None)
    import sync_to_r2
    def boom(*a, **k):
        raise ConnectionError("net down")
    monkeypatch.setattr(sync_to_r2, "sync", boom)
    status = {}
    P.cycle(["gen_load"], object(), "b", status)                    # 不抛异常，下个周期会重试
    assert "last_ok" not in status["sync"]


def test_backfill_weekly_and_replaces_the_regular_three():
    now = at("2026-12-16 10:00")
    last = all_recent(now, backfill=now - timedelta(days=7), imbalance=now - timedelta(minutes=30), gen_load=now - timedelta(minutes=40), price=now - timedelta(hours=2))
    jobs = P.due_jobs(now, last, IV)
    assert "backfill" in jobs and not {"imbalance", "gen_load", "price"} & set(jobs)
    last["backfill"] = now - timedelta(days=6, hours=23)             # 还差一小时到 7 天：照常跑平时的三项
    jobs = P.due_jobs(now, last, IV)
    assert "backfill" not in jobs and {"imbalance", "gen_load", "price"} <= set(jobs)


def args_of(cmd, flag):
    return cmd[cmd.index(flag) + 1]


def test_windows_cover_today_and_tomorrow_prices_and_never_default_to_full_history():
    """脚本默认 --end=昨天、price_only/gen_load 默认从 2024-01-01 开始：轮询必须显式给起止日期。"""
    now = datetime(2026, 12, 11, 15, 0, tzinfo=P.BRUSSELS)
    cmds = {j: [P.resolve(c, now) for c in P.JOBS[j]] for j in ("imbalance", "gen_load", "price", "backfill")}
    for job in ("imbalance", "gen_load", "price"):
        fetch = cmds[job][0]
        assert args_of(fetch, "--start") == "2026-12-10"                # 昨天 + 今天
        assert args_of(fetch, "--end") == ("2026-12-12" if job == "price" else "2026-12-11")   # 日前价抓到明天，其余抓到今天
    for c in cmds["backfill"]:
        if "build_15min.py" in c[1]:
            continue
        assert args_of(c, "--start") == "2026-12-03"                    # 7 天 + 1 天重叠
        assert args_of(c, "--end") == ("2026-12-12" if "price_only" in c else "2026-12-11")
    assert [c[1] for c in cmds["gen_load"]][-1].endswith("build_15min.py")
    for job in P.JOBS:
        for c in P.JOBS[job]:
            assert not any(a.startswith("{") for a in P.resolve(c, now)), (job, c)   # 占位符都换掉了


def test_window_days_can_be_set_from_env(monkeypatch):
    monkeypatch.setenv("POLL_RECENT_DAYS", "2")
    monkeypatch.setenv("POLL_BACKFILL_DAYS", "10")
    d = P.window_dates(datetime(2026, 12, 11, 15, 0, tzinfo=P.BRUSSELS))
    assert d[P.RECENT_START] == "2026-12-09" and d[P.BACKFILL_START] == "2026-11-30"
