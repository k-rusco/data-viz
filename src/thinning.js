/* global Cesium */
// "Phantom surface": a glass curtain rising from each surveyed glacier's outline to
// the height of the ice it has lost (GLAMOS geodetic mean thickness change).

function curtainImage() {
  const c = document.createElement("canvas");
  c.width = 4;
  c.height = 128;
  const g = c.getContext("2d");
  const grad = g.createLinearGradient(0, 0, 0, 128);
  grad.addColorStop(0, "rgba(225,246,255,0.95)"); // top rim = former surface
  grad.addColorStop(0.06, "rgba(160,220,250,0.55)");
  grad.addColorStop(0.5, "rgba(110,190,240,0.22)");
  grad.addColorStop(1, "rgba(90,170,230,0.05)");
  g.fillStyle = grad;
  g.fillRect(0, 0, 4, 128);
  return c;
}

export function createThinning(viewer, geojson) {
  const ds = new Cesium.CustomDataSource("thinning");
  ds.show = false;
  viewer.dataSources.add(ds);
  let built = false;
  let building = null;
  const items = [];
  const material = new Cesium.ImageMaterialProperty({ image: curtainImage(), transparent: true });
  const bySgi = new Map();
  for (const f of geojson.features) bySgi.set(f.properties.sgi, f.properties);

  async function build() {
    const all = [];
    const meta = [];
    for (const f of geojson.features) {
      const ring = f.geometry.coordinates[0];
      const carto = ring.map(([lon, lat]) => Cesium.Cartographic.fromDegrees(lon, lat));
      meta.push({ f, start: all.length, n: carto.length });
      all.push(...carto);
    }
    // level 12 ≈ 30 m terrain: plenty for a curtain, and only a few dozen tile requests
    await Cesium.sampleTerrain(viewer.terrainProvider, 12, all);
    for (const m of meta) {
      const c = all.slice(m.start, m.start + m.n);
      const p = m.f.properties;
      const loss = Math.abs(p.dh);
      const entity = ds.entities.add({ wall: { positions: [], material, outline: false } });
      const rim = ds.entities.add({
        polyline: {
          positions: [],
          width: 1.5,
          arcType: Cesium.ArcType.NONE,
          material: Cesium.Color.fromCssColorString("#e8f8ff").withAlpha(0.9),
        },
      });
      let label = null;
      if (p.area >= 5) {
        let hi = 0;
        c.forEach((q, i) => {
          if (q.height > c[hi].height) hi = i;
        });
        // the label sits on the rim above the lowest point (the tongue), where loss is clearest
        let lo = 0;
        c.forEach((q, i) => {
          if (q.height < c[lo].height) lo = i;
        });
        label = ds.entities.add({
          label: {
            text: `−${Math.round(loss)} m\n${p.name.replace(/gletscher$/i, "")} · ${p.start}–${p.end}`,
            font: '600 13px "Avenir Next", "Segoe UI", sans-serif',
            fillColor: Cesium.Color.fromCssColorString("#e8f8ff"),
            outlineColor: Cesium.Color.fromCssColorString("#06121a"),
            outlineWidth: 3,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
            pixelOffset: new Cesium.Cartesian2(0, -6),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
            distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 60000),
            scaleByDistance: new Cesium.NearFarScalar(5e3, 1.0, 6e4, 0.7),
          },
        });
        label._anchor = lo;
      }
      items.push({ c, loss, entity, rim, label });
    }
    built = true;
    apply(viewer.scene.verticalExaggeration);
  }

  function apply(ex) {
    if (!built) return;
    for (const it of items) {
      const lo = it.c.map((q) => q.height * ex - 4);
      const hi = it.c.map((q) => (q.height + it.loss) * ex);
      const pos = it.c.map((q) => Cesium.Cartesian3.fromRadians(q.longitude, q.latitude, 0));
      it.entity.wall.positions = pos;
      it.entity.wall.minimumHeights = lo;
      it.entity.wall.maximumHeights = hi;
      it.rim.polyline.positions = it.c.map((q) =>
        Cesium.Cartesian3.fromRadians(q.longitude, q.latitude, (q.height + it.loss) * ex)
      );
      if (it.label) {
        const q = it.c[it.label._anchor];
        it.label.position = Cesium.Cartesian3.fromRadians(q.longitude, q.latitude, (q.height + it.loss) * ex);
      }
    }
  }

  return {
    ds,
    bySgi,
    async setShown(on) {
      ds.show = on;
      if (on && !built) {
        building = building || build();
        await building;
      }
    },
    setExaggeration: apply,
  };
}
