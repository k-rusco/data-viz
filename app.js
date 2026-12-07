/* global Cesium */
import { SWISS_RECT_DEG, addRetreatLayers } from "./src/raster.js";
import { addRetreat } from "./src/retreat.js";
import { createFocus } from "./src/focus.js";
import { createLandText } from "./src/landtext.js";
import { Timeline } from "./src/timeline.js";
import { VIEWS, setView, viewKeyForSgi } from "./src/views.js";
import { CameraDirector } from "./src/camera.js";
import { displayName } from "./src/names.js";

const EPOCH_YEARS = [1850, 1931, 1973, 2010, 2016, 2023];
const ERA_MAX_ALPHA = 0.88; // up close the era fill is a faint wash + contour (see raster.js)
const GHOST_MAX_ALPHA = 0.9;
const FOCUS_MAX_HEIGHT = 75000; // above this the view is regional/national: no single-glacier focus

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
    baseLayer: new Cesium.ImageryLayer(solidImagery("#0f0f0f")),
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
  relief.brightness = 0.5; // lighting now adds the large-scale shading
  relief.contrast = 1.35;
  relief.gamma = 1.1;
  relief.saturation = 0.0;

  const scene = viewer.scene;
  scene.globe.depthTestAgainstTerrain = true;
  scene.globe.baseColor = Cesium.Color.fromCssColorString("#0f0f0f");
  scene.globe.maximumScreenSpaceError = 2;
  scene.globe.showGroundAtmosphere = false;
  scene.fog.enabled = true;
  scene.fog.density = 0.00012;
  scene.skyAtmosphere.hueShift = -0.02;
  scene.skyAtmosphere.saturationShift = -0.55;
  scene.skyAtmosphere.brightnessShift = -0.55;
  scene.backgroundColor = Cesium.Color.fromCssColorString("#0f0f0f");
  scene.screenSpaceCameraController.minimumZoomDistance = 300;
  scene.screenSpaceCameraController.maximumZoomDistance = 520000;
  scene.verticalExaggeration = 1.5;

  // Sun from the north-west (azimuth 315°, 38° up), like a classic relief map. With
  // lighting on, every slope is shaded from the real terrain normals, the ice included:
  // shadowed icefalls go deep blue, sunlit snowfields bright cyan. Fixed, not the real
  // sun, so the shading is the same at any time of day.
  const az = Cesium.Math.toRadians(315);
  const el = Cesium.Math.toRadians(38);
  const enu = Cesium.Transforms.eastNorthUpToFixedFrame(Cesium.Cartesian3.fromDegrees(8.2, 46.6));
  const toSun = Cesium.Matrix4.multiplyByPointAsVector(
    enu,
    new Cesium.Cartesian3(Math.sin(az) * Math.cos(el), Math.cos(az) * Math.cos(el), Math.sin(el)),
    new Cesium.Cartesian3()
  );
  scene.light = new Cesium.DirectionalLight({
    direction: Cesium.Cartesian3.normalize(Cesium.Cartesian3.negate(toSun, toSun), toSun),
    intensity: 2.6,
  });
  scene.globe.enableLighting = true;
  scene.globe.dynamicAtmosphereLighting = false;
  scene.globe.lightingFadeOutDistance = 1e8; // keep the relief shading at every zoom
  scene.globe.lightingFadeInDistance = 2e8;
  scene.postProcessStages.fxaa.enabled = true;
  viewer.cesiumWidget.creditContainer.style.display = "none";
  return viewer;
}

// Labels appear by importance and distance (level of detail): big glaciers and
// landmark peaks are named from far away, small ones only up close. Never all at once.
function styleLabel(entity, { size = 12, fill = "#e8e6e1", weight = 600, far = 60000, display = false } = {}) {
  const name = entity.properties?.name?.getValue?.() ?? entity.name;
  if (!name) {
    entity.show = false;
    return;
  }
  entity.billboard = undefined;
  entity.point = undefined;
  const font = display
    ? `800 ${size}px "GhostsExtended", "GhostsGrotesk", system-ui, sans-serif`
    : `${weight >= 600 ? 700 : 400} ${size}px "GhostsGrotesk", system-ui, sans-serif`;
  entity.label = new Cesium.LabelGraphics({
    text: String(name).split(" / ")[0],
    font,
    fillColor: Cesium.Color.fromCssColorString(fill),
    style: Cesium.LabelStyle.FILL,
    verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
    heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
    disableDepthTestDistance: Number.POSITIVE_INFINITY,
    pixelOffset: new Cesium.Cartesian2(0, -6),
    scaleByDistance: new Cesium.NearFarScalar(5e3, 1.08, far, 0.85),
    distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, far),
    translucencyByDistance: new Cesium.NearFarScalar(far * 0.7, 1.0, far, 0.0),
  });
}

const glacierLabelReach = (area) => (area >= 20 ? 90000 : area >= 5 ? 32000 : area >= 1.5 ? 16000 : 8000);

async function main() {
  // start every download at once: data files in parallel with the 3D engine start-up
  const fetchJson = (p) => fetch(p).then((r) => {
    if (!r.ok) throw new Error(`${p}: ${r.status}`);
    return r.json();
  });
  const fontsP = document.fonts
    ? Promise.all([
        document.fonts.load('400 16px "GhostsGrotesk"'),
        document.fonts.load('700 16px "GhostsGrotesk"'),
        document.fonts.load('800 48px "GhostsExtended"'),
      ]).catch(() => {})
    : Promise.resolve();
  const dataP = Promise.all([
    fetchJson("./public/data/stats.json"),
    fetchJson("./public/data/termini.geojson"),
    fetchJson("./public/data/thinning.geojson"),
    Cesium.GeoJsonDataSource.load("./public/data/glacier-labels.geojson"),
    Cesium.GeoJsonDataSource.load("./public/data/places.geojson"),
  ]);
  dataP.catch(() => {}); // surfaced by the await below

  const [viewer] = await Promise.all([createViewer(), fontsP]);
  setView(viewer, "overview");

  // outlines are fetched once (compact binary) and rasterised inside Web Workers
  const retreatLayers = addRetreatLayers(viewer, EPOCH_YEARS, "./public/data/epochs.bin");
  const [stats, termini, thinGeo, labelsDs, placesDs] = await dataP;
  let retreat = null;

  // ---------- render-error recovery ----------
  // If a shader fails on this GPU/browser, fall back to plain materials and keep rendering
  // instead of freezing the scene. A repeated failure is most likely a lost WebGL context.
  let renderFailures = 0;
  viewer.scene.renderError.addEventListener((_scene, err) => {
    renderFailures++;
    console.error("[glaciers] render error", renderFailures, err);
    if (renderFailures === 1) {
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
  const focus = createFocus(viewer, {
    thinGeo,
    outline: retreatLayers.outline,
    eraSpots: retreatLayers.eraSpots,
    retreat,
    epochYears: EPOCH_YEARS,
    stats,
    landText: createLandText(viewer),
  });

  // glacier label points double as targets for the zoom magnet
  const now = Cesium.JulianDate.now();
  const magnetTargets = labelsDs.entities.values
    .map((e) => {
      const p = e.position?.getValue(now);
      const area = e.properties?.area_km2?.getValue?.();
      if (!p || !area) return null;
      const c = Cesium.Cartographic.fromCartesian(p);
      return { lon: Cesium.Math.toDegrees(c.longitude), lat: Cesium.Math.toDegrees(c.latitude), area };
    })
    .filter(Boolean);
  labelsDs.entities.values.forEach((e) => {
    const area = e.properties?.area_km2?.getValue?.() ?? 0;
    styleLabel(e, {
      size: area >= 20 ? 12.5 : 11.5,
      fill: "#b9ccd8",
      weight: 700,
      far: glacierLabelReach(area),
    });
  });
  placesDs.entities.values.forEach((e) => {
    const kind = e.properties?.kind?.getValue?.();
    styleLabel(e, {
      size: kind === "peak" ? 12.5 : 11.5,
      fill: kind === "lake" ? "#9fb3c4" : "#ecebe6",
      weight: kind === "peak" ? 650 : 550,
      far: kind === "peak" ? 75000 : 40000,
    });
  });
  await viewer.dataSources.add(labelsDs);
  await viewer.dataSources.add(placesDs);

  // ---------- layer state ----------
  const on = { ice: true, ghosts: true, scars: true, retreat: true, thinning: true, labels: true };
  let weights = null;

  function applyWeights() {
    if (!weights) return;
    // alpha only: toggling `show` makes Cesium drop and re-request every tile
    const setA = (layer, a) => {
      if (layer.alpha !== a) layer.alpha = a;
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
        retreatLayers.ice.alpha = value ? 1 : 0;
        break;
      case "retreat":
        retreat.ds.show = value;
        break;
      case "thinning":
        focus.setWalls(value);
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
      focus.setYear(year);
    },
  });

  // ---------- camera: glide zoom, glacier magnet, cinematic flights, orbit ----------
  const orbitBtn = document.getElementById("orbit");
  const director = new CameraDirector(viewer, {
    glaciers: magnetTargets,
    onOrbitChange: (onOrbit) => orbitBtn.setAttribute("aria-pressed", String(onOrbit)),
  });
  orbitBtn.addEventListener("click", () => director.toggleOrbit());
  // Cesium's default double-click tracks entities; replace it with "fly into this glacier"
  viewer.cesiumWidget.screenSpaceEventHandler.removeInputAction(Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);

  // ---------- focus: which glacier tells its story ----------
  // Explicit focus (click, flight) is locked until the user moves the camera; after that
  // the glacier at the centre of the view becomes the focus whenever the camera settles.
  let focusLocked = false;
  const nameEl = document.getElementById("roName"); // h3 above the big year
  const showName = (sgi) => {
    const name = sgi ? bySgi.get(sgi)?.short ?? TAG_LABELS[viewKeyForSgi(sgi)] ?? "" : "";
    nameEl.textContent = name;
    nameEl.hidden = !name;
  };
  const applyFocus = (sgi) => {
    const prev = focus.sgi;
    if (prev === sgi) return;
    focus.focus(sgi);
    showName(sgi);
  };
  const setFocus = (sgi, lock = true) => {
    focusLocked = lock && !!sgi;
    applyFocus(sgi);
  };
  const unlock = () => (focusLocked = false);
  viewer.scene.canvas.addEventListener("pointerdown", unlock);
  viewer.scene.canvas.addEventListener("wheel", unlock, { passive: true });
  const glacierAt = async (px) => {
    let pos = viewer.scene.pickPosition(px);
    if (!Cesium.defined(pos)) {
      const ray = viewer.camera.getPickRay(px);
      pos = ray && viewer.scene.globe.pick(ray, viewer.scene);
    }
    if (!Cesium.defined(pos)) return null;
    const c = Cesium.Cartographic.fromCartesian(pos);
    return retreatLayers.pick(Cesium.Math.toDegrees(c.longitude), Cesium.Math.toDegrees(c.latitude));
  };
  viewer.camera.moveEnd.addEventListener(async () => {
    const h = viewer.camera.positionCartographic.height;
    if (h > FOCUS_MAX_HEIGHT) {
      focusLocked = false;
      if (focus.sgi) {
        applyFocus(null);
        markView(null);
        syncSearchField(null);
      }
      return;
    }
    if (focusLocked) return;
    const c = viewer.scene.canvas;
    const props = await glacierAt(new Cesium.Cartesian2(c.clientWidth / 2, c.clientHeight / 2));
    if (focusLocked) return;
    if (props && props.area_km2 >= 0.5) {
      applyFocus(props.sgi_id);
      markView(viewKeyForSgi(props.sgi_id));
      syncSearchField(props.sgi_id);
    }
  });

  // ---------- controls ----------
  document.querySelectorAll(".chip").forEach((chip) =>
    chip.addEventListener("click", () => setLayer(chip.dataset.layer, !on[chip.dataset.layer]))
  );

  // glacier search + recommendation tags
  const TAG_LABELS = {
    overview: "All Alps",
    aletsch: "Aletsch",
    rhone: "Rhône",
    gorner: "Gorner",
    morteratsch: "Morteratsch",
    plainemorte: "Plaine Morte",
  };
  const fold = (s) =>
    String(s || "")
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase();
  const catalog = labelsDs.entities.values
    .map((e) => {
      const name = e.properties?.name?.getValue?.(now) ?? e.name;
      const sgi = e.properties?.sgi_id?.getValue?.(now);
      const area = Number(e.properties?.area_km2?.getValue?.(now) ?? 0);
      const p = e.position?.getValue(now);
      if (!name || !sgi || !p) return null;
      const c = Cesium.Cartographic.fromCartesian(p);
      const short = displayName(name);
      return {
        name: String(name),
        short,
        sgi: String(sgi),
        area,
        lon: Cesium.Math.toDegrees(c.longitude),
        lat: Cesium.Math.toDegrees(c.latitude),
        needle: fold(short),
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.area - a.area || a.short.localeCompare(b.short));
  const bySgi = new Map(catalog.map((g) => [g.sgi, g]));

  const searchInput = document.getElementById("glacierSearch");
  const suggestEl = document.getElementById("glacierSuggest");
  const viewBtns = document.querySelectorAll("[data-view]");
  let suggestItems = [];
  let suggestIndex = -1;
  let activeSgi = null;

  const markView = (key) =>
    viewBtns.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === key)));

  const syncSearchField = (sgi, key = viewKeyForSgi(sgi)) => {
    activeSgi = sgi || null;
    if (!sgi) {
      if (document.activeElement !== searchInput) searchInput.value = "";
      return;
    }
    if (document.activeElement === searchInput) return;
    const g = bySgi.get(sgi);
    searchInput.value = g?.short ?? TAG_LABELS[key] ?? "";
  };

  const tagsEl = document.querySelector(".places-tags");
  const hideSuggest = () => {
    suggestEl.hidden = true;
    suggestEl.innerHTML = "";
    suggestItems = [];
    suggestIndex = -1;
    searchInput.setAttribute("aria-expanded", "false");
    tagsEl?.classList.remove("dimmed");
  };

  const renderSuggest = (items, query) => {
    suggestItems = items;
    suggestIndex = items.length ? 0 : -1;
    if (!items.length) {
      hideSuggest();
      return;
    }
    const q = fold(query);
    suggestEl.innerHTML = items
      .map((g, i) => {
        let label = g.short;
        if (q) {
          const hit = g.needle.indexOf(q);
          if (hit >= 0) {
            const end = hit + q.length;
            label = `${g.short.slice(0, hit)}<mark>${g.short.slice(hit, end)}</mark>${g.short.slice(end)}`;
          }
        }
        const area = g.area >= 10 ? g.area.toFixed(0) : g.area.toFixed(1);
        return `<li role="option" id="glacierOpt${i}" aria-selected="${i === 0}" data-i="${i}"><span class="suggest-name">${label}</span><span class="suggest-meta">${area} km²</span></li>`;
      })
      .join("");
    suggestEl.hidden = false;
    searchInput.setAttribute("aria-expanded", "true");
    tagsEl?.classList.add("dimmed");
  };

  const filterGlaciers = (query) => {
    const q = fold(query.trim());
    if (!q) return catalog.slice(0, 8);
    const scored = [];
    for (const g of catalog) {
      const i = g.needle.indexOf(q);
      if (i < 0) continue;
      const wordPrefix = g.needle.split(/[\s/-]+/).some((w) => w.startsWith(q));
      // name prefix > word prefix > substring; break ties by area
      const rank = i === 0 ? 0 : wordPrefix ? 25 : 100 + i;
      scored.push({ g, score: rank - Math.min(g.area, 80) * 0.05 });
    }
    scored.sort((a, b) => a.score - b.score || a.g.short.localeCompare(b.g.short));
    return scored.slice(0, 8).map((s) => s.g);
  };

  const moveSuggest = (delta) => {
    if (!suggestItems.length) return;
    suggestIndex = (suggestIndex + delta + suggestItems.length) % suggestItems.length;
    [...suggestEl.children].forEach((li, i) => {
      li.setAttribute("aria-selected", String(i === suggestIndex));
      if (i === suggestIndex) li.scrollIntoView({ block: "nearest" });
    });
    // progressive fill: show the highlighted name while browsing
    searchInput.value = suggestItems[suggestIndex].short;
  };

  async function goToGlacier(entry) {
    if (!entry) return;
    hideSuggest();
    searchInput.value = entry.short;
    activeSgi = entry.sgi;
    const key = viewKeyForSgi(entry.sgi);
    markView(key);
    if (key) {
      director.flyToView(key);
      setFocus(VIEWS[key].sgi ?? null);
      return;
    }
    const props = await retreatLayers.pick(entry.lon, entry.lat);
    if (props?._bbox) director.frameGlacier(props);
    else {
      // fall back: frame from the label point using area as a size hint
      const span = Math.sqrt(Math.max(entry.area, 0.2)) * 0.018;
      director.frameGlacier({
        _bbox: [entry.lon - span, entry.lat - span * 0.7, entry.lon + span, entry.lat + span * 0.7],
        masl_mean: 2800,
      });
    }
    setFocus(entry.sgi);
  }

  function goToView(key) {
    hideSuggest();
    markView(key);
    director.flyToView(key);
    const sgi = VIEWS[key].sgi ?? null;
    activeSgi = sgi;
    searchInput.value = sgi ? TAG_LABELS[key] ?? bySgi.get(sgi)?.short ?? "" : "";
    searchInput.blur();
    setFocus(sgi);
  }

  markView("overview");
  viewBtns.forEach((b) =>
    b.addEventListener("click", () => goToView(b.dataset.view))
  );

  searchInput.addEventListener("focus", () => {
    renderSuggest(filterGlaciers(searchInput.value), searchInput.value);
  });
  searchInput.addEventListener("input", () => {
    renderSuggest(filterGlaciers(searchInput.value), searchInput.value);
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (suggestEl.hidden) {
        renderSuggest(filterGlaciers(searchInput.value), searchInput.value);
        if (suggestItems[0]) searchInput.value = suggestItems[0].short;
      } else moveSuggest(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (!suggestEl.hidden) moveSuggest(-1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const pick = suggestItems[suggestIndex] ?? filterGlaciers(searchInput.value)[0];
      if (pick) goToGlacier(pick);
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (!suggestEl.hidden) hideSuggest();
      else {
        searchInput.value = activeSgi ? bySgi.get(activeSgi)?.short ?? "" : "";
        searchInput.blur();
      }
    }
  });
  suggestEl.addEventListener("pointerdown", (e) => {
    const li = e.target.closest("li[data-i]");
    if (!li) return;
    e.preventDefault();
    goToGlacier(suggestItems[Number(li.dataset.i)]);
  });
  document.addEventListener("pointerdown", (e) => {
    if (!suggestEl.hidden && !suggestEl.contains(e.target) && !searchInput.contains(e.target)) hideSuggest();
  });
  // all map controls live in one panel behind a sticky toggle; open/closed is remembered
  const panelBtn = document.getElementById("panelToggle");
  const panel = document.getElementById("panel");
  const setPanel = (open) => {
    panel.hidden = !open;
    panelBtn.setAttribute("aria-expanded", String(open));
    panelBtn.classList.toggle("open", open);
    try { localStorage.setItem("glaciers.panel", open ? "1" : "0"); } catch {}
  };
  let saved = null;
  try { saved = localStorage.getItem("glaciers.panel"); } catch {}
  setPanel(saved === "1");
  panelBtn.addEventListener("click", () => setPanel(panel.hidden));

  // today's ice "breathes": a slow brightness swell on its layer (one uniform, ~free)
  viewer.scene.preRender.addEventListener(() => {
    const t = performance.now() / 1000;
    retreatLayers.ice.brightness = 1.0 + 0.04 * Math.sin(t * 1.3);
  });

  // click a glacier → its story appears in the map (focus); no text box
  const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
  handler.setInputAction(async (m) => {
    const props = await glacierAt(m.position);
    if (props) {
      setFocus(props.sgi_id);
      markView(viewKeyForSgi(props.sgi_id));
      syncSearchField(props.sgi_id);
    }
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

  // double-click a glacier → cinematic flight that frames the whole glacier;
  // double-click bare terrain → smooth zoom toward that point
  handler.setInputAction(async (m) => {
    const px = Cesium.Cartesian2.clone(m.position);
    const props = await glacierAt(px);
    if (!props?._bbox) return director.zoomAt(px, 1.1);
    const key = viewKeyForSgi(props.sgi_id);
    markView(key);
    syncSearchField(props.sgi_id, key);
    if (key) director.flyToView(key);
    else director.frameGlacier(props);
    setFocus(props.sgi_id);
  }, Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!suggestEl.hidden) {
        hideSuggest();
        return;
      }
      if (!panel.hidden) setPanel(false);
    }
    if ((e.key === "o" || e.key === "O") && !e.metaKey && !e.ctrlKey && e.target === document.body) director.toggleOrbit();
  });
  // clicking outside the panel closes it
  document.addEventListener("pointerdown", (e) => {
    if (!panel.hidden && !panel.contains(e.target) && !panelBtn.contains(e.target)) setPanel(false);
  });

  // start in 1850 (the Little Ice Age maximum); the timeline only plays when the user presses play
  timeline.set(EPOCH_YEARS[0]);
  document.getElementById("loading").classList.add("done");
  const hint = document.getElementById("hint");
  const hideHint = () => hint.classList.add("gone");
  setTimeout(hideHint, 9000);
  viewer.scene.canvas.addEventListener("wheel", hideHint, { once: true, passive: true });

  window.__glaciers = { viewer, timeline, director, focus, setFocus, VIEWS };
}

main().catch((err) => {
  console.error(err);
  document.getElementById("loading").innerHTML = `<p style="color:#f5a8a8;max-width:320px;text-align:center">Failed to load.<br/>${err.message}</p>`;
});
