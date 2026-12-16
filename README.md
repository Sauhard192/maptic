# Maptic

Pick an area on an OpenStreetMap base map and generate contour lines for it.

```bash
npm install
npm run dev
```

- **Map:** MapLibre GL with OpenStreetMap raster tiles; place search by Nominatim.
- **Elevation:** Mapzen Terrarium terrain tiles (AWS Open Data), decoded in the browser.
- **Contours:** marching squares in `src/contours.js`; interval presets 1–500 m or a custom value.
- **Export:** SVG, PNG (2×) or GeoJSON.
- **Look:** design tokens copied from Kinet (`src/tokens.css`).
