#!/usr/bin/env python3
"""
把 build_hu_combined.py 生成的整合表（HU_<年>.csv）里 /ops/imbalance 页面需要的三列传到 Cloudflare R2，Worker 直接读，不用 GitHub token：
    <prefix>/prices_HU_<年>.csv     默认 prefix = market（桶 = R2_BUCKET，和超短期同一个桶）
列和列名原样取自整合表（Worker 按列名取，读 R2 和读 hu-market-data 用的是同一套解析）：
    Date                                 布达佩斯当地时间 YYYY-MM-DD HH:MM，每行 15 分钟（夏令时回拨日 02:00~02:45 出现两遍）
    DA Price (EUR/MWh)                   日前价
    ID3 Price (EUR/MWh)                  ID3 指数价
    Imbalance Price (EUR/MWh)            不平衡价（单一价格）
    System direction (MWh)               系统方向（MAVIR；2025 年以前、或 MAVIR 还没有数据的时段为空）
比整合表（十几列、几 MB）小得多，Worker 解析更省 CPU。上传是覆盖写，幂等。

环境变量：R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET（两个桶共用一套令牌时，R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY 可以不填，自动用 R2_MARKET_ACCESS_KEY_ID / R2_MARKET_SECRET_ACCESS_KEY）；R2_PRICE_PREFIX（可选，默认 market）。
用法：
    python py/build/upload_prices_to_r2.py --src build/combined
    python py/build/upload_prices_to_r2.py --src build/combined --dry-run     # 只列出会传什么
"""
import argparse
import io
import os
import re
import sys
from pathlib import Path

import pandas as pd

COLUMNS = ["Date", "DA Price (EUR/MWh)", "ID3 Price (EUR/MWh)", "Imbalance Price (EUR/MWh)", "System direction (MWh)"]


def slim(csv_path):
    """整合表 -> 只留 COLUMNS，返回 CSV 文本；缺列直接报错（宁可让 workflow 红掉，也不要悄悄传一张缺列的表）。"""
    df = pd.read_csv(csv_path, dtype=str, keep_default_na=False)
    missing = [c for c in COLUMNS if c not in df.columns]
    if missing:
        raise SystemExit(f"{csv_path}: 缺少列 {missing}（有：{list(df.columns)}）")
    buf = io.StringIO()
    df[COLUMNS].to_csv(buf, index=False, lineterminator="\n")
    return buf.getvalue()


def env_first(*names):
    """第一个有值的环境变量（去掉空白），都没有就返回空串。"""
    for n in names:
        v = os.environ.get(n, "").strip()
        if v:
            return v
    return ""


def make_s3():
    import boto3
    from botocore.config import Config
    key, secret = env_first("R2_ACCESS_KEY_ID", "R2_MARKET_ACCESS_KEY_ID"), env_first("R2_SECRET_ACCESS_KEY", "R2_MARKET_SECRET_ACCESS_KEY")
    missing = [k for k, v in (("R2_ACCOUNT_ID", env_first("R2_ACCOUNT_ID")), ("R2_ACCESS_KEY_ID", key), ("R2_SECRET_ACCESS_KEY", secret), ("R2_BUCKET", env_first("R2_BUCKET"))) if not v]
    if missing:
        raise SystemExit("请设置环境变量 " + ", ".join(missing) + "（在网站仓库 Settings → Secrets and variables → Actions 里添加；服务器上 R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY 不填时用 R2_MARKET_* 同一套）")
    return boto3.client(
        "s3", region_name="auto",
        endpoint_url=f"https://{os.environ['R2_ACCOUNT_ID'].strip()}.r2.cloudflarestorage.com",
        aws_access_key_id=key,
        aws_secret_access_key=secret,
        config=Config(retries={"max_attempts": 3, "mode": "standard"}, signature_version="s3v4"),
    )


def main():
    ap = argparse.ArgumentParser(description="把整合表里 /ops/imbalance 需要的价格列传到 R2")
    ap.add_argument("--src", default="build/combined", help="build_hu_combined.py 的输出目录（默认 %(default)s）")
    ap.add_argument("--dry-run", action="store_true", help="只列出会传什么，不写 R2")
    ap.add_argument("--out-dir", type=Path, help="不连 R2，只把精简后的 prices_HU_<年>.csv 写到这个目录（服务器抓取程序用：写到 data/market/，再由 sync_to_r2 同步到 eu-market-data 的 market/）")
    a = ap.parse_args()
    prefix = os.environ.get("R2_PRICE_PREFIX", "market").strip().strip("/") or "market"
    files = sorted(Path(a.src).glob("HU_*.csv"))
    if not files:
        raise SystemExit(f"{a.src} 里没有 HU_*.csv，先运行 py/build/build_hu_combined.py --out {a.src}")
    s3 = None if a.dry_run or a.out_dir else make_s3()
    if a.out_dir:
        a.out_dir.mkdir(parents=True, exist_ok=True)
    for f in files:
        year = re.fullmatch(r"HU_(\d{4})\.csv", f.name)
        if not year:
            continue
        body = slim(f)
        key = f"{prefix}/prices_HU_{year.group(1)}.csv"
        rows = body.count("\n") - 1
        if a.dry_run:
            print(f"[dry-run] {f} -> {key}: {rows} 行，{len(body.encode()):,} 字节")
            continue
        if a.out_dir:
            (a.out_dir / f"prices_HU_{year.group(1)}.csv").write_text(body, encoding="utf-8")
            print(f"{f} -> {a.out_dir / f'prices_HU_{year.group(1)}.csv'}: {rows} 行，{len(body.encode()):,} 字节")
            continue
        s3.put_object(Bucket=os.environ["R2_BUCKET"].strip(), Key=key, Body=body.encode("utf-8"), ContentType="text/csv; charset=utf-8")
        print(f"{f} -> {key}: {rows} 行，{len(body.encode()):,} 字节")


if __name__ == "__main__":
    sys.exit(main())
