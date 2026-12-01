"""Build the web datasets for the Swiss glacier retreat visualisation.

Pure Python (only pyshp) so it runs without compiled GIS libraries.

Inputs (GLAMOS, downloaded into raw/glamos/ - see public/data/SOURCES.md):
  SGI1850, SGI1931, SGI1973, SGI2010, SGI2016 inventories, SGI2023 (raw/),
  lengthchange.csv, massbalance_fixdate.csv, volumechange.csv

Outputs (public/data/):
  epochs/sgi{year}.json   simplified outlines per inventory: [[bbox, ring, ring...], ...]
                          (ring = flat [lon,lat,lon,lat...], first ring outer, rest holes)
  termini.geojson         tongue position per inventory for the flagship glaciers
  thinning.geojson        SGI2023 outlines of glaciers with a long geodetic survey + mean dh
  stats.json              national area per epoch, mass-balance series, length-change series

Run:  .venv/bin/python -I scripts/build_data.py
"""

import csv
import gzip
import json
import math
import os
import sys
import urllib.request
import zipfile
from collections import defaultdict

import shapefile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RAW = os.path.join(ROOT, "raw")
GL = os.path.join(RAW, "glamos")
OUT = os.path.join(ROOT, "public", "data")
BASE = "https://doi.glamos.ch/data/"

DOWNLOADS = [
    "inventory/inventory_sgi1850_r1992.zip",
    "inventory/inventory_sgi1931_r2022.zip",
    "inventory/inventory_sgi1973_r1976.zip",
    "inventory/inventory_sgi2010_r2010.zip",
    "inventory/inventory_sgi2016_r2020.zip",
    "lengthchange/lengthchange.csv",
    "massbalance/massbalance_fixdate.csv",
    "volumechange/volumechange.csv",
]

EPOCHS = {
    1850: os.path.join(GL, "inventory_sgi1850_r1992/SGI_1850.shp"),
    1931: os.path.join(GL, "inventory_sgi1931_r2022/SGI_1931.shp"),
    1973: os.path.join(GL, "inventory_sgi1973_r1976/SGI_1973.shp"),
    2010: os.path.join(GL, "inventory_sgi2010_r2010/SGI_2010.shp"),
    2016: os.path.join(GL, "inventory_sgi2016_r2020/SGI_2016_glaciers.shp"),
    2023: os.path.join(RAW, "SGI_2023_glaciers.shp"),
}
CENTERLINES_2023 = os.path.join(RAW, "SGI_2023_centerlines.shp")

FEATURED = {
    "B36-26": "Great Aletsch",
    "B43-03": "Rhône",
    "B56-07": "Gorner",
    "A54g-11": "Unteraar",
    "E22-03": "Morteratsch",
    "A54e-24": "Trift",
}

SIMPLIFY_M = 8.0
MIN_RING_M2 = 1500.0


def log(*a):
    print(*a, file=sys.stderr)


# ---------------------------------------------------------------- projection
def lv95_to_wgs(e, n):
    """swisstopo approximate formulas (accuracy ~1 m)."""
    y = (e - 2600000.0) / 1e6
    x = (n - 1200000.0) / 1e6
    lam = 2.6779094 + 4.728982 * y + 0.791484 * y * x + 0.1306 * y * x * x - 0.0436 * y ** 3
    phi = (
        16.9023892
        + 3.238272 * x
        - 0.270978 * y * y
        - 0.002528 * x * x
        - 0.0447 * y * y * x
        - 0.0140 * x ** 3
    )
    return lam * 100.0 / 36.0, phi * 100.0 / 36.0


def is_lv03(path):
    return "LV95" not in open(path[:-4] + ".prj").read()


# ---------------------------------------------------------------- geometry
def signed_area(r):
    s = 0.0
    for i in range(len(r) - 1):
        s += r[i][0] * r[i + 1][1] - r[i + 1][0] * r[i][1]
    return s / 2.0


def dp(points, tol):
    """Douglas-Peucker on a list of (x, y); keeps endpoints. Iterative."""
    n = len(points)
    if n < 3:
        return points
    keep = [False] * n
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    tol2 = tol * tol
    while stack:
        a, b = stack.pop()
        ax, ay = points[a]
        bx, by = points[b]
        dx, dy = bx - ax, by - ay
        L2 = dx * dx + dy * dy
        best, bi = -1.0, -1
        for i in range(a + 1, b):
            px, py = points[i]
            if L2 == 0:
                d2 = (px - ax) ** 2 + (py - ay) ** 2
            else:
                t = ((px - ax) * dx + (py - ay) * dy) / L2
                t = max(0.0, min(1.0, t))
                d2 = (px - ax - t * dx) ** 2 + (py - ay - t * dy) ** 2
            if d2 > best:
                best, bi = d2, i
        if best > tol2:
            keep[bi] = True
            stack.append((a, bi))
            stack.append((bi, b))
    return [p for p, k in zip(points, keep) if k]


def simplify_ring(r, tol):
    # split the closed ring in two halves so DP has two anchors
    if len(r) < 8:
        return r
    m = len(r) // 2
    s = dp(r[: m + 1], tol)[:-1] + dp(r[m:], tol)
    return s


def point_in_ring(x, y, r):
    inside = False
    j = len(r) - 1
    for i in range(len(r)):
        xi, yi = r[i]
        xj, yj = r[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def read_shapes(path):
    """Yield (record dict, list of polygons); polygon = [outer, hole...] in LV95 metres."""
    lv03 = is_lv03(path)
    r = shapefile.Reader(path)
    names = [f[0] for f in r.fields[1:]]
    for sr in r.iterShapeRecords():
        pts = sr.shape.points
        parts = list(sr.shape.parts) + [len(pts)]
        rings = []
        for a, b in zip(parts[:-1], parts[1:]):
            ring = pts[a:b]
            if lv03:
                ring = [(x + 2000000.0, y + 1000000.0) for x, y in ring]
            else:
                ring = [(x, y) for x, y in ring]
            if len(ring) >= 4:
                rings.append(ring)
        # shapefile: outer rings clockwise (negative signed area), holes counter-clockwise
        polys = []
        for ring in rings:
            if signed_area(ring) <= 0 or not polys:
                polys.append([ring])
            else:
                polys[-1].append(ring)
        yield dict(zip(names, sr.record)), polys


def poly_area(poly):
    return abs(signed_area(poly[0])) - sum(abs(signed_area(h)) for h in poly[1:])


def encode_poly(poly, tol):
    out_rings = []
    for k, ring in enumerate(poly):
        if abs(signed_area(ring)) < MIN_RING_M2:
            if k == 0:
                return None
            continue
        s = simplify_ring(ring, tol)
        if len(s) < 4:
            if k == 0:
                return None
            continue
        flat = []
        for x, y in s:
            lon, lat = lv95_to_wgs(x, y)
            flat.append(round(lon, 5))
            flat.append(round(lat, 5))
        out_rings.append(flat)
    if not out_rings:
        return None
    o = out_rings[0]
    bbox = [min(o[0::2]), min(o[1::2]), max(o[0::2]), max(o[1::2])]
    return [bbox] + out_rings


# ---------------------------------------------------------------- csv
def download():
    os.makedirs(GL, exist_ok=True)
    for rel in DOWNLOADS:
        name = os.path.basename(rel)
        dst = os.path.join(GL, name)
        if not os.path.exists(dst):
            log("download", rel)
            urllib.request.urlretrieve(BASE + rel, dst)
        if name.endswith(".zip"):
            d = os.path.join(GL, name[:-4])
            if not os.path.isdir(d):
                with zipfile.ZipFile(dst) as z:
                    z.extractall(d)


def read_glamos_csv(name):
    with open(os.path.join(GL, name), encoding="utf-8") as f:
        rows = list(csv.reader(f))
    for i, r in enumerate(rows):
        if r and r[0] in ("glacier name", "SGI-ID"):
            return rows[i + 2 :]
    raise RuntimeError("no header in " + name)


def write_json(path, obj):
    raw = json.dumps(obj, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    with open(path, "wb") as f:
        f.write(raw)
    gz_path = path + ".gz"
    with gzip.open(gz_path, "wb", compresslevel=9) as f:
        f.write(raw)
    log(
        "wrote",
        os.path.relpath(path, ROOT),
        f"{len(raw) / 1e6:.2f} MB",
        f"(gz {os.path.getsize(gz_path) / 1e6:.2f} MB)",
    )


# ---------------------------------------------------------------- main
def main():
    download()
    os.makedirs(os.path.join(OUT, "epochs"), exist_ok=True)

    areas = {}
    epoch_polys = {}  # LV95 polygons, for termini
    for year, path in EPOCHS.items():
        total = 0.0
        enc = []
        polys_all = []
        for rec, polys in read_shapes(path):
            for poly in polys:
                total += poly_area(poly)
                polys_all.append(poly)
                e = encode_poly(poly, SIMPLIFY_M)
                if e:
                    enc.append(e)
        areas[year] = total / 1e6
        epoch_polys[year] = polys_all
        write_json(os.path.join(OUT, "epochs", f"sgi{year}.json"), enc)
        log(year, f"{areas[year]:.1f} km2", len(enc), "polygons")

    # ---------- length change ----------
    lc = defaultdict(list)
    for r in read_glamos_csv("lengthchange.csv"):
        try:
            lc[r[1]].append((r[2], r[4], float(r[6])))
        except (ValueError, IndexError):
            continue
    length_series = {}
    for sid in FEATURED:
        rows = sorted(lc[sid], key=lambda x: x[1])
        cum, pts = 0.0, [[int(rows[0][0][:4]), 0.0]]
        for _, end, dl in rows:
            cum += dl
            pts.append([int(end[:4]), round(cum, 1)])
        length_series[sid] = {
            "name": FEATURED[sid],
            "start": pts[0][0],
            "end": pts[-1][0],
            "series": pts,
            "total_m": round(cum, 1),
        }

    # ---------- termini ----------
    cl = {}
    r = shapefile.Reader(CENTERLINES_2023)
    for sr in r.iterShapeRecords():
        sid = sr.record["sgi-id"]
        if sid not in FEATURED:
            continue
        pts = [tuple(p) for p in sr.shape.points]
        z = getattr(sr.shape, "z", None)
        if z is not None and len(z) == len(pts) and z[0] < z[-1]:
            pts = pts[::-1]
        L = sum(math.dist(pts[i], pts[i + 1]) for i in range(len(pts) - 1))
        if sid not in cl or L > cl[sid][1]:
            cl[sid] = (pts, L)

    term_feats = []
    for sid, (line, _) in cl.items():
        top = line[0]
        front = line[-1]
        # a probe point ~400 m up-glacier from the 2023 front: past glaciers must contain it
        acc, probe = 0.0, line[-1]
        for i in range(len(line) - 1, 0, -1):
            acc += math.dist(line[i], line[i - 1])
            if acc >= 400:
                probe = line[i - 1]
                break
        d_front = math.dist(top, front)
        series = length_series[sid]["series"]
        total = length_series[sid]["total_m"]

        def retreat_since(year):
            cum = 0.0
            for y, c in series:
                if y <= year:
                    cum = c
            return abs(total - cum)

        # local flow direction of the tongue: from ~1.5 km up-glacier to the 2023 front
        acc, up = 0.0, line[0]
        for i in range(len(line) - 1, 0, -1):
            acc += math.dist(line[i], line[i - 1])
            if acc >= 1500:
                up = line[i - 1]
                break
        L = math.dist(up, front) or 1.0
        ux, uy = (front[0] - up[0]) / L, (front[1] - up[1]) / L

        chain = []
        # walk back in time; each older front is searched downstream of the newer one,
        # following the valley as it bends
        ref, rdx, rdy = front, ux, uy
        found = []
        for year in sorted((y for y in EPOCHS if y != 2023), reverse=True):
            # search only where the length-change record says the front could have been
            radius = retreat_since(year) * 1.15 + 400
            best, bests = None, -1e18
            for poly in epoch_polys[year]:
                outer = poly[0]
                if not point_in_ring(probe[0], probe[1], outer):
                    continue
                for c in outer:
                    if math.dist(c, front) > radius:
                        continue
                    vx, vy = c[0] - ref[0], c[1] - ref[1]
                    along = vx * rdx + vy * rdy
                    perp = abs(-vx * rdy + vy * rdx)
                    s = along - 0.8 * perp
                    if s > bests:
                        best, bests = c, s
            if best is not None and math.dist(top, best) > d_front - 50:
                found.append((year, best))
                d = math.dist(ref, best)
                if d > 150:
                    rdx, rdy = (best[0] - ref[0]) / d, (best[1] - ref[1]) / d
                    # blend with the original tongue direction to avoid drifting onto a margin
                    rdx, rdy = 0.5 * rdx + 0.5 * ux, 0.5 * rdy + 0.5 * uy
                    n = math.hypot(rdx, rdy)
                    rdx, rdy = rdx / n, rdy / n
                    ref = best
        chain = sorted(found)
        chain.append((2023, front))
        log("termini", FEATURED[sid], [(y, round(math.dist(c, front))) for y, c in chain])
        for year, c in chain:
            lon, lat = lv95_to_wgs(*c)
            term_feats.append(
                {
                    "type": "Feature",
                    "geometry": {"type": "Point", "coordinates": [round(lon, 5), round(lat, 5)]},
                    "properties": {"sgi": sid, "name": FEATURED[sid], "year": year},
                }
            )
    write_json(os.path.join(OUT, "termini.geojson"), {"type": "FeatureCollection", "features": term_feats})

    # ---------- mass balance ----------
    mb = defaultdict(list)
    mb_glacier = defaultdict(dict)
    for r in read_glamos_csv("massbalance_fixdate.csv"):
        try:
            y = int(r[4][:4])
            ba = float(r[7]) / 1000.0
        except (ValueError, IndexError):
            continue
        mb[y].append(ba)
        mb_glacier[r[1]][y] = ba
    mb_series = [[y, round(sum(v) / len(v), 3), len(v)] for y, v in sorted(mb.items())]

    # ---------- geodetic thinning ----------
    best = {}
    for r in read_glamos_csv("volumechange.csv"):
        try:
            sid, ds, de, dh = r[0], int(r[3][:4]), int(r[4][:4]), float(r[10])
        except (ValueError, IndexError):
            continue
        span = de - ds
        cur = best.get(sid)
        if cur is None or span > cur["span"] or (span == cur["span"] and de > cur["end"]):
            best[sid] = {"span": span, "start": ds, "end": de, "dh": dh, "name": r[15].strip()}

    thin_feats = []
    for rec, polys in read_shapes(EPOCHS[2023]):
        sid = rec["sgi-id"]
        b = best.get(sid)
        if not b or rec["area_km2"] < 1.0 or b["span"] < 15 or b["dh"] >= 0:
            continue
        for poly in polys:
            if poly_area(poly) < 300000:
                continue
            s = simplify_ring(poly[0], 30.0)
            coords = [list(map(lambda v: round(v, 5), lv95_to_wgs(x, y))) for x, y in s]
            thin_feats.append(
                {
                    "type": "Feature",
                    "geometry": {"type": "Polygon", "coordinates": [coords]},
                    "properties": {
                        "sgi": sid,
                        "name": rec["name"] or b["name"],
                        "dh": round(b["dh"], 1),
                        "start": b["start"],
                        "end": b["end"],
                        "area": round(rec["area_km2"], 2),
                    },
                }
            )
    write_json(os.path.join(OUT, "thinning.geojson"), {"type": "FeatureCollection", "features": thin_feats})
    log("thinning glaciers", len({f["properties"]["sgi"] for f in thin_feats}))

    stats = {
        "area_km2": {str(y): round(a, 1) for y, a in sorted(areas.items())},
        "massbalance": {"unit": "m w.e./yr, mean of monitored glaciers", "series": mb_series},
        "aletsch_massbalance": sorted(mb_glacier["B36-26"].items()),
        "lengthchange": length_series,
    }
    write_json(os.path.join(OUT, "stats.json"), stats)
    log("area per epoch", stats["area_km2"])
    log("retreat", {v["name"]: v["total_m"] for v in length_series.values()})
    log("worst MB years", sorted(mb_series, key=lambda x: x[1])[:6])
    cum = sum(v[1] for v in mb_series)
    log("cumulative mean MB since", mb_series[0][0], round(cum, 1), "m w.e.")


if __name__ == "__main__":
    main()
