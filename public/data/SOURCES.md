# Ghosts of Ice: data sources & method

All glacier data comes from **GLAMOS – Glacier Monitoring Switzerland** (https://www.glamos.ch). The datasets are free for scientific and non-commercial use with attribution. Terrain and relief shading © swisstopo.

## Datasets

| Layer | Dataset | Citation |
|---|---|---|
| Ice 2023 | Swiss Glacier Inventory SGI2023 | doi:10.18750/inventory.sgi2023.r2026 (Linsbauer et al., in prep.) |
| Ghost ice / uncovered land | SGI1850 (r1992), SGI1931 (r2022), SGI1973 (r1976), SGI2010 (r2010), SGI2016 (r2020) | Maisch et al. 2000; Mannerfelt et al. 2022; Müller et al. 1976; Fischer et al. 2014; Linsbauer et al. 2021 (doi:10.3389/feart.2021.704189) |
| Retreat headlines | Swiss Glacier Length Change, release 2025 | doi:10.18750/lengthchange.2025.r2025 |
| Stripes on the timeline, "worst year" | Swiss Glacier Mass Balance (fixed date, hydrological year), release 2026 | doi:10.18750/massbalance.2026.r2026 |
| Ice thickness wall | Swiss Glacier Thickness – Release 2020 (Grab et al.), mean and maximum thickness per glacier | doi:10.3929/ethz-b-000434697 (CC BY 4.0) |
| Thinning between years | Swiss Glacier Volume Change (geodetic), release 2025 | doi:10.18750/volumechange.2025.r2025 |

`scripts/build_data.py` downloads and processes these files into `public/data/`.

## Derived layers and their assumptions

- **National ice area** (the readout and stripes legend) is the sum of polygon areas in each inventory. In km²: 1850: 1,788 · 1931: 1,494 · 1973: 1,311 · 2010: 944 · 2016: 961 · 2023: 860. The readout interpolates linearly between inventory years. SGI2016 is slightly larger than SGI2010 because the inventories used different methods: SGI2016 maps debris-covered ice more completely. It is not a real advance.
- **Uncovered land.** Each era band is the area that was ice in inventory *k* and is ice-free in every later inventory. The browser computes it per map tile by painting inventory *k* and erasing all later inventories. A 1–1.5 px erase margin hides slivers caused by co-registration differences between inventories.
- **Ghost ice** is each past inventory minus today's ice. The timeline cross-fades between consecutive inventories.
- **Front positions (pillars and trails)** are derived from the outlines and are approximate. For each flagship glacier, the script starts at the downstream end of the SGI2023 centerline. It walks back through older inventories and picks the outline vertex furthest down-valley, limited to the distance allowed by the GLAMOS length-change record. The **numbers** shown (for example "−3.39 km") come directly from the GLAMOS length-change series, summed over the whole record.
- **Mass-balance stripes** show the mean annual mass balance (m w.e.) across all glaciers measured in that year. The number of glaciers grows from 3 (1915) to about 30 (2020s); each year's count appears in the hover tooltip. Years before 1915 are left blank because only a single glacier was measured.
- **Thinning curtains.** For each SGI2023 glacier larger than 1 km² that has a geodetic survey spanning at least 15 years, the curtain height is the survey's **mean** elevation change (`dh_mean`) over its longest available interval. It is drawn uniformly around the outline. Real thinning is much larger at the tongue and smaller near the summit. The curtain shows the mean ice loss, not the shape of the former surface.
- **Ice thickness wall.** The glass wall around the selected glacier is as tall as the glacier's **mean ice thickness**, drawn true to scale on the same 1.5× vertical exaggeration as the terrain. The value comes from Swiss Glacier Thickness R2020 for its reference year (about 2016). For other years, the thinning measured by the geodetic survey between that year and the reference year is added back or taken off. The thinning is spread over the years with the mass-balance record, and is held constant outside the survey's period. The mean is the one for the glacier's 2016 extent. It is not recomputed for the larger past extents, so past values are estimates and the lettering marks them with "≈".
- **How much is gone (left-hand sign).** *Share of ice gone* is the ice area inside the glacier's 1850 outline in the selected year, compared with 1850. It is measured on the inventory polygons and interpolated between inventory years. Counting all ice inside the 1850 footprint keeps glaciers that have since split apart comparable. *Tonnes of ice melted* is the geodetic mean thinning × the glacier's area (Swiss Glacier Volume Change), spread over the years like the wall, at 0.9 t per m³ of ice. *Years of Swiss tap water* compares that meltwater (≈ 0.9 m³ of water per m³ of ice) with Switzerland's public water supply of about 0.93 billion m³ per year (SVGW statistics, rounded).
- **Year by year on the map.** The thinning wall and its number grow with the timeline. Each survey gives only a total over its period (for example −66 m from 1927 to 2023). For the years in between, that total is spread in proportion to the cumulative mean annual mass balance (the timeline's stripes). Years before 1885 have no mass-balance record and count as no change. This underestimates early losses for surveys that start before 1885 (Morteratsch, Rhône). The wall is drawn 3× taller than the loss, on top of the terrain's 1.5× exaggeration, and the lettering says so. The front-retreat number follows the GLAMOS length-change series year by year.
- Coordinates were converted from LV95 or LV03 to WGS84 with the swisstopo approximate formulas (about 1 m accuracy). Outlines were simplified with Douglas–Peucker at 8 m.
