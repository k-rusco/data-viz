// Intro: two key facts over the Swiss overview, then hand off to the interactive map.
const fmt = (n) => Math.round(n).toLocaleString("en-US");

export function buildIntro(stats) {
  const a = stats.area_km2;
  const mb = stats.massbalance.series.filter(([y]) => y >= 1915);
  const ranked = [...mb].sort((p, q) => p[1] - q[1]);
  const worst = ranked[0];
  const second = ranked[1];
  const lost = a["1850"] - a["2023"];
  const pctLost = Math.round((lost / a["1850"]) * 100);

  return {
    kicker: "Switzerland · 1850 → 2023",
    facts: [
      {
        title: `${pctLost}% of the ice is gone`,
        body: `At the end of the Little Ice Age, Swiss glaciers covered ${fmt(a["1850"])} km². The 2023 inventory counts ${fmt(
          a["2023"]
        )} km².`,
      },
      {
        title: `${worst[0]}: worst year on record`,
        body: `Monitored glaciers lost on average ${Math.abs(worst[1]).toFixed(2)} m of water equivalent — the most negative year since 1915. Next: ${second[0]} (−${Math.abs(
          second[1]
        ).toFixed(2)} m).`,
      },
    ],
  };
}

export class Intro {
  constructor({ viewer, timeline, onEnter }) {
    this.viewer = viewer;
    this.timeline = timeline;
    this.onEnter = onEnter;
    this.active = true;
    this.el = document.getElementById("intro");
    this._onWheel = (e) => {
      if (!this.active) return;
      if (Math.abs(e.deltaY) < 8) return;
      e.preventDefault();
      this.enter();
    };
    this._onKey = (e) => {
      if (!this.active) return;
      if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown" || e.key === "PageDown") {
        e.preventDefault();
        this.enter();
      }
    };
    document.getElementById("introStart")?.addEventListener("click", () => this.enter());
  }

  show(content) {
    this.active = true;
    document.body.classList.add("intro");
    const kicker = document.getElementById("introKicker");
    const facts = document.getElementById("introFacts");
    if (kicker) kicker.textContent = content.kicker;
    if (facts) {
      facts.innerHTML = content.facts
        .map(
          (f) => `<article class="intro-fact">
            <h2>${f.title}</h2>
            <p>${f.body}</p>
          </article>`
        )
        .join("");
    }
    this.el?.classList.remove("hidden");
    this.viewer.scene.screenSpaceCameraController.enableInputs = false;
    window.addEventListener("wheel", this._onWheel, { passive: false });
    window.addEventListener("keydown", this._onKey);
  }

  async enter() {
    if (!this.active) return;
    this.active = false;
    window.removeEventListener("wheel", this._onWheel);
    window.removeEventListener("keydown", this._onKey);
    this.el?.classList.add("leaving");
    document.body.classList.remove("intro");
    document.body.classList.add("intro-done");
    this.viewer.scene.screenSpaceCameraController.enableInputs = true;
    await new Promise((r) => setTimeout(r, 420));
    this.el?.classList.add("hidden");
    this.el?.classList.remove("leaving");
    this.onEnter?.();
  }
}
