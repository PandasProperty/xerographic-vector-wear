# Xerographic vector wear

A browser tool that takes outlined typography as SVG and degrades it like a photocopy.
Every artifact is a real, editable vector path: no raster textures, no SVG filters.

**Live demo:** https://pandasproperty.github.io/xerographic-vector-wear/

![Source SVG next to the processed result](screenshots/03-detail.png)

The same title appears three times in the sample. No two copies wear the same way.

![Whole sample page, source and result](screenshots/02-source-vs-result.png)

Outline view of the result: every artifact is a path.

![Outline view](screenshots/04-detail-outlines.png)

![The tool](screenshots/01-tool.png)

## What it does

- Imports an SVG with text converted to outlines and keeps the original layout.
- Applies contour distortion, toner erosion, toner accumulation, fragmentation and granular specks.
- Drives every effect from noise fields laid over the whole document, so the same letter never wears the same way twice.
- Is fully seeded: one seed always reproduces the same result.
- Previews the result against the original (overlay and outline modes).
- Exports a plain SVG made only of `<path>` elements.

## Run locally

Open `index.html` in a browser, or serve the folder with any static server.

Built with [Paper.js](http://paperjs.org/). The sample titles are set in the DejaVu fonts and converted to outlines.
