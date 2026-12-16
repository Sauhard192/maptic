// Elevation from open Terrarium tiles (Mapzen/Tilezen terrain on AWS Open Data).
// Each pixel encodes metres as (R * 256 + G + B / 256) - 32768.

export const TERRARIUM_URL =
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";
const TILE_SIZE = 256;
const MAX_ZOOM = 15;
const MAX_TILES = 144;

// Web Mercator in unit space (0..1 across the world).
export const lonToX = (lon) => (lon + 180) / 360;
export const latToY = (lat) => {
  const s = Math.sin((lat * Math.PI) / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
};
export const xToLon = (x) => x * 360 - 180;
export const yToLat = (y) => (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;

// Picks the tile zoom whose pixels best match the requested grid size,
// stepping down while the selection would need too many tiles.
function pickZoom(x0, x1, y0, y1, targetSize) {
  const span = Math.max(x1 - x0, y1 - y0);
  let z = Math.round(Math.log2(targetSize / (span * TILE_SIZE)));
  z = Math.max(0, Math.min(MAX_ZOOM, z));
  const tileCount = (zoom) => {
    const n = 2 ** zoom;
    const cols = Math.floor(x1 * n) - Math.floor(x0 * n) + 1;
    const rows = Math.floor(y1 * n) - Math.floor(y0 * n) + 1;
    return cols * rows;
  };
  while (z > 0 && tileCount(z) > MAX_TILES) z--;
  return z;
}

async function loadTile(z, x, y, signal) {
  const n = 2 ** z;
  const wx = ((x % n) + n) % n;
  const url = TERRARIUM_URL.replace("{z}", z).replace("{x}", wx).replace("{y}", y);
  const res = await fetch(url, { signal, mode: "cors" });
  if (!res.ok) throw new Error(`Elevation tile ${z}/${wx}/${y} failed (${res.status})`);
  return createImageBitmap(await res.blob());
}

/**
 * Loads an elevation grid covering bounds {west, south, east, north}.
 * Returns values (Float32Array, row-major, metres) plus the mapping from
 * grid cells back to Web Mercator so contours can be placed on the map.
 * onProgress(done, total) reports tiles as they arrive.
 */
export async function loadElevation(bounds, targetSize, signal, onProgress) {
  const x0 = lonToX(bounds.west);
  const x1 = lonToX(bounds.east);
  const y0 = latToY(bounds.north);
  const y1 = latToY(bounds.south);
  const z = pickZoom(x0, x1, y0, y1, targetSize);
  const scale = TILE_SIZE * 2 ** z;

  const px0 = Math.floor(x0 * scale);
  const py0 = Math.floor(y0 * scale);
  const px1 = Math.max(px0 + 2, Math.ceil(x1 * scale));
  const py1 = Math.max(py0 + 2, Math.ceil(y1 * scale));
  const W = px1 - px0;
  const H = py1 - py0;

  const canvas = new OffscreenCanvas(W, H);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const maxTile = 2 ** z - 1;
  const jobs = [];
  for (let ty = Math.floor(py0 / TILE_SIZE); ty <= Math.floor((py1 - 1) / TILE_SIZE); ty++) {
    if (ty < 0 || ty > maxTile) continue;
    for (let tx = Math.floor(px0 / TILE_SIZE); tx <= Math.floor((px1 - 1) / TILE_SIZE); tx++) {
      jobs.push(
        loadTile(z, tx, ty, signal).then((img) => {
          ctx.drawImage(img, tx * TILE_SIZE - px0, ty * TILE_SIZE - py0);
          img.close();
        }),
      );
    }
  }
  let done = 0;
  onProgress?.(0, jobs.length);
  await Promise.all(jobs.map((j) => j.then(() => onProgress?.(++done, jobs.length))));

  const rgba = ctx.getImageData(0, 0, W, H).data;
  const values = new Float32Array(W * H);
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const p = i * 4;
    const v = rgba[p] * 256 + rgba[p + 1] + rgba[p + 2] / 256 - 32768;
    values[i] = v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { values, W, H, z, px0, py0, scale, min, max };
}

// Grid coordinates (cell centres at integer + 0) to [lon, lat].
export function gridToLngLat(grid, gx, gy) {
  return [xToLon((grid.px0 + gx + 0.5) / grid.scale), yToLat((grid.py0 + gy + 0.5) / grid.scale)];
}

// Elevation at [lon, lat] from the grid (nearest cell), or null outside it.
export function sampleGrid(grid, values, lon, lat) {
  const gx = Math.round(lonToX(lon) * grid.scale - grid.px0 - 0.5);
  const gy = Math.round(latToY(lat) * grid.scale - grid.py0 - 0.5);
  if (gx < 0 || gy < 0 || gx >= grid.W || gy >= grid.H) return null;
  return values[gy * grid.W + gx];
}
