#!/usr/bin/env python3
"""Open-Meteo 云量预报定时抓取 -> data/weather/cloud_<模型>_<来源>.csv（Budapest 本地时间，每小时一行）+ 平均模型 avg + models.json。

由服务器上的定时抓取程序（py/poller/entsoe_poller.py 的 weather 任务）调用，也可以手动运行。不需要 API key（免费额度够用）；有付费 key 时设 OPEN_METEO_API_KEY，自动改用 customer- 开头的付费主机。

两个来源（和 convert_open_meteo_cloud.py 一致）：
  day1  Previous Runs API（previous-runs-api.open-meteo.com/v1/forecast）   cloud_cover_previous_day1               提前约 24 小时的预报，只有总云量
  hist  Historical Forecast API（historical-forecast-api.open-meteo.com/v1/forecast）  cloud_cover + low / mid / high   每次模型运行最前面几小时拼成的序列

每个模型、每个来源各请求一次，一次请求里带两个区域的坐标（west / east，坐标见 convert_open_meteo_cloud.py）。
抓下来的 JSON 先整理成和"Open-Meteo 多位置导出 CSV"一样的格式，再交给 convert_open_meteo_cloud.py 里已有的逻辑（UTC → Budapest 本地时间、夏令时、合并进已有文件、更新 models.json），所以输出和手工导出转换的完全一致。
每次回看最近几天（--days，默认 4）并覆盖已有的小时；还没发布的小时是空值，不会覆盖已有数据。最后重新生成 avg（三个模型的平均）。

用法：
    python3 py/fetch/weather/fetch_cloud.py                       # 最近 4 天，全部模型和来源
    python3 py/fetch/weather/fetch_cloud.py --start 2026-11-20 --end 2026-12-14   # 补一段历史（停机太久后用）
    python3 py/fetch/weather/fetch_cloud.py --models ifs025 --sources day1
"""
from __future__ import annotations

import argparse
import csv
import os
import sys
import tempfile
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "py" / "build"))
import average_cloud_models as avg  # noqa: E402
import convert_open_meteo_cloud as conv  # noqa: E402

# 区域 -> 坐标（location_id 0 = west，1 = east，和 convert_open_meteo_cloud.py 的 AREAS 对应）
LOCATIONS = [(48.29831, 20.42644), (48.27581, 20.64581)]
# 我们的模型 id -> Open-Meteo 的 models= 参数。icon_eu 的旧版 2026-11-30 停用：Open-Meteo 换了新名字时，用环境变量 OM_MODEL_ICON_EU 改，不用改代码。
MODELS = {"ifs025": "ecmwf_ifs025", "arpege_europe": "meteofrance_arpege_europe", "icon_eu": "dwd_icon_eu"}
SOURCES = {
    "day1": {"host": "previous-runs-api", "variables": ["cloud_cover_previous_day1"]},
    "hist": {"host": "historical-forecast-api", "variables": ["cloud_cover", "cloud_cover_low", "cloud_cover_mid", "cloud_cover_high"]},
}
DEFAULT_DAYS = 4
RETRIES = 4


def log(msg: str) -> None:
    print(f"{datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M:%S')}Z [weather] {msg}", flush=True)


def om_model(model: str) -> str:
    return os.environ.get(f"OM_MODEL_{model.upper()}") or MODELS[model]


def api_url(source: str) -> str:
    host = SOURCES[source]["host"]
    if os.environ.get("OPEN_METEO_API_KEY"):
        return f"https://customer-{host}.open-meteo.com/v1/forecast"
    return f"https://{host}.open-meteo.com/v1/forecast"


def request_params(model: str, source: str, start: str, end: str) -> dict:
    p = {
        "latitude": ",".join(str(la) for la, _ in LOCATIONS),
        "longitude": ",".join(str(lo) for _, lo in LOCATIONS),
        "hourly": ",".join(SOURCES[source]["variables"]),
        "models": om_model(model),
        "timezone": "GMT",
        "start_date": start,
        "end_date": end,
    }
    if os.environ.get("OPEN_METEO_API_KEY"):
        p["apikey"] = os.environ["OPEN_METEO_API_KEY"]
    return p


def get_json(url: str, params: dict):
    import requests
    last = None
    for i in range(RETRIES):
        try:
            r = requests.get(url, params=params, timeout=60)
            if r.status_code == 200:
                return r.json()
            last = f"HTTP {r.status_code}: {r.text[:200]}"
            if r.status_code not in (429, 500, 502, 503, 504):   # 参数错误等重试没用
                break
        except requests.RequestException as e:
            last = repr(e)
        time.sleep(5 * 2 ** i)
    raise RuntimeError(f"{url} 失败：{last}")


def to_export_csv(payload) -> str:
    """Open-Meteo 的 JSON（多个位置 = 一个列表，顺序同请求里的坐标；一个位置 = 一个对象）-> 多位置导出 CSV 的格式（convert_open_meteo_cloud 读的就是这种）。"""
    locs = payload if isinstance(payload, list) else [payload]
    if len(locs) != len(LOCATIONS):
        raise ValueError(f"期望 {len(LOCATIONS)} 个位置，返回了 {len(locs)} 个")
    head = locs[0]["hourly"]
    cols = [k for k in head if k != "time"]
    out = ["location_id,latitude,longitude,elevation,utc_offset_seconds,timezone,timezone_abbreviation"]
    for i, loc in enumerate(locs):
        out.append(f"{i},{loc.get('latitude', '')},{loc.get('longitude', '')},{loc.get('elevation', '')},0,GMT,GMT")
    out += ["", "location_id,time," + ",".join(f"{c} (%)" for c in cols)]
    for i, loc in enumerate(locs):
        h = loc["hourly"]
        if h["time"] != head["time"] or [k for k in h if k != "time"] != cols:
            raise ValueError("各位置的时间或列不一致")
        for j, t in enumerate(h["time"]):
            out.append(",".join([str(i), t] + ["" if h[c][j] is None else str(h[c][j]) for c in cols]))
    return "\n".join(out) + "\n"


def resume_start(dst: Path, start: str) -> str:
    """已有文件的最后一小时比 start 还早（停机太久、或第一次接手旧数据）时，从最后一小时的前一天开始补，不留缺口。"""
    if not dst.exists():
        return start
    last = None
    with open(dst, newline="", encoding="utf-8") as f:
        for row in csv.reader(f):
            if row and row[0][:2] == "20":
                last = row[0][:10]
    return min(start, (date.fromisoformat(last) - timedelta(days=1)).isoformat()) if last else start


def fetch_one(model: str, source: str, start: str, end: str, out_dir: Path, resume: bool = True) -> int:
    """抓一个模型的一个来源并合并进 cloud_<模型>_<来源>.csv，-> 读到的小时数。resume：从已有数据的末尾补起（见 resume_start）。"""
    if resume:
        start = resume_start(out_dir / f"cloud_{model}_{source}.csv", start)
    payload = get_json(api_url(source), request_params(model, source, start, end))
    text = to_export_csv(payload)
    with tempfile.TemporaryDirectory() as td:
        f = Path(td) / "in.csv"
        f.write_text(text, encoding="utf-8")
        new = conv.read_open_meteo(f)       # 一次只请求一个模型，列名带不带模型后缀都认
    if not new:
        log(f"{model}/{source}：{start} ~ {end} 没有数据")
        return 0
    conv.merge_write(out_dir / f"cloud_{model}_{source}.csv", new)
    conv.update_index(model, conv.KNOWN_MODELS.get(model, model), out_dir / "models.json")
    return len(new)


def run(models, sources, start: str, end: str, out_dir: Path, resume: bool = True) -> bool:
    """全部抓完返回 True；某个模型 / 来源失败不影响其它的（返回 False，下个周期重试）。"""
    ok = True
    for m in models:
        for s in sources:
            try:
                n = fetch_one(m, s, start, end, out_dir, resume)
                log(f"{m}/{s}：{end} 以前 {n} 小时")
            except Exception as e:                                # noqa: BLE001
                ok = False
                log(f"{m}/{s} 失败：{e}")
    try:
        avg.main(["--dir", str(out_dir)])
    except Exception as e:                                        # noqa: BLE001
        ok = False
        log(f"生成 avg 失败：{e!r}")
    return ok


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--models", nargs="+", choices=list(MODELS), default=list(MODELS))
    ap.add_argument("--sources", nargs="+", choices=list(SOURCES), default=list(SOURCES))
    ap.add_argument("--days", type=int, default=DEFAULT_DAYS, help="回看天数（默认 %(default)s）")
    ap.add_argument("--start", help="开始日期 YYYY-MM-DD（给了就不用 --days）")
    ap.add_argument("--end", help="结束日期 YYYY-MM-DD（默认今天，GMT）")
    ap.add_argument("--dir", default=str(conv.OUT_DIR))
    a = ap.parse_args(argv)
    today = datetime.now(timezone.utc).date()
    end = a.end or today.isoformat()
    start = a.start or (date.fromisoformat(end) - timedelta(days=a.days)).isoformat()
    return 0 if run(a.models, a.sources, start, end, Path(a.dir), resume=not a.start) else 1


if __name__ == "__main__":
    sys.exit(main())
