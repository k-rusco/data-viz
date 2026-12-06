/* global Cesium */
// Focus + context. One glacier at a time tells its story IN the terrain:
//
//  • its 2023 outline lights up (emphasis: the subject vs. the context around it)
//  • a glass "lost ice" wall rises from the outline to the height of the ice that has
//    melted away (GLAMOS geodetic mean thickness change). Its top edge is where the ice
//    surface used to be. It GROWS WITH THE TIMELINE: between the survey years the loss
//    is spread with the yearly mass-balance record (the timeline's stripes).
//  • big lettering painted on the land (src/landtext.js) carries the numbers:
//      on the ice:          "78.9 km²" the glacier's surface at the timeline's year (always the
//                           headline), with the thickness lost ("−66 m") in small type below
//      on the valley floor: "−3.32 km" front retreat (GLAMOS length-change series, by year)
//      in each era's patch: "No more ice from 1931", so the map is its own legend
//
// Everything else stays context (no labels, no walls), so the scene never clutters.
import { ICE_COLOR, ICE_GLOW } from "./raster.js";

const RISE_MS = 1500;
// True scale (66 m) is only a few pixels from the framing distance, so the wall is drawn
// WALL_GAIN× taller than the loss, on top of the terrain's own exaggeration. The land
// lettering states the factor, so the drawing never misleads.
const WALL_GAIN = 3;
const easeOutCubic = (t) => 1 - (1 - t) ** 3;
const C = (css, a = 1) => Cesium.Color.fromCssColorString(css).withAlpha(a);

function curtainImage() {
  const c = document.createElement("canvas");
  c.width = 4;
  c.height = 128;
  const g = c.getContext("2d");
  const grad = g.createLinearGradient(0, 0, 0, 128);
  grad.addColorStop(0, "rgba(214,247,255,0.7)"); // top = former ice surface
  grad.addColorStop(0.08, "rgba(160,228,255,0.34)");
  grad.addColorStop(0.5, "rgba(130,210,250,0.15)");
  grad.addColorStop(1, "rgba(110,200,245,0.05)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 4, 128);
  return c;
}

/** Largest outline ring, resampled to an even spacing (≥ 40 m, ≤ ~700 points) → [[lon,lat]] */
function wallRing(rings) {
  let best = null;
  let bestA = -1;
  for (const r of rings) {
    let w = 180, s = 90, e = -180, n = -90;
    for (let i = 0; i < r.length; i += 2) {
      if (r[i] < w) w = r[i];
      if (r[i] > e) e = r[i];
      if (r[i + 1] < s) s = r[i + 1];
      if (r[i + 1] > n) n = r[i + 1];
    }
    const a = (e - w) * (n - s);
    if (a > bestA) {
      bestA = a;
      best = r;
    }
  }
  const kx = 111320 * Math.cos((best[1] * Math.PI) / 180);
  const ky = 110540;
  let per = 0;
  for (let i = 2; i < best.length; i += 2) per += Math.hypot((best[i] - best[i - 2]) * kx, (best[i + 1] - best[i - 1]) * ky);
  const step = Math.max(40, per / 700);
  const out = [[best[0], best[1]]];
  let acc = 0;
  for (let i = 2; i < best.length; i += 2) {
    acc += Math.hypot((best[i] - best[i - 2]) * kx, (best[i + 1] - best[i - 1]) * ky);
    if (acc >= step) {
      out.push([best[i], best[i + 1]]);
      acc = 0;
    }
  }
  out.push([best[0], best[1]]); // closed
  return out;
}

const clamp01 = (t) => Math.max(0, Math.min(1, t));
const walkMin = (km) => Math.max(5, Math.round(((km / 4.5) * 60) / 5) * 5);

/** piecewise-linear value of a [[year, v], ...] series at a (fractional) year */
function interp(series, year) {
  if (year <= series[0][0]) return series[0][1];
  for (let i = 1; i < series.length; i++) {
    const [y1, v1] = series[i];
    if (year <= y1) {
      const [y0, v0] = series[i - 1];
      return v0 + ((v1 - v0) * (year - y0)) / (y1 - y0 || 1);
    }
  }
  return series[series.length - 1][1];
}

export function createFocus(viewer, { thinGeo, outline, eraSpots, retreat, epochYears, stats, landText }) {
  const ds = new Cesium.CustomDataSource("focus");
  viewer.dataSources.add(ds);
  const curtain = curtainImage();
  // wall + rim are plain primitives we replace ourselves (no entity updater: with the
  // entity API, frequent height changes could leave stale copies of the wall behind)
  const prims = viewer.scene.primitives.add(new Cesium.PrimitiveCollection());
  const thinBySgi = new Map(thinGeo.features.map((f) => [f.properties.sgi, f]));
  const sampled = new Map(); // sgi → Promise<Cartographic[]>
  let current = null;
  let token = 0;
  let wallsOn = true;
  let year = 2023;
  let scene = null; // the focused glacier's live pieces (see build)

  // cumulative mean mass balance (m w.e.), used to spread a survey's total over its years
  const mbCum = [];
  let acc = 0;
  for (const [y, b] of stats.massbalance.series) {
    acc += b;
    mbCum.push([y, acc]);
  }
  /** share (0–1) of a survey's total loss that had happened by `y` */
  function lossShare(y, start, end) {
    if (y <= start) return 0;
    if (y >= end) return 1;
    const a = interp(mbCum, start);
    const b = interp(mbCum, end);
    if (b - a > -0.5) return clamp01((y - start) / (end - start)); // record too flat: linear
    return clamp01((interp(mbCum, y) - a) / (b - a));
  }

  const sampleRing = (key, lonlats) => {
    if (!sampled.has(key)) {
      const carto = lonlats.map(([lon, lat]) => Cesium.Cartographic.fromDegrees(lon, lat));
      // level 13 ≈ 15 m terrain: the wall foot follows the ice edge closely
      sampled.set(key, Cesium.sampleTerrain(viewer.terrainProvider, 13, carto));
    }
    return sampled.get(key);
  };

  function clear() {
    ds.entities.removeAll();
    prims.removeAll();
    landText.clear();
    scene = null;
  }

  // ---------------------------------------------------------------- timeline → scene
  function applyYear() {
    const sc = scene;
    if (!sc) return;
    const y = year;
    if (sc.thick) {
      const t = sc.thick;
      t.share = lossShare(y, t.start, t.end);
      t.wall?.setShare(t.share);
    }
    // the headline on the ice is always the glacier's surface at the timeline's year
    if (sc.area) sc.area.text.setLines(areaLines(sc.area, sc.thick, y));
    if (sc.retreat) {
      const r = sc.retreat;
      const km = Math.abs(interp(r.series, y)) / 1000;
      r.text.setShow(y >= r.start + 0.5);
      r.text.setLines(retreatLines(km, r));
    }
    // "No more ice" fades in once the timeline has passed the end of that era
    for (const e of sc.eras) e.text.fade(e.revealed && y >= e.to);
  }

  const fmtArea = (a) => a.toFixed(a < 10 ? 2 : 1);
  /** headline = the glacier's surface (km²) at year y; the thickness survey, if any, goes below it */
  const areaLines = (a, t, y) => {
    const lines = [
      { text: `${fmtArea(interp(a.series, y))} km²`, size: 1, weight: 750 },
      { text: `GLACIER SURFACE IN ${Math.round(y)}`, size: 0.27, weight: 750, spacing: 0.06 },
    ];
    if (t && y >= t.start + 0.5) {
      const m = Math.round(t.loss * t.share);
      lines.push(
        {
          text: `−${m} m ICE THICKNESS LOST ${y >= t.end ? `${t.start}–${t.end}` : `SINCE ${t.start}`}`,
          size: 0.2,
          weight: 700,
          spacing: 0.06,
          alpha: 0.85,
        },
        {
          text: `≈ ${Math.max(1, Math.round(m / 3))} ${Math.round(m / 3) > 1 ? "STOREYS" : "STOREY"} · WALL DRAWN ×${WALL_GAIN}`,
          size: 0.2,
          weight: 700,
          spacing: 0.08,
          alpha: 0.7,
        }
      );
    }
    return lines;
  };
  const retreatLines = (km, r) => [
    { text: `−${km.toFixed(2)} km`, size: 1, weight: 750 },
    { text: `FRONT RETREAT SINCE ${r.start}`, size: 0.27, weight: 750, spacing: 0.06 },
    { text: `≈ ${walkMin(km)} MIN WALK UP THE VALLEY`, size: 0.2, weight: 700, spacing: 0.08, alpha: 0.8 },
  ];

  // ---------------------------------------------------------------- build
  async function build(sgi, my) {
    const { props, rings, polys, areas = [] } = await outline(sgi);
    if (my !== token || !props) return;
    const ex = viewer.scene.verticalExaggeration;
    landText.view();
    scene = { thick: null, retreat: null, eras: [], area: null };

    // 1) the subject glows (moderately): a soft brighter fill and a glowing outline
    for (const part of polys ?? []) {
      if (!part[0] || part[0].length < 8) continue;
      ds.entities.add({
        polygon: {
          hierarchy: new Cesium.PolygonHierarchy(
            Cesium.Cartesian3.fromDegreesArray(part[0]),
            part.slice(1).filter((h) => h.length >= 8).map((h) => new Cesium.PolygonHierarchy(Cesium.Cartesian3.fromDegreesArray(h)))
          ),
          material: C(ICE_GLOW, 0.09),
          classificationType: Cesium.ClassificationType.TERRAIN,
        },
      });
    }
    for (const r of rings) {
      if (r.length < 8) continue;
      ds.entities.add({
        polyline: {
          positions: Cesium.Cartesian3.fromDegreesArray(r),
          clampToGround: true,
          width: 3.5,
          material: new Cesium.PolylineGlowMaterialProperty({ glowPower: 0.3, taperPower: 1, color: C(ICE_GLOW, 0.5) }),
        },
      });
    }

    // 2) where the lettering goes: the broadest patch of ice and of each era around here
    const [w, s, e, n] = props._bbox;
    const dx = Math.max((e - w) * 0.45, 0.03);
    const dy = Math.max((n - s) * 0.45, 0.02);
    const spots = await eraSpots([w - dx, s - dy, e + dx, n + dy], retreat.line(sgi)).catch(() => []);
    if (my !== token) return;
    const iceSpot = spots.find((p) => p.k === 5) ?? { lon: (w + e) / 2, lat: (s + n) / 2, depthM: 600 };

    // 3) front retreat, lettered along the deglaciated valley floor (on the ruler)
    const lc = stats.lengthchange[sgi];
    const line = retreat.line(sgi);
    if (lc && line.length > 1) {
      // midpoint of the ruler by length
      const kx = 111320 * Math.cos(Cesium.Math.toRadians(line[0][1]));
      const seg = line.slice(1).map((p, i) => Math.hypot((p[0] - line[i][0]) * kx, (p[1] - line[i][1]) * 110540));
      const len = seg.reduce((a, b) => a + b, 0);
      let half = len / 2;
      let mid = line[0];
      for (let i = 0; i < seg.length; i++) {
        if (half <= seg[i]) {
          const t = half / seg[i];
          mid = [line[i][0] + (line[i + 1][0] - line[i][0]) * t, line[i][1] + (line[i + 1][1] - line[i][1]) * t];
          break;
        }
        half -= seg[i];
      }
      const r = { series: lc.series, start: lc.start };
      r.text = landText.add({
        lon: mid[0],
        lat: mid[1],
        screenPx: 280,
        minM: 900,
        maxM: Math.max(1500, len * 1.3),
        side: 250, // beside the ruler, not on it
        lines: retreatLines(Math.abs(interp(lc.series, year)) / 1000, r),
        priority: 2,
        show: false,
      });
      scene.retreat = r;
    }

    // 4) eras: "No more ice" in each era's broadest patch, fading in once it has melted
    for (const sp of spots) {
      if (sp.k > 4) continue;
      const to = epochYears[sp.k + 1];
      const era = {
        to,
        revealed: false,
        text: landText.add({
          lon: sp.lon,
          lat: sp.lat,
          screenPx: 150,
          minM: 350,
          maxM: 1000,
          priority: 1 + sp.k * 0.01,
          group: "noice", // one shared size for every era's label
          lines: [
            { text: "No more ice from", size: 1, weight: 700, face: "bold" },
            { text: String(to), size: 1, weight: 700, face: "bold" },
          ],
          show: false,
          alpha: 0,
        }),
      };
      scene.eras.push(era);
      setTimeout(() => {
        if (my !== token) return;
        era.revealed = true;
        applyYear();
      }, RISE_MS * 0.8 + sp.k * 260);
    }

    // 5) the headline painted on the ice: the glacier's surface (km²) at the timeline's year,
    //    interpolated between the inventories like the national figure in the timeline.
    //    Inventories that hold no trace of it (it was not mapped yet) repeat the oldest value.
    const last = epochYears.length - 1;
    const today = Number(props.area_km2) || 0;
    const vals = epochYears.map((_, k) => (k === last ? today : areas[k] || 0));
    const firstKnown = vals.findIndex((v) => v > 0);
    for (let k = 0; k < firstKnown; k++) vals[k] = vals[firstKnown];
    const thin = thinBySgi.get(sgi);
    const t = thin ? { loss: Math.abs(thin.properties.dh), start: thin.properties.start, end: thin.properties.end, share: 0 } : null;
    scene.thick = t;
    if (t) t.share = lossShare(year, t.start, t.end);
    scene.area = { series: epochYears.map((y, k) => [y, vals[k]]) };
    scene.area.text = landText.add({
      lon: iceSpot.lon,
      lat: iceSpot.lat,
      screenPx: 300,
      minM: 1000,
      maxM: 6000,
      lines: areaLines(scene.area, t, year),
      priority: 3,
    });

    // 6) thickness: the glass wall (its figure sits under the headline)
    if (t) {
      if (wallsOn) {
        // samples whose terrain tile failed come back without a height: drop them (a NaN
        // height would crash the renderer) and forget the cache so the next focus retries
        const all = await sampleRing(sgi, wallRing(rings)).catch(() => []);
        if (my !== token) return;
        const c = all.filter((q) => Number.isFinite(q.height));
        if (c.length < all.length) sampled.delete(sgi);
        if (c.length >= 8) t.wall = buildWall(c, t.loss * WALL_GAIN, ex, my);
      }
    }
    applyYear();
  }

  /** the glass wall: rises on focus, then follows the timeline (share of the loss) */
  function buildWall(c, drawn, ex, my) {
    const pos = c.map((q) => Cesium.Cartesian3.fromRadians(q.longitude, q.latitude, 0));
    const lo = c.map((q) => q.height * ex - 4);
    const st = { rise: 0, share: scene.thick.share, drawnF: -1, wall: null, rim: null };
    const t0 = performance.now();

    // replace wall + rim for a given fraction of the full loss (synchronous, one step)
    const draw = (f) => {
      if (my !== token || Math.abs(f - st.drawnF) < 0.002) return;
      st.drawnF = f;
      if (st.wall) prims.remove(st.wall);
      if (st.rim) prims.remove(st.rim);
      st.wall = st.rim = null;
      if (f < 0.004) return;
      const hi = c.map((q) => (q.height + drawn * f) * ex);
      st.wall = prims.add(
        new Cesium.Primitive({
          geometryInstances: new Cesium.GeometryInstance({
            geometry: new Cesium.WallGeometry({
              positions: pos,
              minimumHeights: lo,
              maximumHeights: hi,
              vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat,
            }),
          }),
          appearance: new Cesium.MaterialAppearance({
            material: Cesium.Material.fromType("Image", { image: curtain }),
            materialSupport: Cesium.MaterialAppearance.MaterialSupport.TEXTURED,
            translucent: true,
            faceForward: true,
            closed: false,
          }),
          asynchronous: false,
        })
      );
      // the former ice surface: one softly glowing line along the top of the wall
      st.rim = prims.add(
        new Cesium.Primitive({
          geometryInstances: new Cesium.GeometryInstance({
            geometry: new Cesium.PolylineGeometry({
              positions: c.map((q, i) => Cesium.Cartesian3.fromRadians(q.longitude, q.latitude, hi[i])),
              width: 3,
              arcType: Cesium.ArcType.NONE,
              vertexFormat: Cesium.PolylineMaterialAppearance.VERTEX_FORMAT,
            }),
          }),
          appearance: new Cesium.PolylineMaterialAppearance({
            material: Cesium.Material.fromType("PolylineGlow", {
              color: C(ICE_GLOW, 0.55),
              glowPower: 0.3,
              taperPower: 1,
            }),
          }),
          asynchronous: false,
        })
      );
    };

    const rise = (now) => {
      if (my !== token) return;
      st.rise = easeOutCubic(clamp01((now - t0) / RISE_MS));
      draw(st.rise * st.share);
      if (st.rise < 1) requestAnimationFrame(rise);
    };
    requestAnimationFrame(rise);
    return {
      setShare(share) {
        st.share = share;
        if (st.rise >= 1) draw(share);
      },
    };
  }

  return {
    get sgi() {
      return current;
    },
    /** Focus a glacier by SGI id (null clears). */
    focus(sgi) {
      if (sgi === current) return;
      current = sgi;
      const my = ++token;
      clear();
      retreat.setFocus(sgi);
      if (sgi) build(sgi, my).catch((err) => console.warn("[focus]", err));
    },
    setYear(y) {
      year = y;
      applyYear();
    },
    setWalls(on) {
      wallsOn = on;
      const s = current;
      current = null;
      this.focus(s);
    },
  };
}
