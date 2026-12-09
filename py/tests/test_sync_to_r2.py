import hashlib
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
import sync_to_r2 as T  # noqa: E402


class FakeS3:
    """只实现同步脚本用到的几个调用；ETag = 内容 md5，和 R2 单次 PUT 一致。"""
    def __init__(self):
        self.objs = {}
        self.put_order = []

    def list_objects_v2(self, Bucket, Prefix, ContinuationToken=None):
        keys = sorted(k for k in self.objs if k.startswith(Prefix))
        return {"Contents": [{"Key": k, "Size": len(self.objs[k]), "ETag": '"%s"' % hashlib.md5(self.objs[k]).hexdigest()} for k in keys], "IsTruncated": False}

    def get_object(self, Bucket, Key):
        import io
        return {"Body": io.BytesIO(self.objs[Key])}

    def put_object(self, Bucket, Key, Body, ContentType):
        self.objs[Key] = Body
        self.put_order.append((Key, ContentType))

    def delete_objects(self, Bucket, Delete):
        for o in Delete["Objects"]:
            self.objs.pop(o["Key"], None)


def make_tree(tmp_path):
    for rel, text in {"entsoe/price/HU/15min/HU_2026.csv": "a\n", "entsoe/load/AT/hourly/AT_2026.csv": "b\n", "entsoe/manifest.json": "{}\n", "enappsys/x.csv": "z\n"}.items():
        p = tmp_path / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)
    return tmp_path


def test_first_sync_uploads_subdir_only_with_manifest_last(tmp_path):
    src, s3 = make_tree(tmp_path), FakeS3()
    assert T.sync(s3, "b", src, "entsoe") == 0
    assert sorted(s3.objs) == ["entsoe/load/AT/hourly/AT_2026.csv", "entsoe/manifest.json", "entsoe/price/HU/15min/HU_2026.csv"]   # 不含 enappsys
    assert s3.put_order[-1][0] == "entsoe/manifest.json"
    ctypes = dict(s3.put_order)
    assert ctypes["entsoe/manifest.json"] == "application/json" and ctypes["entsoe/load/AT/hourly/AT_2026.csv"].startswith("text/csv")


def test_second_sync_is_noop_and_only_changed_files_upload(tmp_path):
    src, s3 = make_tree(tmp_path), FakeS3()
    T.sync(s3, "b", src, "entsoe")
    s3.put_order.clear()
    T.sync(s3, "b", src, "entsoe")
    assert s3.put_order == []                                   # 没变化：什么都不传
    (src / "entsoe/price/HU/15min/HU_2026.csv").write_text("a2\n")
    (src / "entsoe/load/AT/hourly/AT_2026.csv").write_text("B\n")   # 同样大小、内容不同也要识别
    T.sync(s3, "b", src, "entsoe")
    assert sorted(k for k, _ in s3.put_order) == ["entsoe/load/AT/hourly/AT_2026.csv", "entsoe/price/HU/15min/HU_2026.csv"]


def test_delete_only_with_flag_and_dry_run_writes_nothing(tmp_path):
    src, s3 = make_tree(tmp_path), FakeS3()
    s3.objs["entsoe/old.csv"] = b"x"
    assert T.sync(s3, "b", src, "entsoe", dry_run=True) == 0 and s3.put_order == []
    T.sync(s3, "b", src, "entsoe")
    assert "entsoe/old.csv" in s3.objs                           # 默认不删
    T.sync(s3, "b", src, "entsoe", delete=True)
    assert "entsoe/old.csv" not in s3.objs


def test_failed_upload_keeps_manifest_untouched(tmp_path):
    src, s3 = make_tree(tmp_path), FakeS3()
    orig = s3.put_object
    def flaky(Bucket, Key, Body, ContentType):
        if "price" in Key:
            raise RuntimeError("boom")
        orig(Bucket, Key, Body, ContentType)
    s3.put_object = flaky
    assert T.sync(s3, "b", src, "entsoe") == 1
    assert "entsoe/manifest.json" not in s3.objs                 # 数据没传齐，清单不更新


def test_exclude_and_min_mtime_limit_what_is_synced(tmp_path):
    import os
    src, s3 = make_tree(tmp_path), FakeS3()
    big = src / "entsoe/generation/ES/15min/ES_2026.csv"
    big.parent.mkdir(parents=True)
    big.write_text("big\n")
    T.sync(s3, "b", src, "entsoe", exclude=["entsoe/generation/*/15min/*"])
    assert "entsoe/generation/ES/15min/ES_2026.csv" not in s3.objs and "entsoe/manifest.json" in s3.objs
    # 只看最近改过的文件：把别的文件的 mtime 调到很早，只改一个
    for p in src.rglob("*.*"):
        os.utime(p, (1000, 1000))
    s3.put_order.clear()
    (src / "entsoe/price/HU/15min/HU_2026.csv").write_text("changed\n")
    assert T.sync(s3, "b", src, "entsoe", min_mtime=5000) == 0
    assert [k for k, _ in s3.put_order] == ["entsoe/price/HU/15min/HU_2026.csv"]
    # 用了 min_mtime 就不删除桶里"多余"的对象
    s3.objs["entsoe/old.csv"] = b"x"
    T.sync(s3, "b", src, "entsoe", min_mtime=5000, delete=True)
    assert "entsoe/old.csv" in s3.objs


def test_pull_downloads_missing_and_changed_files_only(tmp_path):
    src, s3 = make_tree(tmp_path / "a"), FakeS3()
    T.sync(s3, "b", src, "entsoe")
    dest = tmp_path / "new"
    assert T.pull(s3, "b", dest, "entsoe") == 0
    assert (dest / "entsoe/price/HU/15min/HU_2026.csv").read_text() == "a\n"
    assert not list(dest.rglob("*.part"))
    (dest / "entsoe/load/AT/hourly/AT_2026.csv").write_text("stale\n")            # 本地内容不同 → 重新下载
    calls = []
    orig = s3.get_object
    s3.get_object = lambda Bucket, Key: (calls.append(Key), orig(Bucket=Bucket, Key=Key))[1]
    T.pull(s3, "b", dest, "entsoe")
    assert calls == ["entsoe/load/AT/hourly/AT_2026.csv"]
    assert (dest / "entsoe/load/AT/hourly/AT_2026.csv").read_text() == "b\n"
