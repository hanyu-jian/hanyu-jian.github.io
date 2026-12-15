#!/usr/bin/env python3
"""
匈牙利的「预测」数据（ENTSO-E 透明度平台）：日前负荷预测、风电 / 光伏的日前 / 日内 / 最新预测。
Trading 页用它们和实际值（负荷、光伏、风电，已由 fetch_entsoe.py 的 gen_load 任务写在 load/solar/wind 目录里）算剩余负荷（residual load）：
    剩余负荷 = 负荷 − 光伏 − 风电，预测值和实际值各算一遍，偏差 = 实际 − 预测。

接口（和 fetch_entsoe.py 同一个）：
    日前负荷预测   documentType=A65, processType=A01, outBiddingZone_Domain=10YHU-MAVIR----U
    光伏 / 风电    documentType=A69, in_Domain=10YHU-MAVIR----U, psrType=B16（光伏）/ B19（陆上风电）
                   processType=A01 日前 | A40 日内 | A18 最新（网页上的 Day-ahead / Intraday / Current 三列）
  匈牙利没有海上风电。某个序列取不到（接口没有这类数据）只在日志里说一声，其他照常写。

输出：data/entsoe/forecast/HU/HU_<年>.csv（和 load / solar / wind 一样的时间标签：当地时间带偏移量，15 分钟一行）：
    Date, Load day-ahead forecast (MW), Solar day-ahead / intraday / current forecast (MW), Wind day-ahead / intraday / current forecast (MW)
  同一时间点新值覆盖旧值，新值为空则保留旧值；一行里某几列为空也保留这一行。同步到 R2 的 entsoe/forecast/HU/（entsoe 目录整个都会同步）。

用法（需要环境变量 ENTSOE_TOKEN）：
    python py/fetch/entsoe/fetch_hu_forecast.py                              # 昨天到明天（预测一般提前一天发布）
    python py/fetch/entsoe/fetch_hu_forecast.py --start 2026-01-01 --end 2026-12-15   # 补历史
"""
from __future__ import annotations

import argparse
import sys
import time
from datetime import date, timedelta
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parent))
import fetch_entsoe as E  # noqa: E402
import entsoe_store as store  # noqa: E402

HU_EIC = E.COUNTRY_CONFIG["hu"]["bzn_eic"]
OUT_ROOT = Path("data/entsoe/forecast")
# 列名 -> (documentType, processType, psrType)
SERIES = {
    "Load day-ahead forecast (MW)":    ("A65", "A01", None),
    "Solar day-ahead forecast (MW)":   ("A69", "A01", "B16"),
    "Solar intraday forecast (MW)":    ("A69", "A40", "B16"),
    "Solar current forecast (MW)":     ("A69", "A18", "B16"),
    "Wind day-ahead forecast (MW)":    ("A69", "A01", "B19"),
    "Wind intraday forecast (MW)":     ("A69", "A40", "B19"),
    "Wind current forecast (MW)":      ("A69", "A18", "B19"),
}
COLUMNS = list(SERIES)


def params(doc: str, proc: str, psr: str | None, start: str, end: str) -> dict:
    p = {"documentType": doc, "processType": proc, "periodStart": E._date_to_entsoe_utc_dt(start), "periodEnd": E._date_to_entsoe_utc_dt(end)}
    p["outBiddingZone_Domain" if doc == "A65" else "in_Domain"] = HU_EIC
    if psr:
        p["psrType"] = psr
    return p


def fetch_series(col: str, start: str, end_inclusive: str, log=print) -> pd.Series | None:
    """一个序列在 [start, end_inclusive]（当地日）的 15 分钟值（index = UTC）；没有数据返回 None。"""
    doc, proc, psr = SERIES[col]
    parts = []
    for cs, ce in E.date_chunks(start, end_inclusive):
        ts_list = E._get_all_timeseries(params(doc, proc, psr, cs, ce), f"forecast {col}")
        time.sleep(E.REQUEST_DELAY)
        raw = E._ts_list_to_raw_series(ts_list, value_tag="quantity")
        if raw is not None:
            parts.append(E.normalize_raw_series_to_15min(raw))
    if not parts:
        log(f"  - {col}: 接口没有返回数据")
        return None
    s = pd.concat(parts).sort_index()
    s = s[~s.index.duplicated(keep="last")]
    log(f"  ✓ {col}: {s.notna().sum()} 个 15 分钟值")
    return s


def forecast_path(year: int, root: Path = OUT_ROOT) -> Path:
    return Path(root) / "HU" / f"HU_{int(year)}.csv"


def read_year(year: int, root: Path = OUT_ROOT) -> pd.DataFrame | None:
    p = forecast_path(year, root)
    if not p.exists():
        return None
    df = pd.read_csv(p, dtype={0: str}, float_precision="round_trip")
    df = df.set_index(df.columns[0])
    df.index.name = "Date"
    return df.apply(pd.to_numeric, errors="coerce")


def merge_forecast(series: dict[str, pd.Series], root: Path = OUT_ROOT) -> list[Path]:
    """把抓到的序列并入各年文件（新值覆盖旧值，新值为空保留旧值）。"""
    series = {c: s for c, s in series.items() if s is not None and not s.empty}
    if not series:
        return []
    idx = pd.concat([s.rename("v") for s in series.values()]).index.unique().sort_values()
    new = pd.DataFrame({c: s.reindex(idx) for c, s in series.items()}).round(3)
    new.index = pd.Index(store.fmt_local(pd.DatetimeIndex(idx)), name="Date")
    years = pd.Series([store.label_year(x) for x in new.index])
    written = []
    for y in sorted(years.unique()):
        part = new[(years == y).to_numpy()]
        old = read_year(int(y), root)
        if old is not None:
            cols = [c for c in COLUMNS if c in old.columns or c in part.columns]
            part = part.reindex(columns=cols).combine_first(old.reindex(columns=cols))
        part = part.reindex(columns=[c for c in COLUMNS if c in part.columns])
        part = store.sort_labels(part).dropna(how="all")
        p = forecast_path(int(y), root)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(p.name + ".part")
        part.to_csv(tmp, index_label="Date")
        tmp.replace(p)
        written.append(p)
    return written


def main(argv=None) -> int:
    today = date.today()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--start", default=(today - timedelta(days=1)).isoformat(), help="第一个当地日（默认昨天）")
    ap.add_argument("--end", default=(today + timedelta(days=1)).isoformat(), help="最后一个当地日（含，默认明天）")
    ap.add_argument("--out", type=Path, default=OUT_ROOT)
    a = ap.parse_args(argv)
    print(f"匈牙利预测数据 {a.start} → {a.end}")
    got = {c: fetch_series(c, a.start, a.end) for c in COLUMNS}
    files = merge_forecast(got, a.out)
    print(f"写入 {len(files)} 个年文件")
    return 0 if any(s is not None for s in got.values()) else 1


if __name__ == "__main__":
    sys.exit(main())
