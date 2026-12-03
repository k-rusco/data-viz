// Timeline rail: annual mass-balance "melt stripes", era legend bands, epoch ticks,
// a draggable cursor, play/pause, and the kinetic readout above it.
import { ERA_COLORS } from "./raster.js";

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
      if (!c.length || year < c[0][0] - 1) return null;
      if (year <= c[0][0]) return c[0][1] * Math.max(0, year - (c[0][0] - 1));
      for (let i = 1; i < c.length; i++) {
        if (year <= c[i][0]) return c[i - 1][1] + (c[i][1] - c[i - 1][1]) * (year - c[i - 1][0]);
      }
      return c[c.length - 1][1];
    };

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

  /**
   * Line graph: glacier mass balance added up since 1915 (m of water equivalent).
   * One series, one hue: the line falls as ice is lost; the area between it and zero is
   * shaded; the end value is labelled directly; a dot marks the selected year.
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
    const vMax = Math.max(0, ...vals);
    const vMin = Math.min(...vals);
    const top = 6 * dpr;
    const bot = H - 4 * dpr;
    const Y = (v) => top + ((vMax - v) / (vMax - vMin || 1)) * (bot - top);
    this.graph = { X, Y, dpr };
    const font = (w, px) => `${w} ${px * dpr}px "Avenir Next", "Segoe UI", sans-serif`;

    // before the record: blank, and it says so
    const gapW = X(STRIPES_FROM - 1);
    g.fillStyle = "rgba(255,255,255,0.035)";
    g.fillRect(0, 0, gapW, H);
    if (gapW > 230 * dpr) {
      g.font = font(500, 11);
      g.fillStyle = "rgba(242,240,235,0.42)";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText("no glacier-wide mass balance record before 1915", gapW / 2, H / 2);
    }

    // zero baseline (hairline) + its label
    const y0 = Y(0);
    g.fillStyle = "rgba(255,255,255,0.22)";
    g.fillRect(gapW, Math.round(y0), W - gapW, Math.max(1, dpr));
    g.font = font(600, 10);
    g.fillStyle = "rgba(242,240,235,0.55)";
    g.textAlign = "right";
    g.textBaseline = "middle";
    g.fillText("0", gapW - 5 * dpr, y0);

    // the line and the loss area under zero
    const pts = [[STRIPES_FROM - 1, 0], ...this.cum];
    g.beginPath();
    pts.forEach(([y, v], i) => (i ? g.lineTo(X(y), Y(v)) : g.moveTo(X(y), Y(v))));
    g.lineTo(X(pts[pts.length - 1][0]), y0);
    g.lineTo(X(pts[0][0]), y0);
    g.closePath();
    const grad = g.createLinearGradient(0, y0, 0, bot);
    grad.addColorStop(0, "rgba(233,121,58,0.12)");
    grad.addColorStop(1, "rgba(233,121,58,0.6)");
    g.fillStyle = grad;
    g.fill();
    g.beginPath();
    pts.forEach(([y, v], i) => (i ? g.lineTo(X(y), Y(v)) : g.moveTo(X(y), Y(v))));
    g.strokeStyle = "#ec9048";
    g.lineWidth = 2.5 * dpr;
    g.lineJoin = "round";
    g.stroke();

    // direct label at the end of the line (text ink, not the series colour)
    const [ly, lv] = this.cum[this.cum.length - 1];
    g.font = font(700, 11);
    g.fillStyle = "rgba(242,240,235,0.95)";
    g.textAlign = "right";
    g.textBaseline = "middle";
    // sits left of the steep final drop, clear of the year cursor at the right end
    const lx = X(ly - 9);
    g.fillText(`−${Math.abs(lv).toFixed(0)} m of ice (water eq.) since 1915`, lx - 6 * dpr, (Y(this.cumAt(ly - 9)) + bot) / 2 + 4 * dpr);

    // the selected year's point on the line
    const v = this.cumAt(this.year);
    if (v != null) {
      g.beginPath();
      g.arc(X(this.year), Y(v), 4 * dpr, 0, Math.PI * 2);
      g.fillStyle = "#f8fafb";
      g.fill();
      g.lineWidth = 2 * dpr;
      g.strokeStyle = "#0d0f12";
      g.stroke();
    }
    this.drawnYear = this.year;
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
      const cum = this.cumAt(year);
      html += `<span>that year: ${sign}${Math.abs(m.b).toFixed(2)} m w.e. · ${m.n} glacier${m.n > 1 ? "s" : ""} measured</span>`;
      if (cum != null) html += `<span>since 1915: ${cum < 0 ? "−" : "+"}${Math.abs(cum).toFixed(1)} m w.e.</span>`;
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
