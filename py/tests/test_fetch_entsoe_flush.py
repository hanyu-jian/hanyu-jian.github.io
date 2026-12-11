"""每抓完一个国家就保存：某个国家出错 / 整个任务被超时杀掉时，已经抓完的国家不丢。"""
import os
import sys
from pathlib import Path

import pandas as pd
import pytest

os.environ.setdefault("ENTSOE_TOKEN", "test")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "fetch" / "entsoe"))
import fetch_entsoe as F  # noqa: E402
import entsoe_store as store  # noqa: E402


def fake_price(base):
    def _fetch(eic, start, end):
        hourly = pd.Series([base + i for i in range(24)], index=pd.date_range("2026-12-05 00:00", periods=24, freq="h"))
        raw = pd.Series([base + i / 4 for i in range(96)], index=pd.date_range("2026-12-05 00:00", periods=96, freq="15min"))
        return hourly, raw
    return _fetch


def run_main(monkeypatch, tmp_path, countries, fetch, workers=1):
    monkeypatch.setattr(F, "DATA_DIR", tmp_path)
    monkeypatch.setattr(F, "COUNTRY_WORKERS", workers)
    monkeypatch.setattr(F, "COUNTRIES", countries)
    monkeypatch.setattr(F, "fetch_price", fetch)
    monkeypatch.setattr(sys, "argv", ["fetch_entsoe.py", "--mode", "price_only", "--start", "2026-12-05", "--end", "2026-12-05"])
    F.main()


def test_each_country_saved_as_soon_as_it_is_fetched(monkeypatch, tmp_path):
    calls = []

    def fetch(eic, start, end):
        calls.append(eic)
        if len(calls) == 3:
            raise KeyboardInterrupt("模拟超时被杀")        # 第三个国家抓到一半进程被终止
        return fake_price(10.0 * len(calls))(eic, start, end)

    with pytest.raises(KeyboardInterrupt):
        run_main(monkeypatch, tmp_path, ["hu", "at", "de"], fetch)
    for cc in ("HU", "AT"):                              # 前两个国家已经落盘（小时 + 15 分钟）
        assert (tmp_path / "price" / cc / "hourly" / f"{cc}_2026.csv").exists()
        assert (tmp_path / "price" / cc / "15min" / f"{cc}_2026.csv").exists()
    assert not (tmp_path / "price" / "DE").exists()


def test_failed_country_does_not_block_the_others(monkeypatch, tmp_path):
    def fetch(eic, start, end):
        if eic == F.COUNTRY_CONFIG["at"]["bzn_eic"]:
            return None, None                            # ENTSO-E 对这个国家一直报错
        return fake_price(5.0)(eic, start, end)

    run_main(monkeypatch, tmp_path, ["hu", "at", "de"], fetch)
    assert (tmp_path / "price" / "HU" / "hourly" / "HU_2026.csv").exists()
    assert (tmp_path / "price" / "DE" / "hourly" / "DE_2026.csv").exists()
    assert not (tmp_path / "price" / "AT").exists()
    assert (tmp_path / "manifest.json").exists()


def test_flush_clears_caches():
    d = {}
    F.flush(price=d)
    assert d == {}


def test_parallel_countries_give_same_files_as_sequential(monkeypatch, tmp_path):
    countries = ["hu", "at", "de", "pl", "sk"]
    base = {F.COUNTRY_CONFIG[c]["bzn_eic"]: 10.0 * i for i, c in enumerate(countries, 1)}

    def fetch(eic, start, end):
        return fake_price(base[eic])(eic, start, end)

    seq, par = tmp_path / "seq", tmp_path / "par"
    run_main(monkeypatch, seq, countries, fetch, workers=1)
    run_main(monkeypatch, par, countries, fetch, workers=3)
    files = sorted(p.relative_to(seq) for p in seq.rglob("*.csv"))
    assert files and files == sorted(p.relative_to(par) for p in par.rglob("*.csv"))
    for f in files:
        assert (seq / f).read_bytes() == (par / f).read_bytes(), f


def test_unexpected_error_in_one_country_is_reported_but_others_saved(monkeypatch, tmp_path):
    def fetch(eic, start, end):
        if eic == F.COUNTRY_CONFIG["at"]["bzn_eic"]:
            raise RuntimeError("boom securityToken=SECRET123&x=1")
        return fake_price(5.0)(eic, start, end)

    with pytest.raises(SystemExit) as e:
        run_main(monkeypatch, tmp_path, ["hu", "at", "de"], fetch, workers=2)
    assert e.value.code == 1                                         # 有国家失败：整体返回非 0，轮询程序会记为失败
    assert (tmp_path / "price" / "HU" / "hourly" / "HU_2026.csv").exists()
    assert (tmp_path / "price" / "DE" / "hourly" / "DE_2026.csv").exists()
    assert not (tmp_path / "price" / "AT").exists()


def test_fetch_generation_runs_types_concurrently_and_keeps_order(monkeypatch, capsys):
    import threading, time
    lock, state = threading.Lock(), {"now": 0, "max": 0}

    def fake_get(params, label, timeout=0):
        with lock:
            state["now"] += 1
            state["max"] = max(state["max"], state["now"])
        time.sleep(0.05)
        with lock:
            state["now"] -= 1
        return []

    monkeypatch.setattr(F, "_get_all_timeseries", fake_get)
    monkeypatch.setattr(F, "REQUEST_DELAY", 0)
    monkeypatch.setattr(F, "GEN_WORKERS", 5)
    hourly, raw = F.fetch_generation("10YHU-MAVIR----U", "2026-12-10", "2026-12-10")
    assert (hourly, raw) == ({}, {})
    assert 1 < state["max"] <= 5                                    # 同时发出多个请求，但不超过上限


def test_capture_keeps_each_tasks_log_together(capsys):
    def task(n):
        F.print(f"start {n}")
        F.print(f"end {n}")
        return n
    res, lines = F.capture(task, 7)
    assert res == 7 and lines == ["start 7", "end 7"]
    assert capsys.readouterr().out == ""                            # 捕获期间不直接输出


def test_gen_load_mode_writes_load_solar_wind_generation(monkeypatch, tmp_path):
    def hourly(v):
        return pd.Series([v] * 24, index=pd.date_range("2026-12-05 00:00", periods=24, freq="h"))

    def raw(v):
        return pd.Series([v] * 96, index=pd.date_range("2026-12-05 00:00", periods=96, freq="15min"))

    monkeypatch.setattr(F, "DATA_DIR", tmp_path)
    monkeypatch.setattr(F, "COUNTRIES", ["hu", "at"])
    monkeypatch.setattr(F, "COUNTRY_WORKERS", 2)
    monkeypatch.setattr(F, "fetch_load", lambda eic, s, e: (hourly(100.0), raw(100.0)))
    monkeypatch.setattr(F, "fetch_generation", lambda eic, s, e: (
        {"Solar": hourly(3.0), "Wind Onshore": hourly(5.0), "Nuclear": hourly(7.0)},
        {"Solar": raw(3.0), "Wind Onshore": raw(5.0), "Nuclear": raw(7.0)}))
    monkeypatch.setattr(sys, "argv", ["fetch_entsoe.py", "--mode", "gen_load", "--start", "2026-12-05", "--end", "2026-12-05"])
    F.main()
    for kind in ("load", "solar", "wind"):
        for cc in ("HU", "AT"):
            assert (tmp_path / kind / cc / "hourly" / f"{cc}_2026.csv").exists(), (kind, cc)
    for cc in ("HU", "AT"):
        g = pd.read_csv(tmp_path / "generation" / cc / "hourly" / f"{cc}_2026.csv")
        assert {"Nuclear"} <= set(g["category"])
        assert (tmp_path / "generation" / cc / "15min" / f"{cc}_2026.csv").exists()
    assert not (tmp_path / "price").exists()                         # gen_load 模式不碰价格
