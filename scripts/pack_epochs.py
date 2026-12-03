"""Pack public/data/epochs/sgi{year}.json into one compact binary: public/data/epochs.bin

The JSON outlines (~13 MB, 5-decimal degrees) are re-encoded losslessly:
coordinates become integers in 1e-5° units; each ring stores its first point as int32
and every following point as an int16 delta from the previous one (~4 bytes/point).

Layout (little endian):
  uint32[5]  header: magic 'GLC1', version 1, nEpochs, structLen, deltaLen
  int32[structLen]  per epoch: nPolys; per poly: nRings; per ring: nPts, x0, y0
  int16[deltaLen]   per ring: (nPts-1) × (dx, dy)
Bounding boxes are recomputed by the reader.
"""
import json
import os
import struct
import sys
from array import array

EPOCHS = [1850, 1931, 1973, 2010, 2016, 2023]
HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "..", "public", "data")
Q = 100000  # 1e-5 degree units


def main():
    st = array("i")
    de = array("h")
    for year in EPOCHS:
        with open(os.path.join(DATA, "epochs", f"sgi{year}.json")) as f:
            polys = json.load(f)
        st.append(len(polys))
        for p in polys:
            rings = p[1:]
            st.append(len(rings))
            for r in rings:
                n = len(r) // 2
                xs = [round(r[2 * i] * Q) for i in range(n)]
                ys = [round(r[2 * i + 1] * Q) for i in range(n)]
                st.extend((n, xs[0], ys[0]))
                for i in range(1, n):
                    dx, dy = xs[i] - xs[i - 1], ys[i] - ys[i - 1]
                    if not (-32768 <= dx <= 32767 and -32768 <= dy <= 32767):
                        sys.exit(f"delta too large in {year}: {dx},{dy}")
                    de.extend((dx, dy))
    if sys.byteorder != "little":
        st.byteswap()
        de.byteswap()
    out = os.path.join(DATA, "epochs.bin")
    with open(out, "wb") as f:
        f.write(struct.pack("<5I", 0x31434C47, 1, len(EPOCHS), len(st), len(de)))
        f.write(st.tobytes())
        f.write(de.tobytes())
    print(f"wrote {out}: {os.path.getsize(out) / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
