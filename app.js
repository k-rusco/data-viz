/* global Cesium */
import { SWISS_RECT_DEG, addRetreatLayers, ERA_COLORS, ICE_OPACITY } from "./src/raster.js?v=20261208p";
import { addRetreat } from "./src/retreat.js?v=20261208p";
import { createFocus } from "./src/focus.js?v=20261208r";
import { createLandText } from "./src/landtext.js?v=20261208p";
import { Timeline } from "./src/timeline.js?v=20261208u";
import { VIEWS, setView, viewKeyForSgi } from "./src/views.js?v=20261208p";
import { CameraDirector } from "./src/camera.js?v=20261208u";
import { displayName } from "./src/names.js?v=20261208p";
import { Onboarding } from "./src/story.js?v=20261208v";

const EPOCH_YEARS = [1850, 1931, 1973, 2010, 2016, 2023];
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
    fetchJson("./public/data/thickness.json"),
    Cesium.GeoJsonDataSource.load("./public/data/glacier-labels.geojson"),
    Cesium.GeoJsonDataSource.load("./public/data/places.geojson"),
  ]);
  dataP.catch(() => {}); // surfaced by the await below

  const [viewer] = await Promise.all([createViewer(), fontsP]);
  setView(viewer, "overview");

  // outlines are fetched once (compact binary) and rasterised inside Web Workers
  const retreatLayers = addRetreatLayers(viewer, EPOCH_YEARS, "./public/data/epochs.bin");
  // the ice is opaque (so no land colour shows through it); a copy of the relief on top
  // at the share the translucent ice used to let through gives the ice its relief back
  // (and leaves the rest of the map unchanged: relief over relief)
  const reliefTop = viewer.imageryLayers.addImageryProvider(
    new Cesium.UrlTemplateImageryProvider({
      url: "https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissalti3d-reliefschattierung/default/current/3857/{z}/{x}/{y}.png",
      credit: "© swisstopo",
      maximumLevel: 16,
      rectangle: Cesium.Rectangle.fromDegrees(...SWISS_RECT_DEG),
    })
  );
  const reliefBase = viewer.imageryLayers.get(1);
  for (const k of ["brightness", "contrast", "gamma", "saturation"]) reliefTop[k] = reliefBase[k];
  reliefTop.alpha = 1 - ICE_OPACITY;
  const [stats, termini, thinGeo, thickness, labelsDs, placesDs] = await dataP;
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
    thickness,
    outline: retreatLayers.outline,
    eraSpots: retreatLayers.eraSpots,
    pastOutlines: retreatLayers.pastOutlines,
    basinAreas: retreatLayers.basinAreas,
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
  const on = { ice: true, scars: true, retreat: true, thinning: true, labels: true, details: false };
  let weightsYear = EPOCH_YEARS[0];

  function applyWeights() {
    // the ice edge follows the year exactly (see raster.js): one threshold per frame
    retreatLayers.setYear(weightsYear, { ice: on.ice, land: on.scars });
    const la = on.scars ? 0.8 : 0;
    if (retreatLayers.limit.alpha !== la) retreatLayers.limit.alpha = la;
  }

  function setLayer(key, value) {
    on[key] = value;
    document.querySelector(`.chip[data-layer="${key}"]`)?.classList.toggle("on", value);
    switch (key) {
      case "ice":
        applyWeights();
        break;
      case "retreat":
        retreat.ds.show = value;
        break;
      case "thinning":
        focus.setWalls(value);
        break;
      case "details":
        focus.setDetails(value);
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
      weightsYear = year;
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


  // ---------- the turn button (search bar) ----------
  //  click            → turn one step
  //  hold             → keep turning while held; a ring fills around the button
  //  hold until the ring closes (≈1.5 s) → the turn locks into a continuous orbit
  //                     (button lit, icon spinning); let go and it keeps going
  //  click while locked → stop
  // Every outcome is a different LENGTH of one press, shown as it happens, so a click
  // can never be mistaken for a lock.
  {
    const HOLD_START = 280; // ms before a press counts as a hold
    const LOCK_AFTER = 1500; // ms of holding that locks the orbit
    let press = null;
    const setRing = (p) => orbitBtn.style.setProperty("--hold", p.toFixed(3));
    const endPress = () => {
      if (!press) return;
      clearInterval(press.turn);
      cancelAnimationFrame(press.raf);
      press = null;
      orbitBtn.classList.remove("holding");
      setRing(0);
    };
    orbitBtn.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      if (!director.enabled) return;
      endPress();
      if (director.orbitOn) {
        director.toggleOrbit(false);
        return;
      }
      director.turn(15);
      const t0 = performance.now();
      press = { turn: 0, raf: 0 };
      const step = (now) => {
        if (!press) return;
        const held = now - t0;
        if (held >= HOLD_START) {
          if (!press.turn) {
            orbitBtn.classList.add("holding");
            press.turn = setInterval(() => director.turn(1.4), 16);
          }
          const p = Math.min(1, (held - HOLD_START) / (LOCK_AFTER - HOLD_START));
          setRing(p);
          if (p >= 1) {
            endPress();
            director.toggleOrbit(true);
            orbitBtn.classList.add("locked-now"); // a short pulse: it caught
            setTimeout(() => orbitBtn.classList.remove("locked-now"), 450);
            return;
          }
        }
        press.raf = requestAnimationFrame(step);
      };
      press.raf = requestAnimationFrame(step);
    });
    for (const ev of ["pointerup", "pointerleave", "pointercancel"]) orbitBtn.addEventListener(ev, endPress);
    orbitBtn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        if (director.orbitOn) director.toggleOrbit(false);
        else director.turn(15);
      }
    });
  }

  {
    // all controls: a small card (the ? key)
    const keys = document.getElementById("navKeys");
    const showKeys = (on) => (keys.hidden = !on);
    window.addEventListener("keydown", (e) => {
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      if (e.key === "?") showKeys(keys.hidden);
      else if (e.key === "Escape") showKeys(false);
    });
    document.addEventListener("pointerdown", (e) => {
      if (!keys.hidden && !keys.contains(e.target)) showKeys(false);
    });
  }
  // Cesium's default double-click tracks entities; replace it with "fly into this glacier"
  viewer.cesiumWidget.screenSpaceEventHandler.removeInputAction(Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);

  // ---------- focus: which glacier tells its story ----------
  // Explicit focus (click, flight) is locked until the user moves the camera; after that
  // the glacier at the centre of the view becomes the focus whenever the camera settles.
  let focusLocked = false;
  const nameEl = document.getElementById("roName"); // h3 above the big year
  // Names for glaciers too small to be in glacier-labels.geojson (learned on pick/band).
  const focusNames = new Map();
  const showName = (sgi, hint) => {
    if (sgi && hint) focusNames.set(String(sgi), displayName(hint));
    const name = sgi
      ? bySgi.get(sgi)?.short ?? TAG_LABELS[viewKeyForSgi(sgi)] ?? focusNames.get(String(sgi)) ?? ""
      : "";
    nameEl.textContent = name;
    nameEl.hidden = !name;
  };
  // the selected glacier's own map label is hidden: its name is above the year, and the
  // label would sit on the ruler and the wall
  const labelOf = (sgi) =>
    sgi ? labelsDs.entities.values.find((e) => String(e.properties?.sgi_id?.getValue?.()) === sgi) : null;
  const applyFocus = (sgi, hint) => {
    const prev = focus.sgi;
    if (prev === sgi) {
      if (sgi && hint) showName(sgi, hint);
      return;
    }
    const was = labelOf(prev);
    if (was?.label) was.show = true;
    focus.focus(sgi);
    const now = labelOf(sgi);
    if (now) now.show = false;
    showName(sgi, hint);
  };
  const setFocus = (sgi, lock = true, hint) => {
    focusLocked = lock && !!sgi;
    applyFocus(sgi, hint);
  };
  const unlock = () => (focusLocked = false);
  viewer.scene.canvas.addEventListener("pointerdown", unlock);
  viewer.scene.canvas.addEventListener("wheel", unlock, { passive: true });
  // the GROUND under the pointer: the terrain itself, not whatever is drawn in front of it
  // (pickPosition would hit the glass wall, the ruler or a sign and return a point in the
  // air, kilometres from the land the user pointed at)
  const lonLatAt = (px) => {
    const ray = viewer.camera.getPickRay(px);
    let pos = ray && viewer.scene.globe.pick(ray, viewer.scene);
    if (!Cesium.defined(pos)) pos = viewer.scene.pickPosition(px);
    if (!Cesium.defined(pos)) return null;
    const c = Cesium.Cartographic.fromCartesian(pos);
    return [Cesium.Math.toDegrees(c.longitude), Cesium.Math.toDegrees(c.latitude)];
  };
  const glacierAt = async (px) => {
    const ll = lonLatAt(px);
    return ll ? retreatLayers.pick(ll[0], ll[1]) : null;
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
      applyFocus(props.sgi_id, props.name);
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
    searchInput.value = g?.short ?? TAG_LABELS[key] ?? focusNames.get(String(sgi)) ?? "";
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


  // click a glacier → its story appears in the map (focus); no text box
  const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
  handler.setInputAction(async (m) => {
    const ll = lonLatAt(m.position);
    if (!ll) return;
    const props = await retreatLayers.pick(ll[0], ll[1]);
    if (props) {
      setFocus(props.sgi_id, true, props.name);
      focus.selectBand(null);
      markView(viewKeyForSgi(props.sgi_id));
      syncSearchField(props.sgi_id);
      return;
    }
    // a click on uncovered land: glide to the year of that band's ice edge (its outer
    // border, e.g. 1931). Same easing as the timeline ticks, duration scaled by how far
    // the year has to travel so short hops stay snappy and long jumps don't rush.
    const b = await retreatLayers.bandAt(ll[0], ll[1]);
    const k = b.v - 1;
    if (!(k >= 0 && k <= 4)) return focus.selectBand(null);
    if (b.sgi && b.sgi !== focus.sgi) {
      setFocus(b.sgi, true, b.name);
      markView(viewKeyForSgi(b.sgi));
      syncSearchField(b.sgi);
    }
    const target = EPOCH_YEARS[k];
    const span = Math.abs(timeline.year - target);
    if (span < 0.5) return;
    timeline.previewTo(null);
    timeline.animateTo(target, Math.min(2.2, Math.max(0.9, span / 90)));
  }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

  // ---------- hover: show what a click would do ----------
  // Over a glacier: pointer, its outline lights up, tip "Name · click to explore".
  // Over an uncovered-land band of the focused glacier: pointer, that band's edge goes
  // bold, tip "Ice edge of 1931 · click to see the ice then". Skipped while the camera
  // or the mouse buttons are moving things, so it never costs frames.
  const tip = document.getElementById("hovertip");
  const canvas = viewer.scene.canvas;
  const hoverDs = new Cesium.CustomDataSource("hover");
  viewer.dataSources.add(hoverDs);
  const outlineCache = new Map();
  let hoverSgi = null;
  let hoverBusy = false;
  let hoverPending = null;
  let buttons = 0;
  canvas.addEventListener("pointerdown", (e) => (buttons = e.buttons));
  window.addEventListener("pointerup", () => (buttons = 0));
  const setTip = (html, color, x, y) => {
    if (!html) {
      tip.hidden = true;
      canvas.style.cursor = "";
      return;
    }
    tip.innerHTML = `<i style="background:${color}"></i>${html}`;
    tip.hidden = false;
    placeTip(x, y);
    canvas.style.cursor = "pointer";
  };
  // keep the tip on screen: it flips to the cursor's left near the right edge
  const placeTip = (x, y) => {
    const flip = x + 14 + tip.offsetWidth > window.innerWidth - 12;
    tip.style.left = `${x}px`;
    tip.style.top = `${y}px`;
    tip.style.transform = flip ? "translate(calc(-100% - 14px), -50%)" : "translate(14px, -50%)";
  };
  const showGlacierOutline = async (sgi) => {
    if (sgi === hoverSgi) return;
    hoverSgi = sgi;
    hoverDs.entities.removeAll();
    if (!sgi) return;
    if (!outlineCache.has(sgi)) outlineCache.set(sgi, retreatLayers.outline(sgi));
    const { rings } = await outlineCache.get(sgi);
    if (hoverSgi !== sgi) return;
    for (const r of rings) {
      if (r.length < 8) continue;
      hoverDs.entities.add({
        polyline: {
          positions: Cesium.Cartesian3.fromDegreesArray(r),
          clampToGround: true,
          width: 3,
          material: new Cesium.PolylineGlowMaterialProperty({ glowPower: 0.3, color: Cesium.Color.fromCssColorString("#e8fbff").withAlpha(0.8) }),
        },
      });
    }
  };
  const clearHover = () => {
    setTip(null);
    showGlacierOutline(null);
    focus.hoverBand(null);
    timeline.previewTo(null);
  };
  const runHover = async (x, y) => {
    hoverBusy = true;
    try {
      const ll = lonLatAt(new Cesium.Cartesian2(x, y));
      if (!ll) return clearHover();
      const props = await retreatLayers.pick(ll[0], ll[1]);
      if (props) {
        focus.hoverBand(null);
        timeline.previewTo(null);
        if (props.sgi_id === focus.sgi) {
          showGlacierOutline(null);
          return setTip(`<b>${props.name || "This glacier"}</b><span>selected · double-click to fly in</span>`, "#8fe3ff", x, y);
        }
        showGlacierOutline(props.sgi_id);
        return setTip(`<b>${(props.name || "Unnamed glacier").split(" / ")[0]}</b><span>click to explore</span>`, "#8fe3ff", x, y);
      }
      showGlacierOutline(null);
      // uncovered land: whose ice was it? (the 1850 ice area it lies in)
      const b = await retreatLayers.bandAt(ll[0], ll[1]);
      const k = b.v - 1;
      if (k >= 0 && k <= 4 && Math.abs(timeline.year - EPOCH_YEARS[k]) > 0.5) {
        const target = EPOCH_YEARS[k];
        const period = `${target}–${EPOCH_YEARS[k + 1]}`;
        timeline.previewTo(target);
        if (b.sgi && b.sgi === focus.sgi) {
          focus.hoverBand(k);
          return setTip(
            `<b>Ice edge of ${target}</b><span>melted ${period} · click to go to ${target}</span>`,
            ERA_COLORS[k],
            x,
            y
          );
        }
        focus.hoverBand(null);
        if (b.sgi) {
          return setTip(
            `<b>Land left by ${(b.name || "a glacier").split(" / ")[0]}</b><span>ice edge of ${target} · click to go to ${target}</span>`,
            ERA_COLORS[k],
            x,
            y
          );
        }
        // no glacier is left in this 1850 ice area: nothing to select, but worth saying
        return setTip(`<b>Ice gone</b><span>this glacier has disappeared · click to go to ${target}</span>`, ERA_COLORS[k], x, y);
      }
      clearHover();
    } finally {
      hoverBusy = false;
      if (hoverPending) {
        const [px, py] = hoverPending;
        hoverPending = null;
        runHover(px, py);
      }
    }
  };
  let lastMove = 0;
  canvas.addEventListener("pointermove", (e) => {
    if (buttons || e.pointerType === "touch") return clearHover();
    const now = performance.now();
    if (now - lastMove < 70) return;
    lastMove = now;
    const r = canvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    const y = e.clientY - r.top;
    if (!tip.hidden) placeTip(x, y);
    if (hoverBusy) hoverPending = [x, y];
    else runHover(x, y);
  });
  canvas.addEventListener("pointerleave", clearHover);
  canvas.addEventListener("wheel", clearHover, { passive: true });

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
    setFocus(props.sgi_id, true, props.name);
  }, Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!suggestEl.hidden) {
        hideSuggest();
        return;
      }
      if (!panel.hidden) setPanel(false);
    }
    if ((e.key === "o" || e.key === "O") && !e.metaKey && !e.ctrlKey && e.target === document.body && director.enabled) {
      director.toggleOrbit();
    }
  });
  // clicking outside the panel closes it
  document.addEventListener("pointerdown", (e) => {
    if (!panel.hidden && !panel.contains(e.target) && !panelBtn.contains(e.target)) setPanel(false);
  });

  // start in 1850 (the Little Ice Age maximum); the timeline only plays when the user presses play
  // warm-up behind the loading screen: render once inside every era, so the globe shader
  // for each era's layer combination is compiled now, not as a hitch on first scrubbing
  for (let i = 0; i < EPOCH_YEARS.length - 1; i++) {
    timeline.set((EPOCH_YEARS[i] + EPOCH_YEARS[i + 1]) / 2);
    viewer.render();
  }
  timeline.set(EPOCH_YEARS[0]);
  // ?debug in the URL exposes the app's pieces for testing in the console
  if (new URLSearchParams(location.search).has("debug")) window.__app = { viewer, timeline, focus, retreatLayers, director, setView };
  document.getElementById("loading").classList.add("done");

  const hint = document.getElementById("hint");
  const armHint = () => {
    const hideHint = () => hint.classList.add("gone");
    setTimeout(hideHint, 9000);
    viewer.scene.canvas.addEventListener("wheel", hideHint, { once: true, passive: true });
  };

  const onboarding = new Onboarding({
    viewer,
    director,
    timeline,
    stats,
    thickness,
    setView: (key) => setView(viewer, key),
    markView,
    setFocus,
    syncSearchField,
    onDone: () => {
      document.body.classList.remove("onboarding");
      delete document.body.dataset.ob;
      armHint();
    },
  });
  // ?skipob jumps straight into the map (useful while iterating on the scene)
  if (new URLSearchParams(location.search).has("skipob")) {
    document.body.classList.remove("onboarding");
    delete document.body.dataset.ob;
    document.getElementById("onboarding").hidden = true;
    director.setEnabled(true);
    timeline.setInputLocked(false);
    armHint();
  } else {
    onboarding.start();
  }

  window.__glaciers = { viewer, timeline, director, focus, setFocus, retreatLayers, VIEWS, onboarding };
}

main().catch((err) => {
  console.error(err);
  document.getElementById("loading").innerHTML = `<p style="color:#f5a8a8;max-width:320px;text-align:center">Failed to load.<br/>${err.message}</p>`;
});
