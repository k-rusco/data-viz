/* global Cesium */
// Focus + context. One glacier at a time tells its story IN the terrain:
//
//  • its 2023 outline lights up (emphasis: the subject vs. the context around it)
//  • a glass "lost ice" wall rises from the outline to the height of the ice that has
//    melted away (GLAMOS geodetic mean thickness change). Its top edge is where the ice
//    surface used to be. It GROWS WITH THE TIMELINE: between the survey years the loss
//    is spread with the yearly mass-balance record (the timeline's stripes).
//  • big lettering painted on the land (src/landtext.js) carries the numbers:
//      on the ice:          "−66 m"   ice thickness lost since the survey started
//      on the valley floor: "−3.32 km" front retreat (GLAMOS length-change series, by year)
//      in each era's patch: "MELTED 1850–1931", so the map is its own legend
//
// Everything else stays context (no labels, no walls), so the scene never clutters.
import { ICE_COLOR, ICE_GLOW, ERA_COLORS } from "./raster.js?v=20261207d";

const RISE_MS = 1500;
// The wall shows how THICK the ice is, true to scale: as tall as the mean ice thickness,
// on the same vertical exaggeration as the terrain (so it matches the mountains).
const WALL_GAIN = 1;
const easeOutCubic = (t) => 1 - (1 - t) ** 3;
const C = (css, a = 1) => Cesium.Color.fromCssColorString(css).withAlpha(a);

function curtainImage() {
  const c = document.createElement("canvas");
  c.width = 4;
  c.height = 128;
  const g = c.getContext("2d");
  const grad = g.createLinearGradient(0, 0, 0, 128);
  grad.addColorStop(0, "rgba(214,247,255,0.55)"); // top = former ice surface
  grad.addColorStop(0.1, "rgba(160,228,255,0.2)");
  grad.addColorStop(0.5, "rgba(130,210,250,0.08)");
  grad.addColorStop(1, "rgba(110,200,245,0.02)");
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

export function createFocus(viewer, { thinGeo, thickness, outline, eraSpots, pastOutlines, basinAreas, retreat, epochYears, stats, landText }) {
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
  let band = null; // selected uncovered-land era k (number) or null = follow the timeline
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

  /**
   * Mean ice thickness (m) of the focused glacier in year y.
   * Survey: Swiss Glacier Thickness R2020 gives the mean thickness at a reference year
   * (≈2016). Other years add back (or take off) the thinning measured by the geodetic
   * survey between that year and the reference year, spread with the mass-balance record.
   * Outside the thinning survey's period the change is held constant (not extrapolated).
   */
  function thicknessAt(t, y) {
    if (!t.loss) return t.h;
    const sh = (yy) => lossShare(yy, t.start, t.end);
    return Math.max(0, t.h + t.loss * (sh(t.ref) - sh(y)));
  }

  const heightOf = (c) => {
    const h = viewer.scene.globe.getHeight(c);
    return h === undefined ? null : Cesium.Cartesian3.fromRadians(c.longitude, c.latitude, h);
  };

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
    // the glow marks the glacier's 2023 outline: only meaningful at today's date
    const today = y >= epochYears[epochYears.length - 1] - 0.5;
    for (const g of sc.glow) if (g.show !== today) g.show = today;
    if (sc.thick) {
      const t = sc.thick;
      // a clicked band: the wall stands on the ice edge at the START of that period (the
      // band's outer border), as tall as the ice was thick then. Otherwise it follows the
      // timeline: the ice edge and the ice thickness of the year shown.
      const yy = band != null ? epochYears[band] : y;
      const h = thicknessAt(t, yy);
      t.share = h;
      t.text?.setShow(true);
      t.text?.setLines(thickLines(h, t, yy, band != null));
      t.wall?.setOutline(band != null ? band : inventoryAt(y));
      t.wall?.setShare(h);
    }
    if (sc.retreat) {
      const r = sc.retreat;
      const km = Math.abs(interp(r.series, y)) / 1000;
      r.text.setShow(y >= r.start + 0.5);
      r.text.setLines(retreatLines(km, r));
    }
    if (sc.basin) sc.basin.text.setLines(basinLines(sc.basin, y));
    styleEdges();
  }

  // past ice edges: visible once their band exists; the hovered/selected one is bold
  let hover = null;
  function styleEdges() {
    const sc = scene;
    if (!sc) return;
    sc.edges.forEach((e, k) => {
      if (!e) return;
      // one clear line at a time: only the hovered or selected band's edge is drawn
      // (the bands already read by colour; drawing every edge made the lines pile up)
      const show = (k === hover || k === band) && year >= epochYears[k + 1] - 0.5;
      if (e.show !== show) e.show = show;
    });
  }

  /** the inventory whose ice best matches year y (switches at the midpoint between two) */
  const inventoryAt = (y) => {
    const ys = epochYears;
    let i = 0;
    while (i < ys.length - 1 && y >= ys[i + 1]) i++;
    if (i < ys.length - 1 && y - ys[i] > (ys[i + 1] - ys[i]) / 2) i++;
    return i;
  };

  // ≈ Swiss public water supply per year (SVGW statistics, ~0.93 billion m³): a scale
  // people can feel. 1 m³ of glacier ice ≈ 0.9 m³ of water (0.9 t).
  const SWISS_TAP_M3_PER_YEAR = 0.93e9;
  const big = (n) =>
    n >= 1e9 ? `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)} BILLION` : n >= 1e6 ? `${Math.round(n / 1e6)} MILLION` : `${Math.round(n)}`;
  /** area of ice in the basin at year y, interpolated between inventories */
  const basinArea = (b, y) => {
    const ys = epochYears;
    if (y <= ys[0]) return b.areas[0];
    for (let i = 0; i < ys.length - 1; i++) {
      if (y <= ys[i + 1]) return b.areas[i] + ((b.areas[i + 1] - b.areas[i]) * (y - ys[i])) / (ys[i + 1] - ys[i]);
    }
    return b.areas[b.areas.length - 1];
  };
  const basinLines = (b, y) => {
    const a0 = b.areas[0];
    const a = basinArea(b, y);
    const pct = Math.max(0, Math.round((1 - a / a0) * 100));
    const lines = [
      { text: `−${pct} %`, size: 1, weight: 750 },
      {
        text: `OF THE 1850 ICE IN THIS BASIN GONE BY ${Math.round(y)} · −${(a0 - a).toFixed(a0 - a < 10 ? 1 : 0)} KM²`,
        size: 0.27,
        weight: 750,
        spacing: 0.05,
      },
    ];
    if (b.meltM3 && y > b.start) {
      const m3 = b.meltM3 * lossShare(y, b.start, b.end);
      const tonnes = m3 * 0.9;
      const years = (m3 * 0.9) / SWISS_TAP_M3_PER_YEAR;
      lines.push({
        text: `≈ ${big(tonnes)} TONNES OF ICE MELTED SINCE ${b.start}`,
        size: 0.22,
        weight: 700,
        spacing: 0.06,
      });
      lines.push({
        text:
          years >= 1
            ? `≈ ${years.toFixed(years < 10 ? 1 : 0)} YEARS OF ALL SWISS TAP WATER`
            : `≈ ${Math.round(years * 12)} MONTHS OF ALL SWISS TAP WATER`,
        size: 0.22,
        weight: 700,
        spacing: 0.06,
        alpha: 0.85,
      });
    }
    return lines;
  };

  const thickLines = (h, t, y, isBand) => {
    const m = Math.round(h);
    const estimated = t.loss && Math.abs(Math.round(y) - t.ref) > 1;
    return [
      { text: `${estimated ? "≈ " : ""}${m} m`, size: 1, weight: 750 },
      {
        text: isBand ? `MEAN ICE THICKNESS IN ${Math.round(y)}` : `MEAN ICE THICKNESS · ${Math.round(y)}`,
        size: 0.27,
        weight: 750,
        spacing: 0.06,
      },
      {
        text: isBand
          ? `WALL ON THE ${Math.round(y)} ICE EDGE · TRUE TO SCALE`
          : `UP TO ${Math.round(t.hMax)} M DEEP · ≈ ${Math.max(1, Math.round(m / 3))}-STOREY WALL, TRUE TO SCALE`,
        size: 0.2,
        weight: 700,
        spacing: 0.08,
        alpha: 0.8,
      },
    ];
  };
  const retreatLines = (km, r) => [
    { text: `−${km.toFixed(2)} km`, size: 1, weight: 750 },
    { text: `FRONT RETREAT SINCE ${r.start}`, size: 0.27, weight: 750, spacing: 0.06 },
    { text: `≈ ${walkMin(km)} MIN WALK UP THE VALLEY`, size: 0.2, weight: 700, spacing: 0.08, alpha: 0.8 },
  ];

  // ---------------------------------------------------------------- build
  async function build(sgi, my) {
    const { props, rings, polys } = await outline(sgi);
    if (my !== token || !props) return;
    const ex = viewer.scene.verticalExaggeration;
    landText.view();
    scene = { thick: null, retreat: null, basin: null, glow: [], edges: [] };

    // 1) the subject glows (moderately): a soft brighter fill and a glowing outline
    for (const part of polys ?? []) {
      if (!part[0] || part[0].length < 8) continue;
      scene.glow.push(ds.entities.add({
        polygon: {
          hierarchy: new Cesium.PolygonHierarchy(
            Cesium.Cartesian3.fromDegreesArray(part[0]),
            part.slice(1).filter((h) => h.length >= 8).map((h) => new Cesium.PolygonHierarchy(Cesium.Cartesian3.fromDegreesArray(h)))
          ),
          material: C(ICE_GLOW, 0.09),
          classificationType: Cesium.ClassificationType.TERRAIN,
        },
      }));
    }
    // the glowing outline only when no wall marks the edge (two near-identical lines
    // along the same edge read as clutter)
    const wallEdge = wallsOn && !!thickness[sgi];
    for (const r of wallEdge ? [] : rings) {
      if (r.length < 8) continue;
      scene.glow.push(ds.entities.add({
        polyline: {
          positions: Cesium.Cartesian3.fromDegreesArray(r),
          clampToGround: true,
          width: 3.5,
          material: new Cesium.PolylineGlowMaterialProperty({ glowPower: 0.3, taperPower: 1, color: C(ICE_GLOW, 0.5) }),
        },
      }));
    }

    // 2) where the lettering goes: the broadest patch of ice and of each era around here
    const [w, s, e, n] = props._bbox;
    const dx = Math.max((e - w) * 0.45, 0.03);
    const dy = Math.max((n - s) * 0.45, 0.02);
    scene.area = [w - dx, s - dy, e + dx, n + dy];
    const spots = await eraSpots(scene.area, retreat.line(sgi)).catch(() => []);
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
        color: ERA_COLORS[4],
        priority: 2,
        show: false,
      });
      scene.retreat = r;
    }

    // 3b) the glacier's past ice edges as crisp vector lines in their era colour. Each is
    //     the outer border of that era's uncovered-land band (shown once the band exists)
    const past = await pastOutlines(iceSpot.lon, iceSpot.lat).catch(() => null);
    if (my !== token) return;
    for (let k = 0; k < epochYears.length - 1; k++) {
      const flat = past?.[k];
      if (!flat || flat.length < 8) continue;
      scene.edges[k] = ds.entities.add({
        show: false,
        polyline: {
          positions: Cesium.Cartesian3.fromDegreesArray(flat),
          clampToGround: true,
          width: 3.5,
          material: C("#fff1e2", 1),
          zIndex: 1,
        },
      });
    }

    // 4) how much is gone: ice area in the glacier's 1850 basin, and the ice melted
    const basin = await basinAreas(iceSpot.lon, iceSpot.lat).catch(() => null);
    if (my !== token) return;
    if (basin && basin.areas[0] > 0.05) {
      const thinP = thinBySgi.get(sgi)?.properties;
      const b = {
        areas: basin.areas,
        // melted ice volume (m³) = geodetic mean thinning × glacier area (the survey's own)
        meltM3: thinP ? Math.abs(thinP.dh) * thinP.area * 1e6 : 0,
        start: thinP?.start,
        end: thinP?.end,
      };
      // the sign stands on the 1850 footprint's rim, on the side of the glacier that faces
      // left on screen (the thickness sign takes the right)
      const rim = [];
      const r = basin.rim;
      const step = Math.max(2, Math.floor(r.length / 2 / 40) * 2);
      for (let i = 0; i < r.length; i += step) rim.push(Cesium.Cartographic.fromDegrees(r[i], r[i + 1]));
      const anchors = rim.map((c) => {
        const h = viewer.scene.globe.getHeight(c);
        return h === undefined ? null : Cesium.Cartesian3.fromRadians(c.longitude, c.latitude, h);
      });
      b.text = landText.add({
        lon: iceSpot.lon,
        lat: iceSpot.lat,
        lines: basinLines(b, year),
        color: "#f2f0eb",
        side: "left",
        anchors: () => anchors.map((p, i) => p ?? (anchors[i] = heightOf(rim[i]))).filter(Boolean),
        priority: 2.5,
      });
      scene.basin = b;
    }

    // 5) thickness: the glass wall + the number painted on the ice
    const thin = thinBySgi.get(sgi);
    const thick = thickness[sgi];
    if (thick) {
      const [h, hMax, ref] = thick;
      const p = thin?.properties;
      const t = { h, hMax, ref, loss: p ? Math.abs(p.dh) : 0, start: p?.start, end: p?.end, share: 0 };
      scene.thick = t;
      t.text = landText.add({
        lon: iceSpot.lon,
        lat: iceSpot.lat,
        screenPx: 300,
        minM: 1000,
        maxM: 6000,
        lines: thickLines(thicknessAt(t, year), t, year, false),
        color: ICE_COLOR,
        // pinned to the top of the wall, on whichever side faces the viewer
        anchors: () => t.wall?.anchors() ?? null,
        priority: 3,
        show: false,
      });
      if (wallsOn) {
        // the glacier's outline in every inventory (the polygon containing its ice today),
        // so the wall can stand on the ice edge of whichever year is shown
        const outlineFor = async (k) => {
          const flat = past?.[k] ?? (k === epochYears.length - 1 ? null : undefined);
          const src = flat ? [flat] : k === epochYears.length - 1 ? rings : null;
          if (!src) return null;
          // samples whose terrain tile failed come back without a height: drop them (a
          // NaN height would crash the renderer) and forget the cache so a retry can work
          const key = `${sgi}:${k}`;
          const all = await sampleRing(key, wallRing(src)).catch(() => []);
          const c = all.filter((q) => Number.isFinite(q.height));
          if (c.length < all.length) sampled.delete(key);
          return c.length >= 8 ? c : null;
        };
        t.wall = buildWall(outlineFor, WALL_GAIN, ex, my);
      }
    } else {
      // not in the thickness survey: the ice's size today, painted on it
      const area = Number(props.area_km2);
      landText.add({
        lon: iceSpot.lon,
        lat: iceSpot.lat,
        screenPx: 260,
        minM: 700,
        maxM: 4000,
        priority: 3,
        lines: [
          { text: `${area.toFixed(area < 10 ? 2 : 1)} km²`, size: 1, weight: 750 },
          { text: "OF ICE IN 2023", size: 0.3, weight: 650, spacing: 0.08 },
        ],
        color: ICE_COLOR,
      });
    }
    applyYear();
  }

  /**
   * The glass wall. It stands on the ice edge of one inventory (setOutline) and is as tall
   * as a share of the drawn loss (setShare); both follow the timeline or a clicked band.
   * Wall + rim are plain primitives replaced in one step on every change.
   */
  function buildWall(outlineFor, drawn, ex, my) {
    const st = { rise: 0, share: scene.thick.share, k: -1, c: null, drawnF: -1, wall: null, rim: null };
    const t0 = performance.now();
    const cache = new Map(); // k → Promise<c|null>

    const draw = (f, force = false) => {
      if (my !== token || (!force && Math.abs(f - st.drawnF) < 0.002)) return;
      st.drawnF = f;
      if (st.wall) prims.remove(st.wall);
      if (st.rim) prims.remove(st.rim);
      st.wall = st.rim = null;
      const c = st.c;
      if (!c || f < 0.004) return;
      const pos = c.map((q) => Cesium.Cartesian3.fromRadians(q.longitude, q.latitude, 0));
      const lo = c.map((q) => q.height * ex - 4);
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
            flat: true, // unlit: the sun must not turn the glass into a pale slab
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
            material: Cesium.Material.fromType("PolylineGlow", { color: C(ICE_GLOW, 0.55), glowPower: 0.3, taperPower: 1 }),
          }),
          asynchronous: false,
        })
      );
    };
    const current = () => st.rise * st.share;

    const rise = (now) => {
      if (my !== token) return;
      st.rise = easeOutCubic(clamp01((now - t0) / RISE_MS));
      draw(current());
      if (st.rise < 1) requestAnimationFrame(rise);
    };
    requestAnimationFrame(rise);

    return {
      /** ~32 points along the top of the wall (where the thickness sign can stand) */
      anchors() {
        const c = st.c;
        if (!c || current() < 0.004) return null;
        const step = Math.max(1, Math.floor(c.length / 32));
        const out = [];
        for (let i = 0; i < c.length; i += step) {
          const q = c[i];
          out.push(Cesium.Cartesian3.fromRadians(q.longitude, q.latitude, (q.height + drawn * current()) * ex));
        }
        return out;
      },
      setShare(share) {
        st.share = share;
        if (st.rise >= 1) draw(current());
      },
      setOutline(k) {
        if (k === st.k) return;
        st.k = k;
        if (!cache.has(k)) cache.set(k, outlineFor(k));
        cache.get(k).then((c) => {
          if (my !== token || st.k !== k) return;
          if (!c) cache.delete(k); // failed or no ice that year: allow a retry later
          st.c = c;
          draw(current(), true);
        });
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
      band = null;
      const my = ++token;
      clear();
      retreat.setFocus(sgi);
      if (sgi) build(sgi, my).catch((err) => console.warn("[focus]", err));
    },
    setYear(y) {
      year = y;
      band = null; // moving the timeline returns to following it
      applyYear();
    },
    /** show the wall for uncovered-land era k (its outer border, its period's thinning) */
    /** pointer over uncovered-land band k (or null): its edge line goes bold */
    hoverBand(k) {
      if (hover === k) return;
      hover = k;
      styleEdges();
    },
    selectBand(k) {
      if (band === k) return;
      band = k;
      applyYear();
    },
    get band() {
      return band;
    },
    /** lon/lat box around the focused glacier where its bands are (null if none) */
    get area() {
      return scene?.area ?? null;
    },
    setWalls(on) {
      wallsOn = on;
      const s = current;
      current = null;
      this.focus(s);
    },
  };
}
