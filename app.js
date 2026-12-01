/* global Cesium */
import { PolygonSet, SWISS_RECT_DEG, addRetreatLayers, addIceImagery } from "./src/raster.js";
import { loadIce, useFallbackIce } from "./src/ice.js";
import { addRetreat } from "./src/retreat.js";
import { createThinning } from "./src/thinning.js";
import { Timeline } from "./src/timeline.js";
import { Story, buildChapters } from "./src/story.js";
import { VIEWS, setView, invertScrollZoom, createOrbitController } from "./src/views.js";
import { installGlacierNames } from "./src/names.js";

const EPOCH_YEARS = [1850, 1931, 1973, 2010, 2016, 2023];
const ERA_MAX_ALPHA = 0.82;

const canDecompress = typeof DecompressionStream === "function";

function setStatus(msg) {
  const el = document.getElementById("loadStatus");
  if (el) el.textContent = msg;
}

/** Prefer precompressed .gz when the browser can inflate (cuts ~13 MB → ~4 MB on the wire). */
async function fetchJson(path) {
  if (canDecompress) {
    try {
      const gz = await fetch(`${path}.gz`);
      if (gz.ok) {
        const buf = await gz.arrayBuffer();
        const magic = new Uint8Array(buf, 0, 2);
        // Guard against SPA/proxy 200-HTML fallbacks that aren't actually gzip
        if (magic[0] === 0x1f && magic[1] === 0x8b) {
          const stream = new Response(buf).body.pipeThrough(new DecompressionStream("gzip"));
          return await new Response(stream).json();
        }
      }
    } catch (err) {
      console.warn("[glaciers] gzip miss, using plain JSON:", path, err);
    }
  }
  const r = await fetch(path);
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  return r.json();
}

function solidImagery(css) {
  const c = document.createElement("canvas");
  c.width = c.height = 4;
  const g = c.getContext("2d");
  g.fillStyle = css;
  g.fillRect(0, 0, 4, 4);
  return new Cesium.SingleTileImageryProvider({ url: c.toDataURL("image/png"), tileWidth: 4, tileHeight: 4 });
}

/** On-demand rendering with a soft heartbeat while animated materials are visible. */
function createRenderBus(viewer) {
  const scene = viewer.scene;
  scene.requestRenderMode = true;
  scene.maximumRenderTimeChange = Infinity;

  let heartbeat = null;
  let wantBeat = false;

  const kick = () => scene.requestRender();

  const syncBeat = () => {
    if (wantBeat && !heartbeat) {
      heartbeat = setInterval(() => {
        if (!document.hidden) kick();
      }, 120); // ~8 fps — enough for ice shimmer / glow trails
    } else if (!wantBeat && heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  };

  viewer.camera.changed.addEventListener(kick);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) kick();
  });

  return {
    kick,
    setAnimated(on) {
      wantBeat = !!on;
      syncBeat();
      if (on) kick();
    },
  };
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
    requestRenderMode: true,
    showRenderLoopErrors: false, // handled below with a graceful fallback
    targetFrameRate: 30,
  });

  // Night-slate relief: swissALTI3D hillshade, darkened so ice and scars glow against it
  const relief = viewer.imageryLayers.addImageryProvider(
    new Cesium.UrlTemplateImageryProvider({
      url: "https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissalti3d-reliefschattierung/default/current/3857/{z}/{x}/{y}.png",
      credit: "© swisstopo",
      maximumLevel: 15,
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
  // 2.0 is Cesium's default; 1.5 was forcing denser terrain meshes than we need
  scene.globe.maximumScreenSpaceError = 2.0;
  scene.globe.tileCacheSize = 100;
  scene.globe.showGroundAtmosphere = false;
  scene.fog.enabled = true;
  scene.fog.density = 0.00012;
  scene.skyAtmosphere.hueShift = -0.02;
  scene.skyAtmosphere.saturationShift = -0.55;
  scene.skyAtmosphere.brightnessShift = -0.55;
  scene.backgroundColor = Cesium.Color.fromCssColorString("#0d0f12");
  scene.screenSpaceCameraController.minimumZoomDistance = 300;
  scene.screenSpaceCameraController.maximumZoomDistance = 520000;
  scene.verticalExaggeration = 1.3;
  scene.postProcessStages.fxaa.enabled = true;
  viewer.cesiumWidget.creditContainer.style.display = "none";
  invertScrollZoom(viewer);
  return viewer;
}

function stylePlaceLabel(entity, { size = 12, fill = "#e8e6e1", weight = 600 } = {}) {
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
    style: Cesium.LabelStyle.FILL,
    showBackground: false,
    outlineWidth: 0,
    verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
    heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
    disableDepthTestDistance: Number.POSITIVE_INFINITY,
    pixelOffset: new Cesium.Cartesian2(0, -6),
    scaleByDistance: new Cesium.NearFarScalar(5e3, 1.1, 8e4, 0.6),
    translucencyByDistance: new Cesium.NearFarScalar(3.5e4, 1.0, 1.1e5, 0.0),
  });
}

/** Slim info card — name + elevation only (detail lives on-map). */
function showInfo(props) {
  const get = (k) => props[k]?.getValue?.();
  const elev = get("masl_min") ? `${get("masl_min")}–${get("masl_max")} m` : null;
  document.getElementById("infoTitle").textContent = get("name") || "Unnamed glacier";
  document.getElementById("infoBody").innerHTML = elev ? `<dt>Elevation</dt><dd>${elev}</dd>` : "";
  document.getElementById("info").classList.remove("hidden");
}

async function main() {
  setStatus("Connecting to Swiss terrain…");
  const viewer = await createViewer();
  const render = createRenderBus(viewer);
  const orbit = createOrbitController(viewer, { onTick: () => render.kick() });
  setView(viewer, "overview");
  render.kick();

  setStatus("Loading today's ice…");
  // Critical path: stats + 2023 only. Older inventories (uncovered land) load last.
  const [stats, ice2023] = await Promise.all([
    fetchJson("./public/data/stats.json"),
    fetchJson("./public/data/epochs/sgi2023.json"),
  ]);

  setStatus("Painting the Alps…");
  const epochs = new Map([[2023, new PolygonSet(ice2023)]]);
  const iceImagery = addIceImagery(viewer, epochs.get(2023));
  let retreatLayers = null; // filled after secondary layers
  render.kick();

  let retreat = null;
  let ice = null;
  let glacierNames = null;
  let thinning = {
    bySgi: new Map(),
    setShown: async () => {},
    setExaggeration: () => {},
  };

  // ---------- render-error recovery ----------
  let renderFailures = 0;
  viewer.scene.renderError.addEventListener((_scene, err) => {
    renderFailures++;
    console.error("[glaciers] render error", renderFailures, err);
    if (renderFailures === 1 && ice) {
      useFallbackIce(ice);
      setTimeout(() => {
        viewer.useDefaultRenderLoop = true;
        render.kick();
      }, 50);
    } else if (renderFailures === 2) {
      retreat?.ds.entities.values.forEach((e) => {
        if (e.polygon) return;
        if (e.polyline) e.polyline.material = Cesium.Color.fromCssColorString("#ffb067");
      });
      setTimeout(() => {
        viewer.useDefaultRenderLoop = true;
        render.kick();
      }, 50);
    } else {
      const el = document.getElementById("loading");
      el.innerHTML = `<p style="color:#f5c9a8;max-width:360px;text-align:center">The 3D view stopped (WebGL error: ${
        err?.message ?? err
      }).<br/><br/><button type="button" onclick="location.reload()">Reload</button></p>`;
      el.classList.remove("done");
    }
  });
  viewer.scene.canvas.addEventListener("webglcontextlost", () => console.warn("[glaciers] WebGL context lost"));

  // ---------- layer state ----------
  const on = { ice: true, scars: true, retreat: true, thinning: false };
  let weights = null;

  function applyWeights() {
    if (!weights || !retreatLayers) return;
    const setA = (layer, a) => {
      layer.alpha = a;
      layer.show = a > 0.004;
    };
    retreatLayers.eras.forEach((e, i) => setA(e.layer, on.scars ? weights.eras[i] * ERA_MAX_ALPHA : 0));
    setA(retreatLayers.limit, on.scars ? 0.8 : 0);
    render.kick();
  }

  function syncAnimation() {
    render.setAnimated(on.ice || on.retreat || !!timeline?.playing);
  }

  function setLayer(key, value) {
    on[key] = value;
    document.querySelector(`.chip[data-layer="${key}"]`)?.classList.toggle("on", value);
    switch (key) {
      case "ice":
        if (ice) ice.show = value;
        iceImagery.show = value;
        iceImagery.alpha = ice ? 0.35 : 0.88;
        break;
      case "retreat":
        if (retreat) retreat.ds.show = value;
        break;
      case "thinning":
        thinning.setShown(value);
        break;
      default:
        applyWeights();
    }
    syncAnimation();
    render.kick();
  }

  let timeline;
  timeline = new Timeline({
    stats,
    epochYears: EPOCH_YEARS,
    onChange: (year, w) => {
      weights = w;
      applyWeights();
      retreat?.setYear(year);
      render.kick();
      syncAnimation();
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
  document.getElementById("tour").addEventListener("click", () => {
    orbit.stop();
    story.start();
  });

  const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
  handler.setInputAction((m) => {
    const picked = viewer.scene.pick(m.position);
    const ent = picked?.id;
    if (ent?.polygon && ent.properties?.sgi_id) {
      if (story.active) story.exit();
      const sgi = ent.properties.sgi_id.getValue?.() ?? ent.properties.sgi_id;
      showInfo(ent.properties);
      glacierNames?.select(sgi);
      orbit.focusEntity(ent).then(() => render.kick());
    } else {
      document.getElementById("info").classList.add("hidden");
      glacierNames?.clear();
      render.kick();
    }
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  document.getElementById("closeInfo").addEventListener("click", () => {
    document.getElementById("info").classList.add("hidden");
    glacierNames?.clear();
    render.kick();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && story.active) story.exit();
  });

  // ---------- reveal as soon as today's ice is draped ----------
  timeline.set(2023);
  syncAnimation();
  document.getElementById("loading").classList.add("done");

  // ---------- background: interactive ice / trails / labels first; uncovered land last ----------
  (async () => {
    try {
      const [termini, thinGeo, labels, places, iceGeo] = await Promise.all([
        fetchJson("./public/data/termini.geojson"),
        fetchJson("./public/data/thinning.geojson"),
        Cesium.GeoJsonDataSource.load("./public/data/glacier-labels.geojson"),
        Cesium.GeoJsonDataSource.load("./public/data/places.geojson"),
        fetchJson("./public/data/glaciers.geojson"),
      ]);
      const iceDs = await loadIce(viewer, { data: iceGeo });

      ice = iceDs;
      ice.show = on.ice;
      // Keep a faint draped underlay so tiny glaciers (filtered from entities) stay visible
      iceImagery.alpha = on.ice ? 0.4 : 0;
      iceImagery.show = on.ice;

      retreat = addRetreat(viewer, termini, stats, EPOCH_YEARS);
      retreat.ds.show = on.retreat;
      retreat.setYear(timeline.year);

      thinning = createThinning(viewer, thinGeo);
      // rebuild story chapters now that thinning metadata exists
      story.chapters = buildChapters(stats, thinning.bySgi);

      glacierNames = installGlacierNames(labels);
      places.entities.values.forEach((e) => {
        const kind = e.properties?.kind?.getValue?.();
        stylePlaceLabel(e, {
          size: kind === "peak" ? 13 : 12,
          fill: kind === "lake" ? "#9fb3c4" : "#ecebe6",
          weight: kind === "peak" ? 650 : 550,
        });
      });
      labels.show = true;
      places.show = true;
      await viewer.dataSources.add(labels);
      await viewer.dataSources.add(places);

      syncAnimation();
      render.kick();
    } catch (err) {
      console.warn("[glaciers] secondary layers failed", err);
    }

    // Uncovered land (older inventories) — last, so first paint stays light
    try {
      const olderYears = EPOCH_YEARS.filter((y) => y !== 2023);
      const olderRaw = await Promise.all(
        olderYears.map((y) => fetchJson(`./public/data/epochs/sgi${y}.json`))
      );
      for (let i = 0; i < olderYears.length; i++) {
        epochs.set(olderYears[i], new PolygonSet(olderRaw[i]));
        if (i % 2 === 1) await new Promise((r) => requestAnimationFrame(r));
      }
      retreatLayers = addRetreatLayers(viewer, epochs);
      applyWeights();
      render.kick();

      // Scar intro once uncovered land is ready (skip if the user already moved the rail / started the tour)
      if (timeline.year === 2023 && !timeline.playing && !story.active) {
        timeline.set(1850);
        setTimeout(() => {
          if (timeline.year === 1850 && !timeline.playing && !story.active) {
            timeline.play(1850, 2023, 14);
          }
        }, 900);
      }
    } catch (err) {
      console.warn("[glaciers] uncovered-land layers failed", err);
    }
  })();

  window.__glaciers = { viewer, timeline, story, VIEWS, render, orbit };
}

main().catch((err) => {
  console.error(err);
  document.getElementById("loading").innerHTML = `<p style="color:#f5a8a8;max-width:320px;text-align:center">Failed to load.<br/>${err.message}</p>`;
});
