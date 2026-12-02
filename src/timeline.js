// Timeline rail: miniature mass-balance "mountain", era legend bands, epoch ticks,
// a draggable cursor, play/pause, and the kinetic readout above it.
import { ERA_COLORS } from "./raster.js";
import { displayName } from "./names.js";

export const T0 = 1850;
export const T1 = 2026;
const MB_FROM = 1915; // continuous multi-glacier record (Silvretta, Clariden, Aletsch…)

const ease = (t) => t * t * (3 - 2 * t);
const clamp01 = (t) => Math.max(0, Math.min(1, t));
const fmt = (n) => Math.round(n).toLocaleString("en-US");

function elevText(maslMin, maslMax) {
  const lo = maslMin != null ? Math.round(Number(maslMin)) : null;
  const hi = maslMax != null ? Math.round(Number(maslMax)) : null;
  if (lo != null && hi != null && lo !== hi) return `${fmt(lo)}–${fmt(hi)} m`;
  if (lo != null) return `${fmt(lo)} m`;
  if (hi != null) return `${fmt(hi)} m`;
  return "";
}

function mixRgb(a, b, t) {
  return a.map((v, i) => Math.round(v + (b[i] - v) * t));
}

/** Fill colour for a mass-balance value (blue up / red down). */
function mbFill(b) {
  const t = Math.min(1, Math.abs(b) / 2.4);
  const k = Math.pow(t, 0.75);
  const rgb =
    b >= 0 ? mixRgb([70, 88, 104], [110, 190, 240], k) : mixRgb([90, 70, 62], [220, 78, 42], k);
  const a = 0.28 + 0.5 * k;
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`;
}

function mbStroke(b) {
  const t = Math.min(1, Math.abs(b) / 2.4);
  const k = Math.pow(t, 0.75);
  const rgb =
    b >= 0 ? mixRgb([140, 180, 210], [190, 230, 255], k) : mixRgb([200, 140, 110], [255, 170, 120], k);
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${0.55 + 0.4 * k})`;
}

export class Timeline {
  constructor({ stats, epochYears, onChange }) {
    this.stats = stats;
    this.epochYears = epochYears; // [1850,1931,1973,2010,2016,2023]
    this.onChange = onChange;
    this.year = 2023;
    this.playing = null;
    /** @type {{ name: string, sgi: string, maslMin: number|null, maslMax: number|null } | null} */
    this.focus = null;
    this.areas = epochYears.map((y) => stats.area_km2[String(y)]);
    this.mb = new Map(stats.massbalance.series.map(([y, b, n]) => [y, { b, n }]));

    this.track = document.getElementById("track");
    this.cursor = document.getElementById("cursor");
    this.cursorLabel = document.getElementById("cursorLabel");
    this.tip = document.getElementById("tip");
    this.chart = document.getElementById("mbChart");
    this.playBtn = document.getElementById("play");
    this.playIcon = document.getElementById("playIcon");
    this.readout = document.querySelector(".readout");
    this.roArea = document.getElementById("roArea");
    this.roUnit = document.querySelector(".readout-value .unit");
    this.roMeta = document.getElementById("roMeta");
    this.roYear = document.getElementById("roYear");

    this.buildBands();
    this.drawMountain();
    window.addEventListener("resize", () => this.drawMountain());
    this.bindInput();
    this.set(this.year);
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
      t.className = "tick";
      t.style.left = `${this.x(y)}%`;
      t.textContent = y;
      t.title = `Swiss Glacier Inventory ${y}: ${fmt(this.stats.area_km2[String(y)])} km²`;
      t.addEventListener("click", (e) => {
        e.stopPropagation();
        this.stop();
        this.animateTo(y, 1.2);
      });
      ticks.appendChild(t);
    }
  }

  /** Tiny zero-centred mountain: gains up (blue), losses down (red). */
  drawMountain() {
    const c = this.chart;
    if (!c) return;
    const r = c.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const W = Math.max(1, Math.round(r.width * dpr));
    const H = Math.max(1, Math.round(r.height * dpr));
    c.width = W;
    c.height = H;
    const g = c.getContext("2d");
    g.clearRect(0, 0, W, H);

    const pxPerYear = W / (T1 - T0);
    // before the continuous record
    g.fillStyle = "rgba(255,255,255,0.035)";
    g.fillRect(0, 0, (MB_FROM - T0) * pxPerYear, H);

    const series = [...this.mb.entries()]
      .filter(([y]) => y >= MB_FROM)
      .sort((a, b) => a[0] - b[0]);
    if (!series.length) return;

    let maxAbs = 0;
    for (const [, { b }] of series) maxAbs = Math.max(maxAbs, Math.abs(b));
    maxAbs = Math.max(maxAbs, 0.8);

    const mid = H * 0.5;
    // keep the silhouette inside the chart band (eras sit just below)
    const amp = H * 0.44;
    const xOf = (y) => (y - 0.5 - T0) * pxPerYear;
    const yOf = (b) => mid - (b / maxAbs) * amp;

    const pts = series.map(([y, { b }]) => ({ x: xOf(y), y: yOf(b), b }));

    // zero baseline
    g.strokeStyle = "rgba(255,255,255,0.18)";
    g.lineWidth = Math.max(1, dpr * 0.75);
    g.beginPath();
    g.moveTo(pts[0].x, mid);
    g.lineTo(pts[pts.length - 1].x, mid);
    g.stroke();

    // filled mountain lobes, split at zero crossings so blue/red stay clean
    const fillSeg = (a, b) => {
      const avg = (a.b + b.b) * 0.5;
      g.fillStyle = mbFill(avg);
      g.beginPath();
      g.moveTo(a.x, mid);
      g.lineTo(a.x, a.y);
      g.lineTo(b.x, b.y);
      g.lineTo(b.x, mid);
      g.closePath();
      g.fill();
    };

    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      if (a.b === 0 && b.b === 0) continue;
      if (a.b === 0 || b.b === 0 || Math.sign(a.b) === Math.sign(b.b)) {
        fillSeg(a, b);
        continue;
      }
      // cross zero: split so each lobe keeps its colour
      const t = Math.abs(a.b) / (Math.abs(a.b) + Math.abs(b.b));
      const zx = a.x + (b.x - a.x) * t;
      const z = { x: zx, y: mid, b: 0 };
      fillSeg(a, z);
      fillSeg(z, b);
    }

    // ridge stroke (the mountain outline), coloured by sign
    g.lineJoin = "round";
    g.lineCap = "round";
    g.lineWidth = Math.max(1.1, dpr);
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      g.strokeStyle = mbStroke((a.b + b.b) * 0.5 || a.b || b.b);
      g.beginPath();
      g.moveTo(a.x, a.y);
      g.lineTo(b.x, b.y);
      g.stroke();
    }
  }

  bindInput() {
    const yearAt = (clientX) => {
      const r = this.track.getBoundingClientRect();
      return T0 + clamp01((clientX - r.left) / r.width) * (T1 - T0);
    };
    let dragging = false;
    this.track.addEventListener("pointerdown", (e) => {
      if (e.target.classList.contains("tick")) return;
      dragging = true;
      this.track.setPointerCapture(e.pointerId);
      this.stop();
      this.set(yearAt(e.clientX));
    });
    this.track.addEventListener("pointermove", (e) => {
      const y = yearAt(e.clientX);
      if (dragging) this.set(y);
      this.showTip(Math.round(y), e.clientX);
    });
    this.track.addEventListener("pointerup", () => (dragging = false));
    this.track.addEventListener("pointerleave", () => this.tip.classList.add("hidden"));
    this.track.addEventListener("keydown", (e) => {
      const step = e.shiftKey ? 10 : 1;
      if (e.key === "ArrowRight") this.set(Math.min(T1, Math.round(this.year) + step));
      else if (e.key === "ArrowLeft") this.set(Math.max(T0, Math.round(this.year) - step));
      else if (e.key === " ") this.toggle();
      else return;
      e.preventDefault();
    });
    this.playBtn.addEventListener("click", () => this.toggle());
  }

  showTip(year, clientX) {
    const r = this.track.getBoundingClientRect();
    const m = this.mb.get(year);
    let html = `<strong>${year}</strong>`;
    if (m && year >= MB_FROM) {
      const sign = m.b > 0 ? "+" : "−";
      html += `<span>${sign}${Math.abs(m.b).toFixed(2)} m w.e. · ${m.n} glacier${m.n > 1 ? "s" : ""} measured</span>`;
    } else if (year < MB_FROM) {
      html += `<span>before the continuous mass-balance record</span>`;
    }
    const iy = this.epochYears.indexOf(year);
    if (iy >= 0) html += `<span>Inventory: ${fmt(this.areas[iy])} km² of ice</span>`;
    this.tip.innerHTML = html;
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
    for (let i = 0; i < ys.length - 1; i++) {
      eras.push(ease(clamp01((y - ys[i]) / (ys[i + 1] - ys[i]))));
    }
    // Ice present: cross-fade between the bracketing inventories so extent
    // tracks national surface area (GLAMOS SGI) as the cursor moves.
    const ice = new Array(ys.length).fill(0);
    if (y <= ys[0]) {
      ice[0] = 1;
    } else if (y >= ys[ys.length - 1]) {
      ice[ice.length - 1] = 1;
    } else {
      for (let i = 0; i < ys.length - 1; i++) {
        if (y <= ys[i + 1]) {
          const f = ease(clamp01((y - ys[i]) / (ys[i + 1] - ys[i])));
          ice[i] = 1 - f;
          ice[i + 1] = f;
          break;
        }
      }
    }
    return { eras, ice };
  }

  /** Focus one glacier in the kinetic readout (name + id/elev), or null for national total. */
  setFocus(info) {
    this.focus = info
      ? {
          name: displayName(info.name || "Unnamed glacier"),
          sgi: String(info.sgi || ""),
          maslMin: info.maslMin ?? info.masl_min ?? null,
          maslMax: info.maslMax ?? info.masl_max ?? null,
        }
      : null;
    this.readout?.classList.toggle("is-focus", !!this.focus);
    if (this.roUnit) this.roUnit.hidden = !!this.focus;
    this.updateReadout();
  }

  updateReadout() {
    const y = this.year;
    if (this.roYear) this.roYear.textContent = Math.round(y);
    if (this.focus) {
      if (this.roArea) this.roArea.textContent = this.focus.name;
      if (this.roMeta) {
        const elev = elevText(this.focus.maslMin, this.focus.maslMax);
        const parts = [this.focus.sgi, elev].filter(Boolean);
        this.roMeta.textContent = parts.join(" · ") || "—";
      }
      return;
    }
    if (this.roArea) this.roArea.textContent = fmt(this.areaAt(y));
    if (this.roMeta) this.roMeta.textContent = "TOTAL AREA";
  }

  set(year) {
    this.year = Math.max(T0, Math.min(T1, year));
    const y = this.year;
    const pos = `${this.x(y)}%`;
    this.cursor.style.left = pos;
    this.cursorLabel.textContent = Math.round(y);
    this.track.setAttribute("aria-valuenow", Math.round(y));

    this.updateReadout();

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
