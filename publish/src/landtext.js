/* global Cesium */
// Data signs: upright labels anchored in the landscape.
//
// Each sign is an HTML element laid over the 3D view and moved every frame to the screen
// position of its anchor, so it always faces the camera and stays upright: readable from
// any angle, including while orbiting. A coloured dot marks the exact point the number
// describes (e.g. the top of the thickness wall), a short leader runs to the side and the
// text sits beside it, outside the glacier.
//  • HTML, not billboards: the numbers change with every step of the timeline, and a
//    billboard needs a new texture-atlas image for each change, which renders as a black
//    box until the atlas has copied it in. Text in the page updates instantly.
//  • Signs can have several candidate anchors (e.g. points along the wall's rim); several
//    times a second the one furthest right on screen is used, so the sign stays BESIDE
//    the glacier on whichever side faces the viewer as the camera moves round.
//  • Constant on-screen size (gently smaller far away), so text never becomes tiny.
//  • Overlaps are resolved by priority: a sign that would cover a more important one hides.
// Dataviz: text is in neutral ink (white on a soft dark glow); the coloured dot + leader
// carry identity (cyan = ice thickness, ember = retreat, era colour = uncovered land).

const LEADER = 30; // px from dot to text
const PX = (size) => Math.round(size >= 0.9 ? 46 * size : size >= 0.5 ? 34 * size + 6 : 30 * size + 7);

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function signHtml(lines) {
  return lines
    .map((l) => {
      const px = PX(l.size);
      const style = [
        `font-size:${px}px`,
        `font-weight:${l.weight ?? 700}`,
        `letter-spacing:${((l.spacing ?? 0) * px).toFixed(2)}px`,
        `line-height:${Math.round(px * 1.18)}px`,
        `opacity:${l.alpha ?? 1}`,
        `text-shadow:0 0 ${(px * 0.45).toFixed(1)}px rgba(0,0,0,0.9),0 0 4px rgba(0,0,0,0.9)`,
      ].join(";");
      return `<div style="${style}">${esc(l.text)}</div>`;
    })
    .join("");
}

export function createLandText(viewer) {
  const scene = viewer.scene;
  const items = new Set();
  const toWindow =
    Cesium.SceneTransforms.worldToWindowCoordinates?.bind(Cesium.SceneTransforms) ??
    Cesium.SceneTransforms.wgs84ToWindowCoordinates.bind(Cesium.SceneTransforms);
  const scale = (d) => 1 - 0.2 * Math.min(1, Math.max(0, (d - 5000) / 115000));

  // one layer over the canvas; it never takes the mouse
  const layer = document.createElement("div");
  layer.className = "signs";
  const host = viewer.container ?? scene.canvas.parentElement;
  host.appendChild(layer);

  /**
   * @param o {lon, lat, lines, color (dot + leader), priority (higher wins overlaps),
   *          anchors: () => Cartesian3[] | null (candidate anchor points), side, show}
   */
  function add({ lon, lat, lines, color = "#e6f6ff", priority = 0, anchors = null, side = "right", show = true }) {
    const L = side === "left";
    const it = { lon, lat, lines, color, priority, anchors, side: L ? "left" : "right", wanted: show, shown: false };
    it.ground = Cesium.Cartesian3.fromDegrees(lon, lat);
    it.pos = null; // world position the sign is pinned to
    it.el = document.createElement("div");
    it.el.className = `sign sign-${it.side}`;
    it.el.style.setProperty("--c", color);
    it.el.style.setProperty("--leader", `${LEADER}px`);
    it.el.innerHTML = `<i class="sign-dot"></i><i class="sign-leader"></i><div class="sign-text">${signHtml(lines)}</div>`;
    it.textEl = it.el.querySelector(".sign-text");
    it.el.hidden = true;
    layer.appendChild(it.el);
    it.measure = () => {
      it.w = it.el.offsetWidth;
      it.h = it.el.offsetHeight;
    };
    it.setLines = (l) => {
      if (JSON.stringify(l) === JSON.stringify(it.lines)) return;
      it.lines = l;
      it.textEl.innerHTML = signHtml(l);
      it.w = 0; // re-measured on the next placement
    };
    it.setShow = (s) => {
      if (it.wanted === s) return;
      it.wanted = s;
      update();
    };
    it.remove = () => {
      it.el.remove();
      items.delete(it);
    };
    items.add(it);
    update();
    return it;
  }

  const size = (it) => {
    if (!it.w) {
      const was = it.el.hidden;
      it.el.hidden = false;
      it.measure();
      it.el.hidden = was;
    }
    return [it.w || 200, it.h || 60];
  };

  /** world position of a sign without explicit anchors: the ground under it, once loaded */
  function groundPos(it) {
    if (it.groundH !== undefined) return it.groundPos;
    const c = Cesium.Cartographic.fromCartesian(it.ground);
    const h = scene.globe.getHeight(c);
    if (h === undefined) return null;
    c.height = h;
    it.groundH = h;
    it.groundPos = Cesium.Cartographic.toCartesian(c);
    return it.groundPos;
  }

  // ---- placement + declutter (several times a second) ----
  function update() {
    const W = scene.canvas.clientWidth;
    const H = scene.canvas.clientHeight;
    const cam = viewer.camera;
    // screen areas signs must keep clear of (the corner model of the selected glacier)
    const placed = [];
    const cr = scene.canvas.getBoundingClientRect();
    for (const el of document.querySelectorAll(".mini:not([hidden])")) {
      const b = el.getBoundingClientRect();
      placed.push([b.left - cr.left, b.top - cr.top, b.right - cr.left, b.bottom - cr.top]);
    }
    const sorted = [...items].sort((a, b) => b.priority - a.priority);
    for (const it of sorted) {
      let show = it.wanted;
      if (show) {
        const [w] = size(it);
        // choose the anchor: the candidate furthest right on screen that leaves the
        // sign fully in view, so the text sits beside the glacier, not over it
        let pos = null;
        let win = null;
        const cands = it.anchors?.();
        if (cands?.length) {
          // right-side signs take the right-most anchor, left-side signs the left-most
          const L = it.side === "left";
          let best = -Infinity;
          for (const p of cands) {
            const q = toWindow(scene, p);
            if (!q || q.y < 90 || q.y > H - 200) continue;
            const fits = L ? q.x - w * 0.9 > 70 : q.x + w * 0.9 < W - 70;
            const score = (fits ? 0 : -10000) + (L ? -q.x : q.x);
            if (score > best) {
              best = score;
              pos = p;
              win = q;
            }
          }
        } else {
          pos = groundPos(it);
          win = pos && toWindow(scene, pos);
        }
        it.pos = pos;
        if (!win) show = false;
        else {
          const [sw, sh] = size(it);
          const s = scale(Cesium.Cartesian3.distance(cam.positionWC, pos));
          const x0 = it.side === "left" ? win.x - sw * s : win.x - 8;
          const r = [x0, win.y - (sh * s) / 2, x0 + sw * s + 8, win.y + (sh * s) / 2];
          if (placed.some((q) => q[0] < r[2] && r[0] < q[2] && q[1] < r[3] && r[1] < q[3])) show = false;
          else placed.push(r);
        }
      }
      if (it.shown !== show) {
        it.shown = show;
        it.el.hidden = !show;
      }
    }
    follow();
  }

  /** glue every visible sign to its anchor (every frame, so it never lags the camera) */
  function follow() {
    const cam = viewer.camera;
    for (const it of items) {
      if (!it.shown || !it.pos) continue;
      const win = toWindow(scene, it.pos);
      if (!win) continue;
      const s = scale(Cesium.Cartesian3.distance(cam.positionWC, it.pos));
      // the dot's centre sits on the anchor; left signs grow leftwards from it
      const pin = it.side === "left" ? "calc(-100% + 6px), -50%" : "-6px, -50%";
      it.el.style.transform = `translate(${win.x.toFixed(1)}px, ${win.y.toFixed(1)}px) scale(${s.toFixed(3)}) translate(${pin})`;
    }
  }

  let last = 0;
  scene.postRender.addEventListener(() => {
    if (!items.size) return;
    const now = performance.now();
    if (now - last >= 150) {
      last = now;
      update();
    } else follow();
  });

  return {
    add,
    view() {},
    clear() {
      for (const it of [...items]) it.remove();
    },
  };
}
