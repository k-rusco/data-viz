/* global Cesium */
// Canvas-rasterised imagery layers draped on the terrain.
//
// Each layer is "paint these polygons, then erase those polygons", evaluated per tile.
// That gives exact boolean differences between inventories without any GIS library:
//   uncovered land of era k = ice(epoch k) − ice(every later epoch)

export const SWISS_RECT_DEG = [5.9, 45.75, 10.55, 47.85];
const TILE = 256;
const MAX_LEVEL = 12;
const CACHE_MAX = 384;
/** How many scar/ice tiles to rasterise per animation frame (keeps pan/zoom responsive). */
const PAINTS_PER_FRAME = 3;

// ---------- shared paint scheduler (one queue for all providers) ----------
const paintQueue = [];
let paintScheduled = false;

function enqueuePaint(fn) {
  return new Promise((resolve, reject) => {
    paintQueue.push({ fn, resolve, reject });
    if (paintScheduled) return;
    paintScheduled = true;
    const pump = () => {
      const batch = paintQueue.splice(0, PAINTS_PER_FRAME);
      for (const job of batch) {
        try {
          job.resolve(job.fn());
        } catch (err) {
          job.reject(err);
        }
      }
      if (paintQueue.length) {
        requestAnimationFrame(pump);
      } else {
        paintScheduled = false;
      }
    };
    requestAnimationFrame(pump);
  });
}

// ---------- canvas pool (avoids alloc thrash while panning) ----------
const canvasPool = [];
function borrowCanvas() {
  const c = canvasPool.pop() || document.createElement("canvas");
  c.width = TILE;
  c.height = TILE;
  return c;
}
function releaseCanvas(c) {
  if (canvasPool.length < 24) {
    const ctx = c.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, TILE, TILE);
    canvasPool.push(c);
  }
}

// ---------- polygon store with a coarse grid index ----------
const CELL = 0.05; // degrees

export class PolygonSet {
  constructor(raw) {
    // raw: [[bbox, ring, ring...], ...] — ring is a flat lon/lat array
    this.polys = raw.map((p) => ({
      bbox: p[0],
      rings: p.slice(1).map((r) => Float64Array.from(r)),
    }));
    this.grid = new Map();
    this.polys.forEach((p, i) => {
      const [w, s, e, n] = p.bbox;
      for (let gx = Math.floor(w / CELL); gx <= Math.floor(e / CELL); gx++) {
        for (let gy = Math.floor(s / CELL); gy <= Math.floor(n / CELL); gy++) {
          const k = gx * 10000 + gy;
          let a = this.grid.get(k);
          if (!a) this.grid.set(k, (a = []));
          a.push(i);
        }
      }
    });
  }

  /** Merge several PolygonSets into one (used so scar erase is a single query). */
  static merge(sets) {
    const raw = [];
    for (const set of sets) {
      for (const p of set.polys) {
        raw.push([p.bbox, ...p.rings]);
      }
    }
    return new PolygonSet(raw);
  }

  query(w, s, e, n) {
    const out = [];
    const seen = new Set();
    for (let gx = Math.floor(w / CELL); gx <= Math.floor(e / CELL); gx++) {
      for (let gy = Math.floor(s / CELL); gy <= Math.floor(n / CELL); gy++) {
        const a = this.grid.get(gx * 10000 + gy);
        if (!a) continue;
        for (const i of a) {
          if (seen.has(i)) continue;
          const b = this.polys[i].bbox;
          if (b[2] >= w && b[0] <= e && b[3] >= s && b[1] <= n) {
            seen.add(i);
            out.push(this.polys[i]);
          }
        }
      }
    }
    return out;
  }
}

/** Drop sub-pixel polys and thin ring vertices at coarse zoom levels. */
function filterPolys(polys, tileSpanDeg, level) {
  const minSpan = tileSpanDeg / TILE; // ~1 px
  const stride = level >= 11 ? 1 : level >= 9 ? 2 : level >= 7 ? 4 : 8;
  if (stride === 1 && minSpan <= 0) return polys;

  const out = [];
  for (const p of polys) {
    const [bw, bs, be, bn] = p.bbox;
    if (be - bw < minSpan && bn - bs < minSpan) continue;
    if (stride === 1) {
      out.push(p);
      continue;
    }
    const rings = [];
    for (const r of p.rings) {
      if (r.length <= 8) {
        rings.push(r);
        continue;
      }
      const thinned = [];
      thinned.push(r[0], r[1]);
      for (let i = 2 * stride; i < r.length - 2; i += 2 * stride) {
        thinned.push(r[i], r[i + 1]);
      }
      // keep last vertex so the ring closes cleanly
      thinned.push(r[r.length - 2], r[r.length - 1]);
      if (thinned.length >= 6) rings.push(thinned);
    }
    if (rings.length) out.push({ bbox: p.bbox, rings });
  }
  return out;
}

function tracePolys(ctx, polys, tf) {
  ctx.beginPath();
  for (const p of polys) {
    for (const r of p.rings) {
      ctx.moveTo((r[0] - tf.w) * tf.sx, (tf.n - r[1]) * tf.sy);
      for (let i = 2; i < r.length; i += 2) {
        ctx.lineTo((r[i] - tf.w) * tf.sx, (tf.n - r[i + 1]) * tf.sy);
      }
      ctx.closePath();
    }
  }
}

// ---------- textures ----------
function grainPattern(hex, seed = 1) {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  g.fillStyle = hex;
  g.fillRect(0, 0, 64, 64);
  let s = seed * 9301;
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  // Fewer speckles — pattern is tiled; density still reads as grain
  for (let i = 0; i < 180; i++) {
    const v = rnd();
    g.fillStyle = v > 0.5 ? `rgba(255,240,220,${0.10 * rnd()})` : `rgba(20,6,0,${0.22 * rnd()})`;
    g.fillRect(rnd() * 64, rnd() * 64, 1 + rnd() * 2, 1 + rnd() * 1.5);
  }
  return c;
}

/** Flat white ice fill (no stroke, no blue tint). */
function iceFillPattern() {
  const c = document.createElement("canvas");
  c.width = c.height = 8;
  const g = c.getContext("2d");
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, 8, 8);
  return c;
}

const EMPTY_TILE = (() => {
  const c = document.createElement("canvas");
  c.width = c.height = TILE;
  return c;
})();

// ---------- imagery provider ----------
class CanvasPolygonProvider {
  /**
   * @param {{ paint: PolygonSet[], erase?: PolygonSet[], fill: CanvasImageSource|string, stroke?: string, strokeWidth?: number, maxLevel?: number }} opts
   */
  constructor({ paint, erase = [], fill, stroke, strokeWidth = 1.2, maxLevel = MAX_LEVEL }) {
    this.paint = paint;
    this.erase = erase;
    this.fill = fill; // canvas (pattern source) or css colour
    this.stroke = stroke;
    this.strokeWidth = strokeWidth;
    this.tilingScheme = new Cesium.GeographicTilingScheme();
    this.rectangle = Cesium.Rectangle.fromDegrees(...SWISS_RECT_DEG);
    this.tileWidth = TILE;
    this.tileHeight = TILE;
    this.minimumLevel = 0;
    this.maximumLevel = maxLevel;
    this.tileDiscardPolicy = undefined;
    this.errorEvent = new Cesium.Event();
    this.credit = new Cesium.Credit("GLAMOS");
    this.proxy = undefined;
    this.hasAlphaChannel = true;
    this.ready = true;
    this.readyPromise = Promise.resolve(true);
    this._cache = new Map();
    this._inflight = new Map();
    // Pattern is bound to a context — create once on a scratch ctx and reuse the CanvasPattern
    this._pattern = null;
    if (fill instanceof HTMLCanvasElement) {
      const scratch = document.createElement("canvas").getContext("2d");
      this._pattern = scratch.createPattern(fill, "repeat");
    }
  }

  getTileCredits() {
    return undefined;
  }

  pickFeatures() {
    return undefined;
  }

  requestImage(x, y, level) {
    const key = (level << 24) ^ (x << 12) ^ y;
    const hit = this._cache.get(key);
    if (hit) {
      this._cache.delete(key);
      this._cache.set(key, hit);
      return Promise.resolve(hit);
    }

    // Cheap empty-tile check stays synchronous so Cesium can discard ocean/lowland fast
    const r = this.tilingScheme.tileXYToRectangle(x, y, level);
    const w = Cesium.Math.toDegrees(r.west);
    const e = Cesium.Math.toDegrees(r.east);
    const s = Cesium.Math.toDegrees(r.south);
    const n = Cesium.Math.toDegrees(r.north);
    const pad = (e - w) * 0.02;
    const span = e - w;
    let polys = [];
    for (const set of this.paint) {
      const q = set.query(w - pad, s - pad, e + pad, n + pad);
      for (const p of q) polys.push(p);
    }
    if (!polys.length) {
      this._remember(key, EMPTY_TILE);
      return Promise.resolve(EMPTY_TILE);
    }

    const pending = this._inflight.get(key);
    if (pending) return pending;

    // Heavy canvas work runs on a frame budget so pan/zoom stays interactive
    const job = enqueuePaint(() => {
      const cached = this._cache.get(key);
      if (cached) return cached;

      const paintPolys = filterPolys(polys, span, level);
      if (!paintPolys.length) {
        this._remember(key, EMPTY_TILE);
        return EMPTY_TILE;
      }

      const canvas = borrowCanvas();
      const ctx = canvas.getContext("2d", { alpha: true });
      ctx.clearRect(0, 0, TILE, TILE);
      const tf = { w, n, sx: TILE / (e - w), sy: TILE / (n - s) };
      tracePolys(ctx, paintPolys, tf);
      ctx.fillStyle = this._pattern || this.fill;
      ctx.fill("evenodd");

      if (this.stroke && level >= 10) {
        ctx.strokeStyle = this.stroke;
        ctx.lineWidth = level >= 12 ? this.strokeWidth * 1.4 : this.strokeWidth;
        ctx.stroke();
      }

      if (this.erase.length) {
        ctx.globalCompositeOperation = "destination-out";
        let er = [];
        for (const set of this.erase) {
          const q = set.query(w - pad, s - pad, e + pad, n + pad);
          for (const p of q) er.push(p);
        }
        er = filterPolys(er, span, level);
        if (er.length) {
          tracePolys(ctx, er, tf);
          ctx.fillStyle = "#000";
          ctx.fill("evenodd");
          if (level >= 11) {
            ctx.lineWidth = level >= 12 ? 1.6 : 1.0;
            ctx.strokeStyle = "#000";
            ctx.stroke();
          }
        }
        ctx.globalCompositeOperation = "source-over";
      }

      // Snapshot into a durable canvas so the pool can reuse the scratch buffer
      const out = document.createElement("canvas");
      out.width = TILE;
      out.height = TILE;
      out.getContext("2d").drawImage(canvas, 0, 0);
      releaseCanvas(canvas);
      this._remember(key, out);
      return out;
    }).finally(() => this._inflight.delete(key));

    this._inflight.set(key, job);
    return job;
  }

  _remember(key, canvas) {
    if (this._cache.size >= CACHE_MAX) {
      const oldest = this._cache.keys().next().value;
      this._cache.delete(oldest);
    }
    this._cache.set(key, canvas);
  }
}

// ---------- palette ----------
// Land uncovered in each interval: one hue (ember), dark → bright, newest brightest.
export const ERA_COLORS = ["#6e2a1c", "#9c3b22", "#c8542a", "#e9793a", "#ffb067"];

/**
 * Build inventory-driven uncovered-land imagery (fill only, no strokes).
 * @param epochs Map year -> PolygonSet (must include 2023)
 */
export function addRetreatLayers(viewer, epochs) {
  const years = [...epochs.keys()].sort((a, b) => a - b);
  const layers = viewer.imageryLayers;
  const eras = [];

  // Uncovered land, oldest first so newer bands sit on top
  for (let i = 0; i < years.length - 1; i++) {
    const later = years.slice(i + 1).map((y) => epochs.get(y));
    // One merged erase set → one spatial query instead of N per tile
    const erase = [PolygonSet.merge(later)];
    const provider = new CanvasPolygonProvider({
      paint: [epochs.get(years[i])],
      erase,
      fill: grainPattern(ERA_COLORS[i], i + 3),
      maxLevel: 12,
    });
    const layer = layers.addImageryProvider(provider);
    layer.alpha = 0;
    layer.show = false;
    eras.push({ from: years[i], to: years[i + 1], layer });
  }

  return { years, eras, limit: null };
}

/**
 * Ice present at each inventory year — draped above uncovered land so early years
 * cover the scars, then shrink/expand with the timeline as surface area changes.
 * @param epochs Map year -> PolygonSet
 */
export function addIcePresentLayers(viewer, epochs) {
  const years = [...epochs.keys()].sort((a, b) => a - b);
  const fill = iceFillPattern();
  const ice = [];
  for (const y of years) {
    const layer = viewer.imageryLayers.addImageryProvider(
      new CanvasPolygonProvider({
        paint: [epochs.get(y)],
        erase: [],
        fill,
        maxLevel: 12,
      })
    );
    layer.alpha = 0;
    layer.show = false;
    ice.push({ year: y, layer });
  }
  return { years, layers: ice };
}
