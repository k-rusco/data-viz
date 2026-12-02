/* global Cesium */
import { PolygonSet, SWISS_RECT_DEG, addRetreatLayers, addIcePresentLayers } from "./src/raster.js";
import { loadIcePickTargets } from "./src/ice.js";
import { addRetreat } from "./src/retreat.js";
import { createThinning } from "./src/thinning.js";
import { Timeline } from "./src/timeline.js";
import { Intro, buildIntro } from "./src/story.js";
import { VIEWS, setView, installCursorZoom, createOrbitController } from "./src/views.js";
import { installGlacierNames } from "./src/names.js";

const EPOCH_YEARS = [1850, 1931, 1973, 2010, 2016, 2023];
const ERA_MAX_ALPHA = 0.82;
const ICE_MAX_ALPHA = 0.9;
/** Camera height (m) above which a focused glacier selection is cleared. */
const FOCUS_CLEAR_HEIGHT = 140000;
/** Camera height (m) at/below which zooming into a glacier selects it. */
const FOCUS_ENTER_HEIGHT = 25500;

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

async function main() {
  setStatus("Connecting to Swiss terrain…");
  const viewer = await createViewer();
  const render = createRenderBus(viewer);
  const orbit = createOrbitController(viewer, { onTick: () => render.kick() });
  setView(viewer, "overview");
  render.kick();

  setStatus("Loading glacier inventories…");
  // Critical path: stats + all epochs (needed for the scar intro). Ice geojson is deferred.
  const [stats, ...epochRaw] = await Promise.all([
    fetchJson("./public/data/stats.json"),
    ...EPOCH_YEARS.map((y) => fetchJson(`./public/data/epochs/sgi${y}.json`)),
  ]);

  setStatus("Indexing glacier outlines…");
  const epochs = new Map();
  for (let i = 0; i < EPOCH_YEARS.length; i++) {
    epochs.set(EPOCH_YEARS[i], new PolygonSet(epochRaw[i]));
    // Yield every other inventory so the loading spinner keeps ticking
    if (i % 2 === 1) await new Promise((r) => requestAnimationFrame(r));
  }

  setStatus("Painting the Alps…");
  // Scars first, then ice present on top so early years cover uncovered land
  const retreatLayers = addRetreatLayers(viewer, epochs);
  const icePresent = addIcePresentLayers(viewer, epochs);
  render.kick();

  let retreat = null;
  let icePick = null;
  let iceBySgi = new Map();
  let glacierNames = null;
  /** sgi → { name, areaKm2, masl_min, masl_max } from SGI2023 inventory */
  let glacierMeta = new Map();
  let placesDs = null;
  let placeBaseColors = new Map();
  let focusedSgi = null;
  /** Camera height after focus settles; null while flying in (avoids clearing mid-flight). */
  let focusSettleHeight = null;
  let thinning = {
    bySgi: new Map(),
    setShown: async () => {},
    setExaggeration: () => {},
  };

  function setPlacesOpacity(alpha) {
    if (!placesDs) return;
    for (const e of placesDs.entities.values) {
      if (!e.label) continue;
      const base = placeBaseColors.get(e) || Cesium.Color.fromCssColorString("#e8e6e1");
      e.label.fillColor = base.withAlpha(alpha);
    }
  }

  function clearGlacierFocus() {
    if (!focusedSgi) return;
    focusedSgi = null;
    focusSettleHeight = null;
    glacierNames?.clear();
    setPlacesOpacity(1);
    timeline?.setFocus(null);
    render.kick();
  }

  function resolveFocusEntity(sgi, picked) {
    if (picked?.polygon) return picked;
    return iceBySgi.get(String(sgi)) || glacierNames?.bySgi.get(sgi)?.entity || picked;
  }

  function prop(entity, key) {
    const p = entity?.properties?.[key];
    return p?.getValue?.() ?? p;
  }

  function focusPayload(sgi, entity) {
    const meta = glacierMeta.get(String(sgi));
    const name =
      meta?.name ||
      prop(entity, "name") ||
      glacierNames?.bySgi.get(sgi)?.entity?.properties?.name?.getValue?.() ||
      "Unnamed glacier";
    return {
      name,
      sgi,
      maslMin: meta?.masl_min ?? prop(entity, "masl_min") ?? null,
      maslMax: meta?.masl_max ?? prop(entity, "masl_max") ?? null,
    };
  }

  function focusGlacier(sgi, picked) {
    const entity = resolveFocusEntity(sgi, picked);
    if (!entity) return;
    focusedSgi = sgi;
    focusSettleHeight = null;
    timeline?.setFocus(focusPayload(sgi, entity));
    glacierNames?.select(sgi); // fades every floating name out
    setPlacesOpacity(0);
    render.kick();
    orbit.focusEntity(entity).then((ok) => {
      if (focusedSgi !== sgi) return;
      if (!ok) {
        clearGlacierFocus();
        return;
      }
      focusSettleHeight = viewer.camera.positionCartographic?.height ?? 0;
      render.kick();
    });
  }

  // ---------- render-error recovery ----------
  let renderFailures = 0;
  viewer.scene.renderError.addEventListener((_scene, err) => {
    renderFailures++;
    console.error("[glaciers] render error", renderFailures, err);
    if (renderFailures === 1) {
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
    if (!weights) return;
    const setA = (layer, a) => {
      if (!layer) return;
      layer.alpha = a;
      layer.show = a > 0.004;
    };
    retreatLayers.eras.forEach((e, i) => setA(e.layer, on.scars ? weights.eras[i] * ERA_MAX_ALPHA : 0));
    icePresent.layers.forEach((e, i) => setA(e.layer, on.ice ? weights.ice[i] * ICE_MAX_ALPHA : 0));
    if (icePick) icePick.show = on.ice;
    render.kick();
  }

  function syncAnimation() {
    render.setAnimated(on.retreat || !!timeline?.playing);
  }

  function setLayer(key, value) {
    on[key] = value;
    document.querySelector(`.chip[data-layer="${key}"]`)?.classList.toggle("on", value);
    switch (key) {
      case "ice":
        applyWeights();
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

  const intro = new Intro({
    viewer,
    timeline,
    onEnter: () => {
      orbit.stop();
      timeline.set(1850);
      timeline.play(1850, 2023, 14);
      syncAnimation();
      render.kick();
    },
  });

  // ---------- controls ----------
  const controls = document.getElementById("controls");
  const filterToggle = document.getElementById("filterToggle");
  const layerChips = document.getElementById("layerChips");
  const setFilterOpen = (open) => {
    controls.classList.toggle("open", open);
    layerChips.hidden = !open;
    filterToggle.setAttribute("aria-expanded", String(open));
  };
  filterToggle.addEventListener("click", (e) => {
    e.stopPropagation();
    setFilterOpen(layerChips.hidden);
  });
  document.addEventListener("pointerdown", (e) => {
    if (!controls.classList.contains("open")) return;
    if (!controls.contains(e.target)) setFilterOpen(false);
  });
  document.querySelectorAll(".chip").forEach((chip) =>
    chip.addEventListener("click", () => setLayer(chip.dataset.layer, !on[chip.dataset.layer]))
  );

  function pickGlacierAt(windowPosition) {
    // Prefer glacier polygons / labels; drill in case a billboard sits above the pick target
    const hits = viewer.scene.drillPick(windowPosition, 8) || [];
    let ent = null;
    for (const h of hits) {
      const id = h?.id;
      if (id?.properties?.sgi_id) {
        ent = id;
        break;
      }
    }
    if (!ent) {
      const top = viewer.scene.pick(windowPosition);
      ent = top?.id;
    }
    const sgi = ent?.properties?.sgi_id?.getValue?.() ?? ent?.properties?.sgi_id;
    if (!sgi) return null;
    return { sgi: String(sgi), ent };
  }

  const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
  handler.setInputAction((m) => {
    if (intro.active) return;
    const hit = pickGlacierAt(m.position);
    if (hit) focusGlacier(hit.sgi, hit.ent);
    else clearGlacierFocus();
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

  // Scroll up zooms in toward the cursor; deep zoom on a glacier selects it
  installCursorZoom(viewer, {
    shouldHandle: () => !intro.active,
    onAfterZoom({ windowPosition, zoomingIn, height }) {
      if (!zoomingIn || height > FOCUS_ENTER_HEIGHT) return;
      const hit = pickGlacierAt(windowPosition);
      if (!hit || hit.sgi === focusedSgi) return;
      focusGlacier(hit.sgi, hit.ent);
    },
  });

  // Zooming back out clears focus so nearby labels return to full opacity
  viewer.camera.changed.addEventListener(() => {
    if (!focusedSgi || focusSettleHeight == null) return;
    const h = viewer.camera.positionCartographic?.height ?? 0;
    const clearAt = Math.max(FOCUS_CLEAR_HEIGHT, focusSettleHeight * 2.5);
    if (h >= clearAt) clearGlacierFocus();
  });

  // ---------- reveal intro over Swiss overview ----------
  timeline.set(2023);
  syncAnimation();
  intro.show(buildIntro(stats));
  document.getElementById("loading").classList.add("done");

  // ---------- background: interactive ice, retreat trails, labels, thinning meta ----------
  (async () => {
    try {
      const [termini, thinGeo, labels, places, iceGeo] = await Promise.all([
        fetchJson("./public/data/termini.geojson"),
        fetchJson("./public/data/thinning.geojson"),
        Cesium.GeoJsonDataSource.load("./public/data/glacier-labels.geojson"),
        Cesium.GeoJsonDataSource.load("./public/data/places.geojson"),
        fetchJson("./public/data/glaciers.geojson"),
      ]);
      const pick = await loadIcePickTargets(viewer, { data: iceGeo });
      icePick = pick.ds;
      iceBySgi = pick.bySgi;
      icePick.show = on.ice;
      applyWeights();

      retreat = addRetreat(viewer, termini, stats, EPOCH_YEARS);
      retreat.ds.show = on.retreat;
      retreat.setYear(timeline.year);

      thinning = createThinning(viewer, thinGeo);

      glacierMeta = new Map();
      for (const f of iceGeo.features || []) {
        const p = f.properties || {};
        if (!p.sgi_id) continue;
        const id = String(p.sgi_id);
        glacierMeta.set(id, {
          name: p.name || "Unnamed glacier",
          areaKm2: Number(p.area_km2) || 0,
          masl_min: p.masl_min ?? null,
          masl_max: p.masl_max ?? null,
        });
      }
      glacierNames = installGlacierNames(labels, { requestRender: () => render.kick() });
      // If the user already clicked before ice metadata finished loading, refresh the readout
      if (focusedSgi && glacierMeta.has(focusedSgi)) {
        timeline?.setFocus(focusPayload(focusedSgi, iceBySgi.get(focusedSgi)));
        glacierNames.select(focusedSgi);
      }

      placesDs = places;
      placeBaseColors = new Map();
      places.entities.values.forEach((e) => {
        const kind = e.properties?.kind?.getValue?.();
        const fill = kind === "lake" ? "#9fb3c4" : "#ecebe6";
        stylePlaceLabel(e, {
          size: kind === "peak" ? 13 : 12,
          fill,
          weight: kind === "peak" ? 650 : 550,
        });
        placeBaseColors.set(e, Cesium.Color.fromCssColorString(fill));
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
  })();

  window.__glaciers = { viewer, timeline, intro, VIEWS, render, orbit };
}

main().catch((err) => {
  console.error(err);
  document.getElementById("loading").innerHTML = `<p style="color:#f5a8a8;max-width:320px;text-align:center">Failed to load.<br/>${err.message}</p>`;
});
