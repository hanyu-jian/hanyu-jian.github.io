import os
import sys
from pathlib import Path

import pandas as pd
import pytest

os.environ.setdefault("ENTSOE_TOKEN", "test")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "fetch" / "entsoe"))
import fetch_hu_forecast as H  # noqa: E402

XML = """<?xml version="1.0"?><GL_MarketDocument xmlns="urn:iec62325.351:tc57wg16:451-6:generationloaddocument:3:0">
<TimeSeries><Period><timeInterval><start>2026-12-14T23:00Z</start><end>2026-12-15T00:00Z</end></timeInterval><resolution>PT15M</resolution>
<Point><position>1</position><quantity>10</quantity></Point><Point><position>2</position><quantity>20</quantity></Point>
<Point><position>3</position><quantity>30</quantity></Point><Point><position>4</position><quantity>40</quantity></Point></Period></TimeSeries></GL_MarketDocument>"""


def test_request_parameters_per_series():
    p = H.params("A65", "A01", None, "2026-12-14", "2026-12-16")
    assert p["documentType"] == "A65" and p["processType"] == "A01" and p["outBiddingZone_Domain"] == "10YHU-MAVIR----U" and "psrType" not in p and "in_Domain" not in p
    p = H.params("A69", "A40", "B16", "2026-12-14", "2026-12-16")
    assert p["in_Domain"] == "10YHU-MAVIR----U" and p["psrType"] == "B16" and p["processType"] == "A40" and "outBiddingZone_Domain" not in p
    assert p["periodStart"] == "202612132300" and p["periodEnd"] == "202612152300"       # 当地日 00:00 = 前一天 23:00 UTC（冬令时）


def test_fetch_series_parses_the_documents_and_reports_missing_ones(monkeypatch):
    import xml.etree.ElementTree as ET
    monkeypatch.setattr(H.E, "REQUEST_DELAY", 0)
    monkeypatch.setattr(H.E, "_get_all_timeseries", lambda params, label, **k: ET.fromstring(XML).findall(".//{*}TimeSeries") if params["processType"] == "A01" else [])
    logs = []
    s = H.fetch_series("Solar day-ahead forecast (MW)", "2026-12-15", "2026-12-15", logs.append)
    assert list(s.values) == [10, 20, 30, 40] and s.index[0] == pd.Timestamp("2026-12-14 23:00")
    assert H.fetch_series("Solar intraday forecast (MW)", "2026-12-15", "2026-12-15", logs.append) is None
    assert any("接口没有返回数据" in m for m in logs)


def test_merge_keeps_old_values_where_the_new_ones_are_empty_and_splits_by_year(tmp_path):
    idx = pd.date_range("2026-12-31 22:45", periods=3, freq="15min")                # UTC：23:45 当地（2026）、00:00、00:15 当地（2027）
    H.merge_forecast({"Load day-ahead forecast (MW)": pd.Series([1.0, 2.0, 3.0], index=idx), "Solar day-ahead forecast (MW)": pd.Series([5.0, 6.0, 7.0], index=idx)}, tmp_path)
    assert H.forecast_path(2026, tmp_path).exists() and H.forecast_path(2027, tmp_path).exists()
    H.merge_forecast({"Solar day-ahead forecast (MW)": pd.Series([60.0], index=idx[1:2]), "Wind intraday forecast (MW)": pd.Series([9.0], index=idx[1:2])}, tmp_path)
    y27 = H.read_year(2027, tmp_path)
    assert list(y27.columns) == ["Load day-ahead forecast (MW)", "Solar day-ahead forecast (MW)", "Wind intraday forecast (MW)"]
    assert list(y27.index) == ["2027-01-01T00:00+01:00", "2027-01-01T00:15+01:00"]
    assert y27.iloc[0].tolist()[:2] == [2.0, 60.0] and y27.iloc[0, 2] == 9.0 and pd.isna(y27.iloc[1, 2]) and y27.iloc[1, 1] == 7.0     # 新值覆盖，空值保留旧值
