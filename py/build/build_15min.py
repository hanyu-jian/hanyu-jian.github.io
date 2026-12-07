#!/usr/bin/env python3
"""
由已抓取的 15 分钟数据生成 / 补全 capture-price.html 等页面用的 15 分钟序列（布局见 py/fetch/entsoe/entsoe_store.py）：

  data/entsoe/solar/<国家>/15min/  <- data/entsoe/generation/<国家>/15min/ 里的 Solar
  data/entsoe/wind/<国家>/15min/   <- 同上里的 Wind Onshore + Wind Offshore
  data/entsoe/price/<国家>/15min/  只补缺口：个别国家 / 时段（如 IT 2024~2025）ENTSO-E 没给 15 分钟价，
                                   用同一小时的小时价展开成 4 个 15 分钟点；已有的 15 分钟价不动

时间轴与其他 ENTSO-E 数据一致：CET/CEST 当地时间带偏移量，"2026-10-25T02:00+02:00"。缺失值保留为空（不写）。幂等，可重复运行。
"""
import sys
from pathlib import Path

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "fetch" / "entsoe"))
import entsoe_store as store  # noqa: E402

DATA_DIR = Path("data/entsoe")


def build_gen(root: Path = DATA_DIR) -> None:
    for year in store.years("generation", "15min", root):
        solar, wind = {}, {}
        for cc in store.countries("generation", root):
            d = store.read_generation(cc, "15min", year, root)
            if d is None:
                continue
            d = d[d["category"].isin(["Solar", "Wind Onshore", "Wind Offshore"])]
            if d.empty:
                continue
            p = d.pivot_table(index="Date", columns="category", values="value", aggfunc="mean")
            if "Solar" in p:
                solar[cc] = p["Solar"]
            w = [p[c] for c in ("Wind Onshore", "Wind Offshore") if c in p]
            if w:
                wind[cc] = pd.concat(w, axis=1).sum(axis=1, min_count=1)
        for kind, cols in (("solar", solar), ("wind", wind)):
            if not cols:
                continue
            df = pd.DataFrame(cols).sort_index(axis=1).sort_index().round(6)
            files = store.write_year_wide(kind, "15min", year, df, root)
            print(f"{kind}/15min/{year}: {len(df)} rows, {len(files)} countries")


def fill_price_gaps(root: Path = DATA_DIR) -> None:
    for year in store.years("price", "15min", root):
        w15 = store.read_year_wide("price", "15min", year, root)
        wh = store.read_year_wide("price", "hourly", year, root)
        if w15 is None or wh is None:
            continue
        hour_of = [x[:14] + "00" + x[16:] for x in w15.index]    # "2026-01-01T00:15+01:00" → 所在小时 "2026-01-01T00:00+01:00"
        filled = 0
        for cc in w15.columns:
            if cc not in wh.columns:
                continue
            fb = wh[cc].reindex(hour_of).to_numpy()
            gap = w15[cc].isna().to_numpy() & ~pd.isna(fb)
            if gap.any():
                col = w15[cc].to_numpy(dtype=float, copy=True)
                col[gap] = fb[gap]
                w15[cc] = col
                filled += int(gap.sum())
        if filled:
            store.write_year_wide("price", "15min", year, w15, root)
            print(f"price/15min/{year}: 用小时价补了 {filled} 个 15 分钟点")


if __name__ == "__main__":
    build_gen()
    fill_price_gaps()
    store.write_manifest(DATA_DIR)
