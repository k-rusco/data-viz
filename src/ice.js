/* global Cesium */
// Today's ice (SGI2023) as ground polygons with a live, shimmering ice shader.
// Tiny glaciers stay on the draped imagery layer; only larger ones get entity shaders.

const ICE_SHADER = /* glsl */ `
uniform vec4 surface;
uniform vec4 deep;
uniform float alphaScale;

float glacierHash(vec3 q) {
  vec3 p = fract(q * 0.3183099 + 0.1);
  p = p * 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float glacierNoise(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  float a = mix(glacierHash(i), glacierHash(i + vec3(1.0, 0.0, 0.0)), f.x);
  float b = mix(glacierHash(i + vec3(0.0, 1.0, 0.0)), glacierHash(i + vec3(1.0, 1.0, 0.0)), f.x);
  float c = mix(glacierHash(i + vec3(0.0, 0.0, 1.0)), glacierHash(i + vec3(1.0, 0.0, 1.0)), f.x);
  float d = mix(glacierHash(i + vec3(0.0, 1.0, 1.0)), glacierHash(i + vec3(1.0, 1.0, 1.0)), f.x);
  return mix(mix(a, b, f.y), mix(c, d, f.y), f.z);
}

czm_material czm_getMaterial(czm_materialInput materialInput) {
  czm_material m = czm_getDefaultMaterial(materialInput);
  vec3 wc = (czm_inverseView * vec4(-materialInput.positionToEyeEC, 1.0)).xyz;
  wc = mod(wc, 20000.0);
  float tm = mod(czm_frameNumber, 100000.0) * 0.0025;
  // single octave — half the ALU of the old dual-noise shimmer
  float nv = glacierNoise(wc * 0.006 + vec3(tm, 0.0, tm * 0.7));
  float glint = smoothstep(0.72, 0.88, nv);
  vec3 col = mix(deep.rgb, surface.rgb, smoothstep(0.2, 0.8, nv));
  col += vec3(0.85, 0.95, 1.0) * glint * 0.18;
  m.diffuse = col;
  m.emission = col * 0.10;
  m.alpha = alphaScale * mix(deep.a, surface.a, nv);
  return m;
}
`;

let registered = false;
function registerIceMaterial() {
  if (registered) return;
  registered = true;
  Cesium.Material._materialCache.addMaterial("GlacierIce", {
    fabric: {
      type: "GlacierIce",
      uniforms: {
        surface: Cesium.Color.fromCssColorString("#bfe4f6").withAlpha(0.9),
        deep: Cesium.Color.fromCssColorString("#3f8fc4").withAlpha(0.8),
        alphaScale: 1.0,
      },
      source: ICE_SHADER,
    },
    translucent: () => true,
  });
}

export class IceMaterialProperty {
  constructor(alphaScale = 1.0) {
    this._alpha = alphaScale;
    this.definitionChanged = new Cesium.Event();
  }
  get isConstant() {
    return true;
  }
  getType() {
    return "GlacierIce";
  }
  getValue(_time, result) {
    result = result || {};
    result.alphaScale = this._alpha;
    return result;
  }
  equals(other) {
    return other instanceof IceMaterialProperty && other._alpha === this._alpha;
  }
}

const FLAT_ICE = () =>
  new Cesium.ColorMaterialProperty(Cesium.Color.fromCssColorString("#9fd3ee").withAlpha(0.82));

/**
 * @param {object} [opts]
 * @param {object|string} [opts.data] — parsed GeoJSON or URL (prefer pre-fetched gzip'd JSON)
 * @param {number} [opts.minArea=0.5] — below this, drop the entity (imagery covers it)
 * @param {number} [opts.shaderMinArea=2] — below this, use a flat colour instead of the shimmer shader
 */
export async function loadIce(viewer, { data, minArea = 0.5, shaderMinArea = 2 } = {}) {
  registerIceMaterial();
  const ds = await Cesium.GeoJsonDataSource.load(data ?? "./public/data/glaciers.geojson", {
    clampToGround: true,
  });
  ds.name = "ice-2023";
  const mat = new IceMaterialProperty(1.0);
  const flat = FLAT_ICE();
  const remove = [];
  for (const e of ds.entities.values) {
    if (!e.polygon) {
      remove.push(e);
      continue;
    }
    const area = e.properties?.area_km2?.getValue?.() ?? 0;
    if (area < minArea) {
      remove.push(e);
      continue;
    }
    e.polygon.material = area >= shaderMinArea ? mat : flat;
    e.polygon.outline = false;
    e.polygon.classificationType = Cesium.ClassificationType.TERRAIN;
    e.polygon.zIndex = 10;
  }
  for (const e of remove) ds.entities.remove(e);
  await viewer.dataSources.add(ds);
  return ds;
}

/** Swap to a plain built-in colour material (used if the custom shader fails on this GPU). */
export function useFallbackIce(ds) {
  const flat = FLAT_ICE();
  for (const e of ds.entities.values) if (e.polygon) e.polygon.material = flat;
}
