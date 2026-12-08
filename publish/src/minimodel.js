// Mini model: a solid 3D model of the selected glacier's ice, top right (no panel).
//
// The ice is a solid slab on a flat base, shaped like the glacier's GLAMOS outline and as
// thick as its mean ice thickness in the year shown, so the only height in the model is
// ice: it visibly sinks and rises with the timeline. Thickness is drawn much taller than
// the width (so a change of a few tens of metres reads). Below: a gauge and caption on the
// same scale, and a key for the dashed 1850 surface. Sideways the slab shrinks and grows:
// between two inventories the outline morphs steadily from one surveyed edge to the next,
// as the ice does on the map; at an inventory year it is exactly that inventory's outline.
// Dashed: the 1850 ice (outline and thickness).
// Drawn on a 2D canvas (orthographic, painter's order); it turns slowly by itself and can
// be turned by dragging.

const TILT = 0.5; // view elevation (radians)
const NP = 240; // points per outline after resampling (same for every year → morphable)
const W = 440;
const H = 300;
const ICE = "rgba(191, 225, 226, 0.3)"; // #BFE1E2 at 30%
const BLUEPRINT = "rgba(36, 52, 68, 0.55)"; // dark desaturated blue under the slab
const GHOST = "rgba(220, 225, 228, 0.9)"; // light gray dashed 1850 surface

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
    <div class="mini-meta">
      <div class="mini-readout">
        <div class="mini-gauge" aria-hidden="true">
          <span class="mini-gauge-hi">0</span>
          <div class="mini-gauge-rail">
            <div class="mini-gauge-fill"></div>
            <i class="mini-gauge-ghost"></i>
            <i class="mini-gauge-base"></i>
          </div>
          <span class="mini-gauge-lo">0</span>
        </div>
        <div class="mini-num-col">
          <div class="mini-num-pad mini-num-pad--top"></div>
          <div class="mini-num"><i class="mini-num-lead" aria-hidden="true"></i><b></b><span>MEAN ELEVATION CHANGE</span></div>
          <div class="mini-num-pad mini-num-pad--bot"></div>
        </div>
      </div>
      <div class="mini-key"><i class="k-ghost"></i>Ice surface from 1850</div>
    </div>`;
  host.appendChild(box);
  const cv = box.querySelector("canvas");
  const g = cv.getContext("2d");
  const numEl = box.querySelector(".mini-num b");
  const gaugeHi = box.querySelector(".mini-gauge-hi");
  const gaugeFill = box.querySelector(".mini-gauge-fill");
  const gaugeGhost = box.querySelector(".mini-gauge-ghost");
  const padTop = box.querySelector(".mini-num-pad--top");
  const padBot = box.querySelector(".mini-num-pad--bot");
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
    syncCaption();
    draw();
    raf = requestAnimationFrame(frame);
  }

  /** gauge + caption track the eased thickness; caption sits at the fill's top */
  function syncCaption() {
    const top = Math.max(m.h0, m.hShown, 1);
    const frac = Math.min(1, Math.max(0, m.hShown / top));
    const ghost = Math.min(1, Math.max(0, m.h0 / top));
    gaugeHi.textContent = `${Math.round(top)}`;
    gaugeFill.style.height = `${frac * 100}%`;
    gaugeGhost.style.bottom = `${ghost * 100}%`;
    padTop.style.flexGrow = String(1 - frac);
    padBot.style.flexGrow = String(frac);
    // remaining mean ice thickness vs 1850 — same quantity the slab height shows
    numEl.textContent = `${Math.round(m.hShown)}m`;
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
      g.fillStyle = BLUEPRINT;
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
          front.push({ i, j, depth: (base[i][2] + base[j][2]) / 2 });
        }
      }
      // the top first (the near sides are drawn over its front edge), then the sides, far first
      path(top);
      g.fillStyle = ICE;
      g.fill();
      front.sort((a, b) => b.depth - a.depth);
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
        g.fillStyle = ICE;
        g.fill();
      }
    }
    // the 1850 ice surface, dashed, on the 1850 edge
    if (ghost && m.h0 > 0) {
      path(ghost.map((p) => project(p, m.h0 * m.k)));
      g.setLineDash([4, 3]);
      g.strokeStyle = GHOST;
      g.lineWidth = 1.3;
      g.stroke();
      g.setLineDash([]);
    }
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
        model.s = Math.min((W * 0.9) / (2 * R), (H * 0.92) / (2 * R * Math.sin(TILT) + hTop * model.k * Math.cos(TILT)));
        model.cx = W / 2;
        model.cy = H / 2 + (hTop * model.k * Math.cos(TILT) * model.s) / 2;
        model.hShown = model.h;
        syncCaption();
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
    },
    hide() {
      m = null;
      box.hidden = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
    },
  };
}
