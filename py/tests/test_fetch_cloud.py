"""fetch_cloud：Open-Meteo JSON -> 导出 CSV 格式 -> 合并进 cloud_<模型>_<来源>.csv + models.json + avg；失败隔离、请求参数。"""
import csv
import importlib.util
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "py" / "build"))
spec = importlib.util.spec_from_file_location("fc", ROOT / "py" / "fetch" / "weather" / "fetch_cloud.py")
fc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fc)


def loc(variables, times, vals):
    return {"latitude": 48.3, "longitude": 20.4, "elevation": 100, "hourly": {"time": times, **{v: vals[i] for i, v in enumerate(variables)}}}


T = ["2026-12-01T00:00", "2026-12-01T01:00", "2026-12-01T02:00"]


def hist_payload(sfx=""):
    names = [f"{v}{sfx}" for v in ("cloud_cover", "cloud_cover_low", "cloud_cover_mid", "cloud_cover_high")]
    return [loc(names, T, [[10, 20, None], [1, 2, None], [3, 4, None], [5, 6, None]]), loc(names, T, [[30, 40, None], [7, 8, None], [9, 10, None], [11, 12, None]])]


def day1_payload(v):
    return [loc(["cloud_cover_previous_day1"], T, [[v, v + 1, v + 2]]), loc(["cloud_cover_previous_day1"], T, [[v + 10, v + 11, v + 12]])]


def read(p):
    with open(p, newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def test_hist_json_to_csv_local_time_and_null_skipped(tmp_path, monkeypatch):
    monkeypatch.setattr(fc, "get_json", lambda url, params: hist_payload())
    assert fc.fetch_one("ifs025", "hist", "2026-12-01", "2026-12-01", tmp_path) == 2           # 第三小时全是 null，不算
    rows = read(tmp_path / "cloud_ifs025_hist.csv")
    assert [r["time"] for r in rows] == ["2026-12-01 01:00", "2026-12-01 02:00"]                 # GMT -> Budapest UTC+1
    assert rows[0]["cloud_cover_west"] == "10" and rows[0]["cloud_cover_east"] == "30" and rows[0]["cloud_cover_high_east"] == "11"
    idx = json.loads((tmp_path / "models.json").read_text(encoding="utf-8"))
    m = idx["models"][0]
    assert m["id"] == "ifs025" and m["hist"]["layers"] == ["cloud_cover", "cloud_cover_low", "cloud_cover_mid", "cloud_cover_high"] and m["hist"]["to"] == "2026-12-01"


def test_model_suffix_in_column_names_is_accepted(tmp_path, monkeypatch):
    monkeypatch.setattr(fc, "get_json", lambda url, params: hist_payload("_ecmwf_ifs025"))
    assert fc.fetch_one("ifs025", "hist", "2026-12-01", "2026-12-01", tmp_path) == 2


def test_later_run_overwrites_same_hours_keeps_others_and_null_does_not_erase(tmp_path, monkeypatch):
    monkeypatch.setattr(fc, "get_json", lambda url, params: day1_payload(50))
    fc.fetch_one("ifs025", "day1", "2026-12-01", "2026-12-01", tmp_path)
    nulls = [loc(["cloud_cover_previous_day1"], T, [[None, 99, None]]), loc(["cloud_cover_previous_day1"], T, [[None, 98, None]])]
    monkeypatch.setattr(fc, "get_json", lambda url, params: nulls)
    fc.fetch_one("ifs025", "day1", "2026-12-01", "2026-12-01", tmp_path)
    rows = {r["time"]: r for r in read(tmp_path / "cloud_ifs025_day1.csv")}
    assert rows["2026-12-01 01:00"]["cloud_cover_west"] == "50" and rows["2026-12-01 02:00"]["cloud_cover_west"] == "99"     # null 不覆盖，新值覆盖
    assert rows["2026-12-01 03:00"]["cloud_cover_east"] == "62"


def test_run_isolates_failures_and_builds_avg(tmp_path, monkeypatch):
    def fake(url, params):
        if params["models"] == "meteofrance_arpege_europe":
            raise RuntimeError("boom")
        return day1_payload(40 if params["models"] == "ecmwf_ifs025" else 60) if "previous" in url else hist_payload()
    monkeypatch.setattr(fc, "get_json", fake)
    assert fc.run(["ifs025", "arpege_europe", "icon_eu"], ["day1", "hist"], "2026-12-01", "2026-12-01", tmp_path) is False       # 有失败 -> 下个周期重试
    assert not (tmp_path / "cloud_arpege_europe_day1.csv").exists()
    avg = read(tmp_path / "cloud_avg_day1.csv")                                                                                   # 两个模型：(40+60)/2
    assert avg[0]["cloud_cover_west"] == "50"
    ids = [m["id"] for m in json.loads((tmp_path / "models.json").read_text(encoding="utf-8"))["models"]]
    assert ids == ["avg", "icon_eu", "ifs025"]


def test_request_params_and_hosts(monkeypatch):
    monkeypatch.delenv("OPEN_METEO_API_KEY", raising=False)
    monkeypatch.delenv("OM_MODEL_ICON_EU", raising=False)
    p = fc.request_params("icon_eu", "day1", "2026-12-01", "2026-12-05")
    assert p["hourly"] == "cloud_cover_previous_day1" and p["models"] == "dwd_icon_eu" and p["timezone"] == "GMT"
    assert p["latitude"] == "48.29831,48.27581" and p["longitude"] == "20.42644,20.64581" and "apikey" not in p
    assert fc.api_url("day1") == "https://previous-runs-api.open-meteo.com/v1/forecast"
    assert fc.api_url("hist") == "https://historical-forecast-api.open-meteo.com/v1/forecast"
    monkeypatch.setenv("OPEN_METEO_API_KEY", "k")
    monkeypatch.setenv("OM_MODEL_ICON_EU", "dwd_icon_eu_native")
    assert fc.api_url("hist") == "https://customer-historical-forecast-api.open-meteo.com/v1/forecast"
    p = fc.request_params("icon_eu", "hist", "a", "b")
    assert p["apikey"] == "k" and p["models"] == "dwd_icon_eu_native"


def test_mismatched_location_count_rejected():
    import pytest
    with pytest.raises(ValueError):
        fc.to_export_csv(day1_payload(1)[:1])


def test_resume_start_fills_gap_after_long_downtime(tmp_path, monkeypatch):
    dst = tmp_path / "cloud_ifs025_day1.csv"
    assert fc.resume_start(dst, "2026-12-10") == "2026-12-10"                      # 没有文件：不变
    dst.write_text("time,cloud_cover_west,cloud_cover_east\n2026-11-18 23:00,1,2\n2026-11-19 23:00,3,4\n", encoding="utf-8")
    assert fc.resume_start(dst, "2026-12-10") == "2026-11-18"                      # 最后一小时的前一天
    assert fc.resume_start(dst, "2026-11-01") == "2026-11-01"                      # 数据是新的：用默认回看
    seen = []
    monkeypatch.setattr(fc, "get_json", lambda url, params: seen.append(params["start_date"]) or day1_payload(1))
    fc.fetch_one("ifs025", "day1", "2026-12-10", "2026-12-14", tmp_path)
    fc.fetch_one("ifs025", "day1", "2026-12-10", "2026-12-14", tmp_path, resume=False)
    assert seen[0] == "2026-11-18" and seen[1] == "2026-12-10"
