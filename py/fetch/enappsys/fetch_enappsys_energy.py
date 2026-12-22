#!/usr/bin/env python3
"""
EnAppSys 下载脚本 — HU 平衡能量激活（aFRR / mFRR 的激活价格 + 激活量，上调 / 下调，15min）
- 与 fetch_enappsys_ida.py 同样用 Montel 官方 Python 包 enappsys（Chart API），凭证只从环境变量读取：
  ENAPPSYS_USER，以及 ENAPPSYS_PASS（或 ENAPPSYS_SECRET）
- Chart 代码（CODE）写在文件顶部：hu/elec/balancing/nivanalysis/version3，也可用环境变量 ENAPPSYS_ENERGY_CODE 覆盖。
  CODE 为空时抓取直接跳过（退出码 0，不影响同一个 poller 任务里的 IDA / ID3）
- 列名原样保留（带单位），和 data/enappsys/IDA 一样；按时间合并进 data/enappsys/ENERGY/HU_<年>.csv。
  文件里固定这 8 列（和历史 Excel 一样）：MFRR / AFRR ACTIVATED PRICE (UP / DOWN)、AFRR / MFRR (UP / DOWN) 量。
  HU 接口（nivanalysis/version3，2026-10 起 PICASSO）只取 PICASSO 的 aFRR 四列，并放进同一套 8 列：
    CBMP UP / DOWN (PICASSO) → AFRR ACTIVATED PRICE (UP / DOWN)，AFRR UP / DOWN (PICASSO) → AFRR (UP / DOWN)（mFRR 列留空）
  已存在的文件里单独的 PICASSO 列也会在下一次写入时并进这 8 列并去掉（fold_picasso）
  时间列 datetime 请求 time_zone=CET（RO 为 EET），文件里存带偏移的 ISO 时间（如 2026-10-25T02:15:00+01:00），无歧义。
  只保留上面这些列（select_columns，按名字对应，缺列直接报错）。
  含义：价格 0 = 该 15 分钟没有激活；下调量为负数（页面里取绝对值）；历史列里 aFRR 量 2026-10 起没有，留空；PICASSO 列从 2026-10 起有。
- 罗马尼亚：--country RO，Chart 代码 ro/elec/balancing/nivanalysis/version2（环境变量 ENAPPSYS_ENERGY_CODE_RO 可覆盖），
  没有加入 PICASSO，所以一直用 Excel 的那 8 列（价格已是 EUR），写 data/enappsys/ENERGY/RO_<年>.csv，时区 EET
- 模式：
    --days-back 3            取 [今天-3 天, 明天)（默认，每次更新用，覆盖事后修正）
    --start/--end YYYY-MM-DD 补数：指定起止日期（含 start，不含 end；过大会由官方包自动分段）
    --legacy --start 2026-01-01        （--code 可覆盖，默认 hu/elec/balancing/nivanalysis/pre）
                             用 PICASSO 之前的 Chart 代码经 API 补历史（列同 Excel 的 8 列），按列合并，和 PICASSO 列、每小时更新互不影响
    --import-csv FILE        不联网：把同格式的 CSV（如仓库里已转好的历史 HU_2026.csv）按列合并进 --out-dir（服务器补历史用）
    --import-xlsx FILE       不联网：把 EnAppSys 导出的 Excel（两行表头：名称 / 单位，时间 [dd/mm/YYYY HH:MM]）
                             转成上面的格式写进 --out-dir（一次性导入历史数据用，秋季回拨那天的两遍 02:xx 按先后区分）
"""

import argparse
import os
import sys
import time
from datetime import date, datetime, timedelta
from pathlib import Path

import pandas as pd

from fetch_enappsys_ida import TIME_COL, to_frame

CODE = os.environ.get("ENAPPSYS_ENERGY_CODE") or "hu/elec/balancing/nivanalysis/version3"
CODE_LEGACY = os.environ.get("ENAPPSYS_ENERGY_LEGACY_CODE") or "hu/elec/balancing/nivanalysis/pre"     # PICASSO 之前（2026-10 前）的 Chart 代码，只用于 --legacy 补历史；也可用 --code 直接给
CODE_RO = os.environ.get("ENAPPSYS_ENERGY_CODE_RO") or "ro/elec/balancing/nivanalysis/version2"      # 罗马尼亚没有加入 PICASSO，一直是同一套 8 列（KEEP_XLSX），时区 EET
# 国家 → (Chart 代码, 保留的列, 请求时区, 输出文件前缀)；HU 的 --legacy 另用 CODE_LEGACY
COUNTRIES = {"HU": ("CODE", "KEEP", "CET"), "RO": ("CODE_RO", "KEEP_XLSX", "EET")}
OUT_DIR_DEFAULT = Path("data/enappsys/ENERGY")
LOCAL_TZ = "Europe/Budapest"
# 接口返回的列很多，只留 PICASSO 的 aFRR：激活量（MW）和 CBMP 价格（EUR/MWh），上调 / 下调（名称不含单位，顺序即输出顺序）
KEEP = ["CBMP UP (PICASSO)", "CBMP DOWN (PICASSO)", "AFRR UP (PICASSO)", "AFRR DOWN (PICASSO)"]
# 历史 Excel（pre-nivanalysis-balancing，2026-01 ~ 12-21）里的 8 列，只用于 --import-xlsx
KEEP_XLSX = ["MFRR ACTIVATED PRICE (UP)", "AFRR ACTIVATED PRICE (UP)", "MFRR ACTIVATED PRICE (DOWN)", "AFRR ACTIVATED PRICE (DOWN)",
             "AFRR (UP)", "MFRR (UP)", "AFRR (DOWN)", "MFRR (DOWN)"]


def select_columns(df, keep=KEEP):
    """只保留 keep 里的列（按名字对应，忽略大小写；名字后面可带 " (单位)"）；缺列就报错并打出全部列名，避免静默少数据。"""
    chosen, missing = [], []
    for base in keep:
        hits = [c for c in df.columns if c != TIME_COL and c.upper().startswith(base)
                and (c[len(base):] == "" or (c[len(base):].startswith(" (") and c[len(base):].count("(") == 1))]
        (chosen.append(hits[0]) if len(hits) == 1 else missing.append(base))
    if missing:
        sys.exit(f"cannot find a single column for {missing} in {list(df.columns)}")
    return df[[TIME_COL] + chosen]
XLSX_TIME_FMT = "[%d/%m/%Y %H:%M]"


def xlsx_to_frame(path):
    """EnAppSys 导出的 Excel（第 1 行名称、第 2 行单位、第 3 行起数据）→ DataFrame（首列 datetime 为带偏移的 ISO 文本）。"""
    raw = pd.read_excel(path, header=None, dtype=object)
    names, units, body = raw.iloc[0], raw.iloc[1], raw.iloc[2:].reset_index(drop=True)
    cols = [TIME_COL] + [f"{n} ({u})" if isinstance(u, str) and u else str(n) for n, u in zip(names[1:], units[1:])]
    naive = pd.to_datetime(body.iloc[:, 0].astype(str).str.strip(), format=XLSX_TIME_FMT)
    # 秋季回拨那天 02:00~02:45 出现两遍：先出现的是夏令时（+02:00），后出现的是 +01:00
    first_pass = ~naive.duplicated(keep="first")
    aware = naive.dt.tz_localize(LOCAL_TZ, ambiguous=first_pass.to_numpy())
    out = body.iloc[:, 1:].apply(pd.to_numeric, errors="coerce")
    out.columns = cols[1:]
    out.insert(0, TIME_COL, [t.isoformat() for t in aware])
    out = select_columns(out, KEEP_XLSX)
    return out.dropna(how="all", subset=list(out.columns[1:])).reset_index(drop=True)


def merge_cols(old, new, prefer_new=True):
    """按列合并：同一时间 new 里有值的格子覆盖 old，new 没有值的格子保留 old（prefer_new=False 时反过来：已有的值优先，new 只填空格，补历史用）。
    历史列（Excel 导入）和 PICASSO 列（接口）在同一个文件里互不覆盖，重叠的时间段（接口只带 PICASSO 列）不会把历史列清空。"""
    if old is None or old.empty:
        return new
    cols = old.columns.tolist() + [c for c in new.columns if c not in old.columns]
    a, b = (new, old) if prefer_new else (old, new)
    out = a.set_index(TIME_COL).combine_first(b.set_index(TIME_COL)).reindex(columns=cols[1:]).reset_index()
    key = pd.to_datetime(out[TIME_COL], utc=True)
    return out.assign(_k=key).sort_values("_k").drop(columns="_k").reset_index(drop=True)[cols]


def date_chunks(start, end, days):
    """[start, end) 切成每段最多 days 天的 (起, 止) 日期对。"""
    s = start
    while s < end:
        e = min(s + timedelta(days=days), end)
        yield s, e
        s = e


# PICASSO 之后（HU，2026-10 起）的列放进同一套 8 列：CBMP 价格 → AFRR ACTIVATED PRICE，PICASSO 量 → AFRR 量
PICASSO_TO_LEGACY = {"CBMP UP (PICASSO)": "AFRR ACTIVATED PRICE (UP)", "CBMP DOWN (PICASSO)": "AFRR ACTIVATED PRICE (DOWN)",
                     "AFRR UP (PICASSO)": "AFRR (UP)", "AFRR DOWN (PICASSO)": "AFRR (DOWN)"}


def _split_unit(col):
    """'AFRR (UP) (MW)' → ('AFRR (UP)', ' (MW)')；没有单位括号时单位为空。"""
    i = col.rfind(" (")
    return (col[:i], col[i:]) if i > 0 and col.endswith(")") and col[:i].count("(") == col[:i].count(")") else (col, "")


def fold_picasso(df):
    """把 PICASSO 列并进对应的 8 列之一并去掉（同一格 PICASSO 有值就用 PICASSO，没有保留原值）；没有 PICASSO 列时原样返回。"""
    df = df.copy()
    for col in [c for c in df.columns if c != TIME_COL and _split_unit(c)[0].upper() in PICASSO_TO_LEGACY]:
        base, unit = _split_unit(col)
        target = PICASSO_TO_LEGACY[base.upper()] + unit
        if target in df.columns:
            df[target] = df[col].where(df[col].notna(), df[target])
            df = df.drop(columns=col)
        else:
            df = df.rename(columns={col: target})
    return df


def order_columns(df):
    """列顺序固定为 KEEP_XLSX 的顺序（其余列按原顺序放最后）。"""
    rank = {b.upper(): i for i, b in enumerate(KEEP_XLSX)}
    cols = [c for c in df.columns if c != TIME_COL]
    cols.sort(key=lambda c: rank.get(_split_unit(c)[0].upper(), len(rank)))
    return df[[TIME_COL] + cols]


def write_years(new, out_dir, country="HU", prefer_new=True):
    """按当地时间的年份分文件合并写入（同一时间以新数据为准）。"""
    out_dir.mkdir(parents=True, exist_ok=True)
    for year, part in new.groupby(new[TIME_COL].str[:4]):
        path = out_dir / f"{country}_{year}.csv"
        old = pd.read_csv(path, dtype={TIME_COL: str}) if path.exists() else None
        out = order_columns(merge_cols(fold_picasso(old) if old is not None else None, fold_picasso(part), prefer_new))
        out.to_csv(path, index=False)
        print(f"{path}: +{len(part)} rows [{part[TIME_COL].iloc[0]} .. {part[TIME_COL].iloc[-1]}], "
              f"file now {len(out)} rows")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--days-back", type=int, default=3)
    ap.add_argument("--start", help="YYYY-MM-DD")
    ap.add_argument("--end", help="YYYY-MM-DD，缺省为明天")
    ap.add_argument("--out-dir", type=Path, default=OUT_DIR_DEFAULT)
    ap.add_argument("--country", choices=list(COUNTRIES), default="HU", help="HU（默认）或 RO；RO 写 RO_<年>.csv，用 8 列（没有 PICASSO），时区 EET")
    ap.add_argument("--legacy", action="store_true", help="补 PICASSO 之前（2026-10 前）的历史：用 CODE_LEGACY（或 --code）和 Excel 的 8 列（KEEP_XLSX），按列合并，不影响 PICASSO 列和每小时更新")
    ap.add_argument("--chunk-days", type=int, default=31, help="每次请求最多多少天（默认 31；大范围一次请求会被服务器断开）")
    ap.add_argument("--retries", type=int, default=3, help="每段失败后的重试次数（默认 3）")
    ap.add_argument("--code", help="临时指定 Chart 代码（覆盖 CODE / CODE_LEGACY）")
    ap.add_argument("--import-xlsx", type=Path, help="把 EnAppSys 导出的 Excel 转成 CSV 写入 out-dir，不联网")
    ap.add_argument("--import-csv", type=Path, help="把一份同格式的 CSV（如仓库里的历史 HU_2026.csv）按列合并进 out-dir，不联网；已有的值不会被清空")
    a = ap.parse_args(argv)

    if a.import_csv:
        write_years(pd.read_csv(a.import_csv, dtype={TIME_COL: str}), a.out_dir, a.country, prefer_new=False)
        return

    if a.import_xlsx:
        write_years(xlsx_to_frame(a.import_xlsx), a.out_dir, a.country, prefer_new=False)
        return

    code_name, keep_name, tz = COUNTRIES[a.country]
    default_code, keep = globals()[code_name], globals()[keep_name]
    if a.legacy and a.country == "HU":
        default_code, keep = CODE_LEGACY, KEEP_XLSX
    code = a.code or default_code
    if not code:
        print("ENERGY: Chart code not set (CODE / --code" + (" / ENAPPSYS_ENERGY_LEGACY_CODE" if a.legacy else "") + ") — skipped")
        return
    user = os.environ.get("ENAPPSYS_USER")
    secret = os.environ.get("ENAPPSYS_PASS") or os.environ.get("ENAPPSYS_SECRET")
    if not user or not secret:
        sys.exit("ENAPPSYS_USER / ENAPPSYS_PASS not set")

    from enappsys import EnAppSys    # 放在这里：只导入 Excel 时不需要装官方包

    start = datetime.strptime(a.start, "%Y-%m-%d").date() if a.start else date.today() - timedelta(days=a.days_back)
    end = datetime.strptime(a.end, "%Y-%m-%d").date() if a.end else date.today() + timedelta(days=1)
    client = EnAppSys(user=user, secret=secret)
    # 一次请求太长会被服务器中途断开（ChunkedEncodingError），所以按 chunk-days 天分段请求，每段成功就先写入；
    # 失败的段重试几次，最后汇总报错（日志里不输出带账号的请求参数）
    failed, got = [], 0
    for s, e in date_chunks(start, end, a.chunk_days):
        new = None
        for attempt in range(1, a.retries + 1):
            try:
                chart = client.chart.get("csv", code=code, start_dt=f"{s}T00:00", end_dt=f"{e}T00:00",
                                         resolution="qh", time_zone=tz, currency="EUR")
                new = to_frame(chart)
                break
            except Exception as ex:                     # 只记异常类型，不记请求参数
                print(f"{s} .. {e}: attempt {attempt}/{a.retries} failed ({type(ex).__name__})", file=sys.stderr)
                time.sleep(2 * attempt)
        if new is None:
            failed.append(f"{s}..{e}")
            continue
        if not new.empty:
            new = fold_picasso(select_columns(new, keep))
            new = new.dropna(how="all", subset=list(new.columns[1:]))
        if new.empty:
            print(f"{s} .. {e}: no data rows")
            continue
        got += len(new)
        write_years(new, a.out_dir, a.country, prefer_new=not a.legacy)      # --legacy 补历史只填空格，不覆盖已有的（含 PICASSO 并进来的）值
    if failed:
        sys.exit(f"failed chunks (re-run with --start/--end for them): {failed}")
    if not got:
        sys.exit(f"no data rows returned for {start} .. {end}")


if __name__ == "__main__":
    main()
