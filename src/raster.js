/* global Cesium */
// Overlay layers draped on the terrain: uncovered land per era, ghost ice, 1850 limit.
//
// Performance design
//  • Polygons are rasterised once per tile in Web Workers (src/raster-worker.js) into an
//    "epoch index" (last inventory in which each pixel was ice). Results are cached (LRU)
//    and shared by all 12 layers (eras, ghosts, today's ice, 1850 limit), so a tile is never traced twice.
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
      const w = new Worker(new URL("./raster-worker.js?v=20261207d", import.meta.url));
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
    const w = this.workers[this.rr++ % this.workers.length];
    w.postMessage({
      type: "tile",
      id,
      w: Cesium.Math.toDegrees(rect.west),
      s: Cesium.Math.toDegrees(rect.south),
      e: Cesium.Math.toDegrees(rect.east),
      n: Cesium.Math.toDegrees(rect.north),
    });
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

// Level of detail: from far away each era is a solid fill (otherwise it vanishes at
// country scale). Up close it becomes a faint wash with a crisp contour at the era's
// edge, like the former-ice-limit lines of a topographic map: the colour stays readable
// without large saturated blocks drowning the relief.
const ERA_WASH = 110; // interior alpha up close (0–255)
const ERA_EDGE = 175; // softened edge: a hint of the boundary, not a competing line
function paintEra(idx, k, level) {
  const want = k + 1;
  const [r, g, b] = hexRgb(ERA_COLORS[k]);
  const contour = level >= 10;
  const inside = (v) => v === want;
  const img = new ImageData(TILE, TILE);
  const d = img.data;
  for (let y = 0, i = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++, i++) {
      if (idx[i] !== want) continue;
      const j = i * 4;
      d[j] = r;
      d[j + 1] = g;
      d[j + 2] = b;
      d[j + 3] = !contour ? 255 : isEdge(idx, i, x, y, inside) ? ERA_EDGE : ERA_WASH;
    }
  }
  return img;
}

// Ice through time. The ice of every past inventory is split into RINGS by when it
// melted: ring k = land that was ice in inventory k and is ice-free from inventory k+1
// on (exactly the land of uncovered-land era k). Each ring is painted as ICE, same
// colour as today's ice; app.js fades ring k out as the timeline passes through era k
// while the era-k ember fades in, so the two always add up and the glaciers visibly
// grow and shrink when you scrub. Rims are drawn only on edges facing land that was
// never ice, so where rings meet each other the ice stays seamless.
function paintRing(idx, k, level) {
  const want = k + 1;
  const inside = (v) => v !== 0; // rim only against never-glaciated land: rings join seamlessly
  const rim = level >= 9;
  const img = new ImageData(TILE, TILE);
  const d = img.data;
  for (let y = 0, i = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++, i++) {
      if (idx[i] !== want) continue;
      const j = i * 4;
      if (rim && isEdge(idx, i, x, y, inside)) {
        d[j] = ICE_EDGE[0]; d[j + 1] = ICE_EDGE[1]; d[j + 2] = ICE_EDGE[2]; d[j + 3] = ICE_EDGE_A;
      } else {
        d[j] = ICE_BODY[0]; d[j + 1] = ICE_BODY[1]; d[j + 2] = ICE_BODY[2]; d[j + 3] = ICE_BODY_A;
      }
    }
  }
  return img;
}

// ---------------------------------------------------------------- melting edge
// While the timeline is inside era k, ring k's ice edge moves from the old outline to the
// new one and the ember of era k follows behind it. Repainting tiles on every step would
// flicker, so the melt order t (0 = melts first … 1 = melts last, from the worker) is
// written into the colour as a small, even darkening of all three channels, and the
// layer's colorToAlpha threshold hides every pixel whose t has passed: one uniform per
// frame, no new tiles. These "melt" layers are only shown for the era in progress (the
// slight shading is not visible otherwise); the plain layers show finished eras.
// Pixels outside the ring carry the key colour at alpha 0, so texture filtering at the
// edge never darkens a pixel into a visible fringe (needs an un-premultiplied upload,
// hence ImageBitmap with premultiplyAlpha "none").
export const MELT_STEPS = 40; // shading depth in 8-bit steps: precision vs. visible shading

function paintMelt(idx, melt, k, base, alphaOf, invert) {
  const want = k + 1;
  const [r, g, b] = base;
  const img = new ImageData(TILE, TILE);
  const d = img.data;
  for (let i = 0, j = 0; i < idx.length; i++, j += 4) {
    if (idx[i] !== want) {
      d[j] = r;
      d[j + 1] = g;
      d[j + 2] = b;
      continue; // alpha 0
    }
    const t = melt[i] / 255;
    const sh = Math.round((invert ? 1 - t : t) * MELT_STEPS);
    d[j] = r - sh;
    d[j + 1] = g - sh;
    d[j + 2] = b - sh;
    d[j + 3] = alphaOf(i);
  }
  return img;
}
const toBitmap = (img) => createImageBitmap(img, { premultiplyAlpha: "none" });

// The ice needs a smooth edge, so its melt order uses the blue channel's full 0–255 range
// (255 steps per era instead of MELT_STEPS) and the layer is drawn with saturation 0: the
// colour becomes grey of the pixel's luminance, and red/green are set so that luminance is
// the same for every t. The encoding is invisible; texture filtering interpolates t, so
// the cut-off moves continuously, between pixels. (colorToAlpha is tested before the
// saturation step in Cesium's globe shader, on the raw texel.) Red/green change by at most
// ~20/255 against blue's 255, so blue alone decides the colorToAlpha distance.
const LUM = [0.2125, 0.7154, 0.0721]; // Cesium's czm_saturation weights
const iceLum = () => LUM[0] * ICE_BODY[0] + LUM[1] * ICE_BODY[1] + LUM[2] * ICE_BODY[2];
const iceRG = (b) => Math.round((iceLum() - LUM[2] * b) / (LUM[0] + LUM[1]));
export const ICE_MELT_KEY = () => [iceRG(0), iceRG(0), 0];
function paintIceMelt(idx, melt, k) {
  const want = k + 1;
  const img = new ImageData(TILE, TILE);
  const d = img.data;
  for (let i = 0, j = 0; i < idx.length; i++, j += 4) {
    const v = idx[i];
    // outside the ring: t of the side it is on (old bare land 0, later ice 1), at alpha 0,
    // so filtering across the ring's borders never makes a fringe or a gap
    const b = v === want ? melt[i] : v > want ? 255 : 0;
    const rg = iceRG(b);
    d[j] = rg;
    d[j + 1] = rg;
    d[j + 2] = b;
    if (v === want) d[j + 3] = ICE_BODY_A;
  }
  return img;
}

// today's ice: translucent light gray-white. No baked texture: the hillshade underneath
// shows through, so the ice takes its shading from the real terrain (icefalls, flow
// lines, ridges) and glows against the dark relief. A brighter band hugs the outline.
const ICE_BODY = [226, 229, 232]; // light gray-white
const ICE_BODY_A = 185; // the relief's fine shading shows through; lighting adds the rest
const ICE_EDGE = [250, 251, 252];
const ICE_EDGE_A = 240;
function paintIce(idx, level) {
  // rim only against land that was never ice: against a melting ring the ice continues
  const inside = (v) => v !== 0;
  const rim = level >= 9;
  const img = new ImageData(TILE, TILE);
  const d = img.data;
  for (let y = 0, i = 0; y < TILE; y++) {
    for (let x = 0; x < TILE; x++, i++) {
      if (idx[i] !== 6) continue;
      const j = i * 4;
      if (rim && isEdge(idx, i, x, y, inside)) {
        d[j] = ICE_EDGE[0]; d[j + 1] = ICE_EDGE[1]; d[j + 2] = ICE_EDGE[2]; d[j + 3] = ICE_EDGE_A;
        continue;
      }
      d[j] = ICE_BODY[0]; d[j + 1] = ICE_BODY[1]; d[j + 2] = ICE_BODY[2]; d[j + 3] = ICE_BODY_A;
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
    this.kind = kind; // 'era' | 'ghost' | 'limit'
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
    if (this.kind === "era") return (mask & (1 << (this.k + 1))) !== 0;
    if (this.kind === "ice") return (mask & (1 << 6)) !== 0;
    if (this.kind === "ghost" || this.kind === "ghostMelt" || this.kind === "eraMelt") return (mask & (1 << (this.k + 1))) !== 0; // ring k
    return mask !== 0;
  }

  requestImage(x, y, level) {
    if (this.kind === "limit" && level < 8) return Promise.resolve(EMPTY);
    const rect = this.tilingScheme.tileXYToRectangle(x, y, level);
    const p = this.service.get(x, y, level, rect);
    if (!p) return undefined; // queue full: Cesium retries next frame
    return p.then(({ idx, mask, melt }) => {
      if (!this.relevant(mask)) return EMPTY;
      if (this.kind === "ghostMelt") return toBitmap(paintIceMelt(idx, melt, this.k));
      if (this.kind === "eraMelt") {
        const contour = level >= 10;
        const want = this.k + 1;
        const inside = (v) => v === want;
        const alphaOf = (i) => (!contour ? 255 : isEdge(idx, i, i % TILE, (i / TILE) | 0, inside) ? ERA_EDGE : ERA_WASH);
        return toBitmap(paintMelt(idx, melt, this.k, hexRgb(ERA_COLORS[this.k]), alphaOf, true));
      }
      if (this.kind === "era") return toCanvas(paintEra(idx, this.k, level));
      if (this.kind === "ghost") return toCanvas(paintRing(idx, this.k, level));
      if (this.kind === "ice") return toCanvas(paintIce(idx, level));
      const img = paintLimit(idx);
      return img ? toCanvas(img) : EMPTY;
    });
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
  const eras = [];
  const ghosts = [];
  const add = (kind, k) => {
    const layer = layers.addImageryProvider(new IndexLayerProvider(service, kind, k));
    layer.alpha = 0;
    return layer;
  };
  for (let k = 0; k < epochYears.length - 1; k++) {
    eras.push({ from: epochYears[k], to: epochYears[k + 1], layer: add("era", k) });
  }
  // the era in progress: its ember (under the ice) and its ice ring with a moving edge
  const eraMelt = [];
  for (let k = 0; k < epochYears.length - 1; k++) eraMelt.push(add("eraMelt", k));
  for (let k = 0; k < epochYears.length - 1; k++) {
    ghosts.push({ year: epochYears[k], layer: add("ghost", k) });
  }
  const ghostMelt = [];
  for (let k = 0; k < epochYears.length - 1; k++) ghostMelt.push(add("ghostMelt", k));
  // key colours: a pixel is hidden when its darkening is below the threshold
  eraMelt.forEach((l, k) => (l.colorToAlpha = Cesium.Color.fromBytes(...hexRgb(ERA_COLORS[k]), 255)));
  ghostMelt.forEach((l) => {
    l.colorToAlpha = Cesium.Color.fromBytes(...ICE_MELT_KEY(), 255);
    l.saturation = 0; // hides the encoding (see paintIceMelt)
  });
  /** era k in progress at fraction f (0–1): move its ice edge and its ember to f */
  const setMelt = (k, f, { ice = true, ember = true, emberAlpha = 1 } = {}) => {
    for (let i = 0; i < eraMelt.length; i++) {
      const active = i === k && f > 0 && f < 1;
      const a1 = active && ember ? emberAlpha : 0;
      const a2 = active && ice ? 1 : 0;
      if (eraMelt[i].alpha !== a1) eraMelt[i].alpha = a1;
      if (ghostMelt[i].alpha !== a2) ghostMelt[i].alpha = a2;
    }
    if (k < 0) return;
    // ice: hidden where t < f (blue = t × 255, continuous). Ember: hidden where
    // 1 − t < 1 − f, i.e. shown where t < f; it is coarser (MELT_STEPS), so it runs one
    // step ahead under the ice: where the ice has gone the ember is always already there
    const step = 1 / 255;
    ghostMelt[k].colorToAlphaThreshold = f;
    eraMelt[k].colorToAlphaThreshold = ((1 - f) * MELT_STEPS - 1) * step;
  };
  // today's ice on top of everything it covers
  const ice = add("ice", 0);
  ice.alpha = 1;
  const limit = add("limit", 0);
  limit.alpha = 0.8;
  return { years: epochYears, eras, ghosts, ice, limit, setMelt, pick: (lon, lat) => service.pick(lon, lat), outline: (sgi) => service.outline(sgi), eraSpots: (bbox, avoid) => service.eraSpots(bbox, avoid),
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
