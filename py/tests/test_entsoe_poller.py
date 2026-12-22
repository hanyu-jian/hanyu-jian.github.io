import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "poller"))
import entsoe_poller as P  # noqa: E402

IV = {"imbalance": 15, "gen_load": 30, "price_window": 10, "price_idle": 60, "afrr": 60, "weather": 360, "enappsys": 360, "energy": 60, "mavir": 360, "forecast": 30}
UTC = timezone.utc


def at(s):                       # 'YYYY-MM-DD HH:MM' 当 UTC
    return datetime.strptime(s, "%Y-%m-%d %H:%M").replace(tzinfo=UTC)


def all_recent(now, **over):     # 所有周期性任务刚跑过，每月 / 每天的任务今天也已经跑过
    last = {k: now - timedelta(minutes=1) for k in ("imbalance", "gen_load", "price", "afrr", "weather", "enappsys", "energy", "mavir", "forecast")}
    last["full_sync"] = now - timedelta(minutes=1)
    last["capacity"] = now - timedelta(minutes=1)
    last.update(over)
    return last


def test_first_start_runs_everything_periodic():
    jobs = P.due_jobs(at("2026-12-09 10:00"), {}, IV)
    assert {"imbalance", "gen_load", "price", "afrr", "weather", "enappsys", "energy", "mavir", "forecast", "full_sync"} <= set(jobs) and "capacity" not in jobs     # 9 号不跑装机容量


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
    assert [c for c in calls if c[0] == "job"] == [("job", "imbalance"), ("job", "afrr"), ("job", "combined")]     # 不平衡价成功 -> 紧接着重建整合表
    assert ("sync", P.BIG_EXCLUDE, True) in calls                  # 平时：排除大文件、只看刚改过的
    assert ("sync", None, True) in calls                           # weather/ enappsys/ mavir/ combined/ 也同步（没有大文件要排除）
    assert calls.count(("sync", None, True)) == len(P.SYNC_SUBDIRS) - 1
    assert status["imbalance"].get("last_ok") and "last_ok" not in status["afrr"] and status["afrr"]["last_run"]
    assert status["sync"]["last_ok"]
    calls.clear()
    P.cycle(["full_sync"], object(), "b", status)
    assert calls == [("sync", None, False)] * len(P.SYNC_SUBDIRS)    # 每个目录各一次；完整同步：不排除、核对全部文件；没有抓取任务就不更新清单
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


def args_of(cmd, flag):
    return cmd[cmd.index(flag) + 1]


def test_windows_cover_today_and_tomorrow_prices_and_never_default_to_full_history():
    """脚本默认 --end=昨天、price_only/gen_load 默认从 2024-01-01 开始：轮询必须显式给起止日期。"""
    now = datetime(2026, 12, 11, 15, 0, tzinfo=P.BRUSSELS)
    for job in ("imbalance", "gen_load", "price"):
        fetch = P.resolve(P.JOBS[job][0], now)
        assert args_of(fetch, "--start") == "2026-12-04"                # 回看 7 天
        assert args_of(fetch, "--end") == ("2026-12-12" if job == "price" else "2026-12-11")   # 日前价抓到明天，其余抓到今天
    for job in P.JOBS:
        for c in P.JOBS[job]:
            assert not any(a.startswith("{") for a in P.resolve(c, now)), (job, c)   # 占位符都换掉了


def test_weather_every_six_hours():
    now = at("2026-12-09 20:00")
    assert "weather" not in P.due_jobs(now, all_recent(now, weather=now - timedelta(minutes=359)), IV)
    assert "weather" in P.due_jobs(now, all_recent(now, weather=now - timedelta(minutes=360)), IV)


def test_weather_job_runs_fetch_script_and_is_synced_and_pulled():
    assert P.JOBS["weather"] == [[P.PY, "py/fetch/weather/fetch_cloud.py"]]
    assert "weather" in P.SYNC_SUBDIRS and "weather" in P.PULL_SUBDIRS


def test_combined_follows_imbalance_enappsys_mavir_only_after_success(monkeypatch, tmp_path):
    import entsoe_store, sync_to_r2
    monkeypatch.setattr(P, "STATUS", tmp_path / "status.json")
    monkeypatch.setattr(entsoe_store, "write_manifest", lambda root: None)
    monkeypatch.setattr(sync_to_r2, "sync", lambda *a, **k: 0)
    ran = []
    monkeypatch.setattr(P, "run_job", lambda j: (ran.append(j), j != "mavir")[1])
    P.cycle(["mavir"], object(), "b", {})                           # 唯一的触发任务失败：不重建
    assert ran == ["mavir"]
    ran.clear(); status = {}
    P.cycle(["enappsys", "mavir", "imbalance"], object(), "b", status)
    assert ran == ["enappsys", "mavir", "imbalance", "combined"]    # 只重建一次，在最后
    assert status["combined"]["last_ok"]
    ran.clear()
    P.cycle(["gen_load", "afrr"], object(), "b", {})                # 和价格无关的任务不触发
    assert "combined" not in ran
    ran.clear()
    P.cycle(["combined"], object(), "b", {})                        # 手动 --once combined 不会重复跑
    assert ran == ["combined"]


def test_new_jobs_scripts_and_dirs():
    assert [c[1] for c in P.JOBS["enappsys"]] == ["py/fetch/enappsys/fetch_enappsys_ida.py", "py/fetch/enappsys/fetch_enappsys_id3.py"]
    assert [c[1:] for c in P.JOBS["energy"]] == [["py/fetch/enappsys/fetch_enappsys_energy.py"], ["py/fetch/enappsys/fetch_enappsys_energy.py", "--country", "RO"]]
    assert P.JOBS["mavir"] == [[P.PY, "py/fetch/mavir/fetch_mavir_imbalance.py"]]
    assert [c[1] for c in P.JOBS["combined"]] == ["py/build/build_hu_combined.py", "py/build/upload_prices_to_r2.py"]
    assert {"enappsys", "mavir", "combined", "market"} <= set(P.SYNC_SUBDIRS) and {"enappsys", "mavir"} <= set(P.PULL_SUBDIRS) and "combined" not in P.PULL_SUBDIRS


def test_enappsys_needs_credentials(monkeypatch):
    cmds = []
    monkeypatch.setattr(P, "run_cmd", lambda c: (cmds.append(c[1]), True)[1])
    for k in ("ENAPPSYS_USER", "ENAPPSYS_PASS", "ENAPPSYS_SECRET"):
        monkeypatch.delenv(k, raising=False)
    assert P.run_job("enappsys") is False and cmds == []              # 没配账号：跳过，不去抓
    monkeypatch.setenv("ENAPPSYS_USER", "u"); monkeypatch.setenv("ENAPPSYS_PASS", "p")
    assert P.run_job("enappsys") is True and len(cmds) == 2
    assert P.run_job("energy") is True and cmds[-1] == "py/fetch/enappsys/fetch_enappsys_energy.py"


def test_page_price_table_is_written_locally_and_synced_like_entsoe():
    up = P.JOBS["combined"][1]
    assert up[1] == "py/build/upload_prices_to_r2.py" and up[up.index("--out-dir") + 1] == "data/market"    # 不连第二个桶：写本地，再同步
    assert "market" in P.SYNC_SUBDIRS


def test_forecast_job_covers_yesterday_to_tomorrow():
    cmd = P.resolve(P.JOBS["forecast"][0], at("2026-12-09 10:00"))
    assert cmd[1:] == ["py/fetch/entsoe/fetch_hu_forecast.py", "--start", "2026-12-08", "--end", "2026-12-10"]
