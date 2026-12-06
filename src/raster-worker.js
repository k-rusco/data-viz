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

const canvas = new OffscreenCanvas(TILE, TILE);
const ctx = canvas.getContext("2d", { willReadFrequently: true });
const CHANNEL = ["#ff0000", "#00ff00", "#0000ff"];

function drawGroup(group, w, s, e, n) {
  // group: up to three epoch indices → R, G, B
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, TILE, TILE);
  ctx.globalCompositeOperation = "lighter";
  const sx = TILE / (e - w);
  const sy = TILE / (n - s);
  const pad = (e - w) * 0.01;
  let any = false;
  group.forEach((ei, ch) => {
    const polys = query(sets[ei], w - pad, s - pad, e + pad, n + pad);
    if (!polys.length) return;
    any = true;
    ctx.beginPath();
    for (const p of polys) {
      for (const r of p.rings) {
        ctx.moveTo((r[0] - w) * sx, (n - r[1]) * sy);
        for (let i = 2; i < r.length; i += 2) ctx.lineTo((r[i] - w) * sx, (n - r[i + 1]) * sy);
        ctx.closePath();
      }
    }
    ctx.fillStyle = CHANNEL[ch];
    ctx.fill("evenodd");
  });
  return any ? ctx.getImageData(0, 0, TILE, TILE).data : null;
}

function rasterise(w, s, e, n) {
  const idx = new Uint8Array(TILE * TILE);
  let mask = 0;
  const groups = [[0, 1, 2], [3, 4, 5]].map((g) => g.filter((i) => i < sets.length));
  for (const g of groups) {
    if (!g.length) continue;
    const px = drawGroup(g, w, s, e, n);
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
    const { idx, mask } = rasterise(m.w, m.s, m.e, m.n);
    self.postMessage({ type: "tile", id: m.id, idx, mask }, [idx.buffer]);
  }
};
