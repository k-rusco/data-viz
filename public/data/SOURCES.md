# Ghosts of Ice: data sources & method

All glacier data comes from **GLAMOS – Glacier Monitoring Switzerland** (https://www.glamos.ch). The datasets are free for scientific and non-commercial use with attribution. Terrain and relief shading © swisstopo.

## Datasets

| Layer | Dataset | Citation |
|---|---|---|
| Ice present | Swiss Glacier Inventories SGI1850–SGI2023 (extent at the selected year) | doi:10.18750/inventory.sgi2023.r2026 and earlier SGI releases |
| Uncovered land | SGI1850 (r1992), SGI1931 (r2022), SGI1973 (r1976), SGI2010 (r2010), SGI2016 (r2020) | Maisch et al. 2000; Mannerfelt et al. 2022; Müller et al. 1976; Fischer et al. 2014; Linsbauer et al. 2021 (doi:10.3389/feart.2021.704189) |
| Retreat headlines | Swiss Glacier Length Change, release 2025 | doi:10.18750/lengthchange.2025.r2025 |
| Stripes on the timeline, "worst year" | Swiss Glacier Mass Balance (fixed date, hydrological year), release 2026 | doi:10.18750/massbalance.2026.r2026 |
| Thinning curtains | Swiss Glacier Volume Change (geodetic), release 2025 | doi:10.18750/volumechange.2025.r2025 |

`scripts/build_data.py` downloads and processes these files into `public/data/`.

## Derived layers and their assumptions

- **National ice area** (the readout and stripes legend) is the sum of polygon areas in each inventory. In km²: 1850: 1,788 · 1931: 1,494 · 1973: 1,311 · 2010: 944 · 2016: 961 · 2023: 860. The readout interpolates linearly between inventory years. SGI2016 is slightly larger than SGI2010 because the inventories used different methods: SGI2016 maps debris-covered ice more completely. It is not a real advance.
- **Uncovered land.** Each era band is the area that was ice in inventory *k* and is ice-free in every later inventory. The browser computes it per map tile by painting inventory *k* and erasing all later inventories. A 1–1.5 px erase margin hides slivers caused by co-registration differences between inventories.
- **Ice present** is the glacier extent at the timeline year. The map cross-fades between consecutive inventory outlines so the ice shrinks or expands with the national surface-area series. It sits above uncovered land, so early years cover the scar bands until the ice pulls back.
- **Front positions (pillars and trails)** are derived from the outlines and are approximate. For each flagship glacier, the script starts at the downstream end of the SGI2023 centerline. It walks back through older inventories and picks the outline vertex furthest down-valley, limited to the distance allowed by the GLAMOS length-change record. The **numbers** shown (for example "−3.39 km") come directly from the GLAMOS length-change series, summed over the whole record.
- **Mass-balance stripes** show the mean annual mass balance (m w.e.) across all glaciers measured in that year. The number of glaciers grows from 3 (1915) to about 30 (2020s); each year's count appears in the hover tooltip. Years before 1915 are left blank because only a single glacier was measured.
- **Thinning curtains.** For each SGI2023 glacier larger than 1 km² that has a geodetic survey spanning at least 15 years, the curtain height is the survey's **mean** elevation change (`dh_mean`) over its longest available interval. It is drawn uniformly around the outline. Real thinning is much larger at the tongue and smaller near the summit. The curtain shows the mean ice loss, not the shape of the former surface.
- **Year by year on the map.** The thinning wall starts at its full height (the whole survey's loss) and sinks as the timeline advances, until it is level with today's ground once the survey's loss has happened. The ruler's marker shows the wall's height in metres over the same period. Each survey gives only a total over its period (for example −66 m from 1927 to 2023). For the years in between, that total is spread in proportion to the cumulative mean annual mass balance (the timeline's stripes). Years before 1885 have no mass-balance record and count as no change, so the wall stays at full height. This underestimates early losses for surveys that start before 1885 (Morteratsch, Rhône). A survey that ends before 2023 brings the wall to ground level at its end year. The wall is drawn 7.5× taller than the loss, on top of the terrain's 1.5× exaggeration. It is a gauge for the ice loss, not a to-scale model of the terrain, and it is always proportional to the ruler. The front-retreat number follows the GLAMOS length-change series year by year.
- **Ruler.** A ruler with a tick every 10 m stands on the wall at the highest point of the outline (the head of the glacier, opposite the tongue). It uses the same scale as the wall: a tick labelled "30 m" is 30 m of real ice above today's surface. The ruler is titled "ICE THICKNESS", and its pegs turn with the camera so they always face it like the text. A marker on the ruler follows the top edge of the wall and states its height in metres ("42 m").
- Coordinates were converted from LV95 or LV03 to WGS84 with the swisstopo approximate formulas (about 1 m accuracy). Outlines were simplified with Douglas–Peucker at 8 m.
