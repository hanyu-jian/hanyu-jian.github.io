"""
Tokaj 五站「预测 → 报量 → 不平衡」回溯计算（复现 PV_Generation_Forecast_Test 工作簿里的公式）。

数据来源（都是布达佩斯当地时间、15 分钟、区间起点标签）：
  电站数据（在 vcom 仓库，用 --plant-dir 指向它的 checkout；本脚本只读，不复制进本仓库）
      <plant-dir>/data/production forecast/<年>/15min/<场站>.csv    乙方的发电量预测 I~N 六列，kWh
      <plant-dir>/data/theoretical production/<年>/15min/<场站>.csv  实测理论发电量 kWh（工作簿的 AH 列）
  价格（本仓库 data/）
      data/entsoe/15min/price.csv            HU 日前价 EUR/MWh（工作簿 P 列）
      data/enappsys/ID3/HU_<年>.csv     ID3 指数 EUR/MWh（工作簿 AA 列），只到 2026-08-30；之后用 --id3 FILE
      data/entsoe/raw/<年>/imbalance_price.csv           HU 不平衡价，15 分钟（2021~），福林；用 data/fx/MNB.csv 的 EUR 汇率折成 EUR/MWh（默认）
      data/entsoe/imbalance_price.csv        同一份数据的小时均值（--imbalance-source hourly 才用）
  可选（本仓库没有，有就给）
      --forecast-xlsx FILE            用工作簿（PV_Generation_Forecast_Test…xlsx）里的 I~N 六列当预测（乙方对 8 月的回算），
                                      实测仍用 vcom 的理论发电量。乙方 API 的预测只从 2026-09-24 起有，8 月只能这样回溯。
      --ida-prices FILE               列 Date,IDA1,IDA2,IDA3（EUR/MWh，15 分钟，区间起点，当地时间）→ V/W/X 列
      --imbalance-price-csv FILE      列 Date,price（EUR/MWh，15 分钟）→ 覆盖 A85（例如 MAVIR 官方的月度结算价）
      --id3 FILE                      Montel 导出的 ID3 指数 CSV（Date (CET) 带方括号、HU HUPX PRICE INDEX ID3、成交量；第二行是单位）→ AA 列
                                      （给了就用它，不再用 data/enappsys/ID3/HU_*.csv）
      --montel FILE                   Montel 导出的 CSV（Date (CET)、DA/IDA1~3 价格、IDA1~3 成交量、SYSTEM DIRECTION，15 分钟，
                                      第二行是单位）→ IDA1/2/3 价格（V/W/X）和系统方向（AJ，符号取反，见下）
      --system-direction FILE         列 Date 加 AJ（或 system_direction）：系统方向，15 分钟，区间起点，当地时间 → AJ 列

计算（每个 15 分钟，kWh / EUR），和工作簿一致：
    H = I                                   日前仓位
    S = J − H                               IDA1 成交量
    T = 0 若 K 空，否则 K − J               IDA2 成交量
    U = 0 若 L 空，否则 L − (J 若 K 空或为 0，否则 K)       IDA3 成交量
    Y = 0 若 M 空，否则 M − L               ID3 下午段（16:00~19:45）
    Z = 0 若 N 空，否则 N − (J 若 K 空或为 0，否则 K)（11:00~11:45）；12:00~15:45 为 N − L
    不平衡 AI = H+S+T+U+Y+Z − AH            （正 = 报多了/缺电，负 = 报少了/余电）
    收入：Q = P·H/1000，AB = V·S/1000，AC = W·T/1000，AD = X·U/1000，AE = AA·(Y+Z)/1000，AF = Q+AB+AC+AD+AE
    不平衡费用（和工作簿 Putnok / Szuhakálló II 两张表的公式逐字一致；用 2026-01~08 的 Putnok 表 22,924 个格子
        逐行核对过，AI、AF、费用 AQ、结果 AS 全部一致）：
        AM = (AJ>=0)·(−MIN(0,AI))·Pneg/1000，AN = (AJ<0)·(−MIN(0,AI))·Pneg/1000，
        AO = (AJ>=0)·(−MAX(0,AI))·Ppos/1000，AP = (AJ<0)·(−MAX(0,AI))·Ppos/1000，费用 AQ = AM+AN+AO+AP，结果 AS = AF + AQ
        （AJ 是系统方向。注意公式里只有一个负号：AQ 为正是收入、为负是成本。
          余电 AI<0：多出来的电按不平衡价卖给系统，价格为正时是收入；缺电 AI>0：缺的电按不平衡价买回，价格为正时是成本；价格为负时反过来。）
        四个条件互斥，每个格子恰好一列成立，所以总额与 AJ 无关，AJ 只决定数落在哪一列。
        AJ 缺失（本仓库没有这份数据）：Excel 会把空当成 0（落在 AM / AO 列），这里同样只算一次，
        AM~AP 留空，并在汇总里统计没有系统方向的格子数（cells_no_system_direction）。
        可用 --montel 或 --system-direction 提供系统方向。
        Montel 的 SYSTEM DIRECTION（MW）和工作簿 Putnok 的 AJ 符号相反（8 月 97.5% 的格子相反，取反后四列费用与 Excel
        只有 0.8% 的格子落在不同的列，总费用相同），所以读 Montel 时 AJ = −SYSTEM DIRECTION。
        Montel 里个别日子的 IDA1/IDA2 只有 00:00~00:45 四个格子（和工作簿一样是「残缺日」），整日按缺失处理。
    价格缺失按 0 计（和 Excel 的空单元格一样），但会在汇总里统计「没有价格覆盖的成交量」。
    实测 AH 缺失（或日前预测 I 缺失）的格子整格剔除，不参与任何汇总（工作簿里这类格子结果为 0）。

说明：最新的工作簿里 Putnok 和 Szuhakálló II 两张表的不平衡费用公式完全相同（上面那套）。
旧版本的这个脚本把默认模式的符号写反了（多乘了一个 −1，缺电算成正费用、余电算成负费用，结果 AS 比工作簿多出两倍的不平衡费用）；
已按工作簿修正，并加了用工作簿真实数值做的回归测试。--fee-mode legacy 保留作为兼容别名，数值和默认模式相同。

输出（--out，默认 data/tokaj/）：
    daily.csv     每个场站 × 每天的汇总
    monthly.csv   由 daily.csv 汇总
  同一场站同一天重算会覆盖，其它天保留。--detail DIR 另外写出逐 15 分钟的明细（不要提交）。

用法：
    python py/analysis/tokaj_imbalance_price_calculation.py --plant-dir ../vcom --start 2026-09-24 --end 2026-10-17
"""

import argparse
import os
import sys
from pathlib import Path

import numpy as np
import pandas as pd

BASE = Path(__file__).resolve().parent.parent.parent
DATA = BASE / "data"
SITES = ["Putnok", "Serenyfalva", "Sajokaza", "Szuhakálló 1", "Szuhakálló 2"]
FCST_LETTERS = ["I", "J", "K", "L", "M", "N"]
# A85（以及由它得到的 imbalance_price.csv）的 HU 列：2026-09-30 及以前是 HUF/MWh（几万量级），2026-10-01 起就是
# EUR/MWh（几百量级，不用再除汇率）。这个日期是从数据量级判断出来的，不是数据源的说明；可用 --imbalance-eur-from 修改。
IMBALANCE_EUR_FROM = "2026-10-01"
# Montel 里某个日子某个 IDA 价格只有这么多个格子以内，就当作残缺日整日留空（工作簿的做法；文件最后一天除外）
INCOMPLETE_DAY_MAX_CELLS = 8
FCST_COL = {  # vcom 里 production forecast 的列名 -> 模板列字母
    "Production fcst I (DA) [kWh]": "I", "Production fcst J (IDA1) [kWh]": "J",
    "Production fcst K (IDA2) [kWh]": "K", "Production fcst L (IDA3) [kWh]": "L",
    "Production fcst M (ID3 16-20h) [kWh]": "M", "Production fcst N (ID3 11-15h) [kWh]": "N",
}


# ───────────────────────── 核心计算（只依赖 DataFrame，和读文件无关）─────────────────────────

def compute(df, fee_mode="putnok"):
    """df：以 15 分钟起点（当地时间）为索引，列 I J K L M N（预测 kWh）、AH（实测 kWh）、
    P（日前价）、V W X（IDA1/2/3 价）、AA（ID3 价）、Pneg、Ppos（不平衡价，EUR/MWh）；
    AJ（系统方向）可选，缺失时费用只算一次（见模块说明）。fee_mode：'putnok'（默认，和工作簿一致）或 'legacy'
    （兼容别名，数值相同）。返回加上计算列的拷贝，列名沿用工作簿的字母。"""
    d = df.copy()
    for c in FCST_LETTERS + ["AH", "P", "V", "W", "X", "AA", "Pneg", "Ppos", "AJ"]:
        if c not in d:
            d[c] = np.nan
    hour = d.index.hour
    I, J, K, L, M, N = (d[c] for c in FCST_LETTERS)
    k_empty0 = K.isna() | (K == 0)                      # Excel 里 K=0 对空单元格也成立
    base_k = J.fillna(0).where(k_empty0, K)              # 「已交易头寸」：K 为 0/空时取 J

    d["H"] = I.fillna(0)
    d["S"] = J.fillna(0) - d["H"]
    d["T"] = (K - J.fillna(0)).where(K.notna(), 0.0)
    d["U"] = (L - base_k).where(L.notna(), 0.0)
    d["Y"] = (M - L.fillna(0)).where(M.notna() & (hour >= 16) & (hour <= 19), 0.0)
    z_early = N - base_k                                  # 11:00~11:45
    z_late = N - L.fillna(0)                              # 12:00~15:45
    d["Z"] = pd.Series(np.where(hour < 12, z_early, z_late), index=d.index).where(
        N.notna() & (hour >= 11) & (hour <= 15), 0.0)
    d["position"] = d[["H", "S", "T", "U", "Y", "Z"]].sum(axis=1)
    d["AI"] = d["position"] - d["AH"]

    f = lambda c: d[c].fillna(0)
    d["Q"] = f("P") * d["H"] / 1000
    d["AB"] = f("V") * d["S"] / 1000
    d["AC"] = f("W") * d["T"] / 1000
    d["AD"] = f("X") * d["U"] / 1000
    d["AE"] = f("AA") * (d["Y"] + d["Z"]) / 1000
    d["AF"] = d[["Q", "AB", "AC", "AD", "AE"]].sum(axis=1)

    if fee_mode == "legacy":
        d["AL"] = (-d["AI"] / 1000 * f("Pneg")).where(d["AI"] < 0, 0.0)   # 余电得钱
        d["AM"] = (-d["AI"] / 1000 * f("Ppos")).where(d["AI"] > 0, 0.0)   # 缺电付钱
        d["fee"] = d["AL"] + d["AM"]
    elif fee_mode == "putnok":
        ai = d["AI"].to_numpy()
        known = d["AJ"].notna().to_numpy()
        sd = d["AJ"].fillna(0).to_numpy()                      # Excel 把空的 AJ 当 0
        # 和工作簿一致：AM = (AJ>=0)*-MIN(0,AI)*AK/1000 …，只有一个负号。AQ 为正是收入，为负是成本。
        v_neg = -np.minimum(0.0, ai) / 1000 * f("Pneg").to_numpy() + 0.0      # 余电 AI<0
        v_pos = -np.maximum(0.0, ai) / 1000 * f("Ppos").to_numpy() + 0.0      # 缺电 AI>0
        parts = {
            "AM": np.where(sd >= 0, v_neg, 0.0),
            "AN": np.where(sd < 0, v_neg, 0.0),
            "AO": np.where(sd >= 0, v_pos, 0.0),
            "AP": np.where(sd < 0, v_pos, 0.0),
        }
        for k, v in parts.items():
            d[k] = np.where(known, v, np.nan)                  # 方向未知：这四列留空
        d["fee"] = v_neg + v_pos                               # 四个条件互斥，总额与 AJ 无关（AJ 缺失也只算一次）
        d["no_direction"] = ~known
    else:
        raise ValueError(f"fee_mode 只能是 putnok 或 legacy，收到 {fee_mode!r}")
    d["result"] = d["AF"] + d["fee"]
    d["valid"] = d["AH"].notna() & d["I"].notna()
    # 没有价格覆盖的成交量（价格缺失按 0 计，这里把它暴露出来）
    d["uncovered_kWh"] = (d["S"].abs() * d["V"].isna() + d["T"].abs() * d["W"].isna() + d["U"].abs() * d["X"].isna()
                          + (d["Y"] + d["Z"]).abs() * d["AA"].isna())
    return d


ADD = ["AH", "H", "position", "AI", "Q", "AB", "AC", "AD", "AE", "AF", "fee", "result", "uncovered_kWh"]


def summarize(d, freq="D"):
    """逐 15 分钟结果 -> 汇总。freq 'D' 按天，'M' 按月；只统计 valid 的格子。"""
    v = d[d["valid"]].copy()
    v["abs_imbalance"] = v["AI"].abs()
    v["Pneg_missing"] = v["Pneg"].isna() | v["Ppos"].isna()
    v["DA_missing"] = v["P"].isna()
    v["Pneg_zero"] = v["Pneg"] == 0          # 恰好为 0 的不平衡价，很可能是缺失被记成了 0
    v["no_direction"] = v["no_direction"] if "no_direction" in v else False
    g = v.groupby(v.index.to_period(freq))
    out = pd.DataFrame({
        "cells": g.size(),
        "actual_kWh": g["AH"].sum(),
        "da_position_kWh": g["H"].sum(),
        "final_position_kWh": g["position"].sum(),
        "imbalance_net_kWh": g["AI"].sum(),
        "imbalance_abs_kWh": g["abs_imbalance"].sum(),
        "rev_da_EUR": g["Q"].sum(),
        "rev_ida1_EUR": g["AB"].sum(),
        "rev_ida2_EUR": g["AC"].sum(),
        "rev_ida3_EUR": g["AD"].sum(),
        "rev_id3_EUR": g["AE"].sum(),
        "rev_before_imbalance_EUR": g["AF"].sum(),
        "imbalance_fee_EUR": g["fee"].sum(),
        "result_EUR": g["result"].sum(),
        "uncovered_trade_kWh": g["uncovered_kWh"].sum(),
        "cells_no_da_price": g["DA_missing"].sum(),
        "cells_no_imbalance_price": g["Pneg_missing"].sum(),
        "cells_zero_imbalance_price": g["Pneg_zero"].sum(),
        "cells_no_system_direction": g["no_direction"].sum(),
    })
    return add_ratios(out)


def add_ratios(out):
    o = out.copy()
    a = o["actual_kWh"].replace(0, np.nan)
    o["imbalance_abs_pct_of_actual"] = o["imbalance_abs_kWh"] / a * 100
    o["imbalance_fee_EUR_per_MWh"] = o["imbalance_fee_EUR"] / a * 1000
    o["result_EUR_per_MWh"] = o["result_EUR"] / a * 1000
    return o


# ───────────────────────── 读数据 ─────────────────────────

def load_site(plant_dir, site):
    """预测 I~N 和实测 AH（kWh）。"""
    def cat(sub, glob_name):
        files = sorted((Path(plant_dir) / "data" / sub).glob(f"*/15min/{glob_name}"))
        if not files:
            raise FileNotFoundError(f"{plant_dir}/data/{sub}/*/15min/{glob_name} 不存在")
        x = pd.concat(pd.read_csv(f, index_col=0, parse_dates=True, encoding="utf-8-sig") for f in files).sort_index()
        return x[~x.index.duplicated(keep="last")]
    fc = cat("production forecast", f"{site}.csv").rename(columns=FCST_COL)[FCST_LETTERS]
    ac = cat("theoretical production", f"{site}.csv")["Theoretical production [kWh]"].rename("AH")
    return fc.join(ac, how="outer")


XLSX_SHEET = {"Putnok": "Putnok", "Serenyfalva": "Serényfalva", "Sajokaza": "Sajókaza",
              "Szuhakálló 1": "Szuhakálló I", "Szuhakálló 2": "Szuhakálló II"}


def load_forecast_xlsx(path, site):
    """从工作簿读某个场站的预测 I~N（kWh，15 分钟，当地时间区间起点）。读的是 Excel 缓存的数值，不是公式。
    A 列是时间（第 5 行起），读到第一个不是时间的行为止（后面是 Total 等汇总行）。"""
    import datetime as dt
    import openpyxl
    wb = openpyxl.load_workbook(path, data_only=True, read_only=True)
    ws = wb[XLSX_SHEET[site]]
    idx, vals = [], []
    for r in ws.iter_rows(min_row=5, min_col=1, max_col=14, values_only=True):
        if not isinstance(r[0], dt.datetime):
            break
        idx.append(pd.Timestamp(r[0]).round("min"))
        vals.append(r[8:14])                                        # I~N = 第 9~14 列
    wb.close()
    fc = pd.DataFrame(vals, index=pd.DatetimeIndex(idx), columns=FCST_LETTERS).apply(pd.to_numeric, errors="coerce")
    return fc[~fc.index.duplicated(keep="first")]


def _find_col(cols, *words):
    for c in cols:
        if all(w.lower() in str(c).lower() for w in words):
            return c
    raise KeyError(f"Montel 文件里找不到包含 {words} 的列，实际列名: {list(cols)}")


def load_montel(path, quiet=False):
    """读 Montel 导出的 CSV，返回以当地时间（区间起点）为索引的表：
    V/W/X = IDA1/2/3 价格（EUR/MWh），AJ = −SYSTEM DIRECTION（MW，符号取反，见模块说明），
    DA = Montel 的日前价（只用来核对），VOL1/2/3 = IDA 成交量（MW，目前不参与计算）。"""
    m = pd.read_csv(path, skiprows=[1], encoding="utf-8-sig")        # 第 2 行是单位
    date = m.columns[0]
    out = pd.DataFrame({
        "Date": pd.to_datetime(m[date], format="%d/%m/%Y %H:%M"),
        "DA": m[_find_col(m.columns, "DA", "price")],
        "V": m[_find_col(m.columns, "IDA1", "price")], "W": m[_find_col(m.columns, "IDA2", "price")],
        "X": m[_find_col(m.columns, "IDA3", "price")],
        "VOL1": m[_find_col(m.columns, "IDA1", "volume")], "VOL2": m[_find_col(m.columns, "IDA2", "volume")],
        "VOL3": m[_find_col(m.columns, "IDA3", "volume")],
        "AJ": -pd.to_numeric(m[_find_col(m.columns, "system", "direction")], errors="coerce"),
    }).drop_duplicates("Date", keep="first").set_index("Date").sort_index()
    out = out.apply(pd.to_numeric, errors="coerce")
    last_day = out.index.max().normalize()
    day = out.index.normalize()
    for c in ("V", "W", "X"):
        n = out[c].notna().groupby(day).transform("sum")
        bad = (n > 0) & (n <= INCOMPLETE_DAY_MAX_CELLS) & (day != last_day)
        if bad.any() and not quiet:
            days = sorted({d.strftime("%Y-%m-%d") for d in day[bad]})
            print(f"提示：Montel {c} 有 {len(days)} 个残缺日（每天只有 {INCOMPLETE_DAY_MAX_CELLS} 个格子以内）按缺失处理: "
                  f"{', '.join(days[:6])}{' ...' if len(days) > 6 else ''}", file=sys.stderr)
        out.loc[bad, c] = np.nan
    return out


def load_montel_id3(path):
    """读 Montel 导出的 ID3 指数 CSV，返回 AA（EUR/MWh，当地时间区间起点）。时间戳形如 [01/01/2026 00:00]。"""
    m = pd.read_csv(path, skiprows=[1], encoding="utf-8-sig")        # 第 2 行是单位
    price = _find_col(m.columns, "ID3", "price")
    date = pd.to_datetime(m[m.columns[0]].astype(str).str.strip().str.strip("[]"), format="%d/%m/%Y %H:%M")
    s = pd.Series(pd.to_numeric(m[price], errors="coerce").to_numpy(), index=date, name="AA")
    return s[~s.index.duplicated(keep="first")].sort_index()


def load_prices(data_dir=DATA, ida_csv=None, imb_csv=None, fx_lag_days=1, eur_from=IMBALANCE_EUR_FROM,
                imb_source="raw", sd_csv=None, sd_sign=1, montel_csv=None, id3_csv=None):
    """返回 15 分钟价格表：P（日前）、AA（ID3）、V/W/X（IDA，没给则空）、Pneg/Ppos（不平衡价 EUR/MWh）。"""
    data_dir = Path(data_dir)
    da = pd.read_csv(data_dir / "entsoe" / "15min" / "price.csv", usecols=["Date", "HU"])
    da["Date"] = pd.to_datetime(da["Date"], format="%Y/%m/%d %H:%M")
    da = da.drop_duplicates("Date", keep="first").set_index("Date")["HU"].rename("P")

    montel = load_montel(montel_csv) if montel_csv else None
    id3 = load_montel_id3(id3_csv) if id3_csv else None
    p = da.to_frame()
    for extra in (montel, id3):                                # Montel 的文件可能比仓库的价格新，时间轴取并集
        if extra is not None:
            p = p.reindex(p.index.union(extra.index))
    if montel is not None:
        p["P"] = p["P"].combine_first(montel["DA"])             # 仓库日前价没有的时段用 Montel 的补（两者逐格相同）
    it_paths = sorted((data_dir / "enappsys" / "ID3").glob("HU_*.csv"))
    if it_paths:
        it = pd.concat([pd.read_csv(f, sep="\t", usecols=["Date", "ID3"]) for f in it_paths])
        it["Date"] = pd.to_datetime(it["Date"], format="%d/%m/%Y %H:%M")
        p["AA"] = it.drop_duplicates("Date", keep="first").set_index("Date")["ID3"]
    else:
        p["AA"] = np.nan
    if id3 is not None:
        p["AA"] = id3
    for c in ("V", "W", "X"):
        p[c] = np.nan
    if montel is not None:
        for c in ("V", "W", "X"):
            p[c] = montel[c]
    if ida_csv:
        x = pd.read_csv(ida_csv, parse_dates=["Date"]).drop_duplicates("Date", keep="first").set_index("Date")
        for src, dst in (("IDA1", "V"), ("IDA2", "W"), ("IDA3", "X")):
            if src in x:
                p[dst] = x[src]

    if imb_csv:
        x = pd.read_csv(imb_csv, parse_dates=["Date"]).drop_duplicates("Date", keep="first").set_index("Date")
        p["Pneg"] = x["price"]
    else:
        raw_files = sorted((data_dir / "entsoe" / "raw").glob("*/imbalance_price.csv")) if imb_source == "raw" else []
        if raw_files:                                                                      # 15 分钟，福林
            parts = []
            for f in raw_files:
                x = pd.read_csv(f, usecols=["Date", "HU"])
                x["Date"] = pd.to_datetime(x["Date"], format="%Y/%m/%d %H:%M")
                parts.append(x)
            huf = pd.concat(parts).drop_duplicates("Date", keep="last").set_index("Date")["HU"].sort_index()   # 回拨日重复的 02:00 取第二遍（与之前一致）
            step = None
        else:                                                                              # 小时，福林
            if imb_source == "raw":
                print("提示：没找到 data/entsoe/raw/*/imbalance_price.csv，改用小时价 data/entsoe/imbalance_price.csv", file=sys.stderr)
            ib = pd.read_csv(data_dir / "entsoe" / "imbalance_price.csv", usecols=["Date", "HU"])
            ib["Date"] = pd.to_datetime(ib["Date"], format="%Y/%m/%d %H:%M")
            huf = ib.drop_duplicates("Date", keep="first").set_index("Date")["HU"]
            step = "1h"
        fx = pd.read_csv(data_dir / "fx" / "MNB.csv", usecols=["Date", "EUR"])
        fx["Date"] = pd.to_datetime(fx["Date"], format="%Y/%m/%d")
        fx = fx.drop_duplicates("Date").set_index("Date")["EUR"]                         # HUF per EUR，工作日
        day = huf.index.normalize() - pd.Timedelta(days=fx_lag_days)
        rate = fx.sort_index().reindex(day, method="ffill").to_numpy()                   # T-1 的最近一个工作日汇率
        eur = (huf / rate).rename("Pneg")
        if eur_from:
            native = huf.index >= pd.Timestamp(eur_from)                               # 这些时段本来就是 EUR/MWh
            eur = eur.where(~native, huf)
        p["Pneg"] = eur.reindex(p.index.floor(step) if step else p.index).to_numpy()   # 小时价展开到 15 分钟
    p["Ppos"] = p["Pneg"]
    p["AJ"] = np.nan                                                                   # 系统方向，没给就留空
    if sd_csv:
        x = pd.read_csv(sd_csv, parse_dates=["Date"]).drop_duplicates("Date", keep="first").set_index("Date")
        col = "AJ" if "AJ" in x else "system_direction"
        p["AJ"] = x[col] * sd_sign
    elif montel is not None:
        p["AJ"] = montel["AJ"]
    return p


def run_site(plant_dir, site, prices, start=None, end=None, fee_mode="putnok", forecast_xlsx=None):
    x = load_site(plant_dir, site)
    if forecast_xlsx:                                       # 预测换成工作簿里的（实测 AH 仍是 vcom 的）
        x = load_forecast_xlsx(forecast_xlsx, site).join(x["AH"], how="left")
    x = x.join(prices, how="left")
    if start:
        x = x[x.index >= pd.Timestamp(start)]
    if end:
        x = x[x.index < pd.Timestamp(end) + pd.Timedelta(days=1)]
    return compute(x, fee_mode)


# ───────────────────────── 命令行 ─────────────────────────

def main():
    ap = argparse.ArgumentParser(description="Tokaj 五站预测→报量→不平衡回溯")
    ap.add_argument("--plant-dir", default=os.environ.get("TOKAJ_PLANT_DIR", str(BASE.parent / "vcom")),
                    help="vcom 仓库的 checkout 路径（环境变量 TOKAJ_PLANT_DIR，默认 ../vcom）")
    ap.add_argument("--start", help="起始日期 YYYY-MM-DD（含）")
    ap.add_argument("--end", help="结束日期 YYYY-MM-DD（含）")
    ap.add_argument("--sites", nargs="+", choices=SITES, default=SITES)
    ap.add_argument("--ida-prices", help="CSV：Date,IDA1,IDA2,IDA3（EUR/MWh，15 分钟，区间起点，当地时间）")
    ap.add_argument("--imbalance-price-csv", help="CSV：Date,price（EUR/MWh，15 分钟），覆盖仓库里的小时价")
    ap.add_argument("--imbalance-eur-from", default=IMBALANCE_EUR_FROM,
                    help="仓库里的 HU 不平衡价从这一天起已经是 EUR/MWh（不再除汇率），默认 %(default)s；留空表示全部按 HUF 折算")
    ap.add_argument("--imbalance-source", choices=["raw", "hourly"], default="raw",
                    help="不平衡价来源：raw = data/entsoe/raw/*/imbalance_price.csv（15 分钟，默认）；hourly = data/entsoe/imbalance_price.csv（小时）")
    ap.add_argument("--forecast-xlsx", help="工作簿路径：用它的 I~N 六列当预测（8 月回溯用）；实测仍用 vcom 的理论发电量")
    ap.add_argument("--id3", help="Montel 导出的 ID3 指数 CSV（给了就用它，不再用 data/enappsys/ID3/HU_*.csv）")
    ap.add_argument("--montel", help="Montel 导出的 CSV（IDA1/2/3 价格、成交量、SYSTEM DIRECTION；SYSTEM DIRECTION 会取反当 AJ）")
    ap.add_argument("--system-direction-sign", type=int, choices=[1, -1], default=1,
                    help="--system-direction 文件的符号：1 = 原样当 AJ（默认），-1 = 取反")
    ap.add_argument("--system-direction", help="CSV：Date 加 AJ（或 system_direction），15 分钟，区间起点，当地时间")
    ap.add_argument("--fee-mode", choices=["putnok", "legacy"], default="putnok",
                    help="putnok = Putnok 表的不平衡费用公式（默认，五站统一）；legacy = 另外四张旧表的写法（符号相反）")
    ap.add_argument("--out", default=str(DATA / "tokaj"), help="输出目录（默认 data/tokaj）")
    ap.add_argument("--detail", help="另外把逐 15 分钟明细写到这个目录（不要提交）")
    args = ap.parse_args()

    prices = load_prices(ida_csv=args.ida_prices, imb_csv=args.imbalance_price_csv, eur_from=args.imbalance_eur_from or None,
                          imb_source=args.imbalance_source, sd_csv=args.system_direction,
                          sd_sign=args.system_direction_sign, montel_csv=args.montel, id3_csv=args.id3)
    for name, col in (("IDA1/2/3 价格", "V"), ("ID3 指数", "AA")):
        if args.start and prices[col].loc[args.start:args.end].isna().all():
            print(f"提示：这段时间没有 {name}，相关成交量的收入按 0 计（汇总里的 uncovered_trade_kWh 是没有价格覆盖的成交量）")

    daily = []
    for site in args.sites:
        d = run_site(args.plant_dir, site, prices, args.start, args.end, args.fee_mode, args.forecast_xlsx)
        s = summarize(d, "D")
        s.insert(0, "site", site)
        s.index = s.index.to_timestamp()
        s.index.name = "date"
        daily.append(s.reset_index())
        if args.detail:
            Path(args.detail).mkdir(parents=True, exist_ok=True)
            d.to_csv(Path(args.detail) / f"{site}.csv", encoding="utf-8-sig")
        print(f"[{site}] {len(s)} 天，实测 {s.actual_kWh.sum():,.0f} kWh，"
              f"不平衡费用 {s.imbalance_fee_EUR.sum():,.0f} EUR，结果 {s.result_EUR.sum():,.0f} EUR")
    new = pd.concat(daily, ignore_index=True)

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    f_daily = out / "daily.csv"
    if f_daily.exists():
        old = pd.read_csv(f_daily, parse_dates=["date"])
        key = set(zip(new["site"], new["date"]))
        old = old[[k not in key for k in zip(old["site"], old["date"])]]
        new = pd.concat([old, new], ignore_index=True)
    new = new.sort_values(["site", "date"]).reset_index(drop=True)
    cols = [c for c in new.columns if c not in ("imbalance_abs_pct_of_actual", "imbalance_fee_EUR_per_MWh", "result_EUR_per_MWh")]
    new = add_ratios(new[cols])
    num = new.select_dtypes("number").columns
    new[num] = new[num].round(4)
    new.to_csv(f_daily, index=False, encoding="utf-8-sig")

    add_cols = [c for c in new.columns if c not in ("site", "date", "imbalance_abs_pct_of_actual",
                                                    "imbalance_fee_EUR_per_MWh", "result_EUR_per_MWh")]
    m = new.assign(month=new["date"].dt.to_period("M")).groupby(["site", "month"])[add_cols].sum().reset_index()
    m["month"] = m["month"].astype(str)
    add_ratios(m).round(4).to_csv(out / "monthly.csv", index=False, encoding="utf-8-sig")
    print(f"已写入 {f_daily} 和 {out / 'monthly.csv'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
