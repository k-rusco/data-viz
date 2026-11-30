/* global Cesium */
import { ERA_COLORS } from "./raster.js";

const NEAR = new Cesium.DistanceDisplayCondition(0, 70000);

function pillarImage(hex) {
  const c = document.createElement("canvas");
  c.width = 24;
  c.height = 220;
  const g = c.getContext("2d");
  const grad = g.createLinearGradient(0, 0, 0, 220);
  grad.addColorStop(0, "rgba(255,255,255,0)");
  grad.addColorStop(0.55, hex + "55");
  grad.addColorStop(1, hex + "ff");
  // soft halo
  g.fillStyle = grad;
  g.globalAlpha = 0.35;
  g.fillRect(4, 0, 16, 220);
  g.globalAlpha = 1;
  // core
  g.fillRect(10.5, 0, 3, 220);
  // ground glow
  const rg = g.createRadialGradient(12, 214, 0, 12, 214, 12);
  rg.addColorStop(0, "#ffffffff");
  rg.addColorStop(0.35, hex + "ee");
  rg.addColorStop(1, hex + "00");
  g.fillStyle = rg;
  g.fillRect(0, 196, 24, 24);
  return c;
}

function frontDot() {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  const rg = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  rg.addColorStop(0, "rgba(255,255,255,1)");
  rg.addColorStop(0.18, "rgba(210,240,255,1)");
  rg.addColorStop(0.45, "rgba(120,200,245,0.45)");
  rg.addColorStop(1, "rgba(120,200,245,0)");
  g.fillStyle = rg;
  g.fillRect(0, 0, 64, 64);
  return c;
}

function headlineImage(value, line1, line2) {
  const dpr = 2;
  const c = document.createElement("canvas");
  const W = 300;
  const H = 110;
  c.width = W * dpr;
  c.height = H * dpr;
  const g = c.getContext("2d");
  g.scale(dpr, dpr);
  g.shadowColor = "rgba(0,0,0,0.85)";
  g.shadowBlur = 8;
  g.fillStyle = "#fff4e8";
  g.font = '700 52px "Avenir Next", "Segoe UI", sans-serif';
  g.fillText(value, 4, 54);
  g.font = '600 15px "Avenir Next", "Segoe UI", sans-serif';
  g.fillStyle = "#ffcf9e";
  g.fillText(line1, 6, 80);
  g.fillStyle = "rgba(240,236,228,0.85)";
  g.font = '500 13px "Avenir Next", "Segoe UI", sans-serif';
  g.fillText(line2, 6, 100);
  return { canvas: c, width: W, height: H };
}

/**
 * Retreat trails for the flagship glaciers.
 * termini: GeoJSON of points {sgi, name, year}; stats.lengthchange[sgi] = {total_m, start}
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

  const pillarImgs = new Map();
  const imgFor = (year) => {
    const i = epochYears.indexOf(year);
    const hex = i >= 0 && i < ERA_COLORS.length ? ERA_COLORS[i] : "#cfefff";
    if (!pillarImgs.has(hex)) pillarImgs.set(hex, pillarImage(hex));
    return pillarImgs.get(hex);
  };

  const fronts = [];
  const pillars = [];
  const dot = frontDot();

  for (const [sgi, g] of bySgi) {
    g.pts.sort((a, b) => a.year - b.year);
    const positions = g.pts.map((p) => Cesium.Cartesian3.fromDegrees(p.lon, p.lat));

    // glowing trail, oldest → newest front
    ds.entities.add({
      polyline: {
        positions,
        clampToGround: true,
        width: 6,
        material: new Cesium.PolylineGlowMaterialProperty({
          glowPower: 0.25,
          taperPower: 1.0,
          color: Cesium.Color.fromCssColorString("#ffb067").withAlpha(0.95),
        }),
      },
    });

    // pillars at each inventory front
    g.pts.forEach((p, i) => {
      const isNow = p.year === 2023;
      const e = ds.entities.add({
        position: positions[i],
        billboard: {
          image: imgFor(p.year),
          width: 24,
          height: isNow ? 150 : 110,
          verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          scaleByDistance: new Cesium.NearFarScalar(4e3, 1.0, 6e4, 0.45),
          distanceDisplayCondition: NEAR,
        },
        label: {
          text: String(p.year),
          font: '600 13px "Avenir Next", "Segoe UI", sans-serif',
          fillColor: Cesium.Color.fromCssColorString("#fff4e8"),
          outlineColor: Cesium.Color.fromCssColorString("#140c08"),
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          pixelOffset: new Cesium.Cartesian2(0, -(isNow ? 154 : 114)),
          pixelOffsetScaleByDistance: new Cesium.NearFarScalar(4e3, 1.0, 6e4, 0.45),
          scaleByDistance: new Cesium.NearFarScalar(4e3, 1.0, 6e4, 0.7),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          distanceDisplayCondition: NEAR,
        },
      });
      pillars.push({ entity: e, year: p.year });
    });

    // headline: the GLAMOS length-change record, anchored where the 1850 tongue ended
    const lc = stats.lengthchange[sgi];
    if (lc) {
      const km = (Math.abs(lc.total_m) / 1000).toFixed(2);
      const img = headlineImage(`−${km} km`, `${g.name} glacier`, `front retreat ${lc.start}–${lc.end} · GLAMOS`);
      ds.entities.add({
        position: positions[0],
        billboard: {
          image: img.canvas,
          width: img.width,
          height: img.height,
          horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
          verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          pixelOffset: new Cesium.Cartesian2(16, -40),
          scaleByDistance: new Cesium.NearFarScalar(5e3, 0.9, 6e4, 0.5),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 55000),
        },
      });
    }

    // the moving front: slides up-valley as the timeline advances
    const front = ds.entities.add({
      position: positions[positions.length - 1],
      billboard: {
        image: dot,
        width: 40,
        height: 40,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
        scaleByDistance: new Cesium.NearFarScalar(4e3, 1.0, 1.5e5, 0.35),
      },
    });
    fronts.push({ entity: front, pts: g.pts });
  }

  function setYear(year) {
    for (const f of fronts) {
      const pts = f.pts;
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
      f.entity.position = Cesium.Cartesian3.fromDegrees(lon, lat);
    }
    // pillars light up once the timeline has passed them
    for (const p of pillars) {
      const reached = year >= p.year - 0.5;
      if (reached === p.reached) continue;
      p.reached = reached;
      p.entity.billboard.color = reached ? Cesium.Color.WHITE : Cesium.Color.WHITE.withAlpha(0.18);
      p.entity.label.fillColor = reached
        ? Cesium.Color.fromCssColorString("#fff4e8")
        : Cesium.Color.fromCssColorString("#fff4e8").withAlpha(0.25);
    }
  }

  return { ds, setYear };
}
