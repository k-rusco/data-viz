/* global Cesium */
// Retreat rulers for the flagship glaciers.
//
// The distance the front has retreated is drawn as what it physically is: a measured
// line on the valley floor from the 1850 front to today's, with a tick at every
// inventory front. Tick colours use the same ordinal era ramp as the uncovered land, so
// "when" reads the same everywhere. Labels are selective (emphasis): only the focused
// glacier gets its today's-front label (its retreat figure is lettered on the valley
// floor by src/focus.js); other glaciers in view show a compact figure. Nothing draws
// at country scale.
import { ERA_COLORS, ICE_COLOR } from "./raster.js";

const SHOW = new Cesium.DistanceDisplayCondition(0, 95000);
const NEAR = new Cesium.DistanceDisplayCondition(0, 60000);
const C = (css, a = 1) => Cesium.Color.fromCssColorString(css).withAlpha(a);

function frontDot() {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  const rg = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  rg.addColorStop(0, "rgba(255,255,255,1)");
  rg.addColorStop(0.2, "rgba(230,242,250,1)");
  rg.addColorStop(0.5, "rgba(200,225,240,0.35)");
  rg.addColorStop(1, "rgba(200,225,240,0)");
  g.fillStyle = rg;
  g.fillRect(0, 0, 64, 64);
  return c;
}

/**
 * termini: GeoJSON points {sgi, name, year}; stats.lengthchange[sgi] = {total_m, start, end}
 */
export function addRetreat(viewer, termini, stats, epochYears) {
  const ds = new Cesium.CustomDataSource("retreat");
  viewer.dataSources.add(ds);

  const bySgi = new Map();
  for (const f of termini.features) {
    const p = f.properties;
    if (!bySgi.has(p.sgi)) bySgi.set(p.sgi, { name: p.name, pts: [] });
    bySgi.get(p.sgi).pts.push({ year: p.year, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] });
  }

  const glaciers = [];
  const dot = frontDot();

  for (const [sgi, g] of bySgi) {
    g.pts.sort((a, b) => a.year - b.year);
    const positions = g.pts.map((p) => Cesium.Cartesian3.fromDegrees(p.lon, p.lat));

    // the ruler: dark casing + light core so it reads on ember, ice and rock alike
    ds.entities.add({
      polyline: { positions, clampToGround: true, width: 7, material: C("#0b0c0e", 0.55), distanceDisplayCondition: SHOW },
    });
    ds.entities.add({
      polyline: { positions, clampToGround: true, width: 2.5, material: C("#fff1e2", 0.95), distanceDisplayCondition: SHOW },
    });

    // ticks at each inventory front, coloured by the era ramp (2023 = today's ice)
    const ticks = g.pts.map((p, i) => {
      const k = epochYears.indexOf(p.year);
      const color = k >= 0 && k < ERA_COLORS.length ? ERA_COLORS[k] : ICE_COLOR;
      return {
        year: p.year,
        entity: ds.entities.add({
          position: positions[i],
          point: {
            pixelSize: 9,
            color: C(color),
            outlineColor: C("#0d0f12"),
            outlineWidth: 2,
            heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
            distanceDisplayCondition: SHOW,
          },
        }),
        color,
      };
    });

    const lc = stats.lengthchange[sgi];
    let compact = null;
    if (lc) {
      // unfocused: just the number, small
      compact = ds.entities.add({
        position: positions[0],
        label: {
          text: `−${(Math.abs(lc.total_m) / 1000).toFixed(1)} km`,
          font: `700 13px "GhostsGrotesk", system-ui, sans-serif`,
          fillColor: C("#f2f0eb"),
          outlineColor: C("#0b0c0e"),
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
          verticalOrigin: Cesium.VerticalOrigin.CENTER,
          pixelOffset: new Cesium.Cartesian2(9, 0),
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          distanceDisplayCondition: NEAR,
        },
      });
    }

    // today's front: labelled only on the focused glacier
    const last = g.pts.length - 1;
    const todayLabel = ds.entities.add({
      position: positions[last],
      show: false,
      label: {
        text: `front ${g.pts[last].year}`,
        font: `400 12px "GhostsGrotesk", system-ui, sans-serif`,
        fillColor: C("#f2f0eb"),
        outlineColor: C("#0b0c0e"),
        outlineWidth: 3,
        style: Cesium.LabelStyle.FILL_AND_OUTLINE,
        horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
        verticalOrigin: Cesium.VerticalOrigin.CENTER,
        pixelOffset: new Cesium.Cartesian2(10, 0),
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        distanceDisplayCondition: SHOW,
      },
    });

    // the moving front: slides up-valley as the timeline advances
    const front = ds.entities.add({
      position: positions[last],
      billboard: {
        image: dot,
        width: 26,
        height: 26,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        distanceDisplayCondition: SHOW,
      },
    });

    glaciers.push({ sgi, pts: g.pts, ticks, compact, todayLabel, front });
  }

  function setFocus(sgi) {
    for (const g of glaciers) {
      const on = g.sgi === sgi;
      if (g.compact) g.compact.show = !on;
      g.todayLabel.show = on;
    }
  }

  function setYear(year) {
    for (const g of glaciers) {
      const pts = g.pts;
      let lon = pts[0].lon;
      let lat = pts[0].lat;
      if (year >= pts[pts.length - 1].year) {
        lon = pts[pts.length - 1].lon;
        lat = pts[pts.length - 1].lat;
      } else {
        for (let i = 0; i < pts.length - 1; i++) {
          const a = pts[i];
          const b = pts[i + 1];
          if (year >= a.year && year <= b.year) {
            const t = (year - a.year) / (b.year - a.year);
            lon = a.lon + (b.lon - a.lon) * t;
            lat = a.lat + (b.lat - a.lat) * t;
            break;
          }
        }
      }
      g.front.position = Cesium.Cartesian3.fromDegrees(lon, lat);
      // ticks light up once the timeline has reached them
      for (const t of g.ticks) {
        const reached = year >= t.year - 0.5;
        if (reached === t.reached) continue;
        t.reached = reached;
        t.entity.point.color = C(t.color, reached ? 1 : 0.25);
      }
    }
  }

  return {
    ds,
    setYear,
    setFocus,
    has: (sgi) => bySgi.has(sgi),
    /** the ruler's points [[lon,lat]] for a glacier, so other labels can keep clear of it */
    line: (sgi) => bySgi.get(sgi)?.pts.map((p) => [p.lon, p.lat]) ?? [],
  };
}
