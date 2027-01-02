// Export: SVG and PNG draw the contour lines in grid space (already Web
// Mercator), so the output matches the map preview's proportions.

import { PIN_SIZE } from "./pins.js";

const OUTPUT_WIDTH = 1600;

export function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function pathData(line, s) {
  let d = "";
  for (let i = 0; i < line.length; i++) {
    d += (i ? "L" : "M") + (line[i][0] * s).toFixed(1) + " " + (line[i][1] * s).toFixed(1);
  }
  return d;
}

export function buildSvg(result, style) {
  const { grid, levels } = result;
  const s = OUTPUT_WIDTH / grid.W;
  const w = OUTPUT_WIDTH;
  const h = Math.round(grid.H * s);
  const parts = [];
  for (const { level, lines, index } of levels) {
    const color = style.colorFor(level);
    const width = index ? style.indexWidth : style.width;
    const d = lines.map((l) => pathData(l, s)).join("");
    parts.push(
      `<path d="${d}" stroke="${color}" stroke-width="${width}" data-elevation="${level}"/>`,
    );
  }
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  // Routes: a white casing, then the line (dashed if set), over the contours.
  const routeParts = (style.routes ?? []).map((r) => {
    const d = r.segments.map((seg) => pathData(seg, s)).join("");
    const dash = r.dashed ? ` stroke-dasharray="${r.width * 3} ${r.width * 2.5}" stroke-linecap="butt"` : "";
    return `<path d="${d}" stroke="#ffffff" stroke-opacity="0.9" stroke-width="${r.width + 3}"/><path d="${d}" stroke="${esc(r.colour)}" stroke-width="${r.width}"${dash}/>`;
  });
  const routeGroup = routeParts.length ? `<g fill="none" stroke-linejoin="round" stroke-linecap="round">${routeParts.join("")}</g>` : "";
  const peakParts = placePeaks(style, s, w, h).map(({ x, y, label }) => {
    const tri = `<path d="M${x.toFixed(1)} ${(y - 9).toFixed(1)}l5.5 9h-11z"/>`;
    if (!label) return tri;
    const tspans = label.lines
      .map((line, i) => {
        const weight = line.bold ? ` font-weight="600"` : "";
        return `<tspan x="${label.tx.toFixed(1)}" dy="${i ? "1.2em" : "0"}"${weight}>${esc(line.text)}</tspan>`;
      })
      .join("");
    return `${tri}<text x="${label.tx.toFixed(1)}" y="${label.ty.toFixed(1)}" text-anchor="${label.anchor}">${tspans}</text>`;
  });
  const peakGroup = peakParts.length
    ? `<g fill="#262a32" stroke="#ffffff" stroke-width="3" paint-order="stroke" stroke-linejoin="round" font-family="Inter, Arial, sans-serif" font-size="12">${peakParts.join("")}</g>`
    : "";
  // Pins: icon standing on its point, label above.
  const pinParts = (style.pins ?? [])
    .map((p) => ({ ...p, x: p.gx * s, y: p.gy * s }))
    .filter((p) => p.x >= 0 && p.y >= 0 && p.x <= w && p.y <= h)
    .map((p) => {
      const img = `<image href="${esc(p.url)}" x="${(p.x - PIN_SIZE / 2).toFixed(1)}" y="${(p.y - PIN_SIZE).toFixed(1)}" width="${PIN_SIZE}" height="${PIN_SIZE}"/>`;
      return p.label ? `${img}<text x="${p.x.toFixed(1)}" y="${(p.y - PIN_SIZE - 4).toFixed(1)}">${esc(p.label)}</text>` : img;
    });
  const pinGroup = pinParts.length
    ? `<g fill="#262a32" stroke="#ffffff" stroke-width="3" paint-order="stroke" stroke-linejoin="round" font-family="Inter, Arial, sans-serif" font-size="12" font-weight="600" text-anchor="middle">${pinParts.join("")}</g>`
    : "";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<rect width="100%" height="100%" fill="#ffffff"/>` +
    `<g fill="none" stroke-linejoin="round" stroke-linecap="round">${parts.join("")}</g>${routeGroup}${peakGroup}${pinGroup}</svg>`
  );
}

export function exportSvg(result, style, name = "contours") {
  download(new Blob([buildSvg(result, style)], { type: "image/svg+xml" }), `${name}.svg`);
}

export async function exportPng(result, style, name = "contours") {
  const svg = buildSvg(result, style);
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth * 2;
    canvas.height = img.naturalHeight * 2;
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, "image/png"));
    download(blob, `${name}.png`);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function exportGeoJson(geojson, name = "contours") {
  download(new Blob([JSON.stringify(geojson)], { type: "application/geo+json" }), `${name}.geojson`);
}

/* ---------- Peak label placement ---------- */
const FONT_SIZE = 12;
const LINE_HEIGHT = FONT_SIZE * 1.2;
const ASCENT = FONT_SIZE * 0.8; // baseline offset from the top of a line
const LABEL_GAP = 3; // space between a marker and its label
const PADDING = 2; // minimum space between labels and other labels/markers

let measureCtx;
function textWidth(text, bold) {
  measureCtx ??= document.createElement("canvas").getContext("2d");
  measureCtx.font = `${bold ? 600 : 400} ${FONT_SIZE}px Inter, Arial, sans-serif`;
  return measureCtx.measureText(text).width;
}

const overlaps = (a, b) =>
  a.x0 < b.x1 + PADDING && a.x1 + PADDING > b.x0 && a.y0 < b.y1 + PADDING && a.y1 + PADDING > b.y0;

/**
 * Places peak markers and labels so no label covers another label or a
 * marker. Taller peaks are placed first; each label tries below, above,
 * right, then left of its marker, and is dropped if none of those fit.
 */
function placePeaks(style, scale, w, h) {
  const peaks = (style.peaks ?? [])
    .map((p) => ({ ...p, x: p.gx * scale, y: p.gy * scale }))
    .filter((p) => p.x >= 0 && p.y >= 0 && p.x <= w && p.y <= h)
    .sort((a, b) => b.ele - a.ele);

  // Every marker is an obstacle, placed or not, so labels never hide one.
  const markers = peaks.map((p) => ({ x0: p.x - 5.5, x1: p.x + 5.5, y0: p.y - 9, y1: p.y }));
  const taken = [...markers];

  return peaks.map((p) => {
    const lines = [];
    if (style.peakNames && p.name) lines.push({ text: p.name, bold: true });
    if (style.peakHeights) lines.push({ text: `${Math.round(p.ele).toLocaleString()} m`, bold: false });
    if (!lines.length) return { x: p.x, y: p.y, label: null };

    const bw = Math.max(...lines.map((l) => textWidth(l.text, l.bold)));
    const bh = lines.length * LINE_HEIGHT;
    const midY = p.y - 4.5; // vertical centre of the marker
    const candidates = [
      { anchor: "middle", x0: p.x - bw / 2, y0: p.y + LABEL_GAP }, // below
      { anchor: "middle", x0: p.x - bw / 2, y0: p.y - 9 - LABEL_GAP - bh }, // above
      { anchor: "start", x0: p.x + 5.5 + LABEL_GAP, y0: midY - bh / 2 }, // right
      { anchor: "end", x0: p.x - 5.5 - LABEL_GAP - bw, y0: midY - bh / 2 }, // left
    ];
    for (const c of candidates) {
      const box = { x0: c.x0, x1: c.x0 + bw, y0: c.y0, y1: c.y0 + bh };
      if (box.x0 < 0 || box.y0 < 0 || box.x1 > w || box.y1 > h) continue;
      if (taken.some((t) => t !== markers[peaks.indexOf(p)] && overlaps(box, t))) continue;
      taken.push(box);
      const tx = c.anchor === "middle" ? box.x0 + bw / 2 : c.anchor === "start" ? box.x0 : box.x1;
      return { x: p.x, y: p.y, label: { lines, anchor: c.anchor, tx, ty: box.y0 + ASCENT } };
    }
    return { x: p.x, y: p.y, label: null };
  });
}
