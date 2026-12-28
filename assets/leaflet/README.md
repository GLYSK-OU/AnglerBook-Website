# Leaflet, vendored

Leaflet **1.9.4**, BSD-2-Clause (see `LICENSE`), used by `reports.html`,
`it/reports.html` and `de/reports.html` for the environmental reports map.

Self-hosted on purpose: vault contract `01.01.01.46` section 6 forbids a CDN, and
acceptance section 8 requires the page to reach no host other than the reports
Worker and the OpenStreetMap tile server.

## Where it came from

- Source: `https://registry.npmjs.org/leaflet/-/leaflet-1.9.4.tgz`
- Tarball: 869361 bytes, verified against the registry's published integrity value
  `sha512-nxS1ynzJOmOlHp+iL3FyWqK89GtNL8U8rvlMOsQdTTssxZwCXh8N2NB3GDQOL+YR3XnWyZAxwQixURb+FA74PA==`
- Taken on 2026-12-27.

## What was taken, and what was not

Copied from the tarball's `package/dist/`, unmodified: `leaflet.js`, `leaflet.css`,
`images/`. `LICENSE` comes from the tarball root.

`leaflet.js.map` was left out on purpose: it is only fetched with developer tools
open and would add about a quarter of a megabyte to the repository.

The `images/` folder is kept even though the reports pages draw their bubbles with
`divIcon` and their detail pin with `circleMarker`, so no default marker image is
requested today. `leaflet.css` references `images/layers.png` for the layers
control; keeping the folder means a later control cannot reach outside the site.

## Upgrading

Replace the three items from a fresh tarball, record the new version and digest
here, and re-run the clustering checks against the canonical vectors in vault note
`01.01.01.19` section 6, which `assets/reports.js` is written to satisfy. Leaflet
2.x was alpha/beta when this was vendored and was not considered.
