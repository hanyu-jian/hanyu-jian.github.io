import sys
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "fetch" / "entsoe"))
import entsoe_store as S  # noqa: E402


def wide(labels, **cols):
    return pd.DataFrame(cols, index=pd.Index(labels, name="Date"))


def test_layout_and_round_trip(tmp_path):
    df = wide(["2025-12-31T22:00+01:00", "2025-12-31T23:00+01:00", "2026-01-01T00:00+01:00"], HU=[1.0, 2.0, 3.0], DE=[4.0, np.nan, 6.0])
    S.merge_wide("price", "hourly", df, tmp_path)
    assert (tmp_path / "price" / "HU" / "hourly" / "HU_2025.csv").read_text().splitlines()[:2] == ["Date,Price (EUR/MWh)", "2025-12-31T22:00+01:00,1.0"]
    assert (tmp_path / "price" / "DE" / "hourly" / "DE_2026.csv").exists()
    back = S.read_year_wide("price", "hourly", 2025, tmp_path)
    assert list(back.index) == ["2025-12-31T22:00+01:00", "2025-12-31T23:00+01:00"] and back["DE"].isna().tolist() == [False, True]


def test_merge_new_overrides_old_but_keeps_old_where_new_is_empty(tmp_path):
    S.merge_wide("load", "hourly", wide(["2026-01-01T00:00+01:00", "2026-01-01T01:00+01:00"], HU=[1.0, 2.0]), tmp_path)
    S.merge_wide("load", "hourly", wide(["2026-01-01T01:00+01:00", "2026-01-01T02:00+01:00"], HU=[20.0, np.nan], AT=[5.0, 6.0]), tmp_path)
    b = S.read_year_wide("load", "hourly", 2026, tmp_path)
    assert b["HU"].tolist()[:2] == [1.0, 20.0] and b["AT"].tolist()[1:] == [5.0, 6.0]


def test_fall_back_repeats_both_hours_in_real_time_order_and_spring_gap_has_no_row(tmp_path):
    # 回拨日：当地 02:00 出现两遍，靠偏移量区分，按真实时间排（02:00+02:00 在 02:00+01:00 前面，哪怕字符串顺序相反）
    fall = wide(["2025-10-26T03:00+01:00", "2025-10-26T02:00+01:00", "2025-10-26T02:00+02:00", "2025-10-26T01:00+02:00"], HU=[4, 3, 2, 1])
    S.merge_wide("price", "hourly", fall, tmp_path)
    spring = wide(["2025-03-30T01:00+01:00", "2025-03-30T03:00+02:00"], HU=[1, 2])      # 当地没有 02:00
    S.merge_wide("price", "hourly", spring, tmp_path)
    b = S.read_year_wide("price", "hourly", 2025, tmp_path)
    assert list(b.index) == ["2025-03-30T01:00+01:00", "2025-03-30T03:00+02:00", "2025-10-26T01:00+02:00",
                             "2025-10-26T02:00+02:00", "2025-10-26T02:00+01:00", "2025-10-26T03:00+01:00"]
    assert b["HU"].tolist() == [1, 2, 1, 2, 3, 4]


def test_to_local_naive_gives_wall_clock_with_the_repeated_hour_twice(tmp_path):
    df = wide(["2025-10-26T02:00+02:00", "2025-10-26T02:00+01:00"], HU=[1.0, 2.0])
    out = S.to_local_naive(df)
    assert out.index.tolist() == [pd.Timestamp("2025-10-26 02:00")] * 2


def test_generation_merge_dedups_on_date_and_category(tmp_path):
    a = pd.DataFrame({"Date": ["2026-01-01T00:00+01:00", "2026-01-01T00:00+01:00"], "category": ["Solar", "Nuclear"], "value": [1.0, 2.0]})
    b = pd.DataFrame({"Date": ["2026-01-01T00:00+01:00", "2026-01-01T01:00+01:00"], "category": ["Solar", "Solar"], "value": [9.0, 8.0]})
    S.merge_generation("HU", "hourly", a, tmp_path)
    S.merge_generation("HU", "hourly", b, tmp_path)
    out = S.read_generation("HU", "hourly", 2026, tmp_path)
    assert out.values.tolist() == [["2026-01-01T00:00+01:00", "Nuclear", 2.0], ["2026-01-01T00:00+01:00", "Solar", 9.0], ["2026-01-01T01:00+01:00", "Solar", 8.0]]


def test_manifest_lists_countries_and_years(tmp_path):
    S.merge_wide("price", "hourly", wide(["2025-06-01T00:00+02:00", "2026-06-01T00:00+02:00"], HU=[1.0, 2.0]), tmp_path)
    assert S.build_manifest(tmp_path)["price"]["hourly"] == {"HU": [2025, 2026]}


def test_build_wide_matches_year_wide_and_is_idempotent(tmp_path):
    idx = ["2026-10-25T02:00+02:00", "2026-10-25T02:00+01:00", "2026-10-25T03:00+01:00"]
    S.write_year_wide("price", "hourly", 2026, pd.DataFrame({"AT": [1.0, 2.0, 3.0], "HU": [4.0, None, 6.0]}, index=idx), tmp_path)
    S.write_year_wide("price", "hourly", 2025, pd.DataFrame({"AT": [9.0]}, index=["2025-01-01T00:00+01:00"]), tmp_path)
    assert S.build_wide(tmp_path) == 2
    text = S.wide_path("price", "hourly", 2026, tmp_path).read_text(encoding="utf-8")
    assert text.splitlines()[0] == "Date,AT,HU"
    assert text.splitlines()[1:] == ["2026-10-25T02:00+02:00,1.0,4.0", "2026-10-25T02:00+01:00,2.0,", "2026-10-25T03:00+01:00,3.0,6.0"]
    # 某年没有数据的国家整列留空，列和其他年一致
    assert S.wide_path("price", "hourly", 2025, tmp_path).read_text(encoding="utf-8").splitlines() == ["Date,AT,HU", "2025-01-01T00:00+01:00,9.0,"]
    assert S.build_wide(tmp_path) == 0           # 没变化不重写
    assert S.build_manifest(tmp_path)["wide"]["price"]["hourly"] == [2025, 2026]


def test_redact_hides_security_token():
    msg = "599 Server Error for url: https://web-api.tp.entsoe.eu/api?documentType=A65&securityToken=abc-123-secret&periodStart=1"
    out = S.redact(Exception(msg))
    assert "abc-123-secret" not in out and "securityToken=***&periodStart=1" in out
