/* global Cesium */
import { PolygonSet, SWISS_RECT_DEG, addRetreatLayers } from "./src/raster.js";
import { loadIce, useFallbackIce } from "./src/ice.js";
import { addRetreat } from "./src/retreat.js";
import { createThinning } from "./src/thinning.js";
import { Timeline } from "./src/timeline.js";
import { Story, buildChapters } from "./src/story.js";
import { VIEWS, flyTo, northUp, setView } from "./src/views.js";

const EPOCH_YEARS = [1850, 1931, 1973, 2010, 2016, 2023];
const ERA_MAX_ALPHA = 0.82;
const GHOST_MAX_ALPHA = 0.9;

function solidImagery(css) {
  const c = document.createElement("canvas");
  c.width = c.height = 4;
  const g = c.getContext("2d");
  g.fillStyle = css;
  g.fillRect(0, 0, 4, 4);
  return new Cesium.SingleTileImageryProvider({ url: c.toDataURL("image/png"), tileWidth: 4, tileHeight: 4 });
}

async function createViewer() {
  Cesium.Ion.defaultAccessToken = undefined;
  const terrainProvider = await Cesium.CesiumTerrainProvider.fromUrl(
    "https://3d.geo.admin.ch/ch.swisstopo.terrain.3d/v1",
    { requestVertexNormals: true }
  );

  const viewer = new Cesium.Viewer("cesiumContainer", {
    terrainProvider,
    baseLayer: new Cesium.ImageryLayer(solidImagery("#1d2024")),
    animation: false,
    timeline: false,
    fullscreenButton: false,
    geocoder: false,
    homeButton: false,
    sceneModePicker: false,
    baseLayerPicker: false,
    navigationHelpButton: false,
    infoBox: false,
    selectionIndicator: false,
    shadows: false,
    shouldAnimate: true,
    requestRenderMode: false,
    showRenderLoopErrors: false, // handled below with a graceful fallback
  });

  // Night-slate relief: swissALTI3D hillshade, darkened so ice and scars glow against it
  const relief = viewer.imageryLayers.addImageryProvider(
    new Cesium.UrlTemplateImageryProvider({
      url: "https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissalti3d-reliefschattierung/default/current/3857/{z}/{x}/{y}.png",
      credit: "© swisstopo",
      maximumLevel: 16,
      rectangle: Cesium.Rectangle.fromDegrees(...SWISS_RECT_DEG),
    })
  );
  relief.brightness = 0.42;
  relief.contrast = 1.45;
  relief.gamma = 1.1;
  relief.saturation = 0.0;

  const scene = viewer.scene;
  scene.globe.depthTestAgainstTerrain = true;
  scene.globe.baseColor = Cesium.Color.fromCssColorString("#16181b");
  scene.globe.maximumScreenSpaceError = 1.5;
  scene.globe.showGroundAtmosphere = false;
  scene.fog.enabled = true;
  scene.fog.density = 0.00012;
  scene.skyAtmosphere.hueShift = -0.02;
  scene.skyAtmosphere.saturationShift = -0.55;
  scene.skyAtmosphere.brightnessShift = -0.55;
  scene.backgroundColor = Cesium.Color.fromCssColorString("#0d0f12");
  scene.screenSpaceCameraController.minimumZoomDistance = 300;
  scene.screenSpaceCameraController.maximumZoomDistance = 520000;
  scene.verticalExaggeration = 1.5;
  scene.postProcessStages.fxaa.enabled = true;
  viewer.cesiumWidget.creditContainer.style.display = "none";
  return viewer;
}

function styleLabel(entity, { size = 12, fill = "#e8e6e1", weight = 600 } = {}) {
  const name = entity.properties?.name?.getValue?.() ?? entity.name;
  if (!name) {
    entity.show = false;
    return;
  }
  entity.billboard = undefined;
  entity.point = undefined;
  entity.label = new Cesium.LabelGraphics({
    text: String(name),
    font: `${weight} ${size}px "Avenir Next", "Segoe UI", sans-serif`,
    fillColor: Cesium.Color.fromCssColorString(fill),
    outlineColor: Cesium.Color.fromCssColorString("#0b0c0e"),
    outlineWidth: 3,
    style: Cesium.LabelStyle.FILL_AND_OUTLINE,
    verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
    heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
    disableDepthTestDistance: Number.POSITIVE_INFINITY,
    pixelOffset: new Cesium.Cartesian2(0, -6),
    scaleByDistance: new Cesium.NearFarScalar(5e3, 1.1, 8e4, 0.6),
    translucencyByDistance: new Cesium.NearFarScalar(3.5e4, 1.0, 1.1e5, 0.0),
  });
}

// ---------- glacier info on click ----------
function showInfo(props, stats, thinBySgi) {
  const get = (k) => props[k]?.getValue?.();
  const sgi = get("sgi_id");
  const rows = [
    ["Area (2023)", get("area_km2") != null ? `${Number(get("area_km2")).toFixed(2)} km²` : null],
    ["Length", get("length_km") ? `${Number(get("length_km")).toFixed(1)} km` : null],
    ["Elevation", get("masl_min") ? `${get("masl_min")}–${get("masl_max")} m` : null],
  ];
  const t = thinBySgi.get(sgi);
  if (t) rows.push(["Thinning", `−${Math.abs(t.dh).toFixed(0)} m mean, ${t.start}–${t.end}`]);
  const lc = stats.lengthchange[sgi];
  if (lc) rows.push(["Front retreat", `−${(Math.abs(lc.total_m) / 1000).toFixed(2)} km since ${lc.start}`]);
  rows.push(["SGI ID", sgi]);
  document.getElementById("infoTitle").textContent = get("name") || "Unnamed glacier";
  document.getElementById("infoBody").innerHTML = rows
    .filter(([, v]) => v)
    .map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`)
    .join("");
  document.getElementById("info").classList.remove("hidden");
}

async function main() {
  const viewer = await createViewer();
  setView(viewer, "overview");

  const fetchJson = (p) => fetch(p).then((r) => {
    if (!r.ok) throw new Error(`${p}: ${r.status}`);
    return r.json();
  });
  const [stats, termini, thinGeo, labelsDs, placesDs, ...epochRaw] = await Promise.all([
    fetchJson("./public/data/stats.json"),
    fetchJson("./public/data/termini.geojson"),
    fetchJson("./public/data/thinning.geojson"),
    Cesium.GeoJsonDataSource.load("./public/data/glacier-labels.geojson"),
    Cesium.GeoJsonDataSource.load("./public/data/places.geojson"),
    ...EPOCH_YEARS.map((y) => fetchJson(`./public/data/epochs/sgi${y}.json`)),
  ]);

  const epochs = new Map(EPOCH_YEARS.map((y, i) => [y, new PolygonSet(epochRaw[i])]));
  const retreatLayers = addRetreatLayers(viewer, epochs);
  let retreat = null;
  const ice = await loadIce(viewer);

  // ---------- render-error recovery ----------
  // If a shader fails on this GPU/browser, fall back to plain materials and keep rendering
  // instead of freezing the scene. A second failure is most likely a lost WebGL context.
  let renderFailures = 0;
  viewer.scene.renderError.addEventListener((_scene, err) => {
    renderFailures++;
    console.error("[glaciers] render error", renderFailures, err);
    if (renderFailures === 1) {
      useFallbackIce(ice);
      setTimeout(() => (viewer.useDefaultRenderLoop = true), 50);
    } else if (renderFailures === 2) {
      // drop the animated glow trails too, then try once more
      retreat?.ds.entities.values.forEach((e) => {
        if (e.polygon) return;
        if (e.polyline) e.polyline.material = Cesium.Color.fromCssColorString("#ffb067");
      });
      setTimeout(() => (viewer.useDefaultRenderLoop = true), 50);
    } else {
      const el = document.getElementById("loading");
      el.innerHTML = `<p style="color:#f5c9a8;max-width:360px;text-align:center">The 3D view stopped (WebGL error: ${
        err?.message ?? err
      }).<br/><br/><button type="button" onclick="location.reload()">Reload</button></p>`;
      el.classList.remove("done");
    }
  });
  viewer.scene.canvas.addEventListener("webglcontextlost", () => console.warn("[glaciers] WebGL context lost"));
  retreat = addRetreat(viewer, termini, stats, EPOCH_YEARS);
  const thinning = createThinning(viewer, thinGeo);

  labelsDs.entities.values.forEach((e) => styleLabel(e, { size: 11, fill: "#bfe6f7", weight: 500 }));
  placesDs.entities.values.forEach((e) => {
    const kind = e.properties?.kind?.getValue?.();
    styleLabel(e, {
      size: kind === "peak" ? 13 : 12,
      fill: kind === "lake" ? "#9fb3c4" : "#ecebe6",
      weight: kind === "peak" ? 650 : 550,
    });
  });
  await viewer.dataSources.add(labelsDs);
  await viewer.dataSources.add(placesDs);

  // ---------- layer state ----------
  const on = { ice: true, ghosts: true, scars: true, retreat: true, thinning: false, labels: true };
  let weights = null;

  function applyWeights() {
    if (!weights) return;
    const setA = (layer, a) => {
      layer.alpha = a;
      layer.show = a > 0.004; // hidden layers request no tiles → far less GPU memory
    };
    retreatLayers.eras.forEach((e, i) => setA(e.layer, on.scars ? weights.eras[i] * ERA_MAX_ALPHA : 0));
    retreatLayers.ghosts.forEach((g, i) => setA(g.layer, on.ghosts ? weights.ghosts[i] * GHOST_MAX_ALPHA : 0));
    setA(retreatLayers.limit, on.ghosts || on.scars ? 0.8 : 0);
  }

  function setLayer(key, value) {
    on[key] = value;
    document.querySelector(`.chip[data-layer="${key}"]`)?.classList.toggle("on", value);
    switch (key) {
      case "ice":
        ice.show = value;
        break;
      case "retreat":
        retreat.ds.show = value;
        break;
      case "thinning":
        thinning.setShown(value);
        break;
      case "labels":
        labelsDs.show = value;
        placesDs.show = value;
        break;
      default:
        applyWeights();
    }
  }

  const timeline = new Timeline({
    stats,
    epochYears: EPOCH_YEARS,
    onChange: (year, w) => {
      weights = w;
      applyWeights();
      retreat.setYear(year);
    },
  });

  const story = new Story({
    viewer,
    timeline,
    chapters: buildChapters(stats, thinning.bySgi),
    setLayer,
  });

  // ---------- controls ----------
  document.querySelectorAll(".chip").forEach((chip) =>
    chip.addEventListener("click", () => setLayer(chip.dataset.layer, !on[chip.dataset.layer]))
  );
  document.querySelectorAll("[data-view]").forEach((b) =>
    b.addEventListener("click", () => {
      if (story.active) story.exit();
      flyTo(viewer, b.dataset.view);
    })
  );
  document.getElementById("tour").addEventListener("click", () => story.start());
  document.getElementById("north").addEventListener("click", () => northUp(viewer));
  const exag = document.getElementById("exaggeration");
  exag.addEventListener("input", () => {
    const v = Number(exag.value);
    viewer.scene.verticalExaggeration = v;
    document.getElementById("exaggerationValue").textContent = `${v.toFixed(1)}×`;
    thinning.setExaggeration(v);
  });

  // compass follows the camera heading
  const compass = document.querySelector("#north svg");
  viewer.scene.postRender.addEventListener(() => {
    compass.style.transform = `rotate(${-Cesium.Math.toDegrees(viewer.camera.heading)}deg)`;
  });

  const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
  handler.setInputAction((m) => {
    const picked = viewer.scene.pick(m.position);
    const ent = picked?.id;
    if (ent?.polygon && ent.properties?.sgi_id) showInfo(ent.properties, stats, thinning.bySgi);
    else document.getElementById("info").classList.add("hidden");
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  document.getElementById("closeInfo").addEventListener("click", () =>
    document.getElementById("info").classList.add("hidden")
  );
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && story.active) story.exit();
  });

  // ---------- intro: let the ice melt once ----------
  timeline.set(1850);
  document.getElementById("loading").classList.add("done");
  setTimeout(() => {
    if (timeline.year === 1850 && !story.active) timeline.play(1850, 2023, 14);
  }, 1800);

  window.__glaciers = { viewer, timeline, story, VIEWS };
}

main().catch((err) => {
  console.error(err);
  document.getElementById("loading").innerHTML = `<p style="color:#f5a8a8;max-width:320px;text-align:center">Failed to load.<br/>${err.message}</p>`;
});
