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


def run_main(monkeypatch, tmp_path, countries, fetch):
    monkeypatch.setattr(F, "DATA_DIR", tmp_path)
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
