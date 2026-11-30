// Timeline rail: annual mass-balance "melt stripes", era legend bands, epoch ticks,
// a draggable cursor, play/pause, and the kinetic readout above it.
import { ERA_COLORS } from "./raster.js";

export const T0 = 1850;
export const T1 = 2026;
const STRIPES_FROM = 1915; // continuous multi-glacier record (Silvretta, Clariden, Aletsch…)

const ease = (t) => t * t * (3 - 2 * t);
const clamp01 = (t) => Math.max(0, Math.min(1, t));
const fmt = (n) => Math.round(n).toLocaleString("en-US");

// diverging: loss (ember red) ← neutral grey → gain (glacial blue)
function mbColor(b) {
  const t = Math.min(1, Math.abs(b) / 2.4);
  const neutral = [72, 74, 78];
  const pole = b < 0 ? [214, 72, 40] : [86, 160, 222];
  const k = Math.pow(t, 0.8);
  const c = neutral.map((v, i) => Math.round(v + (pole[i] - v) * k));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

export class Timeline {
  constructor({ stats, epochYears, onChange }) {
    this.stats = stats;
    this.epochYears = epochYears; // [1850,1931,1973,2010,2016,2023]
    this.onChange = onChange;
    this.year = 2023;
    this.playing = null;
    this.areas = epochYears.map((y) => stats.area_km2[String(y)]);
    this.mb = new Map(stats.massbalance.series.map(([y, b, n]) => [y, { b, n }]));

    this.track = document.getElementById("track");
    this.cursor = document.getElementById("cursor");
    this.cursorLabel = document.getElementById("cursorLabel");
    this.tip = document.getElementById("tip");
    this.stripes = document.getElementById("stripes");
    this.playBtn = document.getElementById("play");
    this.playIcon = document.getElementById("playIcon");

    this.buildBands();
    this.drawStripes();
    window.addEventListener("resize", () => this.drawStripes());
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

  drawStripes() {
    const c = this.stripes;
    const r = c.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.max(1, Math.round(r.width * dpr));
    c.height = Math.max(1, Math.round(r.height * dpr));
    const g = c.getContext("2d");
    g.clearRect(0, 0, c.width, c.height);
    const pxPerYear = c.width / (T1 - T0);
    // before the record: a faint "unmeasured" texture
    g.fillStyle = "rgba(255,255,255,0.04)";
    g.fillRect(0, 0, (STRIPES_FROM - T0) * pxPerYear, c.height);
    for (const [y, { b }] of this.mb) {
      if (y < STRIPES_FROM) continue;
      g.fillStyle = mbColor(b);
      const x0 = (y - 1 - T0) * pxPerYear; // hydrological year ends in y
      g.fillRect(Math.floor(x0), 0, Math.ceil(pxPerYear) + 0.5, c.height);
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
    if (m && year >= STRIPES_FROM) {
      const sign = m.b > 0 ? "+" : "−";
      html += `<span>${sign}${Math.abs(m.b).toFixed(2)} m w.e. · ${m.n} glacier${m.n > 1 ? "s" : ""} measured</span>`;
    } else if (year < STRIPES_FROM) {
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
    const pct = (area / this.areas[0]) * 100;
    document.getElementById("roYear").textContent = Math.round(y);
    document.getElementById("roArea").textContent = fmt(area);
    document.getElementById("roBar").style.width = `${pct}%`;
    const last = this.epochYears[this.epochYears.length - 1];
    document.getElementById("roPct").textContent =
      y > last + 0.5
        ? `${Math.round(pct)}% of the 1850 ice · latest inventory ${last}`
        : y < this.epochYears[0] + 0.5
        ? "Little Ice Age maximum"
        : `${Math.round(pct)}% of the 1850 ice remains`;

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
