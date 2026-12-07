"""Per-glacier ice thickness → public/data/thickness.json

Source: Swiss Glacier Thickness – Release 2020 (Grab et al., ETH Zurich / GLAMOS),
doi:10.3929/ethz-b-000434697, CC BY 4.0. Download 01_Summary.zip from
https://www.research-collection.ethz.ch/server/api/core/bitstreams/623ee896-88a8-4f26-b545-a1017d6b640b/content
and unzip it into raw/thickness/ (gives raw/thickness/01_Summary/Summary.dbf).

The summary table gives, per SGI2016 glacier: mean and maximum ice thickness (m) from
the interpolated thickness grids, and the reference year of the surface they refer to.
SGI2016 ids ("B36/26") are written with SGI2023-style dashes ("B36-26").

Output: {"B36-26": [h_mean_m, h_max_m, ref_year], ...}
"""
import json
import os
import struct

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "raw", "thickness", "01_Summary", "Summary.dbf")
OUT = os.path.join(HERE, "..", "public", "data", "thickness.json")


def read_dbf(path):
    with open(path, "rb") as f:
        head = f.read(32)
        n = struct.unpack("<I", head[4:8])[0]
        header_len = struct.unpack("<H", head[8:10])[0]
        rec_len = struct.unpack("<H", head[10:12])[0]
        fields = []
        while True:
            d = f.read(32)
            if d[0] == 0x0D:
                break
            fields.append((d[:11].split(b"\0")[0].decode(), d[16]))
        f.seek(header_len)
        for _ in range(n):
            r = f.read(rec_len)
            if r[0:1] == b"*":  # deleted record
                continue
            o = 1
            row = {}
            for name, length in fields:
                row[name] = r[o : o + length].decode("latin1").strip()
                o += length
            yield row


def main():
    out = {}
    for row in read_dbf(SRC):
        try:
            h = round(float(row["h_mean"]), 1)
            hmax = round(float(row["h_max"]), 1)
            year = int(float(row["year_mode"]))
        except ValueError:
            continue
        if h <= 0:
            continue
        out[row["pk_sgi"].replace("/", "-")] = [h, hmax, year]
    with open(OUT, "w") as f:
        json.dump(out, f, separators=(",", ":"))
    print(f"wrote {OUT}: {len(out)} glaciers")


if __name__ == "__main__":
    main()
