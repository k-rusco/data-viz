// Five-phase onboarding: progressive UI reveal over the Cesium scene.
const fmt = (n) => Math.round(n).toLocaleString("en-US");
const ICE_WE = 0.9; // m ice ≈ 0.9 m water equivalent

export function buildOnboarding(stats, thickness) {
  const a = stats.area_km2;
  const lostKm2 = a["1850"] - a["2023"];
  const pctNational = Math.round((lostKm2 / a["1850"]) * 100);

  const mb = stats.aletsch_massbalance || [];
  const cumWe = mb.reduce((s, [, b]) => s + b, 0);
  const meanH = thickness?.["B36-26"]?.[0] ?? 147;
  const aletschPct = Math.max(1, Math.round((100 * Math.abs(cumWe)) / (meanH * ICE_WE)));
  const mbFrom = mb[0]?.[0] ?? 1915;

  const lc = stats.lengthchange?.["B36-26"];
  const retreatKm = lc ? Math.abs(lc.total_m) / 1000 : null;

  return {
    lostKm2,
    pctNational,
    aletschPct,
    mbFrom,
    retreatKm,
    retreatFrom: lc?.start ?? 1870,
  };
}

/**
 * @param {{
 *   viewer: any,
 *   director: import("./camera.js").CameraDirector,
 *   timeline: import("./timeline.js").Timeline,
 *   stats: object,
 *   thickness: object,
 *   setView: (key: string) => void,
 *   markView?: (key: string) => void,
 *   setFocus?: (sgi: string|null, lock?: boolean, hint?: string) => void,
 *   syncSearchField?: (sgi: string|null) => void,
 *   onDone: () => void,
 * }} opts
 */
export class Onboarding {
  constructor(opts) {
    this.viewer = opts.viewer;
    this.director = opts.director;
    this.timeline = opts.timeline;
    this.setView = opts.setView;
    this.markView = opts.markView;
    this.setFocus = opts.setFocus;
    this.syncSearchField = opts.syncSearchField;
    this.onDone = opts.onDone;
    this.facts = buildOnboarding(opts.stats, opts.thickness);

    this.el = document.getElementById("onboarding");
    this.skipBtn = document.getElementById("obSkip");
    this.roamLink = document.getElementById("obRoam");
    this.promptEl = document.getElementById("obPrompt");

    this.phase = 0;
    this.active = false;
    this._timers = [];
    this._unsubs = [];

    this.skipBtn?.addEventListener("click", () => this.finish());
    this.roamLink?.addEventListener("click", (e) => {
      e.preventDefault();
      if (this.phase === 4) this.go(5);
    });
  }

  start() {
    if (!this.el) {
      this.onDone?.();
      return;
    }
    this.active = true;
    document.body.classList.add("onboarding");
    this.el.hidden = false;
    this.el.setAttribute("aria-hidden", "false");
    this.skipBtn.hidden = false;
    this.#fillCopy();
    this.go(1);
  }

  #fillCopy() {
    const f = this.facts;
    const lost = document.getElementById("obLostKm2");
    if (lost) lost.textContent = `${fmt(f.lostKm2)} km²`;

    const overviewBody = document.getElementById("obOverviewBody");
    if (overviewBody) {
      overviewBody.textContent = `Throughout the last 2 centuries and a half, Swiss glaciers have lost more than ${f.pctNational}% of their overall surface and mass, more so ever since the 80’s.`;
    }

    const aletsch = document.getElementById("obAletsch");
    if (aletsch) {
      const retreat =
        f.retreatKm != null
          ? ` and its front has retreated ${f.retreatKm.toFixed(1)} km`
          : "";
      aletsch.textContent = `The biggest glacier in Switzerland is the Aletschgletscher. Since ${f.mbFrom}, it has lost approximately ${f.aletschPct}% of its overall mass${retreat}.`;
    }
  }

  go(phase) {
    if (!this.active) return;
    this.#clearTimers();
    this.#clearPhaseListeners();
    this.phase = phase;
    document.body.dataset.ob = String(phase);
    this.el.dataset.phase = String(phase);

    this.roamLink.hidden = true;
    this.roamLink.classList.remove("in");
    this.promptEl.textContent = "";
    this.promptEl.classList.remove("in");
    this.timeline.onInputLockedInteract = null;

    // reset cascade animation by reflowing phase panels
    this.el.querySelectorAll(".ob-phase").forEach((p) => {
      p.classList.toggle("active", Number(p.dataset.phase) === phase);
    });
    const panel = this.el.querySelector(`.ob-phase[data-phase="${phase}"]`);
    if (panel) {
      panel.classList.remove("cascade");
      void panel.offsetWidth;
      panel.classList.add("cascade");
    }

    switch (phase) {
      case 1:
        this.#phaseLogo();
        break;
      case 2:
        this.#phaseOverview();
        break;
      case 3:
        this.#phaseAletsch();
        break;
      case 4:
        this.#phaseSearch();
        break;
      case 5:
        this.#phaseNav();
        break;
      default:
        this.finish();
    }
  }

  #phaseLogo() {
    this.director.setEnabled(false);
    this.timeline.setInputLocked(true);
    this.timeline.stop();
    this.timeline.set(1850);
    this.setView("overview");
    this.markView?.("overview");
    this.setFocus?.(null, false);
    this.#prompt("scroll to start", 0);
    // small arm delay so a leftover trackpad flick can't skip the next phase
    this.#onAdvanceScroll(() => this.go(2), { armedAfter: 400 });
  }

  #phaseOverview() {
    this.director.setEnabled(false);
    this.timeline.setInputLocked(true);
    this.setView("overview");
    this.markView?.("overview");
    // map + ice eras play under the hood while chrome stays hidden
    this.timeline.play(1850, 2023, 14);
    // script: prompt after 2.5s — also block advance until then, otherwise one
    // continuous scroll gesture skips this overview and lands on Aletsch
    this.#prompt("scroll to continue", 2500);
    this.#onAdvanceScroll(
      () => {
        this.timeline.stop();
        this.go(3);
      },
      { armedAfter: 2500 }
    );
  }

  async #phaseAletsch() {
    this.director.setEnabled(false);
    this.timeline.setInputLocked(true);
    this.timeline.stop();
    this.timeline.set(1850);
    this.markView?.("aletsch");
    this.setFocus?.("B36-26", true, "Grosser Aletschgletscher");
    this.syncSearchField?.("B36-26");
    this.director.flyToView("aletsch");
    // after the flight settles, keep a gentle orbit while the camera stays locked
    this.#after(2800, () => {
      if (this.phase !== 3 || !this.active) return;
      this.director.toggleOrbit(true);
    });

    // play 1850 → 2023; only then allow scroll into the next phase
    const finished = await this.timeline.play(1850, 2023, 14);
    if (!finished || this.phase !== 3 || !this.active) return;
    this.#prompt("scroll to continue", 0);
    this.#onAdvanceScroll(() => this.go(4), { armedAfter: 400 });
  }

  #phaseSearch() {
    this.director.setEnabled(false);
    this.timeline.setInputLocked(false);
    this.timeline.onInputLockedInteract = null;
    // keep orbiting Aletsch while they read
    if (!this.director.orbitOn) this.director.toggleOrbit(true);
    this.#after(1500, () => {
      if (this.phase !== 4 || !this.active) return;
      this.roamLink.hidden = false;
      requestAnimationFrame(() => this.roamLink.classList.add("in"));
    });
  }

  #phaseNav() {
    this.director.toggleOrbit(false);
    this.director.setEnabled(true);
    this.timeline.setInputLocked(false);
    this.timeline.onInputLockedInteract = null;
    const end = () => {
      if (this.phase !== 5 || !this.active) return;
      this.finish();
    };
    const canvas = this.viewer.scene.canvas;
    const onWheel = () => end();
    const onPointer = (e) => {
      if (e.button === 0 || e.pointerType === "touch") end();
    };
    canvas.addEventListener("wheel", onWheel, { passive: true });
    canvas.addEventListener("pointerdown", onPointer);
    this._unsubs.push(() => {
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("pointerdown", onPointer);
    });
  }

  finish() {
    if (!this.active) return;
    this.active = false;
    this.#clearTimers();
    this.#clearPhaseListeners();
    this.timeline.onInputLockedInteract = null;
    this.timeline.setInputLocked(false);
    this.timeline.stop();
    this.director.toggleOrbit(false);
    this.director.setEnabled(true);

    document.body.classList.remove("onboarding");
    delete document.body.dataset.ob;
    this.el?.classList.add("leaving");
    if (this.skipBtn) this.skipBtn.hidden = true;

    this.#after(480, () => {
      if (!this.el) {
        this.onDone?.();
        return;
      }
      this.el.hidden = true;
      this.el.classList.remove("leaving");
      this.el.setAttribute("aria-hidden", "true");
      this.el.dataset.phase = "done";
      this.onDone?.();
    });
  }

  #prompt(text, delayMs) {
    this.#after(delayMs, () => {
      if (!this.active) return;
      this.promptEl.textContent = text;
      this.promptEl.classList.add("in");
    });
  }

  #onAdvanceScroll(fn, { armedAfter = 0 } = {}) {
    let armed = armedAfter <= 0;
    let done = false;
    if (!armed) {
      this.#after(armedAfter, () => {
        armed = true;
      });
    }
    const advance = () => {
      if (!this.active || !armed || done) return;
      done = true;
      fn();
    };
    const wheel = (e) => {
      if (!this.active) return;
      if (Math.abs(e.deltaY) < 8) return;
      e.preventDefault();
      advance();
    };
    const key = (e) => {
      if (!this.active) return;
      if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown" || e.key === "PageDown") {
        e.preventDefault();
        advance();
      }
    };
    window.addEventListener("wheel", wheel, { passive: false });
    window.addEventListener("keydown", key);
    this._unsubs.push(() => {
      window.removeEventListener("wheel", wheel);
      window.removeEventListener("keydown", key);
    });
  }

  #after(ms, fn) {
    this._timers.push(setTimeout(fn, ms));
  }

  #clearTimers() {
    this._timers.forEach(clearTimeout);
    this._timers = [];
  }

  #clearPhaseListeners() {
    this._unsubs.forEach((u) => u());
    this._unsubs = [];
  }
}
