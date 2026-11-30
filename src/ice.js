/* global Cesium */
// Today's ice (SGI2023) as ground polygons with a live, shimmering ice shader.

const ICE_SHADER = /* glsl */ `
uniform vec4 surface;
uniform vec4 deep;
uniform float alphaScale;

// Prefixed names and float-only literals keep this portable across GLSL compilers
// (ANGLE/Metal, ANGLE/D3D, Safari, Firefox).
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
  // world position (metres), wrapped to keep float precision
  vec3 wc = (czm_inverseView * vec4(-materialInput.positionToEyeEC, 1.0)).xyz;
  wc = mod(wc, 20000.0);
  float tm = mod(czm_frameNumber, 100000.0) * 0.0025;
  float nBroad = glacierNoise(wc * 0.0045 + vec3(tm, 0.0, tm * 0.7));
  float nFine = glacierNoise(wc * 0.03 - vec3(0.0, tm * 2.0, tm));
  float nv = nBroad * 0.65 + nFine * 0.35;
  float glint = smoothstep(0.70, 0.86, nv);
  vec3 col = mix(deep.rgb, surface.rgb, smoothstep(0.2, 0.8, nv));
  col += vec3(0.85, 0.95, 1.0) * glint * 0.22;
  m.diffuse = col;
  m.emission = col * 0.12;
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

export async function loadIce(viewer) {
  registerIceMaterial();
  const ds = await Cesium.GeoJsonDataSource.load("./public/data/glaciers.geojson", {
    clampToGround: true,
  });
  ds.name = "ice-2023";
  const mat = new IceMaterialProperty(1.0);
  for (const e of ds.entities.values) {
    if (!e.polygon) continue;
    e.polygon.material = mat;
    e.polygon.outline = false;
    e.polygon.classificationType = Cesium.ClassificationType.TERRAIN;
    e.polygon.zIndex = 10;
  }
  await viewer.dataSources.add(ds);
  return ds;
}

/** Swap to a plain built-in colour material (used if the custom shader fails on this GPU). */
export function useFallbackIce(ds) {
  const flat = new Cesium.ColorMaterialProperty(Cesium.Color.fromCssColorString("#9fd3ee").withAlpha(0.88));
  for (const e of ds.entities.values) if (e.polygon) e.polygon.material = flat;
}
