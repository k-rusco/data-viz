/* global Cesium */
// Overlay layers draped on the terrain: uncovered land, ice through time, 1850 limit.
//
// Performance design
//  • Polygons are rasterised once per tile in Web Workers (src/raster-worker.js) into an
//    "epoch index" (last inventory in which each pixel was ice). Results are cached (LRU)
//    and shared by all layers (land, ice per era, 1850 limit), so a tile is never traced twice.
//  • Each layer turns the index into pixels with a single cheap loop: no polygon work
//    on the main thread, so toggling or scrubbing never blocks the UI.
//  • Empty tiles become a shared 1×1 texture (saves GPU memory).
//  • Layers are never hidden via `show` (Cesium would drop and re-request all tiles);
//    visibility is controlled with `alpha` only.

export const SWISS_RECT_DEG = [5.9, 45.75, 10.55, 47.85];
const TILE = 256;
const MAX_LEVEL = 15; // ≈ 2.4 m/px: band edges stay crisp up close (Cesium picks the level by screen size)
const CACHE_TILES = 500; // × 128 KB (index + melt order) ≈ 64 MB
const MAX_IN_FLIGHT = 24;

// Land uncovered in each interval: an ORDINAL ramp in one hue (ember), oldest → newest,
// newest brightest (recent loss is the news). Validated with the dataviz ordinal checks
// against the dark relief (#2a2c30): monotone lightness, adjacent ΔL ≥ 0.06, single hue,
// oldest step ≥ 2:1 contrast (2.3:1) so even 1850–1931 losses stay visible.
export const ERA_COLORS = ["#a04a32", "#bb5a30", "#d47136", "#ec9048", "#ffb874"];
export const ICE_COLOR = "#e3e5e8"; // light gray-white (today's ice)
export const ICE_GLOW = "#f3f4f6"; // highlights on the ice

const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

// ---------------------------------------------------------------- worker pool + cache
class TileIndexService {
  constructor(url) {
    const n = Math.min(3, Math.max(1, (navigator.hardwareConcurrency || 4) >> 1));
    this.workers = [];
    this.pending = new Map();
    this.cache = new Map();
    this.nextId = 1;
    this.rr = 0;
    this.inFlight = 0;
    // outlines are fetched ONCE here and a copy is handed to each worker
    const data = fetch(url).then((r) => {
      if (!r.ok) throw new Error(`${url}: ${r.status}`);
      return r.arrayBuffer();
    });
    for (let i = 0; i < n; i++) {
      const w = new Worker(new URL("./raster-worker.js?v=20261208m", import.meta.url));
      w.onmessage = (ev) => {
        const m = ev.data;
        if (m.type === "bandAt") {
          this.pending.get(m.id)?.resolve(m.band);
          this.pending.delete(m.id);
          return;
        }
        if (m.type === "basinAreas") {
          this.pending.get(m.id)?.resolve(m.areas ? { areas: m.areas, rim: m.rim } : null);
          this.pending.delete(m.id);
          return;
        }
        if (m.type === "pastOutlines" || m.type === "eraAt") {
          this.pending.get(m.id)?.resolve(m.type === "eraAt" ? m.v : m.outlines);
          this.pending.delete(m.id);
          return;
        }
        if (m.type === "eraSpots") {
          this.pending.get(m.id)?.resolve(m.spots);
          this.pending.delete(m.id);
          return;
        }
        if (m.type === "outline") {
          this.pending.get(m.id)?.resolve({ props: m.props, rings: m.rings, polys: m.polys, areas: m.areas });
          this.pending.delete(m.id);
          return;
        }
        if (m.type === "pick") {
          this.pending.get(m.id)?.resolve(m.props);
          this.pending.delete(m.id);
          return;
        }
        if (m.type !== "tile") return;
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        this.inFlight--;
        p?.resolve({ idx: m.idx, mask: m.mask, melt: m.melt });
      };
      data.then((buf) => w.postMessage({ type: "init", buf: buf.slice(0) }));
      this.workers.push(w);
    }
  }

  /** Which SGI2023 glacier (properties) lies at lon/lat? Resolves null if none. */
  pick(lon, lat) {
    const id = this.nextId++;
    const promise = new Promise((resolve) => this.pending.set(id, { resolve }));
    this.workers[0].postMessage({
      type: "pick",
      id,
      lon,
      lat,
      url: new URL("./public/data/glaciers.geojson", location.href).href,
    });
    return promise;
  }

  /** Best label spot per era of uncovered land inside bbox [w,s,e,n] → [{k, lon, lat}] */
  eraSpots(bbox, avoid) {
    const id = this.nextId++;
    const promise = new Promise((resolve) => this.pending.set(id, { resolve }));
    this.workers[1 % this.workers.length].postMessage({ type: "eraSpots", id, bbox, avoid });
    return promise;
  }

  /** generic one-shot request to a worker */
  ask(type, payload) {
    const id = this.nextId++;
    const promise = new Promise((resolve) => this.pending.set(id, { resolve }));
    this.workers[1 % this.workers.length].postMessage({ type, id, ...payload });
    return promise;
  }

  /** Outline rings + properties of one glacier by SGI id. */
  outline(sgi) {
    const id = this.nextId++;
    const promise = new Promise((resolve) => this.pending.set(id, { resolve }));
    this.workers[0].postMessage({
      type: "outline",
      id,
      sgi,
      url: new URL("./public/data/glaciers.geojson", location.href).href,
    });
    return promise;
  }

  /** Returns a promise of {idx, mask}, or undefined if the queue is full (caller retries). */
  get(x, y, level, rect) {
    const key = `${level}/${x}/${y}`;
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key); // LRU: move to the end
      this.cache.set(key, hit);
      return hit;
    }
    if (this.inFlight >= MAX_IN_FLIGHT) return undefined;
    const id = this.nextId++;
    const promise = new Promise((resolve) => this.pending.set(id, { resolve }));
    this.inFlight++;
    // every tile inside one zoom-12 area goes to the same worker, which caches that
    // area's melt timing (see raster-worker.js)
    const d = Math.max(0, level - 12);
    const w = this.workers[((((x >> d) * 73856093) ^ ((y >> d) * 19349663)) >>> 0) % this.workers.length];
    w.postMessage({ type: "tile", id, level, x, y });
    this.cache.set(key, promise);
    if (this.cache.size > CACHE_TILES) this.cache.delete(this.cache.keys().next().value);
    return promise;
  }
}

// ---------------------------------------------------------------- pixel painters
const EMPTY = (() => {
  const c = document.createElement("canvas");
  c.width = c.height = 1;
  return c;
})();

function toCanvas(img) {
  const c = document.createElement("canvas");
  c.width = c.height = TILE;
  c.getContext("2d").putImageData(img, 0, 0);
  return c;
}

/** Is any 4-neighbour (inside the tile) outside the region? */
function isEdge(idx, i, x, y, inside) {
  return (
    (x > 0 && !inside(idx[i - 1])) ||
    (x < TILE - 1 && !inside(idx[i + 1])) ||
    (y > 0 && !inside(idx[i - TILE])) ||
    (y < TILE - 1 && !inside(idx[i + TILE]))
  );
}

// ---------------------------------------------------------------- the two map layers
// LAND (bottom): every patch of land the ice has left, in its era's colour, static.
// ICE (top): all ice there has been since 1850, opaque, drawn over the land. Each pixel
// carries when it melts (from the worker), and the layer's colorToAlpha threshold hides
// every pixel whose time has passed. Moving the timeline changes one number: the ice edge
// moves smoothly, with no tiles repainted, no layers swapped, no seams, and the land
// colour shows exactly where the ice has gone, at exactly the same edge.
//
// Precision: one ICE layer per era, each with the full 0–254 range for its own era (rings
// still to melt are 255, gone rings are transparent); only the era in progress is shown.
// At an inventory year the outgoing and incoming layer show the same picture.
//
// Invisible encoding: the melt time is stored in the blue channel and the layer is drawn
// at saturation 0, with red/green set so the luminance is the same whatever the blue: the
// ice looks one even grey-white. (Cesium tests colorToAlpha on the raw texel, before the
// saturation step.) Texture filtering interpolates the time, so the edge glides between
// pixels. The ice is opaque so no land colour shows through it; a 27 % copy of the relief
// on top of everything (app.js) gives back the relief the translucent ice used to show.

// Level of detail for the land: from far away each era is a solid fill (otherwise it
// vanishes at country scale); up close a wash with a crisp contour at the era's edge.
const ERA_WASH = 130; // interior alpha up close (0–255)
const ERA_EDGE = 205; // edge
function paintLand(idx, level) {
  const contour = level >= 10;
  const cols = ERA_COLORS.map(hexRgb);
  const img = new ImageData(TILE, TILE);
  const d = img.data;
  for (let y = 0, i = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++, i++) {
      const v = idx[i];
      if (!v || v > cols.length) continue;
      const [r, g, b] = cols[v - 1];
      const j = i * 4;
      d[j] = r;
      d[j + 1] = g;
      d[j + 2] = b;
      d[j + 3] = !contour ? 255 : isEdge(idx, i, x, y, (u) => u === v) ? ERA_EDGE : ERA_WASH;
    }
  }
  return img;
}

// un-premultiplied upload: transparent texels keep their encoded time, so filtering at
// the edge of the ice never pulls the time towards 0 (no fringe). Cesium uploads textures
// with flipY, which WebGL ignores for an ImageBitmap: the bitmap must come pre-flipped
// (as Cesium's own bitmaps do), or the tile is drawn upside down.
const toBitmap = (img) => createImageBitmap(img, { premultiplyAlpha: "none", imageOrientation: "flipY" });

const ICE_BODY = [226, 229, 232]; // light grey-white
export const ICE_OPACITY = 185 / 255; // how much the ice used to cover the relief
const LUM = [0.2125, 0.7154, 0.0721]; // Cesium's czm_saturation weights
const lumOf = (c) => LUM[0] * c[0] + LUM[1] * c[1] + LUM[2] * c[2];
const ICE_L = lumOf(ICE_BODY);
const ICE_EDGE_L = lumOf([250, 251, 252]);
/** red = green so that, with blue = b, the luminance is L */
const rgFor = (L, b) => Math.round((L - LUM[2] * b) / (LUM[0] + LUM[1]));
export const ICE_KEY = [rgFor(ICE_L, 0), rgFor(ICE_L, 0), 0];

function paintIceEra(idx, melt, k, level) {
  const nEra = ERA_COLORS.length;
  const rim = level >= 9;
  const today = (v) => v === nEra + 1;
  const img = new ImageData(TILE, TILE);
  const d = img.data;
  for (let y = 0, i = 0, j = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++, i++, j += 4) {
      const v = idx[i];
      const ring = v - 1;
      // gone (or never ice): transparent, time 0; still to melt: 255; melting now: its t
      const b = !v || ring < k ? 0 : ring === k ? melt[i] : 255;
      // a bright rim where today's ice meets land that was never ice
      const L = rim && today(v) && isEdge(idx, i, x, y, (u) => u !== 0) ? ICE_EDGE_L : ICE_L;
      const rg = rgFor(L, b);
      d[j] = rg;
      d[j + 1] = rg;
      d[j + 2] = b;
      d[j + 3] = !v || ring < k ? 0 : 255;
    }
  }
  // transparent texels next to ice that stays (255) take its time too, so filtering never
  // pulls a lasting edge towards 0 and it does not erode as the threshold rises
  for (let y = 0, i = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++, i++) {
      const j = i * 4;
      if (d[j + 3]) continue;
      const keep = (n) => d[n * 4 + 3] && d[n * 4 + 2] === 255;
      if ((x > 0 && keep(i - 1)) || (x < TILE - 1 && keep(i + 1)) || (y > 0 && keep(i - TILE)) || (y < TILE - 1 && keep(i + TILE))) {
        const rg = rgFor(ICE_L, 255);
        d[j] = rg;
        d[j + 1] = rg;
        d[j + 2] = 255;
      }
    }
  }
  return img;
}

function paintLimit(idx) {
  const inside = (v) => v > 0;
  const img = new ImageData(TILE, TILE);
  const d = img.data;
  let any = false;
  for (let y = 0, i = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++, i++) {
      if (!idx[i] || !isEdge(idx, i, x, y, inside)) continue;
      const j = i * 4;
      d[j] = 235; d[j + 1] = 248; d[j + 2] = 255; d[j + 3] = 150;
      any = true;
    }
  }
  return any ? img : null;
}

// ---------------------------------------------------------------- imagery provider
class IndexLayerProvider {
  constructor(service, kind, k) {
    this.service = service;
    this.kind = kind; // 'land' | 'ice' | 'limit'
    this.k = k;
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

  relevant(mask) {
    if (this.kind === "land") return (mask & 0b111110) !== 0;
    if (this.kind === "ice") return (mask >> (this.k + 1)) !== 0; // ring k or later, or today's ice
    return mask !== 0;
  }

  requestImage(x, y, level) {
    if (this.kind === "limit" && level < 8) return Promise.resolve(EMPTY);
    const rect = this.tilingScheme.tileXYToRectangle(x, y, level);
    const p = this.service.get(x, y, level, rect);
    if (!p) return undefined; // queue full: Cesium retries next frame
    return p.then((r) => this.paintTile(r, level));
  }
  paintTile({ idx, mask, melt }, level) {
    if (!this.relevant(mask)) return EMPTY;
    if (this.kind === "ice") return toBitmap(paintIceEra(idx, melt, this.k, level));
    if (this.kind === "land") return toCanvas(paintLand(idx, level));
    const img = paintLimit(idx);
    return img ? toCanvas(img) : EMPTY;
  }
}

/**
 * Build all inventory-driven imagery layers.
 * @param epochYears inventory years, oldest → 2023
 * @param dataUrl    packed outlines of every inventory, same order (epochs.bin)
 */
export function addRetreatLayers(viewer, epochYears, dataUrl) {
  const service = new TileIndexService(dataUrl);
  const layers = viewer.imageryLayers;
  const add = (kind, k) => {
    const layer = layers.addImageryProvider(new IndexLayerProvider(service, kind, k));
    layer.alpha = 0;
    return layer;
  };
  const nEra = epochYears.length - 1;
  const land = add("land", 0);
  const ice = [];
  for (let k = 0; k < nEra; k++) {
    const l = add("ice", k);
    l.colorToAlpha = Cesium.Color.fromBytes(...ICE_KEY, 255);
    l.saturation = 0; // hides the encoding (see paintIceEra)
    ice.push(l);
  }
  const limit = add("limit", 0);
  limit.alpha = 0.8;
  let shown = { year: epochYears[0], ice: true, land: true };
  /**
   * Show year y: the era it falls in, and how far through it (linear in time, so the
   * edge moves at a steady pace and never stalls at an inventory year). Before 1850 the
   * 1850 extent, after the last inventory today's ice.
   */
  function setYear(y, { ice: iceOn = true, land: landOn = true } = {}) {
    shown = { year: y, ice: iceOn, land: landOn };
    const ys = epochYears;
    let k = 0;
    while (k < nEra - 1 && y >= ys[k + 1]) k++;
    const f = Math.min(1, Math.max(0, (y - ys[k]) / (ys[k + 1] - ys[k])));
    ice.forEach((l, i) => {
      const a = iceOn && i === k ? 1 : 0;
      if (l.alpha !== a) l.alpha = a;
    });
    // hidden where t < f; 0 disables colorToAlpha (nothing hidden); the last step keeps
    // t = 254 (melts at the very end) visible until the era is over
    const thr = f >= 1 ? 1 : f * (254.5 / 255);
    if (ice[k].colorToAlphaThreshold !== thr) ice[k].colorToAlphaThreshold = thr;
    const la = landOn ? 1 : 0;
    if (land.alpha !== la) land.alpha = la;
  }
  return { years: epochYears, land, ice, limit, setYear, get shown() { return shown; }, pick: (lon, lat) => service.pick(lon, lat), outline: (sgi) => service.outline(sgi), eraSpots: (bbox, avoid) => service.eraSpots(bbox, avoid),
    /** outline (flat [lon,lat,...]) of the glacier at lon/lat in each inventory, or null */
    pastOutlines: (lon, lat) => service.ask("pastOutlines", { lon, lat }),
    /** last inventory index+1 in which lon/lat was ice (0 never … 6 today) */
    eraAt: (lon, lat) => service.ask("eraAt", { lon, lat }),
    /** ice area (km²) inside the glacier's 1850 footprint, per inventory + that footprint */
    basinAreas: (lon, lat) => service.ask("basinAreas", { lon, lat }),
    /** band at lon/lat: {v (era+1), sgi + name of today's glacier that left it, or null} */
    bandAt: (lon, lat) =>
      service.ask("bandAt", { lon, lat, url: new URL("./public/data/glaciers.geojson", location.href).href }),
  };
}
