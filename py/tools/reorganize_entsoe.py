#!/usr/bin/env python3
"""一次性迁移：旧的 ENTSO-E 数据布局（宽表、无偏移量的当地时间标签）→ data/entsoe/<种类>/<国家>/<精度>/<国家>_<年>.csv，
Date 为带偏移量的当地时间 "2026-10-25T02:00+02:00"（见 entsoe_store.py）。

旧 → 新
    entsoe/{price,load,solar,wind,imbalance_price}.csv  小时宽表      → <种类>/<国家>/hourly/
    entsoe/generation/<国家>.csv                         小时发电长表  → generation/<国家>/hourly/
    entsoe/15min/{price,solar,wind}.csv                  15min 宽表    → <种类>/<国家>/15min/
    entsoe/raw/<年>/{load,imbalance_price}.csv           15min 原始    → <种类>/<国家>/15min/
    entsoe/raw/<年>/generation/<国家>.csv                15min 发电    → generation/<国家>/15min/
    entsoe/capacity.csv                                  → capacity/capacity.csv
    entsoe/residual_load.csv                             不再保留（没有页面读，且 = load − solar − wind 可随时算）
    entsoe/afrr/                                         不动
    entsoe/raw/<年>/price.csv 不单独迁：15min 价格用 entsoe/15min/price.csv（= raw + IT 缺口用小时价补齐，页面一直读的是它）

时间转换（旧标签是当地墙钟，没有偏移量）：补上偏移量；回拨日 02:00~02:59 只有一份的当作第二遍（+01:00，旧版本去重时留的就是第二遍），
有两份的按先后顺序对应两遍；春季跳时那天当地并不存在的标签丢弃。
旧数据在回拨日丢过第一遍（价格 / 负荷 / 发电），这部分无法从旧文件还原；要补回，到有 ENTSOE_TOKEN 的机器上
对历史重新抓一遍：python py/fetch/entsoe/fetch_entsoe.py --mode full（再跑 fetch_imbalance.py --mode full）。

用法：
    python py/tools/reorganize_entsoe.py --apply       # 清掉本脚本之前生成的新布局、重新生成并核对（不删旧文件）
    python py/tools/reorganize_entsoe.py --delete-old  # 核对通过后删除旧文件
"""
import argparse
import shutil
import sys
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "fetch" / "entsoe"))
import entsoe_store as S  # noqa: E402

OLD = Path("data/entsoe")
TZ = "Europe/Brussels"
LOCAL_FMT = "%Y/%m/%d %H:%M"
WIDE_HOURLY = ["price", "load", "solar", "wind", "imbalance_price"]
WIDE_15MIN_OLD = {"price": OLD / "15min" / "price.csv", "solar": OLD / "15min" / "solar.csv", "wind": OLD / "15min" / "wind.csv"}
RAW_15MIN_OLD = {"load": "load.csv", "imbalance_price": "imbalance_price.csv"}
NEW_DIRS = [*S.VALUE_COL, "capacity"]       # 以及 generation 下的各国子目录


def local_to_utc(labels, wide=True) -> pd.DatetimeIndex:
    """当地墙钟标签 → UTC（naive）；不存在的标签是 NaT。
    wide=True（宽表，一个标签一行）：重复的标签按先后对应两遍，只有一份的当第二遍。
    wide=False（长表，一个标签对应很多行）：一律当第二遍。"""
    lab = pd.DatetimeIndex(pd.to_datetime(pd.Series(list(labels)), format=LOCAL_FMT))
    s = pd.Series(lab)
    if wide:
        first_of_dup = (s.groupby(s).cumcount() == 0) & (s.groupby(s).transform("size") > 1)
    else:
        first_of_dup = pd.Series(False, index=s.index)
    return lab.tz_localize(TZ, ambiguous=first_of_dup.to_numpy(), nonexistent="NaT").tz_convert("UTC").tz_localize(None)


def read_old_wide(path: Path) -> pd.DataFrame:
    df = pd.read_csv(path, dtype={0: str}, float_precision="round_trip")
    df = df.set_index(df.columns[0])
    return df.apply(pd.to_numeric, errors="coerce")


def to_utc_wide(df: pd.DataFrame) -> pd.DataFrame:
    utc = local_to_utc(df.index)
    out = df.copy()
    out.index = utc
    out = out[out.index.notna()]
    out = out[~out.index.duplicated(keep="last")]
    out.index = pd.Index(S.fmt_local(out.index), name="Date")
    return out.sort_index()


def clear_new_layout():
    for k in NEW_DIRS:
        shutil.rmtree(OLD / k, ignore_errors=True)
    for d in (OLD / "generation").glob("*/"):
        shutil.rmtree(d)
    (OLD / S.MANIFEST).unlink(missing_ok=True)


def write_split_by_year(kind, res, df):
    yrs = df.index.map(S.label_year)
    for y in sorted(set(yrs)):
        S.write_year_wide(kind, res, int(y), df[yrs == y])


def apply():
    clear_new_layout()
    report = {}
    for kind in WIDE_HOURLY:
        old = read_old_wide(OLD / f"{kind}.csv")
        new = to_utc_wide(old)
        report[f"{kind} hourly"] = (len(old), len(new))
        write_split_by_year(kind, "hourly", new)
    for kind, p in WIDE_15MIN_OLD.items():
        old = read_old_wide(p)
        new = to_utc_wide(old)
        report[f"{kind} 15min"] = (len(old), len(new))
        write_split_by_year(kind, "15min", new)
    for kind, name in RAW_15MIN_OLD.items():
        parts = []
        for ydir in sorted((OLD / "raw").glob("[0-9][0-9][0-9][0-9]")):
            if (ydir / name).exists():
                parts.append(to_utc_wide(read_old_wide(ydir / name)))
        new = pd.concat(parts).sort_index()
        new = new[~new.index.duplicated(keep="last")]
        report[f"{kind} 15min"] = (sum(len(p) for p in parts), len(new))
        write_split_by_year(kind, "15min", new)

    # 发电（长表）
    for f in sorted((OLD / "generation").glob("*.csv")):
        df = pd.read_csv(f, float_precision="round_trip").rename(columns={"date": "Date"})
        utc = local_to_utc(df["Date"], wide=False)
        df = df[utc.notna()].assign(Date=S.fmt_local(utc[utc.notna()]))
        S.merge_generation(f.stem, "hourly", df)
    for ydir in sorted((OLD / "raw").glob("[0-9][0-9][0-9][0-9]")):
        for f in sorted((ydir / "generation").glob("*.csv")):
            df = pd.read_csv(f, float_precision="round_trip").rename(columns={"date": "Date"})
            utc = local_to_utc(df["Date"], wide=False)       # 回拨日只有一份（旧版去重留第二遍）
            df = df[utc.notna()].assign(Date=S.fmt_local(utc[utc.notna()]))
            S.merge_generation(f.stem, "15min", df)

    (OLD / "capacity").mkdir(exist_ok=True)
    shutil.copy2(OLD / "capacity.csv", OLD / "capacity" / "capacity.csv")
    S.write_manifest(OLD)
    for k, (a, b) in report.items():
        print(f"  {k:<26} 旧 {a:>7} 行 → 新 {b:>7} 行（差 {a - b}：跳时那天不存在的时间点被丢弃）")


def verify() -> int:
    """每个旧行（回拨日重复的除外）补上偏移量后，在新数据里必须取到同一个值。"""
    bad = 0
    pairs = [(k, "hourly", OLD / f"{k}.csv") for k in WIDE_HOURLY] + [(k, "15min", p) for k, p in WIDE_15MIN_OLD.items()]
    for ydir in sorted((OLD / "raw").glob("[0-9][0-9][0-9][0-9]")):
        pairs += [(k, "15min", ydir / n) for k, n in RAW_15MIN_OLD.items() if (ydir / n).exists()]
    for kind, res, p in pairs:
        old = read_old_wide(p)
        utc = local_to_utc(old.index)
        ok = utc.notna() & ~pd.Series(old.index).duplicated(keep=False).to_numpy()   # 先不看回拨日重复的
        sub = old[ok]
        sub.index = pd.Index(S.fmt_local(utc[ok]))
        new = S.read_wide(kind, res)
        new = new.reindex(index=sub.index, columns=sub.columns)
        cols = [c for c in sub.columns if sub[c].notna().any()]
        a, b = sub[cols].to_numpy(float), new[cols].to_numpy(float)
        diff = ~np.isclose(a, b, equal_nan=True, rtol=0, atol=1e-9)
        if diff.any():
            r = np.where(diff.any(axis=1))[0]
            print(f"  ✗ {kind}/{res}: {diff.sum()} 个格子不同，例如 {sub.index[r[0]]}"); bad += 1
    return bad


def delete_old():
    for kind in WIDE_HOURLY + ["residual_load", "capacity"]:
        (OLD / f"{kind}.csv").unlink(missing_ok=True)
    for f in (OLD / "generation").glob("*.csv"):
        f.unlink()
    for f in (OLD / "15min").glob("*.csv"):
        f.unlink()
    shutil.rmtree(OLD / "15min", ignore_errors=True)
    shutil.rmtree(OLD / "raw", ignore_errors=True)
    print("旧文件已删除")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--delete-old", action="store_true")
    a = ap.parse_args()
    if not (a.apply or a.delete_old):
        ap.error("要加 --apply 或 --delete-old")
    if a.apply:
        apply()
        print("核对（新数据 == 旧文件）...")
        bad = verify()
        print(f"不一致 {bad} 项")
        sys.exit(1 if bad else 0)
    if a.delete_old:
        delete_old()


if __name__ == "__main__":
    main()
