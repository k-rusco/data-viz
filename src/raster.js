/* global Cesium */
// Canvas-rasterised imagery layers draped on the terrain.
//
// Each layer is "paint these polygons, then erase those polygons", evaluated per tile.
// That gives exact boolean differences between inventories without any GIS library:
//   uncovered land of era k = ice(epoch k) − ice(every later epoch)
//   ghost ice of epoch k    = ice(epoch k) − ice(2023)

export const SWISS_RECT_DEG = [5.9, 45.75, 10.55, 47.85];
const TILE = 256;
const MAX_LEVEL = 14;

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

  query(w, s, e, n) {
    const out = new Set();
    for (let gx = Math.floor(w / CELL); gx <= Math.floor(e / CELL); gx++) {
      for (let gy = Math.floor(s / CELL); gy <= Math.floor(n / CELL); gy++) {
        const a = this.grid.get(gx * 10000 + gy);
        if (!a) continue;
        for (const i of a) {
          const b = this.polys[i].bbox;
          if (b[2] >= w && b[0] <= e && b[3] >= s && b[1] <= n) out.add(i);
        }
      }
    }
    return [...out].map((i) => this.polys[i]);
  }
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
  for (let i = 0; i < 520; i++) {
    const v = rnd();
    g.fillStyle = v > 0.5 ? `rgba(255,240,220,${0.10 * rnd()})` : `rgba(20,6,0,${0.22 * rnd()})`;
    g.fillRect(rnd() * 64, rnd() * 64, 1 + rnd() * 2, 1 + rnd() * 1.5);
  }
  return c;
}

function hatchPattern(fill, line) {
  const c = document.createElement("canvas");
  c.width = c.height = 12;
  const g = c.getContext("2d");
  g.fillStyle = fill;
  g.fillRect(0, 0, 12, 12);
  g.strokeStyle = line;
  g.lineWidth = 1.6;
  g.beginPath();
  // 45° hatch that tiles seamlessly
  g.moveTo(-3, 3); g.lineTo(3, -3);
  g.moveTo(-3, 15); g.lineTo(15, -3);
  g.moveTo(9, 15); g.lineTo(15, 9);
  g.stroke();
  return c;
}

// ---------- imagery provider ----------
class CanvasPolygonProvider {
  constructor({ paint, erase = [], fill, stroke, strokeWidth = 1.2, minPx = 0 }) {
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
    this.maximumLevel = MAX_LEVEL;
    this.tileDiscardPolicy = undefined;
    this.errorEvent = new Cesium.Event();
    this.credit = new Cesium.Credit("GLAMOS");
    this.proxy = undefined;
    this.hasAlphaChannel = true;
    this.ready = true;
    this.readyPromise = Promise.resolve(true);
  }

  getTileCredits() {
    return undefined;
  }

  pickFeatures() {
    return undefined;
  }

  requestImage(x, y, level) {
    const r = this.tilingScheme.tileXYToRectangle(x, y, level);
    const w = Cesium.Math.toDegrees(r.west);
    const e = Cesium.Math.toDegrees(r.east);
    const s = Cesium.Math.toDegrees(r.south);
    const n = Cesium.Math.toDegrees(r.north);
    const canvas = document.createElement("canvas");
    canvas.width = TILE;
    canvas.height = TILE;
    const ctx = canvas.getContext("2d");
    const pad = (e - w) * 0.02;
    const polys = this.paint.flatMap((set) => set.query(w - pad, s - pad, e + pad, n + pad));
    if (!polys.length) return Promise.resolve(canvas);

    const tf = { w, n, sx: TILE / (e - w), sy: TILE / (n - s) };
    tracePolys(ctx, polys, tf);
    if (this.fill instanceof HTMLCanvasElement) {
      ctx.fillStyle = ctx.createPattern(this.fill, "repeat");
    } else {
      ctx.fillStyle = this.fill;
    }
    ctx.fill("evenodd");
    // outlines only where a pixel is small enough (~<60 m) that a line reads as a line
    if (this.stroke && level >= 10) {
      ctx.strokeStyle = this.stroke;
      ctx.lineWidth = level >= 12 ? this.strokeWidth * 1.4 : this.strokeWidth;
      ctx.stroke();
    }
    if (this.erase.length) {
      ctx.globalCompositeOperation = "destination-out";
      const er = this.erase.flatMap((set) => set.query(w - pad, s - pad, e + pad, n + pad));
      if (er.length) {
        tracePolys(ctx, er, tf);
        ctx.fillStyle = "#000";
        ctx.fill("evenodd");
        // a hair of extra erase hides co-registration slivers between inventories
        if (level >= 11) {
          ctx.lineWidth = level >= 13 ? 1.6 : 1.0;
          ctx.strokeStyle = "#000";
          ctx.stroke();
        }
      }
      ctx.globalCompositeOperation = "source-over";
    }
    return Promise.resolve(canvas);
  }
}

// ---------- palette ----------
// Land uncovered in each interval: one hue (ember), dark → bright, newest brightest.
export const ERA_COLORS = ["#6e2a1c", "#9c3b22", "#c8542a", "#e9793a", "#ffb067"];
export const ICE_GHOST_FILL = "rgba(168, 214, 240, 0.30)";
export const ICE_GHOST_LINE = "rgba(214, 240, 255, 0.55)";

/**
 * Build all inventory-driven imagery layers.
 * @param epochs Map year -> PolygonSet (must include 2023)
 */
export function addRetreatLayers(viewer, epochs) {
  const years = [...epochs.keys()].sort((a, b) => a - b);
  const layers = viewer.imageryLayers;
  const eras = [];
  const ghosts = [];

  // Uncovered land, oldest first so newer bands sit on top
  for (let i = 0; i < years.length - 1; i++) {
    const later = years.slice(i + 1).map((y) => epochs.get(y));
    const provider = new CanvasPolygonProvider({
      paint: [epochs.get(years[i])],
      erase: later,
      fill: grainPattern(ERA_COLORS[i], i + 3),
    });
    const layer = layers.addImageryProvider(provider);
    layer.alpha = 0;
    layer.show = false;
    eras.push({ from: years[i], to: years[i + 1], layer });
  }

  // Ghost ice for each past inventory (minus today's ice, which is drawn live on top)
  const hatch = hatchPattern(ICE_GHOST_FILL, ICE_GHOST_LINE);
  for (let i = 0; i < years.length - 1; i++) {
    const provider = new CanvasPolygonProvider({
      paint: [epochs.get(years[i])],
      erase: [epochs.get(2023)],
      fill: hatch,
      stroke: "rgba(225, 244, 255, 0.85)",
      strokeWidth: 1.1,
    });
    const layer = layers.addImageryProvider(provider);
    layer.alpha = 0;
    layer.show = false;
    ghosts.push({ year: years[i], layer });
  }

  // The Little-Ice-Age high-water mark: a fine 1850 contour, always present
  const limit = layers.addImageryProvider(
    new CanvasPolygonProvider({
      paint: [epochs.get(years[0])],
      erase: [],
      fill: "rgba(0,0,0,0)",
      stroke: "rgba(235, 248, 255, 0.55)",
      strokeWidth: 0.9,
    })
  );
  limit.alpha = 0.8;

  return { years, eras, ghosts, limit };
}
