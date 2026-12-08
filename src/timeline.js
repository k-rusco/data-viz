// Timeline rail: annual mass-balance "melt stripes", era legend bands, epoch ticks,
// a draggable cursor, play/pause, and the kinetic readout above it.
import { ERA_COLORS } from "./raster.js?v=20261208p";

export const T0 = 1850;
export const T1 = 2026;
const STRIPES_FROM = 1915; // continuous multi-glacier record (Silvretta, Clariden, Aletsch…)

const ease = (t) => t * t * (3 - 2 * t);
const clamp01 = (t) => Math.max(0, Math.min(1, t));
const fmt = (n) => Math.round(n).toLocaleString("en-US");

export class Timeline {
  constructor({ stats, epochYears, onChange }) {
    this.stats = stats;
    this.epochYears = epochYears; // [1850,1931,1973,2010,2016,2023]
    this.onChange = onChange;
    this.year = 2023;
    this.playing = null;
    this.areas = epochYears.map((y) => stats.area_km2[String(y)]);
    this.mb = new Map(stats.massbalance.series.map(([y, b, n]) => [y, { b, n }]));
    // cumulative mean mass balance since STRIPES_FROM (m w.e.): the line graph
    this.cum = [];
    let acc = 0;
    for (const [y, b] of stats.massbalance.series) {
      if (y < STRIPES_FROM) continue;
      acc += b;
      this.cum.push([y, acc]);
    }
    this.cumAt = (year) => {
      const c = this.cum;
      if (!c.length) return null;
      // before the continuous record: flatline at the 1915 level
      if (year < c[0][0]) return c[0][1];
      if (year <= c[0][0]) return c[0][1];
      for (let i = 1; i < c.length; i++) {
        if (year <= c[i][0]) return c[i - 1][1] + (c[i][1] - c[i - 1][1]) * (year - c[i - 1][0]);
      }
      return c[c.length - 1][1];
    };

    this.track = document.getElementById("track");
    this.cursor = document.getElementById("cursor");
    this.cursorLabel = document.getElementById("cursorLabel");
    this.previewEl = document.getElementById("cursorPreview");
    this.previewLabel = document.getElementById("cursorPreviewLabel");
    this.previewYear = null; // animated ghost position (independent of this.year)
    this.previewTarget = null;
    this.previewAnim = 0;
    this.tip = document.getElementById("tip");
    this.stripes = document.getElementById("stripes");
    this.playBtn = document.getElementById("play");
    this.playIcon = document.getElementById("playIcon");

    this.inputLocked = false;
    this.onInputLockedInteract = null; // fired once when the user tries the rail while locked

    this.buildBands();
    this.drawStripes();
    window.addEventListener("resize", () => this.drawStripes());
    this.bindInput();
    this.set(this.year);
  }

  /** Block scrub / play / tick jumps. A locked interaction still fires onInputLockedInteract. */
  setInputLocked(locked) {
    this.inputLocked = !!locked;
    this.track?.classList.toggle("locked", this.inputLocked);
    this.playBtn?.classList.toggle("locked", this.inputLocked);
    if (this.playBtn) this.playBtn.disabled = this.inputLocked;
  }

  x(year) {
    return ((year - T0) / (T1 - T0)) * 100;
  }

  buildBands() {
    const eras = document.getElementById("eras");
    const ticks = document.getElementById("ticks");
    eras.innerHTML = "";
    ticks.innerHTML = "";
    const ys = this.epochYears;
    for (let i = 0; i < ys.length - 1; i++) {
      const b = document.createElement("div");
      b.className = "era";
      b.style.left = `${this.x(ys[i])}%`;
      b.style.width = `${this.x(ys[i + 1]) - this.x(ys[i])}%`;
      b.style.background = ERA_COLORS[i];
      b.title = `Land that lost its ice between ${ys[i]} and ${ys[i + 1]}`;
      eras.appendChild(b);
    }
    for (const y of ys) {
      const t = document.createElement("button");
      t.type = "button";
      // the first label sits inside the track (centred, it would hang off its left end)
      t.className = `tick${y === ys[0] ? " tick-first" : ""}`;
      t.style.left = `${this.x(y)}%`;
      t.textContent = y;
      t.title = `Swiss Glacier Inventory ${y}: ${fmt(this.stats.area_km2[String(y)])} km²`;
      t.addEventListener("click", (e) => {
        e.stopPropagation();
        if (this.inputLocked) {
          const cb = this.onInputLockedInteract;
          this.onInputLockedInteract = null;
          cb?.();
        }
        if (this.inputLocked) return;
        this.stop();
        this.animateTo(y, 1.2);
      });
      ticks.appendChild(t);
    }
  }

  /**
   * Line graph: cumulative mean mass balance (m w.e.) vs the 1850 baseline.
   * Continuous multi-glacier record from 1915; before that the line flatlines at the
   * 1915 level. White stroke + translucent fill; a dot marks the selected year.
   */
  drawStripes() {
    const c = this.stripes;
    const r = c.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.max(1, Math.round(r.width * dpr));
    c.height = Math.max(1, Math.round(r.height * dpr));
    const g = c.getContext("2d");
    const W = c.width;
    const H = c.height;
    g.clearRect(0, 0, W, H);
    const X = (y) => ((y - T0) / (T1 - T0)) * W;
    const vals = this.cum.map(([, v]) => v);
    const vStart = this.cum[0]?.[1] ?? 0;
    const vMax = Math.max(0, vStart, ...vals);
    const vMin = Math.min(vStart, ...vals);
    const top = 6 * dpr;
    const bot = H - 4 * dpr;
    const Y = (v) => top + ((vMax - v) / (vMax - vMin || 1)) * (bot - top);
    this.graph = { X, Y, dpr };
    const fontBody = (w, px) => `${w} ${px * dpr}px "GhostsGrotesk", system-ui, sans-serif`;

    // zero baseline (the ice at the start of the record)
    const y0 = Y(0);
    g.fillStyle = "rgba(255,255,255,0.22)";
    g.fillRect(0, Math.round(y0), W, Math.max(1, dpr));

    // the years WITHOUT measurements (before the continuous record): hatched, with the line
    // dashed and held flat through them, and said so in words
    const xGap = X(STRIPES_FROM);
    g.save();
    g.beginPath();
    g.rect(0, 0, xGap, H);
    g.clip();
    g.fillStyle = "rgba(255,255,255,0.03)";
    g.fillRect(0, 0, xGap, H);
    g.strokeStyle = "rgba(255,255,255,0.09)";
    g.lineWidth = 1 * dpr;
    const gap = 7 * dpr;
    for (let x = -H; x < xGap + H; x += gap) {
      g.beginPath();
      g.moveTo(x, H);
      g.lineTo(x + H, 0);
      g.stroke();
    }
    g.restore();
    g.fillStyle = "rgba(255,255,255,0.3)";
    g.fillRect(Math.round(xGap), 0, Math.max(1, dpr), H); // where measurements begin
    if (xGap > 120 * dpr) {
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.font = fontBody(750, 10);
      g.letterSpacing = `${0.8 * dpr}px`;
      g.fillStyle = "rgba(255,255,255,0.72)";
      g.fillText("NO MEASURED DATA", xGap / 2, H * 0.5);
      g.letterSpacing = "0px";
      g.font = fontBody(600, 9.5);
      g.fillStyle = "rgba(255,255,255,0.5)";
      g.fillText("glacier lines estimated", xGap / 2, H * 0.5 + 14 * dpr);
    }

    // the measured series, from the start of the continuous record
    const pts = this.cum;
    g.beginPath();
    pts.forEach(([y, v], i) => (i ? g.lineTo(X(y), Y(v)) : g.moveTo(X(y), Y(v))));
    g.lineTo(X(pts[pts.length - 1][0]), y0);
    g.lineTo(X(pts[0][0]), y0);
    g.closePath();
    const grad = g.createLinearGradient(0, y0, 0, bot);
    grad.addColorStop(0, "rgba(255,255,255,0.06)");
    grad.addColorStop(1, "rgba(255,255,255,0.28)");
    g.fillStyle = grad;
    g.fill();
    g.beginPath();
    pts.forEach(([y, v], i) => (i ? g.lineTo(X(y), Y(v)) : g.moveTo(X(y), Y(v))));
    g.strokeStyle = "rgba(255,255,255,0.9)";
    g.lineWidth = 2.5 * dpr;
    g.lineJoin = "round";
    g.stroke();
    // …and dashed through the years without measurements
    g.beginPath();
    g.moveTo(X(T0), Y(vStart));
    g.lineTo(X(STRIPES_FROM), Y(vStart));
    g.setLineDash([4 * dpr, 4 * dpr]);
    g.strokeStyle = "rgba(255,255,255,0.45)";
    g.lineWidth = 1.5 * dpr;
    g.stroke();
    g.setLineDash([]);

    // the selected year's point on the line
    const v = this.cumAt(this.year);
    if (v != null) {
      g.beginPath();
      g.arc(X(this.year), Y(v), 4 * dpr, 0, Math.PI * 2);
      g.fillStyle = "#ffffff";
      g.fill();
      g.lineWidth = 2 * dpr;
      g.strokeStyle = "#0d0f12";
      g.stroke();
    }
    this.drawnYear = this.year;
    this.declutterTicks();
  }

  /** hide a year label that would touch its neighbour (narrow screens); its tick mark stays.
   *  The latest year always keeps its label, earlier ones give way. */
  declutterTicks() {
    const ticks = [...document.querySelectorAll("#ticks .tick")];
    for (const t of ticks) t.classList.remove("tick-quiet");
    let keep = null;
    for (let i = ticks.length - 1; i >= 0; i--) {
      const r = ticks[i].getBoundingClientRect();
      if (keep && r.right + 4 > keep.left) ticks[i].classList.add("tick-quiet");
      else keep = r;
    }
  }

  bindInput() {
    const yearAt = (clientX) => {
      const r = this.track.getBoundingClientRect();
      return T0 + clamp01((clientX - r.left) / r.width) * (T1 - T0);
    };
    const tryUnlock = () => {
      if (!this.inputLocked) return false;
      const cb = this.onInputLockedInteract;
      this.onInputLockedInteract = null;
      cb?.();
      return true;
    };
    let dragging = false;
    this.track.addEventListener("pointerdown", (e) => {
      if (e.target.classList.contains("tick")) return;
      if (tryUnlock()) {
        // first click while locked: accept the year, then open scrubbing
        this.stop();
        this.set(yearAt(e.clientX));
        dragging = true;
        this.track.setPointerCapture(e.pointerId);
        return;
      }
      dragging = true;
      this.track.setPointerCapture(e.pointerId);
      this.stop();
      this.set(yearAt(e.clientX));
    });
    this.track.addEventListener("pointermove", (e) => {
      const y = yearAt(e.clientX);
      if (dragging && !this.inputLocked) this.set(y);
      this.showTip(Math.round(y), e.clientX);
    });
    this.track.addEventListener("pointerup", () => (dragging = false));
    this.track.addEventListener("pointerleave", () => this.tip.classList.add("hidden"));
    this.track.addEventListener("keydown", (e) => {
      if (this.inputLocked) {
        if (e.key === "ArrowRight" || e.key === "ArrowLeft" || e.key === " ") {
          e.preventDefault();
          tryUnlock();
        }
        return;
      }
      const step = e.shiftKey ? 10 : 1;
      if (e.key === "ArrowRight") this.set(Math.min(T1, Math.round(this.year) + step));
      else if (e.key === "ArrowLeft") this.set(Math.max(T0, Math.round(this.year) - step));
      else if (e.key === " ") this.toggle();
      else return;
      e.preventDefault();
    });
    this.playBtn.addEventListener("click", () => {
      if (tryUnlock()) return;
      this.toggle();
    });
  }

  showTip(year, clientX) {
    const r = this.track.getBoundingClientRect();
    if (year < STRIPES_FROM) {
      this.tip.innerHTML = `<strong>${year}</strong><span>No data</span>`;
    } else {
      const fmtMass = (v, digits = 1) => `${v < 0 ? "−" : "+"}${Math.abs(v).toFixed(digits)} m w.e.`;
      const m = this.mb.get(year);
      const cum = this.cumAt(year);
      this.tip.innerHTML =
        `<strong>${year}</strong><span>total mass</span>` +
        `<span>${m ? fmtMass(m.b, 2) : "—"}</span>` +
        `<span>${cum != null ? fmtMass(cum, 1) : "—"}</span>`;
    }
    this.tip.style.left = `${clientX - r.left}px`;
    this.tip.classList.remove("hidden");
  }

  areaAt(year) {
    const ys = this.epochYears;
    const y = Math.min(year, ys[ys.length - 1]);
    for (let i = 0; i < ys.length - 1; i++) {
      if (y <= ys[i + 1]) {
        const t = clamp01((y - ys[i]) / (ys[i + 1] - ys[i]));
        return this.areas[i] + (this.areas[i + 1] - this.areas[i]) * t;
      }
    }
    return this.areas[this.areas.length - 1];
  }

  /** layer weights for the map at a given year */
  weights(year) {
    const ys = this.epochYears;
    const y = Math.min(Math.max(year, ys[0]), ys[ys.length - 1]);
    const eras = [];
    const ghosts = new Array(ys.length - 1).fill(0);
    for (let i = 0; i < ys.length - 1; i++) {
      eras.push(ease(clamp01((y - ys[i]) / (ys[i + 1] - ys[i]))));
      if (y >= ys[i] && y <= ys[i + 1]) {
        const f = ease(clamp01((y - ys[i]) / (ys[i + 1] - ys[i])));
        ghosts[i] = Math.max(ghosts[i], 1 - f);
        if (i + 1 < ghosts.length) ghosts[i + 1] = Math.max(ghosts[i + 1], f);
      }
    }
    return { eras, ghosts };
  }

  set(year) {
    this.year = Math.max(T0, Math.min(T1, year));
    const y = this.year;
    const pos = `${this.x(y)}%`;
    this.cursor.style.left = pos;
    this.cursorLabel.textContent = Math.round(y);
    this.track.setAttribute("aria-valuenow", Math.round(y));

    const area = this.areaAt(y);
    document.getElementById("roYear").textContent = Math.round(y);
    document.getElementById("roArea").textContent = fmt(area);
    const last = this.epochYears[this.epochYears.length - 1];
    const a0 = this.areas[0];
    document.getElementById("roCaption").textContent =
      y > last + 0.5
        ? `of ice remains from 1850 · latest inventory ${last}`
        : y < this.epochYears[0] + 0.5
        ? "Little Ice Age maximum"
        : area >= a0 - 0.5
        ? "of ice — same as 1850"
        : "of ice remains from 1850";

    if (this.graph && Math.abs(y - (this.drawnYear ?? -1)) >= 0.3) this.drawStripes();

    this.onChange?.(y, this.weights(y));
  }

  animateTo(target, seconds = 2) {
    this.stop();
    const from = this.year;
    const start = performance.now();
    return new Promise((resolve) => {
      const step = (now) => {
        if (this.playing !== token) return resolve(false);
        const t = clamp01((now - start) / (seconds * 1000));
        // gentle ease-in/out, but mostly linear so time feels steady
        const k = 0.65 * t + 0.35 * ease(t);
        this.set(from + (target - from) * k);
        if (t < 1) requestAnimationFrame(step);
        else {
          this.playing = null;
          this.setIcon(false);
          resolve(true);
        }
      };
      const token = {};
      this.playing = token;
      this.setIcon(true);
      requestAnimationFrame(step);
    });
  }

  /**
   * Semi-transparent clone of the handle: glides toward `year` as a hover preview.
   * Does not change this.year or fire onChange. Pass null to hide.
   */
  previewTo(year) {
    if (!this.previewEl) return;
    if (year == null) {
      if (this.previewTarget == null && !this.previewEl.classList.contains("on")) return;
      this.previewTarget = null;
      this.previewAnim++;
      this.previewEl.classList.remove("on");
      return;
    }
    const target = Math.max(T0, Math.min(T1, year));
    if (this.previewTarget === target) return;

    const appearing = !this.previewEl.classList.contains("on");
    const from = appearing ? this.year : (this.previewYear ?? this.year);
    if (appearing) {
      this.previewYear = from;
      this.previewEl.style.left = `${this.x(from)}%`;
      this.previewLabel.textContent = String(Math.round(from));
      this.previewEl.classList.add("on");
    }

    this.previewTarget = target;
    const start = performance.now();
    const span = Math.abs(target - from);
    const ms = Math.min(900, Math.max(320, span * 4));
    const id = ++this.previewAnim;
    const step = (now) => {
      if (this.previewAnim !== id || this.previewTarget !== target) return;
      const t = clamp01((now - start) / ms);
      const y = from + (target - from) * ease(t);
      this.previewYear = y;
      this.previewEl.style.left = `${this.x(y)}%`;
      this.previewLabel.textContent = String(Math.round(y));
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  play(from = T0, to = 2023, seconds = 16) {
    this.set(from);
    return this.animateTo(to, seconds);
  }

  toggle() {
    if (this.playing) this.stop();
    else this.play(this.year >= 2022 ? T0 : this.year, 2023, 16 * ((2023 - (this.year >= 2022 ? T0 : this.year)) / 173));
  }

  stop() {
    this.playing = null;
    this.setIcon(false);
  }

  setIcon(playing) {
    this.playIcon.setAttribute("d", playing ? "M6 4 H10 V20 H6 Z M14 4 H18 V20 H14 Z" : "M7 4 L20 12 L7 20 Z");
    this.playBtn.setAttribute("aria-label", playing ? "Pause" : "Play 1850 to 2023");
  }
}
