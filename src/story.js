// Guided tour: each chapter flies the camera, sets layers and plays the timeline.
import { flyTo } from "./views.js";

const km = (m) => (Math.abs(m) / 1000).toFixed(2);
const fmt = (n) => Math.round(n).toLocaleString("en-US");

export function buildChapters(stats, thinning) {
  const a = stats.area_km2;
  const lc = stats.lengthchange;
  const dh = (sgi) => thinning.get(sgi);
  const mb = stats.massbalance.series.filter(([y]) => y >= 1915);
  const ranked = [...mb].sort((p, q) => p[1] - q[1]);
  const worst = ranked[0];
  const second = ranked[1];
  const lost = a["1850"] - a["2023"];
  const pctLost = Math.round((lost / a["1850"]) * 100);

  return [
    {
      view: "overview",
      layers: { thinning: false },
      play: [1850, 2023, 15],
      kicker: "Switzerland · 1850 → 2023",
      title: `${pctLost}% of the ice is gone`,
      body: `At the end of the Little Ice Age, Swiss glaciers covered ${fmt(a["1850"])} km². The 2023 inventory counts ${fmt(
        a["2023"]
      )} km². Every warm band is ground that has come out from under the ice: the brighter the band, the more recently.`,
    },
    {
      view: "aletsch",
      layers: { thinning: true },
      play: [1850, 2023, 11],
      kicker: "Great Aletsch glacier · the Alps' largest",
      title: `−${km(lc["B36-26"].total_m)} km`,
      body: `Since ${lc["B36-26"].start}, the front has pulled back up the Massa gorge. The glass curtain shows the ice lost vertically: on average ${Math.round(
        Math.abs(dh("B36-26")?.dh ?? 0)
      )} m thinner since ${dh("B36-26")?.start ?? "1927"}.`,
    },
    {
      view: "rhone",
      layers: { thinning: false },
      play: [1850, 2023, 10],
      kicker: "Rhône glacier · source of the Rhône",
      title: `−${km(lc["B43-03"].total_m)} km`,
      body: `In 1850 the ice tongue reached the valley floor at Gletsch. The brightest band, uncovered between 2016 and 2023, is where a meltwater lake now sits below the front.`,
    },
    {
      view: "gorner",
      layers: { thinning: true },
      play: [1850, 2023, 10],
      kicker: "Gorner glacier · Monte Rosa",
      title: `−${km(lc["B56-07"].total_m)} km`,
      body: `The second-largest glacier in the Alps has lost ${Math.round(
        Math.abs(dh("B56-07")?.dh ?? 0)
      )} m of thickness on average since ${dh("B56-07")?.start ?? 1931}. Each pillar marks where the front stood in that inventory year.`,
    },
    {
      view: "morteratsch",
      layers: { thinning: false },
      play: [1850, 2023, 10],
      kicker: "Vadret da Morteratsch · Bernina",
      title: `−${km(lc["E22-03"].total_m)} km`,
      body: `The front has retreated ${km(lc["E22-03"].total_m)} km since ${lc["E22-03"].start}. The glowing dot is the front, sliding up-valley as time runs.`,
    },
    {
      view: "plainemorte",
      layers: { thinning: true },
      play: [1973, 2023, 7],
      kicker: "Glacier de la Plaine Morte · plateau glacier",
      title: `−${Math.round(Math.abs(dh("A55f-03")?.dh ?? 50))} m`,
      body: `A flat ice cap with no high peaks to feed it: it melts from the top down. It has lost ${Math.round(
        Math.abs(dh("A55f-03")?.dh ?? 50)
      )} m of thickness on average between ${dh("A55f-03")?.start ?? 1985} and ${dh("A55f-03")?.end ?? 2023}.`,
    },
    {
      view: "overview",
      layers: { thinning: false },
      play: null,
      kicker: "Annual mass balance · the mountain on the timeline",
      title: `${worst[0]}: worst year on record`,
      body: `In ${worst[0]}, the monitored glaciers lost on average ${Math.abs(worst[1]).toFixed(2)} m of water equivalent. That is the most negative year since continuous measurements began in 1915. Next comes ${second[0]} (−${Math.abs(
        second[1]
      ).toFixed(2)} m). The deepest red valleys at the end of the timeline are these years.`,
    },
  ];
}

export class Story {
  constructor({ viewer, timeline, chapters, setLayer }) {
    this.viewer = viewer;
    this.timeline = timeline;
    this.chapters = chapters;
    this.setLayer = setLayer;
    this.i = -1;
    this.run = 0;
    this.el = document.getElementById("caption");
    document.getElementById("capNext").addEventListener("click", () => this.go(this.i + 1));
    document.getElementById("capPrev").addEventListener("click", () => this.go(this.i - 1));
    document.getElementById("capExit").addEventListener("click", () => this.exit());
  }

  get active() {
    return this.i >= 0;
  }

  start() {
    document.body.classList.add("touring");
    this.go(0);
  }

  exit() {
    this.run++;
    this.i = -1;
    this.timeline.stop();
    this.el.classList.add("hidden");
    document.body.classList.remove("touring");
  }

  async go(i) {
    if (i < 0 || i >= this.chapters.length) return this.exit();
    const run = ++this.run;
    this.i = i;
    const c = this.chapters[i];
    this.timeline.stop();
    this.el.classList.add("swap");
    document.getElementById("capKicker").textContent = c.kicker;
    document.getElementById("capTitle").textContent = c.title;
    document.getElementById("capBody").textContent = c.body;
    document.getElementById("capStep").textContent = `${i + 1} / ${this.chapters.length}`;
    document.getElementById("capPrev").disabled = i === 0;
    document.getElementById("capNext").textContent = i === this.chapters.length - 1 ? "✓" : "›";
    this.el.classList.remove("hidden");
    requestAnimationFrame(() => this.el.classList.remove("swap"));
    for (const [k, v] of Object.entries(c.layers || {})) this.setLayer(k, v);
    if (c.play) this.timeline.set(c.play[0]);
    else this.timeline.animateTo(2023, 1);
    await flyTo(this.viewer, c.view, i === 0 ? 2.5 : 3.2);
    if (run !== this.run) return;
    if (c.play) await this.timeline.animateTo(c.play[1], c.play[2]);
  }
}
