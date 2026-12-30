import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "poller"))
import hupx_poller as H  # noqa: E402

NOW = datetime(2026, 12, 4, 13, 50, tzinfo=timezone.utc)


def test_sync_only_when_something_changed(monkeypatch):
    calls = []
    monkeypatch.setattr(H.F, "update_products", lambda *a, **k: 0)
    assert H.one_round(object(), "b", "u", "p", NOW, sync=lambda *a, **k: calls.append(a)) == 0 and calls == []
    monkeypatch.setattr(H.F, "update_products", lambda *a, **k: 2)
    assert H.one_round(object(), "b", "u", "p", NOW, sync=lambda s3, b, src, sub, **k: calls.append((sub, k["min_mtime"] is not None))) == 2
    assert calls == [("enappsys/hupx_id", True)]                                  # 只同步 hupx_id/，且只看刚改过的文件


def test_failed_sync_does_not_stop_the_loop_and_never_logs_exception_text(monkeypatch, capsys):
    monkeypatch.setattr(H.F, "update_products", lambda *a, **k: 1)

    def boom(*a, **k):
        raise ConnectionError("https://x?pass=SECRET")
    assert H.one_round(object(), "b", "u", "p", NOW, sync=boom) == 1
    out = capsys.readouterr().out
    assert "同步失败" in out and "SECRET" not in out


def test_poller_watches_the_open_products(monkeypatch):
    seen = []
    monkeypatch.setattr(H.F, "update_products", lambda products, *a, **k: (seen.append([p.astimezone(H.F.TZ).strftime("%H:%M") for p in products]), 0)[1])
    H.one_round(object(), "b", "u", "p", datetime(2026, 12, 4, 13, 45, tzinfo=timezone.utc), sync=lambda *a, **k: None)
    assert seen == [["14:45", "15:00", "15:15", "15:30", "15:45", "16:00", "16:15", "16:30", "16:45", "17:00", "17:15"]]      # 从交割开始前 150 分钟起
