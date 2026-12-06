/* global Cesium */
// Land lettering: big type laid over the terrain, like an AR overlay on the landscape.
//
// Each text block is painted into a square canvas and shown on a FLAT horizontal sheet
// floating at the mean height of the land beneath it. It is drawn without depth testing,
// so ridges never cut it, and being flat it never bends over a V-shaped valley.
// Readability from an oblique camera, re-fitted whenever the camera settles:
//  • rotation: the block turns to face the camera heading (upright to the viewer)
//  • anamorphic stretch: letters are pre-stretched along the view direction by
//    1/sin(angle at which the camera sees THIS block), like painted road text
//  • size: each block targets an on-screen width (e.g. 300 px for a headline number),
//    clamped to sensible ground sizes, and only re-fits when off by more than ~35 %
// Overlaps are resolved by priority (bigger stories win), several times a second.
// Text is plain white, with no halo or shadow (dataviz: text never wears series colour).

const FONT_BODY = '"GhostsGrotesk", system-ui, sans-serif';
const FONT_DISPLAY = '"GhostsExtended", "GhostsGrotesk", system-ui, sans-serif';
const S = 1024; // canvas side, px
const BASE = 100; // px font size for size = 1 before fitting

/** display = Extended (big numbers); bold = Grotesk Bold (highlights); regular = captions */
function lineFace(l) {
  if (l.face) return l.face;
  if ((l.size ?? 1) >= 0.8) return "display";
  if ((l.weight ?? 700) >= 700 && (l.size ?? 1) >= 0.25) return "bold";
  return "regular";
}
function lineFont(l, px) {
  const face = lineFace(l);
  if (face === "display") return `800 ${px}px ${FONT_DISPLAY}`;
  if (face === "bold") return `700 ${px}px ${FONT_BODY}`;
  return `400 ${px}px ${FONT_BODY}`;
}

function measureBlock(lines, stretch) {
  const m = document.createElement("canvas").getContext("2d");
  const metrics = lines.map((l) => {
    m.font = lineFont(l, BASE * l.size);
    m.letterSpacing = `${(l.spacing ?? 0) * BASE * l.size}px`;
    return { w: m.measureText(l.text).width, h: BASE * l.size * 1.12 };
  });
  const tw = Math.max(...metrics.map((q) => q.w));
  const th = metrics.reduce((a, q) => a + q.h, 0);
  return { metrics, tw, th, fit: (0.94 * S) / Math.hypot(tw, th * stretch) };
}

function paint(lines, headingRad, stretch, fitCap) {
  const { metrics, th, fit: need } = measureBlock(lines, stretch);
  const fit = Math.min(need, fitCap ?? need);
  const c = document.createElement("canvas");
  c.width = c.height = S;
  const g = c.getContext("2d");
  g.translate(S / 2, S / 2);
  g.rotate(headingRad); // canvas is north-up; text "up" points away from the viewer
  g.scale(fit, fit * stretch);
  g.textAlign = "center";
  g.textBaseline = "alphabetic";
  g.lineJoin = "round";
  let y = -th / 2;
  lines.forEach((l, i) => {
    const size = BASE * l.size;
    g.font = lineFont(l, size);
    g.letterSpacing = `${(l.spacing ?? 0) * size}px`;
    y += metrics[i].h;
    const yy = y - size * 0.2;
    // plain white lettering: no halo, glow or shadow underneath
    g.fillStyle = `rgba(255,255,255,${0.96 * (l.alpha ?? 1)})`;
    g.fillText(l.text, 0, yy);
  });
  return c;
}

export function createLandText(viewer) {
  const scene = viewer.scene;
  const cam = viewer.camera;
  const items = new Set();
  const groups = new Map(); // name → {ref: anchor, w: shared ground width in metres}
  let heading = cam.heading;

  /** mean terrain height (exaggerated, as rendered) around a point; null if not loaded */
  function meanHeight(lon, lat, halfM) {
    const dLat = halfM / 110540;
    const dLon = halfM / (111320 * Math.cos(Cesium.Math.toRadians(lat)));
    let sum = 0;
    let n = 0;
    const c = new Cesium.Cartographic();
    for (let i = -2; i <= 2; i++)
      for (let j = -2; j <= 2; j++) {
        c.longitude = Cesium.Math.toRadians(lon + (dLon * i) / 2);
        c.latitude = Cesium.Math.toRadians(lat + (dLat * j) / 2);
        const h = scene.globe.getHeight(c);
        if (h !== undefined) {
          sum += h;
          n++;
        }
      }
    return n >= 5 ? sum / n : null;
  }

  const pxPerM = (d) => scene.canvas.clientHeight / (2 * Math.tan((cam.frustum.fovy ?? 1) / 2) * d);

  /** stretch for the angle the camera sees this block at */
  function stretchFor(it) {
    const d = Cesium.Cartesian3.distance(cam.positionWC, it.center);
    const camH = cam.positionCartographic.height;
    const sinA = Math.max(0.3, Math.min(1, (camH - it.height) / d));
    return Math.min(2.6, 1 / sinA);
  }

  function rebuild(it) {
    if (it.prim) scene.primitives.remove(it.prim);
    const { tw, th, fit } = measureBlock(it.lines, it.stretch);
    it.fit = fit * 0.92; // headroom for wider text later (e.g. "−3.01" → "−13.0")
    it.aspect = th / tw; // on screen the stretch cancels the foreshortening: ≈ true aspect
    const side = it.widthM / ((tw * it.fit) / S); // square size so the TEXT is widthM wide
    const dLat = side / 2 / 110540;
    const dLon = side / 2 / (111320 * Math.cos(Cesium.Math.toRadians(it.cLat)));
    const rect = Cesium.Rectangle.fromDegrees(it.cLon - dLon, it.cLat - dLat, it.cLon + dLon, it.cLat + dLat);
    it.material = Cesium.Material.fromType("Image", {
      image: paint(it.lines, heading, it.stretch, it.fit),
      color: Cesium.Color.WHITE.withAlpha(it.alpha), // fades without repainting the canvas
    });
    it.prim = scene.primitives.add(
      new Cesium.Primitive({
        geometryInstances: new Cesium.GeometryInstance({
          geometry: new Cesium.RectangleGeometry({
            rectangle: rect,
            height: it.height,
            vertexFormat: Cesium.MaterialAppearance.MaterialSupport.TEXTURED.vertexFormat,
          }),
        }),
        appearance: new Cesium.MaterialAppearance({
          material: it.material,
          materialSupport: Cesium.MaterialAppearance.MaterialSupport.TEXTURED,
          translucent: true,
          flat: true,
          renderState: {
            depthTest: { enabled: false },
            depthMask: false,
            cull: { enabled: false },
            blending: Cesium.BlendingState.ALPHA_BLEND,
          },
        }),
        asynchronous: false,
        show: false,
      })
    );
  }

  /** fit size, stretch and rotation of one block to the current camera */
  function layout(it, force = false) {
    if (it.removed || it.height == null) return;
    // blocks of one group share ONE width (measured from the group's first block), so
    // same-text labels (e.g. every "No more ice from …") are always drawn at the same size
    const grp = it.group ? groups.get(it.group) : null;
    if (grp && !grp.ref) grp.ref = it.anchor;
    const d = Cesium.Cartesian3.distance(cam.positionWC, grp ? grp.ref : it.anchor);
    const want = Math.min(it.maxM, Math.max(it.minM, it.screenPx / pxPerM(d)));
    const st = stretchFor(it);
    let resize;
    if (grp) {
      if (!grp.w || Math.abs(want / grp.w - 1) > 0.35) grp.w = want;
      resize = it.widthM !== grp.w;
      if (resize) it.widthM = grp.w;
    } else {
      resize = !it.widthM || Math.abs(want / it.widthM - 1) > 0.35;
      if (resize) it.widthM = want;
    }
    // optional sideways shift (to the viewer's right), e.g. to keep a ruler visible
    let moved = false;
    if (it.side) {
      const off = it.widthM * 0.5 + it.side;
      const kx = 111320 * Math.cos(Cesium.Math.toRadians(it.lat));
      const cLon = it.lon + (Math.cos(heading) * off) / kx; // camera right on the ground
      const cLat = it.lat + (-Math.sin(heading) * off) / 110540;
      moved = Math.hypot((cLon - it.cLon) * kx, (cLat - it.cLat) * 110540) > it.widthM * 0.15;
      if (moved || force) {
        it.cLon = cLon;
        it.cLat = cLat;
      }
    }
    it.center = Cesium.Cartesian3.fromDegrees(it.cLon, it.cLat, it.height);
    if (force || resize || moved || Math.abs(st - it.stretch) > 0.2) {
      it.stretch = st;
      rebuild(it);
    } else if (it.heading !== heading) {
      it.material.uniforms.image = paint(it.lines, heading, it.stretch, it.fit);
    }
    it.heading = heading;
  }

  /**
   * @param o {lon, lat, lines, screenPx (target text width on screen), minM, maxM (ground
   *          width clamp, metres), priority (higher wins overlaps), show}
   */
  function add({ lon, lat, lines, screenPx = 260, minM = 500, maxM = 6000, priority = 0, side = 0, show = true, alpha = 1, group }) {
    if (group && !groups.has(group)) groups.set(group, { ref: null, w: 0 });
    const it = { group, lon, lat, cLon: lon, cLat: lat, side, lines, screenPx, minM, maxM, priority, wanted: show, stretch: 1.8, widthM: 0, alpha, fadeTo: undefined, fadeRaf: 0 };
    const place = (h) => {
      if (it.removed) return;
      it.height = h;
      it.anchor = Cesium.Cartesian3.fromDegrees(lon, lat, h);
      it.center = it.anchor;
      layout(it, true);
      declutter();
    };
    const h = meanHeight(lon, lat, 600);
    if (h !== null) place(h);
    else
      Cesium.sampleTerrain(viewer.terrainProvider, 11, [Cesium.Cartographic.fromDegrees(lon, lat)])
        .then(([q]) => place((Number.isFinite(q.height) ? q.height : 2500) * scene.verticalExaggeration))
        .catch(() => place(2500 * scene.verticalExaggeration));

    it.setLines = (l) => {
      if (JSON.stringify(l) === JSON.stringify(it.lines)) return;
      it.lines = l;
      if (it.material) it.material.uniforms.image = paint(l, heading, it.stretch, it.fit);
    };
    it.setShow = (s) => {
      if (it.wanted === s) return;
      it.wanted = s;
      declutter();
    };
    /** fade the block in/out (opacity only, no repaint); starts from the current opacity */
    it.fade = (visible, ms = 900) => {
      const to = visible ? 1 : 0;
      if (it.fadeTo === to || (it.fadeTo === undefined && !it.wanted && !visible)) {
        it.fadeTo = to;
        return;
      }
      it.fadeTo = to;
      const from = it.alpha;
      const t0 = performance.now();
      cancelAnimationFrame(it.fadeRaf);
      if (visible) {
        it.wanted = true;
        declutter();
      }
      const step = (now) => {
        if (it.removed) return;
        const k = Math.min(1, (now - t0) / ms);
        it.alpha = from + (to - from) * (1 - (1 - k) ** 2);
        if (it.material) it.material.uniforms.color = Cesium.Color.WHITE.withAlpha(it.alpha);
        if (k < 1) it.fadeRaf = requestAnimationFrame(step);
        else if (!visible) {
          it.wanted = false;
          declutter();
        }
      };
      it.fadeRaf = requestAnimationFrame(step);
    };
    it.remove = () => {
      it.removed = true;
      cancelAnimationFrame(it.fadeRaf);
      if (it.prim) scene.primitives.remove(it.prim);
      items.delete(it);
    };
    items.add(it);
    return it;
  }

  // ---- declutter: a block that would overlap a higher-priority block stays hidden ----
  const toWindow =
    Cesium.SceneTransforms.worldToWindowCoordinates?.bind(Cesium.SceneTransforms) ??
    Cesium.SceneTransforms.wgs84ToWindowCoordinates.bind(Cesium.SceneTransforms);
  function declutter() {
    const placed = [];
    const sorted = [...items].filter((i) => i.prim).sort((a, b) => b.priority - a.priority);
    for (const it of sorted) {
      let show = it.wanted;
      if (show) {
        const win = toWindow(scene, it.center);
        if (!win) show = false;
        else {
          const d = Cesium.Cartesian3.distance(cam.positionWC, it.center);
          const hw = (it.widthM * pxPerM(d)) / 2 + 8; // screen half-size of the block + gap
          const hh = hw * (it.aspect ?? 0.5);
          const r = [win.x - hw, win.y - hh, win.x + hw, win.y + hh];
          if (placed.some((q) => q[0] < r[2] && r[0] < q[2] && q[1] < r[3] && r[1] < q[3])) show = false;
          else placed.push(r);
        }
      }
      if (it.prim.show !== show) it.prim.show = show;
    }
  }
  let last = 0;
  scene.postRender.addEventListener(() => {
    const now = performance.now();
    if (now - last < 200 || !items.size) return;
    last = now;
    declutter();
  });

  // re-fit every block once the camera settles (after a flight, an orbit, a drag)
  cam.moveEnd.addEventListener(() => {
    const dh = Math.abs(Cesium.Math.negativePiToPi(cam.heading - heading));
    if (dh > Cesium.Math.toRadians(6)) heading = cam.heading; // e.g. after the 20° reveal sweep
    for (const it of items) layout(it);
    declutter();
  });

  return {
    add,
    view() {
      heading = cam.heading;
    },
    clear() {
      for (const it of [...items]) it.remove();
      groups.clear();
    },
  };
}
