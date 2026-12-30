import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pytest
import requests

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "fetch" / "enappsys"))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "poller"))
import fetch_hupx_trades as F  # noqa: E402

UTC = timezone.utc
HEAD = "Time (CET),HR PRICE,HR VOLUME,QH PRICE,QH VOLUME\n,EUR/MWh,MW,EUR/MWh,MW\n"


def table(rows):
    """rows: [(当地时间文本, QH 价格, QH 累计量)]；另外混入小时产品的行，必须被忽略。"""
    out = HEAD + "[03/12/2026 15:47:35],690.05,0.30,,\n"
    for ts, p, cum in rows:
        out += f"[{ts}],,,{p:.2f},{cum:.2f}\n"
    return out + "[04/12/2026 15:42:56],545.00,1887.70,,\n"


def local(y, m, d, hh, mm):
    return F.local_to_utc(datetime(y, m, d, hh, mm))


def test_trade_volume_is_the_difference_of_the_cumulative_volume():
    tr = F.parse_qh_trades(table([("03/12/2026 15:21:20", 665.96, 0.10), ("03/12/2026 15:21:20", 665.96, 0.20), ("03/12/2026 15:30:53", 688.66, 0.70)]))
    assert [round(t[2], 2) for t in tr] == [0.1, 0.1, 0.5] and [t[1] for t in tr] == [665.96, 665.96, 688.66]   # HR 行被忽略


def test_vwap_window_is_90_to_60_minutes_before_delivery_start_left_closed_right_open():
    d = local(2026, 12, 4, 16, 0)                                    # 产品 16:00（period 65）-> 窗口 14:30 <= t < 15:00
    rows = [("04/12/2026 14:29:59", 100.0, 1.0),                      # 窗口前：不算
            ("04/12/2026 14:30:00", 200.0, 3.0),                      # 起点：算，量 2
            ("04/12/2026 14:59:59", 300.0, 4.0),                      # 窗口内，量 1
            ("04/12/2026 15:00:00", 900.0, 9.0)]                      # 终点：不算
    r = F.summarize(d, F.parse_qh_trades(table(rows)), datetime(2026, 12, 4, 13, 45, tzinfo=UTC))
    assert r["Settlement period"] == 65 and r["Delivery start"] == "2026-12-04T16:00:00+01:00"
    assert r["Window start"] == "2026-12-04T14:30:00+01:00" and r["Window end"] == "2026-12-04T15:00:00+01:00"
    assert float(r["VWAP [EUR/MWh]"]) == pytest.approx((200 * 2 + 300 * 1) / 3) and r["Window trades"] == 2 and float(r["Window volume [MW]"]) == 3.0
    assert r["Product trades"] == 4 and r["Final"] == "false"        # 现在 13:45 UTC = 14:45 当地，窗口还没结束
    assert F.summarize(d, F.parse_qh_trades(table(rows)), datetime(2026, 12, 4, 14, 3, tzinfo=UTC))["Final"] == "false"  # 15:03 当地：窗口已结束，但交割还没开始，逐笔成交还没完整
    assert F.summarize(d, F.parse_qh_trades(table(rows)), datetime(2026, 12, 4, 15, 2, tzinfo=UTC))["Final"] == "true"   # 16:02 当地：交割开始 + 2 分钟宽限之后的这一轮定稿


def test_cumulative_volume_is_not_used_as_weight():
    d = local(2026, 12, 4, 16, 0)
    rows = [("04/12/2026 14:00:00", 100.0, 1000.0), ("04/12/2026 14:40:00", 200.0, 1001.0), ("04/12/2026 14:50:00", 300.0, 1002.0)]
    r = F.summarize(d, F.parse_qh_trades(table(rows)), datetime(2026, 12, 4, 15, 0, tzinfo=UTC))
    assert float(r["VWAP [EUR/MWh]"]) == pytest.approx(250.0)        # 两笔各 1 MW；拿累计量当权重会得到约 250.03 之外的数


def test_no_trade_in_the_window_gives_an_empty_vwap():
    d = local(2026, 12, 4, 16, 0)
    r = F.summarize(d, F.parse_qh_trades(table([("04/12/2026 15:30:00", 100.0, 1.0)])), datetime(2026, 12, 4, 15, 0, tzinfo=UTC))
    assert r["VWAP [EUR/MWh]"] == "" and r["Window trades"] == 0 and r["Window volume [MW]"] == "0.0"


def test_open_products_run_from_150_minutes_ahead_until_two_minutes_after_delivery_start():
    now = local(2026, 12, 4, 14, 45)
    got = [p.astimezone(F.TZ).strftime("%H:%M") for p in F.open_products(now)]
    assert got[0] == "14:45" and got[-1] == "17:15" and len(got) == 11  # 14:45 交割中（宽限内），…，17:15 刚好提前 150 分钟；17:30 还要等 15 分钟
    got = [p.astimezone(F.TZ).strftime("%H:%M") for p in F.open_products(now + timedelta(minutes=3))]
    assert got[0] == "15:00"                                          # 14:45 的产品已过宽限：定稿，不再请求
    assert F.WIN_FROM.total_seconds() == 90 * 60                      # VWAP 窗口（D−90 ~ D−60）不受影响


def test_dst_days_have_92_and_100_products_and_periods_follow_real_time():
    assert len(F.products_of_day(date(2026, 3, 29))) == 92 and len(F.products_of_day(date(2026, 10, 25))) == 100 and len(F.products_of_day(date(2026, 12, 4))) == 96
    assert F.settlement_period(local(2026, 12, 4, 0, 0)) == 1 and F.settlement_period(local(2026, 12, 4, 23, 45)) == 96
    assert F.settlement_period(local(2026, 3, 29, 3, 0)) == 9         # 春季 02:00~02:45 不存在


def test_fall_back_day_trades_are_ordered_by_row_sequence():
    rows = [("25/10/2026 02:50:00", 100.0, 1.0), ("25/10/2026 02:10:00", 200.0, 2.0)]    # 第二行时间回跳：第二遍（UTC+1）
    tr = F.parse_qh_trades(table(rows))
    assert tr[0][0] == datetime(2026, 10, 25, 0, 50, tzinfo=UTC) and tr[1][0] == datetime(2026, 10, 25, 1, 10, tzinfo=UTC)
    assert F.is_ambiguous(datetime(2026, 10, 25, 2, 30)) and not F.is_ambiguous(datetime(2026, 12, 4, 2, 30))


class Resp:
    def __init__(self, status=200, text=""):
        self.status_code, self.content = status, text.encode()


class Session:
    def __init__(self, resp=None, exc=None):
        self.resp, self.exc, self.calls = resp, exc, []

    def get(self, url, params=None, timeout=None):
        self.calls.append((url, params))
        if self.exc:
            raise self.exc
        return self.resp


def test_request_uses_the_product_start_in_local_time_and_qh_resolution():
    s = Session(Resp(200, HEAD))
    F.fetch_csv(local(2026, 12, 4, 16, 0), "u", "s", s)
    url, p = s.calls[0]
    assert url == "https://app.enappsys.com/apxdownload" and p["code"] == "hu/elec/hupx/tradeevo/download"
    assert p["start"] == p["end"] == "202612041600" and p["res"] == "qh" and p["timezone"] == "CET" and p["maxpoints"] == "all"


def test_errors_never_contain_the_download_url_or_the_password():
    secret = "S3CR3T-pass"
    leaky = requests.ConnectionError(f"HTTPSConnectionPool: url: /apxdownload?code=x&pass={secret}&user=me")
    with pytest.raises(F.FetchError) as e:
        F.fetch_csv(local(2026, 12, 4, 16, 0), "me", secret, Session(exc=leaky))
    assert secret not in str(e.value) and "apxdownload" not in str(e.value) and "ConnectionError" in str(e.value)
    for resp in (Resp(401), Resp(500), Resp(200, "<html>login</html>")):
        with pytest.raises(F.FetchError) as e:
            F.fetch_csv(local(2026, 12, 4, 16, 0), "me", secret, Session(resp))
        assert secret not in str(e.value)


def test_update_writes_vwap_and_raw_trades_and_final_products_are_not_requested_again(tmp_path):
    d = local(2026, 12, 4, 16, 0)
    text = table([("04/12/2026 14:40:00", 200.0, 2.0), ("04/12/2026 14:50:00", 300.0, 3.0)])
    s = Session(Resp(200, text))
    logs, tdir = [], tmp_path / "trades"
    now = lambda hh, mm: datetime(2026, 12, 4, hh, mm, tzinfo=UTC)
    kw = dict(log=logs.append, trades_dir=tdir)
    assert F.update_products([d], now(13, 50), "u", "p", tmp_path, s, **kw) == 1     # 14:50 当地：窗口进行中
    f = tmp_path / "2026" / "2026-12-04.csv"
    rows = F.read_day(f)
    assert list(rows) == ["2026-12-04T16:00:00+01:00"] and rows["2026-12-04T16:00:00+01:00"]["Final"] == "false"
    raw = F.read_trades(tdir / "2026" / "2026-12-04.csv.gz")["2026-12-04T16:00:00+01:00"]
    assert raw == [["2026-12-04T13:40:00Z", "200", "2"], ["2026-12-04T13:50:00Z", "300", "1"]]      # 每笔量 = 累计量之差
    assert F.update_products([d], now(13, 50), "u", "p", tmp_path, s, **kw) == 0    # 没有变化：不写文件
    F.update_products([d], now(14, 5), "u", "p", tmp_path, s, **kw)
    assert F.read_day(f)["2026-12-04T16:00:00+01:00"]["Final"] == "false"             # 15:05 当地：窗口结束了，但还没交割，继续抓
    n = len(s.calls)
    assert F.update_products([d], now(15, 2), "u", "p", tmp_path, s, **kw) == 1       # 16:02 当地：定稿
    assert F.read_day(f)["2026-12-04T16:00:00+01:00"]["Final"] == "true" and len(s.calls) == n + 1
    assert F.update_products([d], now(15, 30), "u", "p", tmp_path, s, **kw) == 0
    assert len(s.calls) == n + 1                                       # 定稿后不再请求
    other = local(2026, 12, 4, 16, 15)
    F.update_products([other], now(15, 20), "u", "p", tmp_path, s, **kw)
    assert len(F.read_day(f)) == 2                                     # 同一天的文件里按产品追加
    assert len(F.read_trades(tdir / "2026" / "2026-12-04.csv.gz")) == 2


def test_a_final_vwap_row_without_stored_trades_is_fetched_again(tmp_path):
    d = local(2026, 12, 4, 16, 0)
    s = Session(Resp(200, table([("04/12/2026 14:40:00", 200.0, 2.0)])))
    F.write_day(tmp_path / "2026" / "2026-12-04.csv", {d.astimezone(F.TZ).isoformat(): {**{c: "" for c in F.COLUMNS}, "Delivery start": d.astimezone(F.TZ).isoformat(), "Final": "true"}})
    assert F.update_products([d], datetime(2026, 12, 4, 16, 0, tzinfo=UTC), "u", "p", tmp_path, s, log=lambda m: None, trades_dir=tmp_path / "t") == 1


def test_fall_back_hour_products_are_skipped_with_a_message(tmp_path):
    s, logs = Session(Resp(200, HEAD)), []
    assert F.update_products([local(2026, 10, 25, 2, 15)], datetime(2026, 10, 25, 0, 40, tzinfo=UTC), "u", "p", tmp_path, s, log=logs.append, trades_dir=tmp_path / "t") == 0
    assert s.calls == [] and "秋季回拨" in logs[0]


def test_buckets_reproduce_the_window_vwap_for_any_window(tmp_path):
    d = local(2026, 12, 4, 16, 0)
    rows = [("04/12/2026 14:29:59", 100.0, 1.0), ("04/12/2026 14:30:00", 200.0, 3.0), ("04/12/2026 14:59:59", 300.0, 4.0),
            ("04/12/2026 15:00:00", 900.0, 9.0), ("04/12/2026 13:00:00", 50.0, 10.0)]
    raw = F.trade_rows(F.parse_qh_trades(table(rows)))
    vol, pv = F.bucket_row(d, raw)

    def vwap(frm, to):
        a, b = to // 5, frm // 5
        v = sum(vol[a:b])
        return sum(pv[a:b]) / v if v else None
    for frm, to in [(90, 60), (135, 75), (120, 30), (360, 0)]:
        lo, hi = d - timedelta(minutes=frm), d - timedelta(minutes=to)
        w = [t for t in F.parse_qh_trades(table(rows)) if lo <= t[0] < hi]
        want = sum(t[1] * t[2] for t in w) / sum(t[2] for t in w) if sum(t[2] for t in w) else None
        assert (vwap(frm, to) is None) == (want is None)
        if want is not None:
            assert vwap(frm, to) == pytest.approx(want)


def test_update_also_writes_the_bucket_file_and_it_can_be_rebuilt_from_the_trades(tmp_path):
    d = local(2026, 12, 4, 16, 0)
    s = Session(Resp(200, table([("04/12/2026 14:40:00", 200.0, 2.0), ("04/12/2026 14:50:00", 300.0, 3.0)])))
    tdir = tmp_path / "hupx_id" / "trades"
    F.update_products([d], datetime(2026, 12, 4, 13, 50, tzinfo=UTC), "u", "p", tmp_path / "v", s, log=lambda m: None, trades_dir=tdir)
    bf = tmp_path / "hupx_id" / "buckets" / "2026" / "2026-12-04.csv"
    first = bf.read_text(encoding="utf-8")
    line = first.splitlines()[1].split(",")
    assert line[0] == "2026-12-04T16:00:00+01:00" and len(line[1].split(";")) == F.N_BUCKETS
    bf.unlink()
    assert F.rebuild_buckets(tdir, tmp_path / "hupx_id" / "buckets", log=lambda m: None) == 1
    assert bf.read_text(encoding="utf-8") == first


def test_last_high_low_price_cover_all_trades_of_the_product_and_can_be_filled_in_afterwards(tmp_path):
    d = local(2026, 12, 4, 16, 0)
    rows = [("04/12/2026 09:00:00", 120.0, 1.0), ("04/12/2026 14:40:00", 90.0, 2.0), ("04/12/2026 15:30:00", 150.5, 3.0), ("04/12/2026 15:40:00", 100.0, 4.0)]
    tr = F.parse_qh_trades(table(rows))
    r = F.summarize(d, tr, datetime(2026, 12, 4, 14, 45, tzinfo=UTC))
    assert (r["Last price [EUR/MWh]"], r["High price [EUR/MWh]"], r["Low price [EUR/MWh]"]) == ("100.00", "150.50", "90.00")
    assert F.price_stats([]) == ("", "", "")
    # a day written before these columns existed: rebuild fills them in from the stored trades
    tdir, vdir = tmp_path / "t", tmp_path / "v"
    key = d.astimezone(F.TZ).isoformat()
    F.write_trades(F.trades_file(d, tdir), {key: F.trade_rows(tr)})
    F.write_day(F.day_file(d, vdir), {key: {**{c: "" for c in F.COLUMNS}, "Delivery start": key, "Final": "true"}})
    F.rebuild_buckets(tdir, tmp_path / "b", log=lambda m: None, out_dir=vdir)
    got = F.read_day(F.day_file(d, vdir))[key]
    assert (got["Last price [EUR/MWh]"], got["High price [EUR/MWh]"], got["Low price [EUR/MWh]"]) == ("100.00", "150.50", "90.00") and got["Final"] == "true"
