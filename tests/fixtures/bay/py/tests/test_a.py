"""test_a imports mod_a and reads data.csv. Its deps are exactly those plus itself."""
import csv
from pathlib import Path

import mod_a

DATA = Path(__file__).resolve().parent.parent / "data.csv"


def test_a():
    with DATA.open(newline="") as fh:
        row = next(row for row in csv.DictReader(fh))
    assert mod_a.double(int(row["n"])) == int(row["doubled"])
