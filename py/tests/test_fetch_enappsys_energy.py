import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "fetch" / "enappsys"))
import pandas as pd
import fetch_enappsys_energy as f


def make_xlsx(path):
    names = f.KEEP_XLSX + ["EXTRA COLUMN"]                      # 多出来的列要被丢掉
    units = ["EUR/MWh" if "PRICE" in n else "MW" for n in names]
    def row(t, v):
        return [t] + [None if v is None else (v + i if "PRICE" in n else -v if "DOWN)" in n and "PRICE" not in n else v) for i, n in enumerate(names)]
    rows = [["Date (CET)"] + names, [None] + units,
            row("[25/10/2026 01:45]", 2), row("[25/10/2026 02:00]", 3),
            row("[25/10/2026 02:00]", 4),                  # 回拨后的第二遍
            row("[25/10/2026 02:15]", None)]
    pd.DataFrame(rows).to_excel(path, header=False, index=False)


def test_xlsx_import_units_dst_fold_and_empty_tail(tmp_path):
    x = tmp_path / "e.xlsx"
    make_xlsx(x)
    df = f.xlsx_to_frame(x)
    assert len(df.columns) == 9 and "AFRR ACTIVATED PRICE (UP) (EUR/MWh)" in df.columns and "AFRR (DOWN) (MW)" in df.columns
    assert not any("EXTRA" in c for c in df.columns)
    assert df[f.TIME_COL].tolist() == ["2026-10-25T01:45:00+02:00", "2026-10-25T02:00:00+02:00", "2026-10-25T02:00:00+01:00"]
    assert df["AFRR (DOWN) (MW)"].tolist() == [-2, -3, -4] and df["AFRR (UP) (MW)"].tolist() == [2, 3, 4]


def test_import_is_idempotent_and_merges(tmp_path):
    x = tmp_path / "e.xlsx"
    make_xlsx(x)
    out = tmp_path / "out"
    f.main(["--import-xlsx", str(x), "--out-dir", str(out)])
    f.main(["--import-xlsx", str(x), "--out-dir", str(out)])
    assert len(pd.read_csv(out / "HU_2026.csv")) == 3


def test_select_columns_keeps_only_picasso_afrr():
    cols = [f.TIME_COL, "DAY AHEAD PRICE (EUR/MWh)", "AFRR UP (DOMESTIC) (MW)", "AFRR UP (PICASSO) (MW)", "AFRR DOWN (PICASSO) (MW)",
            "MFRR UP (SA) (MW)", "CBMP UP (PICASSO) (EUR/MWh)", "CBMP DOWN (PICASSO) (EUR/MWh)", "NET DISPATCH (MW)"]
    df = pd.DataFrame([list(range(len(cols)))], columns=cols)
    out = f.select_columns(df)
    assert out.columns.tolist() == [f.TIME_COL, "CBMP UP (PICASSO) (EUR/MWh)", "CBMP DOWN (PICASSO) (EUR/MWh)", "AFRR UP (PICASSO) (MW)", "AFRR DOWN (PICASSO) (MW)"]
    try:
        f.select_columns(df.drop(columns=["AFRR UP (PICASSO) (MW)"]))
    except SystemExit:
        pass
    else:
        raise AssertionError("missing column must stop")


def test_merge_cols_keeps_history_columns_and_fills_picasso(tmp_path):
    T = f.TIME_COL
    hist = pd.DataFrame({T: ["2026-12-20T00:00:00+01:00", "2026-12-20T00:15:00+01:00"], "AFRR (UP) (MW)": [1.0, 2.0]})
    api = pd.DataFrame({T: ["2026-12-20T00:15:00+01:00", "2026-12-20T00:30:00+01:00"], "AFRR UP (PICASSO) (MW)": [5.0, 6.0]})
    a = f.merge_cols(hist, api)                           # 先有历史，再来接口（正常每小时更新）
    b = f.merge_cols(api, hist)                           # 先有接口，再导入历史（服务器补历史）
    for out in (a, b.sort_values(T).reset_index(drop=True)[a.columns]):
        assert out[T].tolist() == ["2026-12-20T00:00:00+01:00", "2026-12-20T00:15:00+01:00", "2026-12-20T00:30:00+01:00"]
        assert out["AFRR (UP) (MW)"].fillna(-1).tolist() == [1.0, 2.0, -1]
        assert out["AFRR UP (PICASSO) (MW)"].fillna(-1).tolist() == [-1, 5.0, 6.0]


def test_import_csv_merges_into_existing_file(tmp_path):
    T = f.TIME_COL
    pd.DataFrame({T: ["2026-12-20T00:15:00+01:00"], "AFRR UP (PICASSO) (MW)": [5.0]}).to_csv(tmp_path / "HU_2026.csv", index=False)
    src = tmp_path / "legacy.csv"
    pd.DataFrame({T: ["2026-12-20T00:00:00+01:00", "2026-12-20T00:15:00+01:00"], "AFRR (UP) (MW)": [1.0, 2.0]}).to_csv(src, index=False)
    f.main(["--import-csv", str(src), "--out-dir", str(tmp_path)])
    out = pd.read_csv(tmp_path / "HU_2026.csv")
    assert len(out) == 2 and out["AFRR (UP) (MW)"].tolist() == [1.0, 5.0]      # 已有的 PICASSO 值（并进 AFRR 列）不被历史覆盖，空格被填


def test_date_chunks_cover_range_without_overlap():
    from datetime import date
    ch = list(f.date_chunks(date(2024, 1, 1), date(2024, 3, 15), 31))
    assert ch[0] == (date(2024, 1, 1), date(2024, 2, 1)) and ch[-1][1] == date(2024, 3, 15)
    assert all(a[1] == b[0] for a, b in zip(ch, ch[1:])) and len(ch) == 3
    assert list(f.date_chunks(date(2026, 12, 19), date(2026, 12, 23), 31)) == [(date(2026, 12, 19), date(2026, 12, 23))]


def test_ro_fetch_uses_eet_eight_columns_and_ro_files(monkeypatch, tmp_path):
    import enappsys
    from enappsys.services.chart import ChartCSV
    seen = {}
    head = "DateTime," + ",".join(f.KEEP_XLSX) + ",OTHER\n," + ",".join("EUR/MWh" if "PRICE" in n else "MW" for n in f.KEEP_XLSX) + ",MW\n"

    class Ch:
        def get(self, *a, **k):
            seen.update(k)
            return ChartCSV(head + "[01/07/2026 00:00]," + ",".join("1" for _ in range(9)) + "\n", "u", {}, "csv", k["code"], None, None, "qh", k["time_zone"], "EUR", False)

    class C:
        def __init__(self, **k):
            self.chart = Ch()
    monkeypatch.setattr(enappsys, "EnAppSys", C)
    monkeypatch.setenv("ENAPPSYS_USER", "u"); monkeypatch.setenv("ENAPPSYS_PASS", "p")
    f.main(["--country", "RO", "--start", "2026-07-01", "--end", "2026-07-02", "--out-dir", str(tmp_path)])
    assert seen["time_zone"] == "EET" and seen["code"] == "ro/elec/balancing/nivanalysis/version2"
    out = pd.read_csv(tmp_path / "RO_2026.csv")
    assert len(out.columns) == 9 and not (tmp_path / "HU_2026.csv").exists()


def test_fold_picasso_into_the_eight_columns_and_order(tmp_path):
    T = f.TIME_COL
    df = pd.DataFrame({T: ["a", "b", "c"],
                       "CBMP UP (PICASSO) (EUR/MWh)": [None, 229.0, 5.0], "AFRR UP (PICASSO) (MW)": [None, 1.4, 2.0],
                       "AFRR ACTIVATED PRICE (UP) (EUR/MWh)": [10.0, None, 7.0], "MFRR (UP) (MW)": [3.0, 3.0, 3.0],
                       "AFRR (UP) (MW)": [9.0, None, 9.0]})
    out = f.order_columns(f.fold_picasso(df))
    assert not any("PICASSO" in c for c in out.columns)
    assert out["AFRR ACTIVATED PRICE (UP) (EUR/MWh)"].tolist() == [10.0, 229.0, 5.0]      # PICASSO 有值用 PICASSO
    assert out["AFRR (UP) (MW)"].tolist() == [9.0, 1.4, 2.0]
    assert out.columns.tolist() == [T, "AFRR ACTIVATED PRICE (UP) (EUR/MWh)", "AFRR (UP) (MW)", "MFRR (UP) (MW)"]
    only = pd.DataFrame({T: ["a"], "CBMP DOWN (PICASSO) (EUR/MWh)": [1.0]})            # 目标列不存在：直接改名
    assert f.fold_picasso(only).columns.tolist() == [T, "AFRR ACTIVATED PRICE (DOWN) (EUR/MWh)"]


def test_fetch_skipped_without_code(monkeypatch, capsys, tmp_path):
    monkeypatch.setattr(f, "CODE", "")
    monkeypatch.setattr(f, "CODE_LEGACY", "")
    f.main(["--legacy", "--out-dir", str(tmp_path)])
    assert "skipped" in capsys.readouterr().out
    f.main(["--out-dir", str(tmp_path)])
    assert "skipped" in capsys.readouterr().out and not list(tmp_path.iterdir())


if __name__ == "__main__":
    import tempfile
    for n, fn in list(globals().items()):
        if n.startswith("test_") and fn.__code__.co_argcount == 1:
            fn(Path(tempfile.mkdtemp()))
    print("ok")
