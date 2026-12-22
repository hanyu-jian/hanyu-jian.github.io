import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "fetch" / "enappsys"))
import pandas as pd
import fetch_enappsys_energy as f


def make_xlsx(path):
    rows = [["Date (CET)", "AFRR ACTIVATED PRICE (UP)", "AFRR (UP)", "AFRR (DOWN)"],
            [None, "EUR/MWh", "MW", "MW"],
            ["[25/10/2026 01:45]", 10, 1.5, -2],
            ["[25/10/2026 02:00]", 11, 2, -3],
            ["[25/10/2026 02:00]", 12, 3, -4],       # 回拨后的第二遍
            ["[25/10/2026 02:15]", None, None, None]]
    pd.DataFrame(rows).to_excel(path, header=False, index=False)


def test_xlsx_import_units_dst_fold_and_empty_tail(tmp_path):
    x = tmp_path / "e.xlsx"
    make_xlsx(x)
    df = f.xlsx_to_frame(x)
    assert list(df.columns) == [f.TIME_COL, "AFRR ACTIVATED PRICE (UP) (EUR/MWh)", "AFRR (UP) (MW)", "AFRR (DOWN) (MW)"]
    assert df[f.TIME_COL].tolist() == ["2026-10-25T01:45:00+02:00", "2026-10-25T02:00:00+02:00", "2026-10-25T02:00:00+01:00"]
    assert df["AFRR (DOWN) (MW)"].tolist() == [-2, -3, -4]


def test_import_is_idempotent_and_merges(tmp_path):
    x = tmp_path / "e.xlsx"
    make_xlsx(x)
    out = tmp_path / "out"
    f.main(["--import-xlsx", str(x), "--out-dir", str(out)])
    f.main(["--import-xlsx", str(x), "--out-dir", str(out)])
    assert len(pd.read_csv(out / "HU_2026.csv")) == 3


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
