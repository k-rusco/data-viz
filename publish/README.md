# TopoGletscher

![TopoGletscher preview](./preview.png)

**Team:** Kimi Rusconi, Pranjal Sharma

## Description

TopoGletscher is an interactive 3D map of Switzerland that shows how Swiss glaciers have retreated from the Little Ice Age maximum in 1850 to 2023. A timeline lets you play through six glacier inventories, while the map reveals the land the ice has uncovered, how far glacier fronts have retreated and how much the ice has thinned. You can search for any glacier, jump to famous ones such as Aletsch or Rhône, or explore the Alps freely.

## How to run

This is a fully static website: open `index.html` through any static web server (for example `python3 -m http.server 8080` inside this folder, then go to http://localhost:8080). No install or build step is needed. An internet connection is required for the swisstopo terrain and relief map tiles.

## Data sources

- **GLAMOS – Glacier Monitoring Switzerland** (https://www.glamos.ch), free for scientific and non-commercial use with attribution:
  - Swiss Glacier Inventories SGI1850, SGI1931, SGI1973, SGI2010, SGI2016 and SGI2023 (doi:10.18750/inventory.sgi2023.r2026 and references in `public/data/sources.md`)
  - Swiss Glacier Length Change, release 2025 (doi:10.18750/lengthchange.2025.r2025)
  - Swiss Glacier Mass Balance, release 2026 (doi:10.18750/massbalance.2026.r2026)
  - Swiss Glacier Volume Change, release 2025 (doi:10.18750/volumechange.2025.r2025)
- **Swiss Glacier Thickness – Release 2020**, Grab et al., ETH Zurich (doi:10.3929/ethz-b-000434697, CC BY 4.0)
- **swisstopo** (Federal Office of Topography): 3D terrain and swissALTI3D relief shading, loaded live from the public geo.admin.ch services (https://www.geo.admin.ch)
- **SVGW** water statistics (Swiss public water supply, used for the "years of tap water" comparison)

Full method and dataset details: [`public/data/sources.md`](./public/data/sources.md)

## Libraries

- **CesiumJS 1.125** (https://cesium.com/platform/cesiumjs/), Apache License 2.0, included locally in `lib/cesium/` (see `lib/cesium/LICENSE.md`)

## Fonts

- **Monument Extended** by Pangram Pangram Foundry (https://pangrampangram.com)
- **Monument Grotesk** by Dinamo Typefaces (https://abcdinamo.com)
