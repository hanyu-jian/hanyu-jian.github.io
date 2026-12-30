#!/usr/bin/env python3
"""
体检 data/enappsys/ENERGY/<国家>_<年>.csv（只读，不联网、不改文件）。
  python py/tools/check_energy.py RO            # 默认 data/enappsys/ENERGY
  python py/tools/check_energy.py HU --dir /srv/entsoe-data/enappsys/ENERGY
输出：列名、每年行数 / 缺口 / 重复、每月各列的有值行数、数值范围、量和价格的一致性（价格>0 但量=0、下调量符号等）。
"""

import argparse
from pathlib import Path

import pandas as pd

T = "datetime"
EXPECTED = ["MFRR ACTIVATED PRICE (UP)", "AFRR ACTIVATED PRICE (UP)", "MFRR ACTIVATED PRICE (DOWN)", "AFRR ACTIVATED PRICE (DOWN)",
            "AFRR (UP)", "MFRR (UP)", "AFRR (DOWN)", "MFRR (DOWN)"]


def short(c):
    return c.rsplit(" (", 1)[0] if c.endswith(")") else c


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("country", choices=["HU", "RO"])
    ap.add_argument("--dir", type=Path, default=Path("data/enappsys/ENERGY"))
    a = ap.parse_args()
    files = sorted(a.dir.glob(f"{a.country}_*.csv"))
    if not files:
        raise SystemExit(f"no {a.country}_*.csv in {a.dir}")
    frames = []
    for f in files:
        df = pd.read_csv(f, dtype={T: str})
        cols = [short(c) for c in df.columns if c != T]
        print(f"\n== {f.name}: {len(df)} rows, columns: {len(cols)}")
        miss, extra = [c for c in EXPECTED if c not in cols], [c for c in cols if c not in EXPECTED]
        if miss or extra:
            print(f"   !! missing columns: {miss}  unexpected columns: {extra}")
        df.columns = [T] + [short(c) for c in df.columns[1:]]
        df["_utc"] = pd.to_datetime(df[T], utc=True)
        df["_local"] = df[T].str[:19]
        print(f"   first {df[T].iloc[0]}   last {df[T].iloc[-1]}")
        dup = int(df["_utc"].duplicated().sum())
        d = df["_utc"].sort_values().diff().dropna()
        gaps = d[d > pd.Timedelta(minutes=15)]
        print(f"   duplicated timestamps: {dup}   gaps > 15min: {len(gaps)}" +
              (f"  (largest {gaps.max()}, first at {df['_utc'].sort_values().iloc[(gaps.index[0] if len(gaps) else 0)]})" if len(gaps) else ""))
        print(f"   sorted: {df['_utc'].is_monotonic_increasing}")
        frames.append(df)
    df = pd.concat(frames, ignore_index=True)
    df["month"] = df[T].str[:7]
    vals = [c for c in EXPECTED if c in df.columns]
    print("\n== non-empty rows per month (of ~2976)")
    print(df.groupby("month")[vals].count().rename(columns=lambda c: c.replace("ACTIVATED PRICE", "PRICE")).to_string())
    print("\n== value ranges")
    print(df[vals].describe().loc[["min", "mean", "max"]].round(2).T.to_string())
    print("\n== consistency")
    for d_ in ("UP", "DOWN"):
        for p in ("AFRR", "MFRR"):
            pc, vc = f"{p} ACTIVATED PRICE ({d_})", f"{p} ({d_})"
            if pc not in df.columns or vc not in df.columns:
                continue
            both = df[[pc, vc]].dropna()
            sign_bad = int((both[vc] < 0).sum() if d_ == "UP" else (both[vc] > 0).sum())
            print(f"   {p} {d_:<4} price>0 & volume=0: {int(((both[pc] > 0) & (both[vc] == 0)).sum()):>6}   "
                  f"price=0 & volume!=0: {int(((both[pc] == 0) & (both[vc] != 0)).sum()):>6}   "
                  f"wrong-sign volume ({'<0' if d_ == 'UP' else '>0'} expected the other way): {sign_bad}   "
                  f"negative price rows: {int((both[pc] < 0).sum())}")
    print("\n== last 3 rows")
    print(df[[T] + vals].tail(3).to_string(index=False))


if __name__ == "__main__":
    main()
