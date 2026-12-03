/* global Cesium */
// Glacier name titles — bold white billboards that always face the camera
// (same visual language as the tongue-retreat km headlines).

const FONT = '"GhostsExtended", "GhostsGrotesk", system-ui, sans-serif';
const FADE_MS = 280;

/** Short label: drop the "/ parent system" suffix used for tributaries. */
export function displayName(name) {
  if (!name) return "";
  const i = String(name).indexOf(" / ");
  return i >= 0 ? String(name).slice(0, i) : String(name);
}

/**
 * Canvas title: glacier name only.
 * @param {'major'|'minor'|'selected'} tier
 */
export function nameTitleImage(name, tier = "major") {
  const text = displayName(name);
  const nameSize = tier === "selected" ? 48 : tier === "major" ? 40 : 26;
  const padX = 18;
  const padY = 14;
  const dpr = 2;

  const measure = document.createElement("canvas").getContext("2d");
  measure.font = `800 ${nameSize}px ${FONT}`;
  const nameW = Math.ceil(measure.measureText(text).width);

  const W = nameW + padX * 2;
  const H = nameSize + padY * 2;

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
  g.fillStyle = "#ffffff";
  g.font = `800 ${nameSize}px ${FONT}`;
  g.fillText(text, W / 2, H / 2);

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
 * @param {{ requestRender?: () => void }} [opts]
 */
export function installGlacierNames(labelsDs, opts = {}) {
  const requestRender = opts.requestRender || (() => {});
  const entities = [...labelsDs.entities.values];
  const baseTier = classifyNameTier(entities);
  const bySgi = new Map();
  let selected = null;
  let alpha = 1;
  let targetAlpha = 1;
  let fadeFrom = 1;
  let fadeStart = 0;
  let fadeRaf = null;

  function paint(entity, tier) {
    const name = entity.properties?.name?.getValue?.() ?? entity.name;
    if (!name) {
      entity.show = false;
      return;
    }
    const img = nameTitleImage(name, tier);
    entity.point = undefined;
    entity.label = undefined;
    entity.billboard = new Cesium.BillboardGraphics(billboardOpts(img));
  }

  function applyAlpha() {
    const color = Cesium.Color.WHITE.withAlpha(alpha);
    for (const { entity } of bySgi.values()) {
      if (!entity.billboard) continue;
      entity.billboard.color = color;
    }
    requestRender();
  }

  function tickFade(now) {
    const t = Math.min(1, (now - fadeStart) / FADE_MS);
    // ease-out cubic
    const k = 1 - (1 - t) ** 3;
    alpha = fadeFrom + (targetAlpha - fadeFrom) * k;
    applyAlpha();
    if (t < 1) {
      fadeRaf = requestAnimationFrame(tickFade);
    } else {
      alpha = targetAlpha;
      applyAlpha();
      fadeRaf = null;
    }
  }

  function animateAlpha(next) {
    targetAlpha = Math.max(0, Math.min(1, next));
    fadeFrom = alpha;
    fadeStart = performance.now();
    if (fadeRaf) cancelAnimationFrame(fadeRaf);
    fadeRaf = requestAnimationFrame(tickFade);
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
      selected = sgi || null;
      // Focus: every floating name fades out. Clear restores them.
      animateAlpha(selected ? 0 : 1);
    },
    clear() {
      selected = null;
      animateAlpha(1);
    },
    /** Instant or animated opacity for all glacier name labels (1 = full, 0 = hidden). */
    setNearbyOpacity(next, { animate = true } = {}) {
      if (animate) animateAlpha(next);
      else {
        if (fadeRaf) cancelAnimationFrame(fadeRaf);
        fadeRaf = null;
        alpha = targetAlpha = Math.max(0, Math.min(1, next));
        applyAlpha();
      }
    },
  };
}
