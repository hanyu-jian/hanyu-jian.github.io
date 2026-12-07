"""冬夏令时：抓取和存储不做任何特殊处理，数据是什么就存什么。
时间轴是 CET/CEST 当地时间（带偏移量）。回拨日当地 02:00~02:59 出现两遍，两遍都保留（偏移量不同）；
跳时那天缺的小时没有数据，不补。内部计算在接口原始的 UTC 时间上做。"""
import os
import sys
from pathlib import Path

import pandas as pd

os.environ.setdefault("ENTSOE_TOKEN", "test")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "fetch" / "entsoe"))
import fetch_imbalance as F  # noqa: E402
import entsoe_store as store  # noqa: E402


def series(start_utc, periods, first_value=0.0):
    idx = pd.date_range(start_utc, periods=periods, freq="15min")          # naive，值就是 UTC（接口的原始时间）
    return pd.Series([first_value + i for i in range(periods)], index=idx)


def test_fall_back_day_keeps_both_hours_distinguished_by_offset(tmp_path, monkeypatch):
    monkeypatch.setattr(F, "DATA_DIR", tmp_path)
    # 2025-10-26 当地 00:00 .. 03:45 = 2025-10-25 22:00Z .. 02:45Z（16 点），其中当地 02:00~02:59 出现两遍
    F.merge_and_save_raw_wide({"HU": series("2025-10-25 22:00", 16)}, "imbalance_price", "t")
    out = store.read_year_wide("imbalance_price", "15min", 2025, tmp_path)
    assert len(out) == 16 and out.index.is_unique
    assert out.index.tolist()[8:16] == ["2025-10-26T02:00+02:00", "2025-10-26T02:15+02:00", "2025-10-26T02:30+02:00", "2025-10-26T02:45+02:00",
                                        "2025-10-26T02:00+01:00", "2025-10-26T02:15+01:00", "2025-10-26T02:30+01:00", "2025-10-26T02:45+01:00"]
    assert out["HU"].tolist() == list(map(float, range(16)))                  # 第一遍在前，第二遍在后


def test_rerun_overwrites_exactly_the_same_instant(tmp_path, monkeypatch):
    monkeypatch.setattr(F, "DATA_DIR", tmp_path)
    F.merge_and_save_raw_wide({"HU": series("2025-10-26 00:00", 8)}, "imbalance_price", "t")
    # 只补第二遍（UTC 01:00 起 = 当地 02:00+01:00）的两个点：只会改第二遍，第一遍不受影响
    F.merge_and_save_raw_wide({"HU": series("2025-10-26 01:00", 2, first_value=100)}, "imbalance_price", "t")
    out = store.read_year_wide("imbalance_price", "15min", 2025, tmp_path)
    assert out["HU"].tolist() == [0, 1, 2, 3, 100, 101, 6, 7]


def test_hourly_mean_keeps_the_two_repeated_hours_apart():
    # 回拨日当地 02:00 的两个小时各自是 4 个点的均值（9.5 和 13.5），不会被并成一个 8 点的平均
    h = series("2025-10-25 22:00", 16).resample("h").mean()
    assert h.loc["2025-10-26 00:00"] == 9.5 and h.loc["2025-10-26 01:00"] == 13.5 and len(h) == 4
    assert store.fmt_local(h.index)[2:] == ["2025-10-26T02:00+02:00", "2025-10-26T02:00+01:00"]


def test_spring_forward_day_has_no_row_for_the_missing_hour(tmp_path):
    # 2025-03-30 当地 02:00~02:59 不存在：当地 01:xx 之后直接是 03:00，写出来的文件里就没有 02:xx
    s = series("2025-03-30 00:00", 8)                                     # 当地 01:00 .. 02:45(=03:45 CEST)
    labels = store.fmt_local(s.index)
    assert labels[:4] == ["2025-03-30T01:00+01:00", "2025-03-30T01:15+01:00", "2025-03-30T01:30+01:00", "2025-03-30T01:45+01:00"]
    assert labels[4] == "2025-03-30T03:00+02:00" and not any("T02:" in x for x in labels)
