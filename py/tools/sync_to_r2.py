#!/usr/bin/env python3
"""把 data/<子目录>/ 同步到 Cloudflare R2（桶里的对象键 = 相对 data/ 的路径，如 entsoe/price/HU/15min/HU_2026.csv）。

幂等、可以随时重复运行：只上传"桶里没有、或大小 / 内容不同"的文件；内容相同的跳过。
manifest.json 最后上传，这样读的人不会看到"清单已更新、数据还没到"的中间状态。
默认不删除桶里多余的对象（--delete 才删），避免误删。

环境变量：
    R2_ACCOUNT_ID                Cloudflare 账号 ID（和超短期用的相同）
    R2_MARKET_ACCESS_KEY_ID      对 eu-market-data 桶有读写权限的 R2 API 令牌
    R2_MARKET_SECRET_ACCESS_KEY
    R2_MARKET_BUCKET             桶名

用法：
    python py/tools/sync_to_r2.py --dry-run                 # 只看会传什么
    python py/tools/sync_to_r2.py                           # 同步 data/entsoe/
    python py/tools/sync_to_r2.py --subdir enappsys         # 以后别的数据来源同样处理
    python py/tools/sync_to_r2.py --delete                  # 同时删除桶里本地已经没有的对象
    python py/tools/sync_to_r2.py --pull                    # 反方向：把桶里的数据下载到本地（新服务器第一次起来时用）
"""
import argparse
import fnmatch
import hashlib
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

CONTENT_TYPES = {".csv": "text/csv; charset=utf-8", ".json": "application/json"}


def excluded(key: str, exclude) -> bool:
    return any(fnmatch.fnmatch(key, pat) for pat in (exclude or ()))


def local_files(src: Path, subdir: str, exclude=None, min_mtime: float | None = None) -> dict[str, Path]:
    """{对象键: 本地路径}，键相对 src（所以以 subdir 开头）。
    exclude：fnmatch 模式列表（匹配对象键），命中的不参与同步；min_mtime：只看修改时间不早于它的文件（定时抓取只关心刚改过的）。"""
    base = src / subdir
    out = {}
    for p in sorted(base.rglob("*")):
        if not p.is_file():
            continue
        key = p.relative_to(src).as_posix()
        if excluded(key, exclude) or (min_mtime is not None and p.stat().st_mtime < min_mtime):
            continue
        out[key] = p
    return out


def md5_hex(path: Path) -> str:
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def list_remote(s3, bucket: str, prefix: str) -> dict[str, tuple[int, str]]:
    """{键: (大小, ETag)}；单次 PUT 上传的对象 ETag 就是内容的 md5。"""
    out: dict[str, tuple[int, str]] = {}
    token = None
    while True:
        kw = {"Bucket": bucket, "Prefix": prefix + "/"}
        if token:
            kw["ContinuationToken"] = token
        r = s3.list_objects_v2(**kw)
        for o in r.get("Contents", []):
            out[o["Key"]] = (o["Size"], o["ETag"].strip('"'))
        if not r.get("IsTruncated"):
            return out
        token = r["NextContinuationToken"]


def plan(local: dict[str, Path], remote: dict[str, tuple[int, str]], delete: bool = False):
    """返回 (要上传的键列表, 要删除的键列表)；manifest.json 排在最后。"""
    todo = []
    for key, path in local.items():
        r = remote.get(key)
        if r is None or r[0] != path.stat().st_size or r[1] != md5_hex(path):
            todo.append(key)
    todo.sort(key=lambda k: (k.endswith("/manifest.json"), k))
    gone = sorted(set(remote) - set(local)) if delete else []
    return todo, gone


def upload(s3, bucket: str, key: str, path: Path) -> None:
    ctype = CONTENT_TYPES.get(path.suffix, "application/octet-stream")
    # put_object 一次性上传，ETag 才等于 md5（分片上传的 ETag 不是），下次比较才准
    s3.put_object(Bucket=bucket, Key=key, Body=path.read_bytes(), ContentType=ctype)


def pull(s3, bucket: str, dest: Path, subdir: str, dry_run: bool = False) -> int:
    """R2 → 本地：下载本地没有、或大小 / 内容不同的对象（新服务器第一次起来、或本地数据丢了时用）。不删除本地文件。"""
    remote = list_remote(s3, bucket, subdir)
    todo = []
    for key, (size, etag) in sorted(remote.items()):
        p = dest / key
        if not p.exists() or p.stat().st_size != size or md5_hex(p) != etag:
            todo.append(key)
    print(f"桶里 {len(remote)} 个对象；要下载 {len(todo)} 个（{sum(remote[k][0] for k in todo) / 1e6:.1f} MB）")
    if dry_run:
        return 0
    for i, key in enumerate(todo, 1):
        p = dest / key
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(p.name + ".part")
        tmp.write_bytes(s3.get_object(Bucket=bucket, Key=key)["Body"].read())
        tmp.replace(p)                                         # 整个文件下完才换上，不会留下半个文件
        if i % 50 == 0:
            print(f"  已下载 {i}/{len(todo)}")
    print("完成")
    return 0


def make_s3():
    import boto3
    from botocore.config import Config
    need = ("R2_ACCOUNT_ID", "R2_MARKET_ACCESS_KEY_ID", "R2_MARKET_SECRET_ACCESS_KEY", "R2_MARKET_BUCKET")
    missing = [k for k in need if not os.environ.get(k, "").strip()]
    if missing:
        raise SystemExit("请设置环境变量 " + ", ".join(missing))
    s3 = boto3.client(
        "s3", region_name="auto",
        endpoint_url=f"https://{os.environ['R2_ACCOUNT_ID'].strip()}.r2.cloudflarestorage.com",
        aws_access_key_id=os.environ["R2_MARKET_ACCESS_KEY_ID"].strip(),
        aws_secret_access_key=os.environ["R2_MARKET_SECRET_ACCESS_KEY"].strip(),
        config=Config(retries={"max_attempts": 5, "mode": "standard"}, signature_version="s3v4"),
    )
    return s3, os.environ["R2_MARKET_BUCKET"].strip()


def sync(s3, bucket: str, src: Path, subdir: str, dry_run: bool = False, delete: bool = False, workers: int = 8,
         exclude=None, min_mtime: float | None = None) -> int:
    """本地 → R2。exclude / min_mtime 见 local_files；用了它们就不做删除（只看了一部分本地文件，不能据此判断桶里哪些多余）。"""
    local = local_files(src, subdir, exclude, min_mtime)
    if not local and min_mtime is None:
        raise SystemExit(f"{src / subdir} 下没有文件")
    remote = {k: v for k, v in list_remote(s3, bucket, subdir).items() if not excluded(k, exclude)}
    if min_mtime is not None:
        remote = {k: v for k, v in remote.items() if k in local}                 # 只比较刚改过的那几个文件
        delete = False
    todo, gone = plan(local, remote, delete)
    total = sum(local[k].stat().st_size for k in todo) / 1e6
    print(f"本地 {len(local)} 个文件，桶里 {len(remote)} 个；要上传 {len(todo)} 个（{total:.1f} MB），要删除 {len(gone)} 个")
    if dry_run:
        for k in todo[:20]:
            print("  上传", k)
        if len(todo) > 20:
            print(f"  ... 还有 {len(todo) - 20} 个")
        return 0

    errors = 0
    t0 = time.time()
    body, manifests = [k for k in todo if not k.endswith("/manifest.json")], [k for k in todo if k.endswith("/manifest.json")]

    def one(k):
        try:
            upload(s3, bucket, k, local[k])
            return None
        except Exception as e:                              # noqa: BLE001
            return f"{k}: {e}"

    with ThreadPoolExecutor(max_workers=workers) as ex:
        for i, err in enumerate(ex.map(one, body), 1):
            if err:
                errors += 1
                print("  ✗", err)
            elif i % 50 == 0:
                print(f"  已上传 {i}/{len(body)}")
    if errors:                                              # 数据没传齐就不更新清单
        print(f"有 {errors} 个文件上传失败，清单没有更新；重新运行即可（已传的会跳过）")
        return 1
    for k in manifests:
        err = one(k)
        if err:
            print("  ✗", err)
            return 1
    for i in range(0, len(gone), 1000):
        s3.delete_objects(Bucket=bucket, Delete={"Objects": [{"Key": k} for k in gone[i:i + 1000]]})
    print(f"完成：上传 {len(todo)} 个，删除 {len(gone)} 个，用时 {time.time() - t0:.0f} 秒")
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--src", default="data", help="数据根目录（默认 %(default)s）")
    ap.add_argument("--subdir", default="entsoe", help="同步哪个来源的目录（默认 %(default)s）")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--delete", action="store_true", help="删除桶里本地已经没有的对象")
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--exclude", action="append", default=[], help="不同步的对象键模式（fnmatch），可重复，如 'entsoe/generation/*/15min/*'")
    ap.add_argument("--pull", action="store_true", help="反方向：从 R2 下载到本地（本地没有或不同的文件）")
    a = ap.parse_args()
    s3, bucket = make_s3()
    if a.pull:
        sys.exit(pull(s3, bucket, Path(a.src), a.subdir, a.dry_run))
    sys.exit(sync(s3, bucket, Path(a.src), a.subdir, a.dry_run, a.delete, a.workers, a.exclude))


if __name__ == "__main__":
    main()
