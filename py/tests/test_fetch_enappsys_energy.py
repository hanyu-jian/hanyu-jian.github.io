import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "fetch" / "enappsys"))
import pandas as pd
import fetch_enappsys_energy as f


def make_xlsx(path):
    names = f.KEEP + ["EXTRA COLUMN"]                      # 多出来的列要被丢掉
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


def test_select_columns_keeps_only_the_eight(tmp_path):
    cols = [f.TIME_COL, "Other (MW)", "AFRR (UP) (MW)", "AFRR (UP) FOO (MW)"] + [f"{k} ({'EUR/MWh' if 'PRICE' in k else 'MW'})" for k in f.KEEP if k != "AFRR (UP)"]
    df = pd.DataFrame([[0] * len(cols)], columns=cols)
    out = f.select_columns(df)
    assert out.columns.tolist() == [f.TIME_COL] + [c for k in f.KEEP for c in cols if c.startswith(k + " (") and c.count("(") == (k.count("(") + 1)]
    assert len(out.columns) == 9
    df2 = df.drop(columns=["AFRR (UP) (MW)"])
    try:
        f.select_columns(df2)
    except SystemExit:
        pass
    else:
        raise AssertionError("missing column must stop")


def test_fetch_skipped_without_code(monkeypatch, capsys, tmp_path):
    monkeypatch.setattr(f, "CODE", "")
    f.main(["--out-dir", str(tmp_path)])
    assert "skipped" in capsys.readouterr().out and not list(tmp_path.iterdir())


if __name__ == "__main__":
    import tempfile
    for n, fn in list(globals().items()):
        if n.startswith("test_") and fn.__code__.co_argcount == 1:
            fn(Path(tempfile.mkdtemp()))
    print("ok")
