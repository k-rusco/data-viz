// Web Worker: rasterises the glacier inventories into a per-tile "epoch index".
//
// For every pixel of a 256×256 tile it returns the index of the LAST inventory in which
// that pixel was ice: 0 = never glaciated, 1 = 1850 … 6 = 2023. Every overlay layer
// (uncovered-land eras, ghost ice, 1850 limit) is derived from this one array, so the
// polygons are traced once per tile, off the main thread.
//
// Trick: with an opaque black background and 'lighter' compositing, three inventories
// can be drawn into the R, G and B channels of one canvas without interfering, and the
// anti-aliased coverage is read back as 0–255 per channel.

const TILE = 256;
const CELL = 0.05;
let sets = null; // [{polys:[{bbox, rings}], grid: Map}]
const ready = new Promise((resolve) => (self._resolveReady = resolve));

/** Decode public/data/epochs.bin (see scripts/pack_epochs.py) → per epoch [{bbox, rings}] */
function decodeEpochs(buf) {
  const h = new Uint32Array(buf, 0, 5);
  if (h[0] !== 0x31434c47) throw new Error("epochs.bin: bad magic");
  const [, , nEpochs, structLen, deltaLen] = h;
  const st = new Int32Array(buf, 20, structLen);
  const de = new Int16Array(buf, 20 + structLen * 4, deltaLen);
  const Q = 1e-5;
  let si = 0;
  let di = 0;
  const epochs = [];
  for (let e = 0; e < nEpochs; e++) {
    const nPolys = st[si++];
    const polys = new Array(nPolys);
    for (let p = 0; p < nPolys; p++) {
      const nRings = st[si++];
      const rings = new Array(nRings);
      let w = 180, s = 90, ea = -180, n = -90;
      for (let r = 0; r < nRings; r++) {
        const nPts = st[si++];
        let x = st[si++];
        let y = st[si++];
        const ring = new Float64Array(nPts * 2);
        for (let i = 0; i < nPts; i++) {
          if (i) {
            x += de[di++];
            y += de[di++];
          }
          const lon = x * Q;
          const lat = y * Q;
          ring[2 * i] = lon;
          ring[2 * i + 1] = lat;
          if (lon < w) w = lon;
          if (lon > ea) ea = lon;
          if (lat < s) s = lat;
          if (lat > n) n = lat;
        }
        rings[r] = ring;
      }
      polys[p] = { bbox: [w, s, ea, n], rings };
    }
    epochs.push(polys);
  }
  return epochs;
}

function buildSet(polys) {
  const grid = new Map();
  polys.forEach((p, i) => {
    const [w, s, e, n] = p.bbox;
    for (let gx = Math.floor(w / CELL); gx <= Math.floor(e / CELL); gx++) {
      for (let gy = Math.floor(s / CELL); gy <= Math.floor(n / CELL); gy++) {
        const k = gx * 10000 + gy;
        let a = grid.get(k);
        if (!a) grid.set(k, (a = []));
        a.push(i);
      }
    }
  });
  return { polys, grid };
}

/** polygons of a set that contain lon/lat (outer ring in, not inside a hole) */
function inFlatRing(x, y, r) {
  let inside = false;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const xi = r[i];
    const yi = r[i + 1];
    const xj = r[j];
    const yj = r[j + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function polysAt(set, lon, lat) {
  return query(set, lon, lat, lon, lat).filter(
    (p) => inFlatRing(lon, lat, p.rings[0]) && !p.rings.slice(1).some((h) => inFlatRing(lon, lat, h))
  );
}

function query(set, w, s, e, n) {
  const out = new Set();
  for (let gx = Math.floor(w / CELL); gx <= Math.floor(e / CELL); gx++) {
    for (let gy = Math.floor(s / CELL); gy <= Math.floor(n / CELL); gy++) {
      const a = set.grid.get(gx * 10000 + gy);
      if (!a) continue;
      for (const i of a) {
        const b = set.polys[i].bbox;
        if (b[2] >= w && b[0] <= e && b[3] >= s && b[1] <= n) out.add(i);
      }
    }
  }
  return [...out].map((i) => set.polys[i]);
}

const canvases = new Map();
const ctxFor = (size) => {
  if (!canvases.has(size)) canvases.set(size, new OffscreenCanvas(size, size).getContext("2d", { willReadFrequently: true }));
  return canvases.get(size);
};
const CHANNEL = ["#ff0000", "#00ff00", "#0000ff"];

function drawGroup(group, w, s, e, n, size = TILE) {
  // group: up to three epoch indices → R, G, B
  const ctx = ctxFor(size);
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, size, size);
  ctx.globalCompositeOperation = "lighter";
  const sx = size / (e - w);
  const sy = size / (n - s);
  const pad = (e - w) * 0.01;
  let any = false;
  group.forEach((ei, ch) => {
    const polys = query(sets[ei], w - pad, s - pad, e + pad, n + pad);
    if (!polys.length) return;
    any = true;
    ctx.beginPath();
    // zoomed out, many outline vertices fall in one pixel: skip those closer than half a
    // pixel to the last one drawn (same raster, far fewer path segments)
    const minW = 0.5 / sx;
    const minH = 0.5 / sy;
    for (const p of polys) {
      const pb = p.bbox;
      if (pb[2] - pb[0] < minW && pb[3] - pb[1] < minH) continue; // smaller than a pixel
      for (const r of p.rings) {
        let lx = r[0];
        let ly = r[1];
        ctx.moveTo((lx - w) * sx, (n - ly) * sy);
        for (let i = 2; i < r.length; i += 2) {
          const x = r[i];
          const y = r[i + 1];
          if (Math.abs(x - lx) < minW && Math.abs(y - ly) < minH) continue;
          lx = x;
          ly = y;
          ctx.lineTo((x - w) * sx, (n - y) * sy);
        }
        ctx.closePath();
      }
    }
    ctx.fillStyle = CHANNEL[ch];
    ctx.fill("evenodd");
  });
  return any ? ctx.getImageData(0, 0, size, size).data : null;
}

function rasterise(w, s, e, n, size = TILE) {
  const idx = new Uint8Array(size * size);
  let mask = 0;
  const groups = [[0, 1, 2], [3, 4, 5]].map((g) => g.filter((i) => i < sets.length));
  for (const g of groups) {
    if (!g.length) continue;
    const px = drawGroup(g, w, s, e, n, size);
    if (!px) continue;
    for (let i = 0, j = 0; i < idx.length; i++, j += 4) {
      for (let ch = 0; ch < g.length; ch++) {
        // later inventories overwrite earlier ones; today's ice (index 5) uses a lower
        // coverage threshold so small glaciers stay visible when zoomed out
        if (px[j + ch] >= (g[ch] === 5 ? 72 : 128)) idx[i] = g[ch] + 1;
      }
    }
  }
  for (let i = 0; i < idx.length; i++) if (idx[i]) mask |= 1 << idx[i];
  return { idx, mask };
}

// ---------- melt timing: where the ice edge is at any moment between two inventories ----------
// GLAMOS gives the ice extent at the inventory years only. Ring k (idx = k + 1) is ice in
// inventory k that is gone by inventory k + 1. Within it, each pixel gets t (0 = melts at
// the start of the era, 1 = at its end) from its position between the land already free
// of ice (dOut) and the ice still there at the next inventory (dIn): t = dOut / (dOut + dIn).
// So at every inventory year the ice is exactly that inventory's outline, and in between the
// edge moves steadily from one real outline to the next. Where no later ice is nearby (a
// glacier that vanished) a patch shrinks towards its own middle: t = dOut / max dOut of
// that patch.
//
// Consistency: the timing is computed once per zoom-level-12 tile (≈ 3.4 × 4.9 km, 13 m/px)
// with a full tile of margin on every side, and finer tiles interpolate it. So the edge is
// the same at every zoom and continuous across tile seams. It is interpolated in the
// continuous "melt time" g = (k + t) / 5, which runs smoothly across ring borders.
const INF = 0xffff;
const MELT_LEVEL = 12;
const MARGIN = TILE;
const PAD = TILE + 2 * MARGIN;
function chamfer(d, size) {
  // two-pass 3-4 chamfer distance transform, in place (sources are 0)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      let v = d[i];
      if (!v) continue;
      if (x > 0) v = Math.min(v, d[i - 1] + 3);
      if (y > 0) {
        v = Math.min(v, d[i - size] + 3);
        if (x > 0) v = Math.min(v, d[i - size - 1] + 4);
        if (x < size - 1) v = Math.min(v, d[i - size + 1] + 4);
      }
      d[i] = v;
    }
  }
  for (let y = size - 1; y >= 0; y--) {
    for (let x = size - 1; x >= 0; x--) {
      const i = y * size + x;
      let v = d[i];
      if (!v) continue;
      if (x < size - 1) v = Math.min(v, d[i + 1] + 3);
      if (y < size - 1) {
        v = Math.min(v, d[i + size] + 3);
        if (x < size - 1) v = Math.min(v, d[i + size + 1] + 4);
        if (x > 0) v = Math.min(v, d[i + size - 1] + 4);
      }
      d[i] = v;
    }
  }
}

const tileRect = (level, x, y) => {
  const D = 180 / 2 ** level;
  const w = -180 + x * D;
  const n = 90 - y * D;
  return [w, n - D, w + D, n];
};

/** melt time g ∈ [0, 1] for every pixel of tile (level, x, y), with margin context.
 *  0 outside the 1850 ice, (k + t) / 5 in ring k, 1 for today's ice. */
function meltTimes(level, x, y) {
  const [w, s, e, n] = tileRect(level, x, y);
  const kx = (e - w) / TILE;
  const ky = (n - s) / TILE;
  const big = rasterise(w - kx * MARGIN, s - ky * MARGIN, e + kx * MARGIN, n + ky * MARGIN, PAD);
  const g = new Float32Array(TILE * TILE);
  const nEra = sets.length - 1;
  for (let yy = 0; yy < TILE; yy++) {
    const row = (yy + MARGIN) * PAD + MARGIN;
    for (let xx = 0; xx < TILE; xx++) if (big.idx[row + xx] === nEra + 1) g[yy * TILE + xx] = 1;
  }
  const dOut = new Uint16Array(PAD * PAD);
  const dIn = new Uint16Array(PAD * PAD);
  const comp = new Int32Array(PAD * PAD);
  const stack = new Int32Array(PAD * PAD);
  for (let k = 0; k < nEra; k++) {
    const want = k + 1;
    if (!(big.mask & (1 << want))) continue;
    for (let i = 0; i < big.idx.length; i++) {
      const v = big.idx[i];
      dOut[i] = v < want ? 0 : INF;
      dIn[i] = v > want ? 0 : INF;
    }
    chamfer(dOut, PAD);
    chamfer(dIn, PAD);
    // patches with no later ice in reach: label them, normalise by each patch's deepest point
    comp.fill(-1);
    const maxOf = [];
    for (let i0 = 0; i0 < big.idx.length; i0++) {
      if (big.idx[i0] !== want || dIn[i0] < INF || comp[i0] >= 0) continue;
      const id = maxOf.length;
      let mx = 1;
      let sp = 0;
      stack[sp++] = i0;
      comp[i0] = id;
      while (sp) {
        const i = stack[--sp];
        if (dOut[i] > mx) mx = dOut[i];
        const px = i % PAD;
        for (const j of [i - 1, i + 1, i - PAD, i + PAD]) {
          if (j < 0 || j >= big.idx.length || (j === i - 1 && px === 0) || (j === i + 1 && px === PAD - 1)) continue;
          if (comp[j] >= 0 || big.idx[j] !== want || dIn[j] < INF) continue;
          comp[j] = id;
          stack[sp++] = j;
        }
      }
      maxOf.push(mx);
    }
    for (let yy = 0; yy < TILE; yy++) {
      const row = (yy + MARGIN) * PAD + MARGIN;
      for (let xx = 0; xx < TILE; xx++) {
        const j = row + xx;
        if (big.idx[j] !== want) continue;
        const o = dOut[j];
        const t = dIn[j] < INF ? o / (o + dIn[j]) : o / maxOf[comp[j]];
        g[yy * TILE + xx] = (k + Math.min(1, t)) / nEra;
      }
    }
  }
  return g;
}

const meltCache = new Map(); // "x/y" at MELT_LEVEL → Float32Array (LRU)
function meltAt(level, x, y) {
  if (level <= MELT_LEVEL) return meltTimes(level, x, y);
  const d = level - MELT_LEVEL;
  const ax = x >> d;
  const ay = y >> d;
  const key = `${ax}/${ay}`;
  let a = meltCache.get(key);
  if (a) meltCache.delete(key);
  else a = meltTimes(MELT_LEVEL, ax, ay);
  meltCache.set(key, a);
  if (meltCache.size > 48) meltCache.delete(meltCache.keys().next().value);
  // bilinear sample of the ancestor's melt time at this tile's pixel centres
  const f = 2 ** d;
  const ox = (x - (ax << d)) * TILE;
  const oy = (y - (ay << d)) * TILE;
  const g = new Float32Array(TILE * TILE);
  for (let yy = 0; yy < TILE; yy++) {
    const v = Math.min(TILE - 1, Math.max(0, (oy + yy + 0.5) / f - 0.5));
    const y0 = Math.floor(v);
    const y1 = Math.min(TILE - 1, y0 + 1);
    const fy = v - y0;
    for (let xx = 0; xx < TILE; xx++) {
      const u = Math.min(TILE - 1, Math.max(0, (ox + xx + 0.5) / f - 0.5));
      const x0 = Math.floor(u);
      const x1 = Math.min(TILE - 1, x0 + 1);
      const fx = u - x0;
      const top = a[y0 * TILE + x0] * (1 - fx) + a[y0 * TILE + x1] * fx;
      const bot = a[y1 * TILE + x0] * (1 - fx) + a[y1 * TILE + x1] * fx;
      g[yy * TILE + xx] = top * (1 - fy) + bot * fy;
    }
  }
  return g;
}

/** tile: ring index per pixel + t within the pixel's own ring (0–254; 255 = today's ice) */
function tileWithMelt(level, x, y) {
  const [w, s, e, n] = tileRect(level, x, y);
  const { idx, mask } = rasterise(w, s, e, n);
  const g = meltAt(level, x, y);
  const nEra = sets.length - 1;
  const melt = new Uint8Array(TILE * TILE);
  for (let i = 0; i < idx.length; i++) {
    const v = idx[i];
    if (!v) continue;
    if (v === nEra + 1) {
      melt[i] = 255;
      continue;
    }
    const k = v - 1;
    // the tile's own outline decides the ring; the (smooth) melt time decides where in it
    const t = Math.min(1, Math.max(0, g[i] * nEra - k));
    melt[i] = Math.round(t * 254);
  }
  return { idx, mask, melt };
}

// ---------- click picking: which SGI2023 glacier is at lon/lat? ----------
let pickData = null;
async function loadPick(url) {
  if (pickData) return pickData;
  const gj = await fetch(url).then((r) => r.json());
  const feats = gj.features.map((f) => {
    const rings = f.geometry.coordinates;
    let w = 180, s = 90, e = -180, n = -90;
    for (const [x, y] of rings[0]) {
      if (x < w) w = x;
      if (x > e) e = x;
      if (y < s) s = y;
      if (y > n) n = y;
    }
    return { bbox: [w, s, e, n], rings, props: f.properties };
  });
  // a glacier can be split over several polygons: give every part the union bbox
  const union = new Map();
  for (const f of feats) {
    const id = f.props.sgi_id;
    const u = union.get(id);
    if (!u) union.set(id, [...f.bbox]);
    else {
      u[0] = Math.min(u[0], f.bbox[0]);
      u[1] = Math.min(u[1], f.bbox[1]);
      u[2] = Math.max(u[2], f.bbox[2]);
      u[3] = Math.max(u[3], f.bbox[3]);
    }
  }
  for (const f of feats) f.props = { ...f.props, _bbox: union.get(f.props.sgi_id) };
  pickData = feats;
  return feats;
}
function inRing(x, y, r) {
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i];
    const [xj, yj] = r[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

// ---------- one glacier's surface at each inventory ----------
const flatInRing = (x, y, r) => {
  let inside = false;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const xi = r[i], yi = r[i + 1], xj = r[j], yj = r[j + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
const flatInPoly = (x, y, rings) => flatInRing(x, y, rings[0]) && !rings.slice(1).some((h) => flatInRing(x, y, h));
const flatAreaM2 = (r, kx, ky) => {
  let a = 0;
  for (let i = 0; i < r.length - 2; i += 2) a += r[i] * kx * (r[i + 3] * ky) - r[i + 2] * kx * (r[i + 1] * ky);
  return Math.abs(a) / 2;
};

/**
 * Surface (km²) of one SGI2023 glacier in each earlier inventory → [a1850, a1931, …] (one
 * per epoch before 2023). The inventories carry no glacier ids, so an earlier outline
 * counts for this glacier when it contains a point of today's outline. Where it also holds
 * other present-day glaciers (tributaries once joined to it) its area is shared out in
 * proportion to the glaciers' 2023 areas.
 */
function epochAreas(feats, sgi) {
  const parts = feats.filter((f) => f.props.sgi_id === sgi);
  if (!parts.length) return [];
  const own = Number(parts[0].props.area_km2) || 0;
  // sample points of the main body only: a small detached part must not drag in a neighbour
  const bboxArea = (f) => (f.bbox[2] - f.bbox[0]) * (f.bbox[3] - f.bbox[1]);
  const main = parts.reduce((a, b) => (bboxArea(b) > bboxArea(a) ? b : a));
  const samples = [];
  const ring0 = main.rings[0];
  const step = Math.max(1, Math.floor(ring0.length / 30));
  for (let i = 0; i < ring0.length; i += step) samples.push(ring0[i]);
  const [w, s, e, n] = parts[0].props._bbox;
  const out = [];
  for (let ei = 0; ei < sets.length - 1; ei++) {
    let total = 0;
    for (const p of query(sets[ei], w, s, e, n)) {
      // the old outline must hold several points of today's outline (a shared ice divide
      // can put a stray vertex inside a neighbour; an old glacier may be split in pieces)
      let hit = 0;
      for (const [x, y] of samples) {
        if (x >= p.bbox[0] && x <= p.bbox[2] && y >= p.bbox[1] && y <= p.bbox[3] && flatInPoly(x, y, p.rings)) hit++;
      }
      if (hit < Math.max(2, samples.length * 0.12)) continue;
      const kx = 111320 * Math.cos((((p.bbox[1] + p.bbox[3]) / 2) * Math.PI) / 180);
      let a = flatAreaM2(p.rings[0], kx, 110540);
      for (let h = 1; h < p.rings.length; h++) a -= flatAreaM2(p.rings[h], kx, 110540);
      // other present-day glaciers inside the same old outline
      const others = new Map();
      for (const f of feats) {
        const id = f.props.sgi_id;
        if (id === sgi || others.has(id)) continue;
        const b = f.bbox;
        if (b[2] < p.bbox[0] || b[0] > p.bbox[2] || b[3] < p.bbox[1] || b[1] > p.bbox[3]) continue;
        if (flatInPoly(f.rings[0][0][0], f.rings[0][0][1], p.rings)) others.set(id, Number(f.props.area_km2) || 0);
      }
      let rest = 0;
      for (const v of others.values()) rest += v;
      total += (a / 1e6) * (own + rest > 0 ? own / (own + rest) : 1);
    }
    out.push(total);
  }
  return out;
}

self.onmessage = async (ev) => {
  const m = ev.data;
  if (m.type === "pick") {
    const feats = await loadPick(m.url);
    let hit = null;
    for (const f of feats) {
      const b = f.bbox;
      if (m.lon < b[0] || m.lon > b[2] || m.lat < b[1] || m.lat > b[3]) continue;
      if (!inRing(m.lon, m.lat, f.rings[0])) continue;
      if (f.rings.slice(1).some((h) => inRing(m.lon, m.lat, h))) continue;
      hit = f.props;
      break;
    }
    self.postMessage({ type: "pick", id: m.id, props: hit });
    return;
  }
  if (m.type === "bandAt") {
    // which uncovered-land band is at lon/lat, and which of today's glaciers left it:
    // the largest SGI2023 glacier inside the same 1850 ice area (null = it has vanished)
    await ready;
    let v = 0;
    sets.forEach((set, k) => {
      if (polysAt(set, m.lon, m.lat).length) v = k + 1;
    });
    let sgi = null;
    let name = null;
    if (v >= 1 && v <= 5) {
      const base = polysAt(sets[0], m.lon, m.lat).sort(
        (a, b) => (b.bbox[2] - b.bbox[0]) * (b.bbox[3] - b.bbox[1]) - (a.bbox[2] - a.bbox[0]) * (a.bbox[3] - a.bbox[1])
      )[0];
      if (base) {
        const feats = await loadPick(m.url);
        const [w, s, e, n] = base.bbox;
        let best = 0;
        for (const f of feats) {
          const b = f.bbox;
          if (b[0] < w || b[2] > e || b[1] < s || b[3] > n) continue;
          const [x, y] = f.rings[0][0];
          if (!inFlatRing(x, y, base.rings[0])) continue;
          const a = Number(f.props.area_km2) || 0;
          if (a > best) {
            best = a;
            sgi = f.props.sgi_id;
            name = f.props.name;
          }
        }
      }
    }
    self.postMessage({ type: m.type, id: m.id, band: { v, sgi, name } });
    return;
  }
  if (m.type === "basinAreas") {
    // the glacier's 1850 footprint (largest 1850 polygon containing the probe point), and
    // the ice area inside it in every inventory: robust to glaciers that split apart
    await ready;
    const base = polysAt(sets[0], m.lon, m.lat).sort(
      (a, b) => (b.bbox[2] - b.bbox[0]) * (b.bbox[3] - b.bbox[1]) - (a.bbox[2] - a.bbox[0]) * (a.bbox[3] - a.bbox[1])
    )[0];
    if (!base) {
      self.postMessage({ type: m.type, id: m.id, areas: null });
      return;
    }
    const kx = 111320 * Math.cos((m.lat * Math.PI) / 180);
    const ky = 110540;
    const ringArea = (r) => {
      let a = 0;
      for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) a += (r[j] * kx) * (r[i + 1] * ky) - (r[i] * kx) * (r[j + 1] * ky);
      return Math.abs(a) / 2;
    };
    const polyArea = (p) => ringArea(p.rings[0]) - p.rings.slice(1).reduce((s, h) => s + ringArea(h), 0);
    const [w, s, e, n] = base.bbox;
    const areas = sets.map((set) => {
      let km2 = 0;
      for (const p of query(set, w, s, e, n)) {
        // inside the 1850 footprint? test the polygon's mean vertex
        const r = p.rings[0];
        let x = 0;
        let y = 0;
        for (let i = 0; i < r.length; i += 2) {
          x += r[i];
          y += r[i + 1];
        }
        x /= r.length / 2;
        y /= r.length / 2;
        if (inFlatRing(x, y, base.rings[0])) km2 += polyArea(p) / 1e6;
      }
      return km2;
    });
    self.postMessage({ type: m.type, id: m.id, areas, rim: Array.from(base.rings[0]) });
    return;
  }
  if (m.type === "pastOutlines" || m.type === "eraAt") {
    await ready;
    if (m.type === "eraAt") {
      // last inventory in which this point was ice: 0 = never, 1 = 1850 … 6 = 2023
      let v = 0;
      sets.forEach((set, k) => {
        if (polysAt(set, m.lon, m.lat).length) v = k + 1;
      });
      self.postMessage({ type: m.type, id: m.id, v });
      return;
    }
    // the outline of the glacier containing the probe point, in every inventory
    // (largest containing polygon; null where the point was not ice that year)
    const out = sets.map((set) => {
      const hits = polysAt(set, m.lon, m.lat);
      if (!hits.length) return null;
      let best = hits[0];
      const area = (p) => (p.bbox[2] - p.bbox[0]) * (p.bbox[3] - p.bbox[1]);
      for (const p of hits) if (area(p) > area(best)) best = p;
      return Array.from(best.rings[0]);
    });
    self.postMessage({ type: m.type, id: m.id, outlines: out });
    return;
  }
  if (m.type === "eraSpots") {
    // where to label each era of uncovered land around a glacier: rasterise the area,
    // then pick, per era, the pixel deepest inside its patches (max chamfer distance to an
    // edge), favouring patches near the centre so labels sit by the focused glacier
    await ready;
    const [w, s, e, n] = m.bbox;
    const { idx } = rasterise(w, s, e, n);
    const N = TILE;
    const spots = [];
    const dist = new Float32Array(N * N);
    // keep labels off a line drawn there (the retreat ruler): pixel distance to it
    const avoid = (m.avoid || []).map(([lon, lat]) => [((lon - w) / (e - w)) * N, ((n - lat) / (n - s)) * N]);
    const lineDist = (x, y) => {
      let best = Infinity;
      for (let i = 0; i < avoid.length - 1; i++) {
        const [ax, ay] = avoid[i];
        const [bx, by] = avoid[i + 1];
        const vx = bx - ax;
        const vy = by - ay;
        const t = Math.max(0, Math.min(1, ((x - ax) * vx + (y - ay) * vy) / (vx * vx + vy * vy || 1)));
        best = Math.min(best, Math.hypot(x - ax - t * vx, y - ay - t * vy));
      }
      return best;
    };
    // v = 1..5: eras of uncovered land; v = 6: today's ice (where the thickness number goes)
    for (let v = 1; v <= 6; v++) {
      for (let i = 0; i < dist.length; i++) dist[i] = idx[i] === v ? 1e9 : 0;
      for (let y = 0; y < N; y++)
        for (let x = 0; x < N; x++) {
          const i = y * N + x;
          if (!dist[i]) continue;
          let d = dist[i];
          if (x > 0) d = Math.min(d, dist[i - 1] + 1);
          if (y > 0) d = Math.min(d, dist[i - N] + 1);
          if (x > 0 && y > 0) d = Math.min(d, dist[i - N - 1] + 1.414);
          if (x < N - 1 && y > 0) d = Math.min(d, dist[i - N + 1] + 1.414);
          if (x === 0 || y === 0 || x === N - 1) d = Math.min(d, 1);
          dist[i] = d;
        }
      let best = -1;
      let bestScore = 0;
      for (let y = N - 1; y >= 0; y--)
        for (let x = N - 1; x >= 0; x--) {
          const i = y * N + x;
          if (!dist[i]) continue;
          let d = dist[i];
          if (x < N - 1) d = Math.min(d, dist[i + 1] + 1);
          if (y < N - 1) d = Math.min(d, dist[i + N] + 1);
          if (x < N - 1 && y < N - 1) d = Math.min(d, dist[i + N + 1] + 1.414);
          if (x > 0 && y < N - 1) d = Math.min(d, dist[i + N - 1] + 1.414);
          if (y === N - 1) d = Math.min(d, 1);
          dist[i] = d;
          const r = Math.hypot(x - N / 2, y - N / 2) / (N / 2);
          let score = d * (1 - 0.8 * Math.min(1, r));
          if (avoid.length > 1 && v < 6) score *= Math.max(0.3, Math.min(1, lineDist(x, y) / 8));
          if (score > bestScore) {
            bestScore = score;
            best = i;
          }
        }
      if (best < 0 || dist[best] < 1.6) continue; // patch too thin to hold a label
      const bx = best % N;
      const by = (best / N) | 0;
      const pxM = ((e - w) / N) * 111320 * Math.cos((((s + n) / 2) * Math.PI) / 180);
      spots.push({
        k: v - 1,
        lon: w + ((bx + 0.5) / N) * (e - w),
        lat: n - ((by + 0.5) / N) * (n - s),
        depthM: dist[best] * pxM, // distance from the spot to the patch edge, metres
      });
    }
    self.postMessage({ type: "eraSpots", id: m.id, spots });
    return;
  }
  if (m.type === "outline") {
    // every polygon part of one glacier: rings as flat [lon,lat,...] arrays + properties
    const feats = await loadPick(m.url);
    const parts = feats.filter((f) => f.props.sgi_id === m.sgi);
    const rings = parts.flatMap((f) => f.rings.map((r) => r.flat()));
    // per part: [outer, ...holes], for filled polygons
    const polys = parts.map((f) => f.rings.map((r) => r.flat()));
    let areas = [];
    if (parts.length) {
      await ready;
      areas = epochAreas(feats, m.sgi);
    }
    self.postMessage({ type: "outline", id: m.id, props: parts[0]?.props ?? null, rings, polys, areas });
    return;
  }
  if (m.type === "init") {
    sets = decodeEpochs(m.buf).map(buildSet);
    self._resolveReady();
    self.postMessage({ type: "ready" });
    return;
  }
  if (m.type === "tile") {
    await ready;
    const { idx, mask, melt } = tileWithMelt(m.level, m.x, m.y);
    self.postMessage({ type: "tile", id: m.id, idx, mask, melt }, [idx.buffer, melt.buffer]);
  }
};
