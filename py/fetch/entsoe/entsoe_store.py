"""ENTSO-E 数据的落盘布局（所有抓取 / 构建 / 分析脚本都通过这个模块读写，不要自己拼路径）。

    data/entsoe/<种类>/<国家>/<精度>/<国家>_<年>.csv        精度 = 15min | hourly

    price            日前价      Date, Price (EUR/MWh)
    load             负荷        Date, Load (MW)
    solar / wind     光伏 / 风电 Date, Solar (MW) / Wind (MW)
    imbalance_price  不平衡价    Date, Imbalance price   （HU 在 2026-09-30 及以前为 HUF/MWh，之后 EUR/MWh，其他国家 EUR/MWh）
    generation       分技术发电  Date, category, value   （长表）
    afrr/<国家>/<up|down>/<精度>/   aFRR 容量（fetch_afrr_capacity.py 自己写，布局相同，多一层方向）
    capacity/capacity.csv           装机容量（不是时间序列，不分国家）
    wide/<种类>/<精度>/<种类>_<年>.csv   派生缓存：把各国文件按年拼成宽表（Date,AT,BG,…），前端优先读它（write_manifest 时自动更新，可随时由各国文件重新生成）

时间：沿用现在的时间轴——CET/CEST（Europe/Brussels）当地时间，和 ENTSO-E 网站一致，各国在同一条时间轴上可以直接横向对比；
写成带偏移量的 ISO 格式 "YYYY-MM-DDTHH:MM+02:00"（夏令时 +02:00，冬令时 +01:00）。
冬夏令时不做任何特殊处理，数据是什么就存什么：回拨日当地 02:00~02:59 出现两遍，两遍都保留，
靠偏移量区分（"2026-10-25T02:00+02:00" 和 "2026-10-25T02:00+01:00"）；跳时那天缺的那一小时没有数据，不补。
文件里的行按真实时间先后排（偏移量不同的两遍不能按字符串排序）；文件按标签的年份（当地年）分。
hourly = 对应 15min 的整小时均值（按真实时刻分小时，回拨日重复的两个小时各算各的）；每个文件只含非空行。
页面看到的仍是原来的 "YYYY/M/D H:MM" 当地时间标签（html/entsoe-data.js 直接由这个字符串拼出，不做时区计算）。

读写以"一年的宽表"为单位（read_year_wide / write_year_wide）：index = 时间字符串，columns = 国家代码。
"""
from __future__ import annotations

import json
from pathlib import Path

import pandas as pd

ROOT = Path("data/entsoe")
RESOLUTIONS = ("15min", "hourly")

VALUE_COL = {
    "price":           "Price (EUR/MWh)",
    "load":            "Load (MW)",
    "solar":           "Solar (MW)",
    "wind":            "Wind (MW)",
    "imbalance_price": "Imbalance price",
}
GEN_COLUMNS = ["Date", "category", "value"]
MANIFEST = "manifest.json"
TZ = "Europe/Brussels"


def fmt_local(index_utc) -> list[str]:
    """抓取得到的 UTC 时间（naive DatetimeIndex，值就是 UTC）→ 当地时间带偏移量 "2026-10-25T02:00+02:00"。"""
    idx = pd.DatetimeIndex(index_utc).tz_localize("UTC").tz_convert(TZ)
    return [t.isoformat(timespec="minutes") for t in idx]


def label_year(label: str) -> int:
    """'2026-01-01T00:00+01:00' → 2026（当地年）"""
    return int(str(label)[:4])


def instants(labels) -> pd.DatetimeIndex:
    """带偏移量的标签 → 真实时刻（UTC，带时区），用来排序 / 对齐。"""
    return pd.DatetimeIndex(pd.to_datetime(pd.Series(list(labels)), utc=True))


def sort_labels(df: pd.DataFrame) -> pd.DataFrame:
    """行按真实时间先后排（稳定排序）。"""
    import numpy as np
    return df.iloc[np.argsort(instants(df.index).asi8, kind="stable")]


def series_path(kind: str, cc: str, res: str, year: int, root: Path = ROOT) -> Path:
    return Path(root) / kind / cc / res / f"{cc}_{int(year)}.csv"


def generation_path(cc: str, res: str, year: int, root: Path = ROOT) -> Path:
    return Path(root) / "generation" / cc / res / f"{cc}_{int(year)}.csv"


def _check(kind: str, res: str) -> None:
    if kind not in VALUE_COL:
        raise ValueError(f"未知种类 {kind!r}，可选 {sorted(VALUE_COL)}")
    if res not in RESOLUTIONS:
        raise ValueError(f"未知精度 {res!r}，可选 {RESOLUTIONS}")


def countries(kind: str, root: Path = ROOT) -> list[str]:
    d = Path(root) / kind
    return sorted(p.name for p in d.iterdir() if p.is_dir()) if d.is_dir() else []


def years(kind: str, res: str, root: Path = ROOT) -> list[int]:
    """某个种类 + 精度下已有数据的年份（所有国家的并集）。"""
    out = set()
    for f in (Path(root) / kind).glob(f"*/{res}/*_*.csv"):
        try:
            out.add(int(f.stem.rsplit("_", 1)[1]))
        except ValueError:
            pass
    return sorted(out)


def read_year_wide(kind: str, res: str, year: int, root: Path = ROOT,
                   countries_: list[str] | None = None) -> pd.DataFrame | None:
    """读一年的宽表（所有国家，或 countries_ 指定的）；没有任何文件返回 None。"""
    _check(kind, res)
    cols: dict[str, pd.Series] = {}
    for cc in countries_ or countries(kind, root):
        p = series_path(kind, cc, res, year, root)
        if not p.exists():
            continue
        df = pd.read_csv(p, dtype={0: str}, float_precision="round_trip")
        if df.empty:
            continue
        cols[cc] = pd.Series(pd.to_numeric(df.iloc[:, 1], errors="coerce").to_numpy(), index=df.iloc[:, 0].astype(str))
    if not cols:
        return None
    wide = sort_labels(pd.DataFrame(cols).sort_index(axis=1))
    wide.index.name = "Date"
    return wide


def write_year_wide(kind: str, res: str, year: int, df: pd.DataFrame, root: Path = ROOT) -> list[Path]:
    """把一年的宽表按国家拆开写（只写非空行）；只动 df 里有的国家（列）。返回写过的文件。"""
    _check(kind, res)
    labels = pd.Series([str(x) for x in df.index])
    written = []
    for cc in df.columns:
        vals = pd.to_numeric(df[cc], errors="coerce").to_numpy()
        keep = ~pd.isna(vals)
        if not keep.any():                       # 这个国家这一年没有任何数值：不建空文件
            continue
        out = pd.DataFrame({"Date": labels[keep].to_numpy(), VALUE_COL[kind]: vals[keep]})
        out = out.iloc[instants(out["Date"]).asi8.argsort(kind="stable")]
        p = series_path(kind, str(cc), res, year, root)
        p.parent.mkdir(parents=True, exist_ok=True)
        out.to_csv(p, index=False)
        written.append(p)
    return written


def merge_wide(kind: str, res: str, new_df: pd.DataFrame, root: Path = ROOT, decimals: int = 6) -> list[Path]:
    """把新数据并入已有文件：同一时间点新值覆盖旧值，新值为空则保留旧值。new_df 的 index 是带偏移量的当地时间字符串，columns 是国家。"""
    _check(kind, res)
    new_df = new_df.copy()
    new_df.index = pd.Index([str(x) for x in new_df.index], name="Date")
    yrs = pd.Series([label_year(x) for x in new_df.index])
    written: list[Path] = []
    for y in sorted(yrs.unique()):
        part = new_df[(yrs == y).to_numpy()].apply(pd.to_numeric, errors="coerce").round(decimals)
        old = read_year_wide(kind, res, int(y), root)
        if old is not None:
            cols = old.columns.union(part.columns)
            old, part = old.reindex(columns=cols), part.reindex(columns=cols)
            part = part.combine_first(old)                  # 新值优先，新值为空用旧值
        written += write_year_wide(kind, res, int(y), sort_labels(part), root)
    return written


def read_wide(kind: str, res: str, root: Path = ROOT, since_year: int | None = None) -> pd.DataFrame:
    """所有年份拼成一张宽表（给分析 / 构建脚本用）。index 是带偏移量的时间字符串，按真实时间先后。"""
    parts = [read_year_wide(kind, res, y, root) for y in years(kind, res, root) if since_year is None or y >= since_year]
    parts = [p for p in parts if p is not None]
    return sort_labels(pd.concat(parts).sort_index(axis=1)) if parts else pd.DataFrame()


def to_local_naive(df: pd.DataFrame) -> pd.DataFrame:
    """index 从带偏移量的字符串变成 naive 的当地墙钟 DatetimeIndex（回拨日 02:00~02:59 会出现两遍，需要的话先自己处理）。"""
    out = df.copy()
    out.index = pd.DatetimeIndex(instants(out.index)).tz_convert(TZ).tz_localize(None)
    out.index.name = "Date"
    return out


# ── 发电（长表）──────────────────────────────────────────────────────────

def read_generation(cc: str, res: str, year: int, root: Path = ROOT) -> pd.DataFrame | None:
    p = generation_path(cc, res, year, root)
    if not p.exists():
        return None
    df = pd.read_csv(p, float_precision="round_trip")      # 默认的快速解析会让个别值偏 1 个最小精度单位
    df["value"] = pd.to_numeric(df["value"], errors="coerce")
    return df


def write_generation(cc: str, res: str, year: int, df: pd.DataFrame, root: Path = ROOT) -> Path:
    p = generation_path(cc, res, year, root)
    p.parent.mkdir(parents=True, exist_ok=True)
    df[GEN_COLUMNS].to_csv(p, index=False)
    return p


def merge_generation(cc: str, res: str, new_rows: pd.DataFrame, root: Path = ROOT) -> list[Path]:
    """new_rows: Date, category, value。按 (Date, category) 去重，新值覆盖旧值。"""
    new_rows = new_rows[GEN_COLUMNS].copy()
    new_rows["value"] = pd.to_numeric(new_rows["value"], errors="coerce")
    yrs = new_rows["Date"].map(label_year)
    written = []
    for y in sorted(yrs.unique()):
        part = new_rows[yrs == y]
        old = read_generation(cc, res, int(y), root)
        if old is not None:
            part = pd.concat([old[GEN_COLUMNS], part]).drop_duplicates(subset=["Date", "category"], keep="last")
        part = part.assign(_t=instants(part["Date"]).asi8).sort_values(["_t", "category"], kind="stable").drop(columns="_t")
        written.append(write_generation(cc, res, int(y), part, root))
    return written


# ── 宽表缓存：前端一次读一张按年的宽表，不用把 13 个国家的几十个小文件拼起来 ─────────────

WIDE = "wide"


def wide_path(kind: str, res: str, year: int, root: Path = ROOT) -> Path:
    return Path(root) / WIDE / kind / res / f"{kind}_{int(year)}.csv"


def build_wide(root: Path = ROOT) -> int:
    """由各国文件生成 data/entsoe/wide/<种类>/<精度>/<种类>_<年>.csv（Date,AT,BG,...，只含有数据的行）。
    这只是"按国家拆开的文件"的派生缓存，给前端加载用（请求少、不用在浏览器里拼表）；内容没变的文件不重写。返回写了几个文件。"""
    n = 0
    for kind in VALUE_COL:
        for res in RESOLUTIONS:
            # 列 = 这个种类 / 精度下所有有文件的国家（各年一致，和清单里的国家列表对得上；某年没有数据的国家整列为空）
            ccs = sorted(cc for cc in countries(kind, root) if any((Path(root) / kind / cc / res).glob(f"{cc}_*.csv")))
            for y in years(kind, res, root):
                df = read_year_wide(kind, res, y, root)
                if df is None:
                    continue
                text = df.reindex(columns=ccs).to_csv(index_label="Date")
                p = wide_path(kind, res, y, root)
                if p.exists() and p.read_text(encoding="utf-8") == text:
                    continue
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_text(text, encoding="utf-8")
                n += 1
    return n


# ── 清单：前端加载层靠它知道每个种类有哪些国家 / 年份（避免大量 404 探测）────────────

def build_manifest(root: Path = ROOT) -> dict:
    """{"price": {"15min": {"AT": [2024, 2025, 2026], ...}, "hourly": {...}}, ..., "generation": {...},
        "wide": {"price": {"15min": [2024, 2025, 2026], ...}, ...}}"""
    out: dict = {}
    for kind in [*VALUE_COL, "generation"]:
        out[kind] = {}
        for res in RESOLUTIONS:
            per_cc = {}
            for cc in countries(kind, root):
                ys = sorted(int(f.stem.rsplit("_", 1)[1]) for f in (Path(root) / kind / cc / res).glob(f"{cc}_*.csv"))
                if ys:
                    per_cc[cc] = ys
            out[kind][res] = per_cc
    out[WIDE] = {}
    for kind in VALUE_COL:
        out[WIDE][kind] = {}
        for res in RESOLUTIONS:
            ys = sorted(int(f.stem.rsplit("_", 1)[1]) for f in (Path(root) / WIDE / kind / res).glob(f"{kind}_*.csv"))
            if ys:
                out[WIDE][kind][res] = ys
    return out


def write_manifest(root: Path = ROOT) -> Path:
    """每次抓取 / 构建结束后调用：先更新宽表缓存，再写清单。"""
    build_wide(root)
    p = Path(root) / MANIFEST
    p.write_text(json.dumps(build_manifest(root), separators=(",", ":"), sort_keys=True) + "\n", encoding="utf-8")
    return p


def redact(text) -> str:
    """日志里不能出现 API 密钥：requests 的异常信息带完整网址（含 securityToken=…），打印前先遮掉。"""
    import re
    return re.sub(r"(?i)(securityToken=)[^&\s'\"]+", r"\1***", str(text))
