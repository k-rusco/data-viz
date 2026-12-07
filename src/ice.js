/* global Cesium */
// Invisible pick targets for glacier polygons (visual ice is draped imagery only).

/**
 * Load SGI2023 outlines as near-invisible, pickable ground polygons so clicks
 * can focus a glacier without a shimmer/fill entity layer.
 * @returns {{ ds: Cesium.GeoJsonDataSource, bySgi: Map<string, Cesium.Entity> }}
 */
export async function loadIcePickTargets(viewer, { data, minArea = 0.15 } = {}) {
  const ds = await Cesium.GeoJsonDataSource.load(data ?? "./public/data/glaciers.geojson", {
    clampToGround: true,
  });
  ds.name = "ice-pick";
  const bySgi = new Map();
  const remove = [];
  // Slightly visible to picking; effectively invisible on the map
  const mat = new Cesium.ColorMaterialProperty(Cesium.Color.WHITE.withAlpha(0.01));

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
    e.polygon.material = mat;
    e.polygon.outline = false;
    e.polygon.perPositionHeight = false;
    e.polygon.zIndex = 20;
    const sgi = e.properties?.sgi_id?.getValue?.() ?? e.properties?.sgi_id;
    if (sgi) bySgi.set(String(sgi), e);
  }
  for (const e of remove) ds.entities.remove(e);
  await viewer.dataSources.add(ds);
  return { ds, bySgi };
}
