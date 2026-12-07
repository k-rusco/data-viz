// Mini model: a solid 3D model of the selected glacier's ice, top right (no panel).
//
// The ice is a solid slab on a flat base, shaped like the glacier's GLAMOS outline and as
// thick as its mean ice thickness in the year shown, so the only height in the model is
// ice: it visibly sinks and rises with the timeline. Thickness is drawn much taller than
// the width (so a change of a few tens of metres reads), with the factor stated under it,
// and a gauge beside it on the same scale. Sideways the slab shrinks and grows: between two
// inventories the outline morphs steadily from one surveyed edge to the next, as the ice
// does on the map; at an inventory year it is exactly that inventory's outline. Dashed: the
// 1850 ice (outline and thickness). Faint lines on the sides every 50 m of ice.
// Drawn on a 2D canvas (orthographic, painter's order); it turns slowly by itself and can
// be turned by dragging.

const TILT = 0.5; // view elevation (radians)
const NP = 240; // points per outline after resampling (same for every year → morphable)
const W = 440;
const H = 300;
const LAYER = 50; // m of ice between the lines on the sides

/** outline (Cartographic[]) → NP points {x, y, z} in local metres, evenly spaced, smoothed */
function resample(c, lon0, lat0) {
  const kx = 6371000 * Math.cos(lat0);
  const p = c.map((q) => ({ x: (q.longitude - lon0) * kx, y: (q.latitude - lat0) * 6371000, z: q.height }));
  const n = p.length;
  const cum = [0];
  for (let i = 1; i <= n; i++) {
    const a = p[i - 1];
    const b = p[i % n];
    cum.push(cum[i - 1] + Math.hypot(b.x - a.x, b.y - a.y));
  }
  const per = cum[n] || 1;
  const out = [];
  let j = 0;
  for (let s = 0; s < NP; s++) {
    const d = (s / NP) * per;
    while (j < n - 1 && cum[j + 1] < d) j++;
    const a = p[j];
    const b = p[(j + 1) % n];
    const t = (d - cum[j]) / (cum[j + 1] - cum[j] || 1);
    out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t });
  }
  // smooth the heights along the edge (± 5 % of it): ridges and gullies would make the top jagged
  return out.map((q, i) => {
    let z = 0;
    for (let k = -12; k <= 12; k++) z += out[(i + k + NP) % NP].z;
    return { x: q.x, y: q.y, z: z / 25 };
  });
}

/** is (x, y) inside the outline? (even-odd) */
function inside(p, x, y) {
  let c = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const a = p[i];
    const b = p[j];
    if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
}

const signedArea = (p) => {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const q = p[(i + 1) % p.length];
    a += p[i].x * q.y - q.x * p[i].y;
  }
  return a;
};

/** turn `b` so it runs the same way as `a` and starts at the point that fits `a` best */
function align(a, b) {
  if (Math.sign(signedArea(a)) !== Math.sign(signedArea(b))) b = [...b].reverse();
  let best = 0;
  let bestD = Infinity;
  for (let off = 0; off < NP; off += 2) {
    let d = 0;
    for (let i = 0; i < NP; i += 3) {
      const q = b[(i + off) % NP];
      d += (q.x - a[i].x) ** 2 + (q.y - a[i].y) ** 2;
    }
    if (d < bestD) {
      bestD = d;
      best = off;
    }
  }
  return b.map((_, i) => b[(i + best) % NP]);
}

export function createMiniModel(host) {
  const box = document.createElement("aside");
  box.className = "mini";
  box.hidden = true;
  box.innerHTML = `
    <canvas class="mini-canvas" aria-label="3D model of the glacier's ice"></canvas>
    <div class="mini-num"><b></b><span></span></div>
    <div class="mini-key"><i class="k-ghost"></i>1850 ice surface · <span class="mini-scale"></span></div>`;
  host.appendChild(box);
  const cv = box.querySelector("canvas");
  const g = cv.getContext("2d");
  const numEl = box.querySelector(".mini-num b");
  const capEl = box.querySelector(".mini-num span");
  const scaleEl = box.querySelector(".mini-scale");
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  cv.width = W * dpr;
  cv.height = H * dpr;
  cv.style.width = `${W}px`;
  cv.style.height = `${H}px`;

  let m = null;
  let angle = 0.6;
  let dragging = null;
  let idleUntil = 0;
  let raf = 0;
  let last = 0;

  function frame(t) {
    raf = 0;
    if (!m || box.hidden) return;
    const dt = last ? Math.min(0.1, (t - last) / 1000) : 0;
    last = t;
    if (!dragging && t > idleUntil) angle += dt * 0.22;
    // the thickness eases to its new value, so every change is seen as a movement
    m.hShown += (m.h - m.hShown) * Math.min(1, dt * 7);
    draw();
    raf = requestAnimationFrame(frame);
  }
  const start = () => {
    if (!raf) {
      last = 0;
      raf = requestAnimationFrame(frame);
    }
  };

  cv.addEventListener("pointerdown", (e) => {
    dragging = { x: e.clientX, a: angle };
    cv.setPointerCapture(e.pointerId);
  });
  cv.addEventListener("pointermove", (e) => {
    if (dragging) angle = dragging.a + (e.clientX - dragging.x) * 0.012;
  });
  const end = () => {
    dragging = null;
    idleUntil = performance.now() + 2500;
  };
  cv.addEventListener("pointerup", end);
  cv.addEventListener("pointercancel", end);

  function project(p, h) {
    const ca = Math.cos(angle);
    const sa = Math.sin(angle);
    const xr = p.x * ca - p.y * sa;
    const yr = p.x * sa + p.y * ca; // + = away from the viewer
    return [m.cx + xr * m.s, m.cy - (h * Math.cos(TILT) + yr * Math.sin(TILT)) * m.s, yr];
  }

  /** the outline for the current year: an inventory's, or a blend of two neighbours */
  function outlineNow() {
    const { outlines: o, ys, y, band } = m;
    if (band != null) return o[band] ?? null;
    let k = 0;
    while (k < ys.length - 1 && y >= ys[k + 1]) k++;
    // periods without a surveyed outline borrow the nearest one that has it
    const near = (i, dir) => {
      while (i >= 0 && i < ys.length && !o[i]) i += dir;
      return o[i] ?? null;
    };
    const a = near(k, -1) ?? near(k, 1);
    if (k >= ys.length - 1) return a;
    const b = near(k + 1, 1) ?? a;
    const f = Math.min(1, Math.max(0, (y - ys[k]) / (ys[k + 1] - ys[k])));
    if (!a || !b || a === b || f === 0) return a;
    return a.map((p, i) => ({
      x: p.x + (b[i].x - p.x) * f,
      y: p.y + (b[i].y - p.y) * f,
      z: p.z + (b[i].z - p.z) * f,
    }));
  }

  const path = (ps) => {
    g.beginPath();
    ps.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
    g.closePath();
  };

  function draw() {
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const ghost = m.outlines[0];
    // the ground the 1850 ice covered
    if (ghost) {
      path(ghost.map((p) => project(p, 0)));
      g.fillStyle = "rgba(200, 84, 42, 0.28)";
      g.fill();
    }
    const pts = outlineNow();
    if (pts) {
      const hIce = m.hShown * m.k;
      const base = pts.map((p) => project(p, 0));
      const top = pts.map((p) => project(p, hIce));
      const wind = Math.sign(signedArea(pts)) || 1;
      const ca = Math.cos(angle);
      const sa = Math.sin(angle);
      const front = [];
      for (let i = 0; i < NP; i++) {
        const j = (i + 1) % NP;
        const dx = pts[j].x - pts[i].x;
        const dy = pts[j].y - pts[i].y;
        const len = Math.hypot(dx, dy) || 1;
        const nx = (dy * wind) / len; // outward normal
        const ny = (-dx * wind) / len;
        // world normal → view: only faces turned towards the viewer are seen on a solid
        // …and not hidden behind ice nearer the viewer (inner notches on the far side):
        // a step from the face towards the viewer must leave the ice
        const mx = (pts[i].x + pts[j].x) / 2 - sa * m.step;
        const my = (pts[i].y + pts[j].y) / 2 - ca * m.step;
        if (nx * sa + ny * ca < 0 && !inside(pts, mx, my)) {
          const lit = 0.35 + 0.65 * Math.max(0, nx * 0.6 + ny * -0.8); // light from the south-east
          front.push({ i, j, depth: (base[i][2] + base[j][2]) / 2, lit });
        }
      }
      // the top first (the near sides are drawn over its front edge), then the sides, far first
      path(top);
      const grd = g.createLinearGradient(0, H * 0.15, 0, H * 0.85);
      grd.addColorStop(0, "#e3f1fa");
      grd.addColorStop(1, "#a7c8dd");
      g.fillStyle = grd;
      g.fill();
      front.sort((a, b) => b.depth - a.depth);
      const layers = [];
      for (let l = LAYER; l < m.hShown; l += LAYER) layers.push(l * m.k);
      for (const q of front) {
        const a = base[q.i];
        const b = base[q.j];
        const c = top[q.j];
        const d = top[q.i];
        g.beginPath();
        g.moveTo(a[0], a[1]);
        g.lineTo(b[0], b[1]);
        g.lineTo(c[0], c[1]);
        g.lineTo(d[0], d[1]);
        g.closePath();
        const r = Math.round(45 + 85 * q.lit);
        const col = `rgb(${r}, ${r + 45}, ${Math.min(255, r + 85)})`;
        g.fillStyle = col;
        g.strokeStyle = col; // closes the hairline gaps between neighbouring faces
        g.lineWidth = 0.8;
        g.fill();
        g.stroke();
        // layers of ice: one faint line every 50 m
        g.strokeStyle = "rgba(225, 242, 252, 0.35)";
        g.lineWidth = 0.7;
        for (const z of layers) {
          const u = project(pts[q.i], z);
          const v = project(pts[q.j], z);
          g.beginPath();
          g.moveTo(u[0], u[1]);
          g.lineTo(v[0], v[1]);
          g.stroke();
        }
      }
      path(top);
      g.strokeStyle = "rgba(255, 255, 255, 0.9)";
      g.lineWidth = 1;
      g.stroke();
    }
    // the 1850 ice surface, dashed, on the 1850 edge
    if (ghost && m.h0 > 0) {
      path(ghost.map((p) => project(p, m.h0 * m.k)));
      g.setLineDash([4, 3]);
      g.strokeStyle = "rgba(255, 176, 103, 0.95)";
      g.lineWidth = 1.3;
      g.stroke();
      g.setLineDash([]);
    }
    gauge();
  }

  /** a ruler beside the model, on the model's vertical scale: 0 … the 1850 thickness */
  function gauge() {
    const px = m.k * m.s * Math.cos(TILT); // screen px per metre of ice
    const x = W - 34;
    const y0 = H - 22;
    const top = Math.max(m.h0, m.hShown);
    g.fillStyle = "rgba(255, 255, 255, 0.12)";
    g.fillRect(x - 5, y0 - top * px, 10, top * px);
    const grd = g.createLinearGradient(0, y0 - m.hShown * px, 0, y0);
    grd.addColorStop(0, "#e3f1fa");
    grd.addColorStop(1, "#7fb3d6");
    g.fillStyle = grd;
    g.fillRect(x - 5, y0 - m.hShown * px, 10, m.hShown * px);
    g.font = '600 10px "GhostsGrotesk", system-ui, sans-serif';
    g.textBaseline = "middle";
    g.textAlign = "left";
    const step = top * px > 140 ? LAYER : 100;
    for (let v = 0; v <= top + 0.1; v += step) {
      const y = y0 - v * px;
      g.fillStyle = "rgba(255, 255, 255, 0.75)";
      g.fillRect(x + 5, y - 0.5, 5, 1);
      g.fillText(`${v}`, x + 12, y);
    }
    // the 1850 level, dashed, and the level now
    const y1850 = y0 - m.h0 * px;
    g.setLineDash([3, 2]);
    g.strokeStyle = "rgba(255, 176, 103, 0.95)";
    g.beginPath();
    g.moveTo(x - 9, y1850);
    g.lineTo(x + 9, y1850);
    g.stroke();
    g.setLineDash([]);
    const yNow = y0 - m.hShown * px;
    g.fillStyle = "#ffffff";
    g.fillRect(x - 10, yNow - 1, 20, 2);
    g.textAlign = "right";
    g.font = '750 12px "GhostsGrotesk", system-ui, sans-serif';
    g.fillText(`${Math.round(m.hShown)} m`, x - 13, yNow);
  }

  return {
    /** @param o {outlineFor(k) → Promise<Cartographic[]|null>, epochYears, ex, gain, h0} */
    show({ outlineFor, epochYears, h0 }) {
      const model = { outlines: [], ys: epochYears, y: epochYears.at(-1), band: null, h: 0, hShown: 0, h0, k: 1, s: 1, cx: W / 2, cy: H / 2 };
      m = model;
      Promise.all(epochYears.map((_, k) => outlineFor(k).catch(() => null))).then((cs) => {
        if (m !== model) return;
        const any = cs.find(Boolean);
        if (!any) return;
        // one origin and one scale for every year, so the model never jumps or rescales
        let lon0 = 0;
        let lat0 = 0;
        for (const q of any) {
          lon0 += q.longitude;
          lat0 += q.latitude;
        }
        lon0 /= any.length;
        lat0 /= any.length;
        // resample every outline the same way and line each up with the next one in time
        const rs = cs.map((c) => (c ? resample(c, lon0, lat0) : null));
        let ref = null;
        for (let k = rs.length - 1; k >= 0; k--) {
          if (!rs[k]) continue;
          if (ref) rs[k] = align(ref, rs[k]);
          ref = rs[k];
        }
        model.outlines = rs;
        let R = 1;
        for (const pts of rs) if (pts) for (const p of pts) R = Math.max(R, Math.hypot(p.x, p.y));
        // the 1850 ice is drawn as tall as 40 % of the glacier's reach: thickness dominates
        const hTop = Math.max(h0, 1);
        model.k = (0.4 * R) / hTop;
        model.step = R * 0.03;
        const plotW = W - 70; // room for the gauge on the right
        model.s = Math.min((plotW * 0.9) / (2 * R), (H * 0.92) / (2 * R * Math.sin(TILT) + hTop * model.k * Math.cos(TILT)));
        model.cx = plotW / 2;
        model.cy = H / 2 + (hTop * model.k * Math.cos(TILT) * model.s) / 2;
        // true ratio of drawn thickness to drawn width
        scaleEl.textContent = `ice thickness drawn ×${Math.round(model.k)} taller`;
        model.hShown = model.h;
        box.hidden = false;
        start();
      });
    },
    /** year y, mean thickness h (m); band = a clicked period's inventory (or null) */
    set(y, h, band = null) {
      if (!m) return;
      m.y = y;
      m.h = h;
      m.band = band;
      numEl.textContent = `${Math.round(h)} m`;
      capEl.textContent = `mean ice thickness · ${Math.round(band != null ? m.ys[band] : y)}`;
    },
    hide() {
      m = null;
      box.hidden = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    },
  };
}
