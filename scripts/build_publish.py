"""Build the self-contained static site in publish/ (for Netlify Drop or any static host).

Copies only what the page needs, renames files to lowercase, swaps the CesiumJS CDN for a
local copy in publish/lib/cesium/ (downloaded once from the npm registry), and checks that
every local path referenced by the code exists with the exact same spelling.

publish/README.md, publish/preview.png and publish/lib/ are kept across rebuilds.

usage: python3 scripts/build_publish.py   (run from the project folder)
"""
import io
import os
import re
import shutil
import subprocess
import sys
import tarfile
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "publish"
KEEP = {"README.md", "preview.png", "lib"}

DATA_FILES = [
    "epochs.bin",
    "glaciers.geojson",
    "glacier-labels.geojson",
    "places.geojson",
    "stats.json",
    "termini.geojson",
    "thickness.json",
    "thinning.geojson",
]
FONT_FILES = [
    "MonumentGrotesk-Regular.ttf",
    "MonumentGrotesk-Bold.ttf",
    "MonumentExtended-Ultrabold.otf",
]
CESIUM_CDN = re.compile(r"https://cesium\.com/downloads/cesiumjs/releases/(\d+\.\d+)/Build/Cesium/")
SAFE_NAME = re.compile(r"^[a-z0-9][a-z0-9._-]*$")


def fail(msg):
    sys.exit(f"ERROR: {msg}")


def replace(text, old, new, where):
    if old not in text:
        fail(f"expected to find {old!r} in {where}; the source changed, update scripts/build_publish.py")
    return text.replace(old, new)


def clean_output():
    OUT.mkdir(exist_ok=True)
    for p in OUT.iterdir():
        if p.name in KEEP:
            continue
        shutil.rmtree(p) if p.is_dir() else p.unlink()


def download(url):
    try:
        with urllib.request.urlopen(url, timeout=120) as r:
            return r.read()
    except Exception:
        return subprocess.run(["curl", "-sSfL", url], check=True, capture_output=True).stdout


def ensure_cesium(version):
    dest = OUT / "lib" / "cesium"
    stamp = dest / "version.txt"
    if stamp.exists() and stamp.read_text().strip() == version:
        return
    print(f"downloading CesiumJS {version} from the npm registry …")
    tgz = download(f"https://registry.npmjs.org/cesium/-/cesium-{version}.tgz")
    if dest.exists():
        shutil.rmtree(dest)
    prefix = "package/Build/Cesium/"
    with tarfile.open(fileobj=io.BytesIO(tgz), mode="r:gz") as tar:
        for m in tar.getmembers():
            if m.isfile() and m.name.startswith(prefix):
                rel = m.name[len(prefix):]
                if rel in ("index.js", "index.cjs"):  # ES/CommonJS module builds, unused with <script>
                    continue
            elif m.name == "package/LICENSE.md":
                rel = "LICENSE.md"
            else:
                continue
            target = dest / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(tar.extractfile(m).read())
    stamp.write_text(version + "\n")


def build():
    clean_output()

    html = (ROOT / "index.html").read_text(encoding="utf-8")
    m = CESIUM_CDN.search(html)
    if not m:
        fail("could not find the CesiumJS CDN address in index.html")
    ensure_cesium(m.group(1) + ".0")
    html = CESIUM_CDN.sub("./lib/cesium/", html)
    html = replace(html, 'href="public/data/SOURCES.md"', 'href="./public/data/sources.md"', "index.html")

    css = (ROOT / "styles.css").read_text(encoding="utf-8")
    fonts = OUT / "public" / "fonts"
    fonts.mkdir(parents=True)
    for name in FONT_FILES:
        html = replace(html, name, name.lower(), "index.html")
        css = replace(css, name, name.lower(), "styles.css")
        shutil.copy2(ROOT / "public" / "fonts" / name, fonts / name.lower())

    (OUT / "index.html").write_text(html, encoding="utf-8")
    (OUT / "styles.css").write_text(css, encoding="utf-8")
    shutil.copy2(ROOT / "app.js", OUT / "app.js")

    (OUT / "src").mkdir()
    for js in sorted((ROOT / "src").glob("*.js")):
        shutil.copy2(js, OUT / "src" / js.name)

    data = OUT / "public" / "data"
    data.mkdir(parents=True)
    for name in DATA_FILES:
        shutil.copy2(ROOT / "public" / "data" / name, data / name)
    shutil.copy2(ROOT / "public" / "data" / "SOURCES.md", data / "sources.md")


def exists_exact_case(path):
    """True if path exists with exactly this spelling (macOS disks ignore case, web servers don't)."""
    path = Path(os.path.normpath(path))
    if not path.exists():
        return False
    rel = path.relative_to(OUT)
    cur = OUT
    for part in rel.parts:
        if part not in os.listdir(cur):
            return False
        cur = cur / part
    return True


def check():
    problems = []

    # 1. lowercase, no spaces or special characters (the CesiumJS library keeps its own names)
    for dirpath, dirnames, filenames in os.walk(OUT):
        rel = Path(dirpath).relative_to(OUT)
        if rel.parts[:1] == ("lib",):
            dirnames[:] = []
            continue
        for name in dirnames + filenames:
            if name in KEEP:
                continue
            if not SAFE_NAME.match(name):
                problems.append(f"file name not lowercase/safe: {rel / name}")

    # 2. every local path referenced in the code exists with the exact spelling
    ref = re.compile(r"""["'(]((?:\./)?(?:public|src|lib)/[A-Za-z0-9_./-]+|\./[A-Za-z0-9_-]+\.(?:js|css))""")
    code = [OUT / "index.html", OUT / "styles.css", OUT / "app.js", *sorted((OUT / "src").glob("*.js"))]
    for f in code:
        text = f.read_text(encoding="utf-8")
        for r in ref.findall(text):
            if not (exists_exact_case(OUT / r) or exists_exact_case(f.parent / r)):
                problems.append(f"{f.relative_to(OUT)} references a missing file: {r}")
        if "/Users/" in text or "C:\\" in text:
            problems.append(f"{f.relative_to(OUT)} contains an absolute path on a computer")
        if re.search(r"""(?:src|href)=["']/(?!/)""", text) or re.search(r"""fetch\(\s*["']/(?!/)""", text):
            problems.append(f"{f.relative_to(OUT)} contains a root-absolute path (starts with /)")

    if problems:
        print("\n".join(problems))
        fail(f"{len(problems)} problem(s) in publish/")

    size = sum(p.stat().st_size for p in OUT.rglob("*") if p.is_file())
    print(f"publish/ is ready ({size / 1e6:.1f} MB). Test it with:  python3 -m http.server 8080 --directory publish")


if __name__ == "__main__":
    build()
    check()
