/* global Cesium */
// Glacier name titles — bold white billboards that always face the camera
// (same visual language as the tongue-retreat km headlines).

const FONT = '"Avenir Next", "Segoe UI", sans-serif';
const ID_COLOR = "#707070";
const ELEV_COLOR = "#707070";

/** Short label: drop the "/ parent system" suffix used for tributaries. */
export function displayName(name) {
  if (!name) return "";
  const i = String(name).indexOf(" / ");
  return i >= 0 ? String(name).slice(0, i) : String(name);
}

function elevText(meta) {
  if (!meta) return "";
  const lo = meta.masl_min;
  const hi = meta.masl_max;
  if (lo != null && hi != null) return `${lo}–${hi} m`;
  if (lo != null) return `${lo} m`;
  if (hi != null) return `${hi} m`;
  return "";
}

/**
 * Canvas title: name + smaller grey id on one line, elevation underneath.
 * @param {'major'|'minor'|'selected'} tier
 * @param {{ sgi?: string, masl_min?: number, masl_max?: number }} [meta]
 */
export function nameTitleImage(name, tier = "major", meta = {}) {
  const text = displayName(name);
  const id = meta.sgi ? String(meta.sgi) : "";
  const elev = elevText(meta);
  const nameSize = tier === "selected" ? 48 : tier === "major" ? 40 : 26;
  const idSize = Math.round(nameSize * 0.48);
  const elevSize = Math.round(nameSize * 0.42);
  const padX = 18;
  const padY = 16;
  const gapId = 10;
  const gapElev = 4;
  const dpr = 2;

  const measure = document.createElement("canvas").getContext("2d");
  measure.font = `700 ${nameSize}px ${FONT}`;
  const nameW = Math.ceil(measure.measureText(text).width);
  measure.font = `500 ${idSize}px ${FONT}`;
  const idW = id ? Math.ceil(measure.measureText(id).width) : 0;
  measure.font = `500 ${elevSize}px ${FONT}`;
  const elevW = elev ? Math.ceil(measure.measureText(elev).width) : 0;

  const line1W = nameW + (id ? gapId + idW : 0);
  const W = Math.max(line1W, elevW) + padX * 2;
  const line2H = elev ? elevSize + gapElev : 0;
  const H = nameSize + line2H + padY * 2;

  const c = document.createElement("canvas");
  c.width = W * dpr;
  c.height = H * dpr;
  const g = c.getContext("2d");
  g.scale(dpr, dpr);
  g.shadowColor = "rgba(0, 0, 0, 0.9)";
  g.shadowBlur = 14;
  g.shadowOffsetX = 0;
  g.shadowOffsetY = 3;
  g.textAlign = "center";
  g.textBaseline = "middle";

  const cx = W / 2;
  const nameY = padY + nameSize / 2;
  const line1X = cx - line1W / 2;

  g.fillStyle = "#ffffff";
  g.font = `700 ${nameSize}px ${FONT}`;
  g.textAlign = "left";
  g.fillText(text, line1X, nameY);

  if (id) {
    g.fillStyle = ID_COLOR;
    g.font = `500 ${idSize}px ${FONT}`;
    g.fillText(id, line1X + nameW + gapId, nameY + (nameSize - idSize) * 0.12);
  }

  if (elev) {
    g.textAlign = "center";
    g.fillStyle = ELEV_COLOR;
    g.font = `500 ${elevSize}px ${FONT}`;
    g.fillText(elev, cx, padY + nameSize + gapElev + elevSize / 2);
  }

  return { canvas: c, width: W, height: H };
}

function groupKey(sgi) {
  const s = String(sgi || "");
  const i = s.indexOf("-");
  return i >= 0 ? s.slice(0, i) : s;
}

/**
 * Mark tributaries / members of a larger glacier system as `minor`.
 * Rule: same SGI basin prefix as a larger neighbour, and <40% of that group's max area
 * (or an explicit "Name / Parent" label).
 */
export function classifyNameTier(entities) {
  const groupMax = new Map();
  const meta = [];
  for (const e of entities) {
    const sgi = e.properties?.sgi_id?.getValue?.();
    const name = e.properties?.name?.getValue?.() ?? e.name ?? "";
    const area = Number(e.properties?.area_km2?.getValue?.() ?? 0);
    const group = groupKey(sgi);
    groupMax.set(group, Math.max(groupMax.get(group) || 0, area));
    meta.push({ entity: e, sgi, name, area, group });
  }
  const tiers = new Map();
  for (const m of meta) {
    const max = groupMax.get(m.group) || 0;
    const namedSub = String(m.name).includes(" / ");
    const basinSub = max >= 3 && m.area > 0 && m.area < max * 0.4;
    tiers.set(m.sgi, namedSub || basinSub ? "minor" : "major");
  }
  return tiers;
}

function billboardOpts(img) {
  return {
    image: img.canvas,
    width: img.width,
    height: img.height,
    color: Cesium.Color.WHITE,
    horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
    verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
    heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
    pixelOffset: new Cesium.Cartesian2(0, -10),
    scaleByDistance: new Cesium.NearFarScalar(4e3, 1.0, 7e4, 0.45),
    translucencyByDistance: new Cesium.NearFarScalar(5e4, 1.0, 1.2e5, 0.0),
    disableDepthTestDistance: Number.POSITIVE_INFINITY,
  };
}

/**
 * Style glacier-label entities as name-title billboards and return a selection controller.
 * @param {Cesium.GeoJsonDataSource} labelsDs
 * @param {Map<string, { masl_min?: number, masl_max?: number }>} [elevBySgi]
 */
export function installGlacierNames(labelsDs, elevBySgi = new Map()) {
  const entities = [...labelsDs.entities.values];
  const baseTier = classifyNameTier(entities);
  const bySgi = new Map();
  let selected = null;
  let nearbyAlpha = 1;

  function paint(entity, tier) {
    const name = entity.properties?.name?.getValue?.() ?? entity.name;
    const sgi = entity.properties?.sgi_id?.getValue?.();
    if (!name) {
      entity.show = false;
      return;
    }
    const elev = (sgi && elevBySgi.get(String(sgi))) || {};
    const img = nameTitleImage(name, tier, { sgi: sgi ? String(sgi) : "", ...elev });
    entity.point = undefined;
    entity.label = undefined;
    entity.billboard = new Cesium.BillboardGraphics(billboardOpts(img));
  }

  function applyAlpha() {
    for (const [sgi, { entity }] of bySgi) {
      if (!entity.billboard) continue;
      const a = selected && sgi !== selected ? nearbyAlpha : 1;
      entity.billboard.color = Cesium.Color.WHITE.withAlpha(a);
    }
  }

  for (const e of entities) {
    const sgi = e.properties?.sgi_id?.getValue?.();
    if (!sgi) continue;
    const tier = baseTier.get(sgi) || "major";
    paint(e, tier);
    bySgi.set(sgi, { entity: e, tier });
  }

  return {
    bySgi,
    select(sgi) {
      if (selected && selected !== sgi && bySgi.has(selected)) {
        const prev = bySgi.get(selected);
        paint(prev.entity, prev.tier);
      }
      selected = sgi || null;
      if (selected && bySgi.has(selected)) {
        paint(bySgi.get(selected).entity, "selected");
      }
      applyAlpha();
    },
    clear() {
      this.select(null);
      this.setNearbyOpacity(1);
    },
    /** Dim non-selected glacier labels (1 = full, 0.1 = 10%). */
    setNearbyOpacity(alpha) {
      nearbyAlpha = Math.max(0, Math.min(1, alpha));
      applyAlpha();
    },
  };
}
