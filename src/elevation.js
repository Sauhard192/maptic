// Elevation tiles, Terrarium-encoded: each pixel is metres as
// (R * 256 + G + B / 256) - 32768.
//
// Mapterhorn comes first: Copernicus GLO-30 worldwide, plus national laser
// scans down to ~1 m where countries publish them, with far fewer voids on
// steep mountains. Where it has no tile at a zoom, the nearest coarser tile
// is resampled. The older Mapzen tiles (SRTM-based) are the backup when
// Mapterhorn can't be reached.

// Mapzen tiles stay on the 2D map's hill shading.
export const TERRARIUM_URL =
  "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";

const SOURCES = [
  { name: "mapterhorn", url: "https://tiles.mapterhorn.com/{z}/{x}/{y}.webp", tile: 512, maxZoom: 17, maxTiles: 36 },
  { name: "mapzen", url: TERRARIUM_URL, tile: 256, maxZoom: 15, maxTiles: 144 },
];
// How many zoom levels up to look for a coarser tile before giving up.
const MAX_STEPS_UP = 6;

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
function pickZoom(src, x0, x1, y0, y1, targetSize) {
  const span = Math.max(x1 - x0, y1 - y0);
  let z = Math.round(Math.log2(targetSize / (span * src.tile)));
  z = Math.max(0, Math.min(src.maxZoom, z));
  const tileCount = (zoom) => {
    const n = 2 ** zoom;
    const cols = Math.floor(x1 * n) - Math.floor(x0 * n) + 1;
    const rows = Math.floor(y1 * n) - Math.floor(y0 * n) + 1;
    return cols * rows;
  };
  while (z > 0 && tileCount(z) > src.maxTiles) z--;
  return z;
}

class Missing extends Error {}

// One canvas for reading every tile: a new one each can run a phone out of
// memory. Drawing and reading happen in one go, so tiles don't mix.
let reader = null;
function readPixels(img, size) {
  if (reader?.canvas.width !== size) reader = new OffscreenCanvas(size, size).getContext("2d", { willReadFrequently: true });
  reader.globalCompositeOperation = "copy"; // replaces the tile before, clear pixels too
  reader.drawImage(img, 0, 0, size, size);
  return reader.getImageData(0, 0, size, size).data;
}

// One tile decoded to metres, or Missing when the source has no tile there.
// Colours are read exactly as stored (no colour-profile correction), since
// they encode numbers.
async function fetchHeights(src, z, x, y, signal) {
  const n = 2 ** z;
  const wx = ((x % n) + n) % n;
  const url = src.url.replace("{z}", z).replace("{x}", wx).replace("{y}", y);
  const res = await fetch(url, { signal, mode: "cors" });
  if (res.status === 404) throw new Missing();
  if (!res.ok) throw new Error(`Elevation tile ${z}/${wx}/${y} failed (${res.status})`);
  const img = await createImageBitmap(await res.blob(), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  const size = src.tile;
  const rgba = readPixels(img, size);
  img.close();
  const out = new Float32Array(size * size);
  for (let i = 0; i < out.length; i++) {
    const p = i * 4;
    out[i] = rgba[p] * 256 + rgba[p + 1] + rgba[p + 2] / 256 - 32768;
  }
  return out;
}

// Heights for tile (z, x, y): its own, or the part of the nearest coarser
// tile that covers it, resampled bilinearly to full size.
async function tileHeights(src, z, x, y, signal, cache) {
  const get = (zz, xx, yy) => {
    const key = `${zz}/${xx}/${yy}`;
    if (!cache.has(key)) cache.set(key, fetchHeights(src, zz, xx, yy, signal));
    return cache.get(key);
  };
  for (let up = 0; up <= Math.min(MAX_STEPS_UP, z); up++) {
    let parent;
    try {
      parent = await get(z - up, x >> up, y >> up);
    } catch (err) {
      if (err instanceof Missing) continue;
      throw err;
    }
    if (up === 0) return parent;
    const T = src.tile;
    const k = 2 ** up;
    // Where this tile starts inside the parent, in parent pixels.
    const ox = (x - (x >> up) * k) * (T / k);
    const oy = (y - (y >> up) * k) * (T / k);
    // Bicubic (Catmull-Rom): smooth slopes across the parent's cells, where
    // straight-line blending would leave flat patches with kinks between
    // them that show up in shading and dither.
    const out = new Float32Array(T * T);
    const clampT = (v) => (v < 0 ? 0 : v > T - 1 ? T - 1 : v);
    const wx = new Float32Array(4);
    const wy = new Float32Array(4);
    const weights = (f, w) => {
      const f2 = f * f, f3 = f2 * f;
      w[0] = -0.5 * f3 + f2 - 0.5 * f;
      w[1] = 1.5 * f3 - 2.5 * f2 + 1;
      w[2] = -1.5 * f3 + 2 * f2 + 0.5 * f;
      w[3] = 0.5 * f3 - 0.5 * f2;
    };
    for (let j = 0; j < T; j++) {
      const py = clampT(oy + (j + 0.5) / k - 0.5);
      const y0 = Math.floor(py);
      weights(py - y0, wy);
      for (let i = 0; i < T; i++) {
        const px = clampT(ox + (i + 0.5) / k - 0.5);
        const x0 = Math.floor(px);
        weights(px - x0, wx);
        let sum = 0;
        for (let m = 0; m < 4; m++) {
          const row = clampT(y0 - 1 + m) * T;
          let r = 0;
          for (let n = 0; n < 4; n++) r += parent[row + clampT(x0 - 1 + n)] * wx[n];
          sum += r * wy[m];
        }
        out[j * T + i] = sum;
      }
    }
    return out;
  }
  throw new Error(`No elevation data near tile ${z}/${x}/${y}`);
}

async function loadFrom(src, bounds, targetSize, signal, onProgress) {
  const x0 = lonToX(bounds.west);
  const x1 = lonToX(bounds.east);
  const y0 = latToY(bounds.north);
  const y1 = latToY(bounds.south);
  const z = pickZoom(src, x0, x1, y0, y1, targetSize);
  const T = src.tile;
  const scale = T * 2 ** z;

  const px0 = Math.floor(x0 * scale);
  const py0 = Math.floor(y0 * scale);
  const px1 = Math.max(px0 + 2, Math.ceil(x1 * scale));
  const py1 = Math.max(py0 + 2, Math.ceil(y1 * scale));
  const W = px1 - px0;
  const H = py1 - py0;
  const values = new Float32Array(W * H);

  const maxTile = 2 ** z - 1;
  const cache = new Map();
  const jobs = [];
  for (let ty = Math.floor(py0 / T); ty <= Math.floor((py1 - 1) / T); ty++) {
    if (ty < 0 || ty > maxTile) continue;
    for (let tx = Math.floor(px0 / T); tx <= Math.floor((px1 - 1) / T); tx++) {
      jobs.push(
        tileHeights(src, z, tx, ty, signal, cache).then((h) => {
          // Copy the part of this tile that falls inside the grid.
          const gx0 = Math.max(0, tx * T - px0), gx1 = Math.min(W, (tx + 1) * T - px0);
          const gy0 = Math.max(0, ty * T - py0), gy1 = Math.min(H, (ty + 1) * T - py0);
          for (let gy = gy0; gy < gy1; gy++) {
            const row = (gy + py0 - ty * T) * T - tx * T + px0;
            for (let gx = gx0; gx < gx1; gx++) values[gy * W + gx] = h[row + gx];
          }
        }),
      );
    }
  }
  let done = 0;
  onProgress?.(0, jobs.length);
  await Promise.all(jobs.map((j) => j.then(() => onProgress?.(++done, jobs.length))));

  const lat = yToLat((py0 + py1) / 2 / scale);
  const cellMetres = (40075016 * Math.cos((lat * Math.PI) / 180)) / scale;
  const repaired = fillPitsAndSpikes(values, W, H, cellMetres);

  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    if (values[i] < min) min = values[i];
    if (values[i] > max) max = values[i];
  }
  return { values, W, H, z, px0, py0, scale, min, max, source: src.name, repaired };
}

/**
 * Loads an elevation grid covering bounds {west, south, east, north}.
 * Returns values (Float32Array, row-major, metres) plus the mapping from
 * grid cells back to Web Mercator so contours can be placed on the map.
 * onProgress(done, total) reports tiles as they arrive.
 */
export async function loadElevation(bounds, targetSize, signal, onProgress) {
  let lastError;
  for (const src of SOURCES) {
    try {
      return await loadFrom(src, bounds, targetSize, signal, onProgress);
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = err;
      console.warn(`Elevation from ${src.name} failed, trying the next source`, err);
    }
  }
  throw lastError;
}

/**
 * Data voids and glitches show up as pits (or spikes) far off from the land
 * around them. A cell further than the slope could explain from the middle
 * value of its 5 × 5 patch is replaced by that value. The allowance grows
 * with cell size, so real peaks and gorges in coarse grids are left alone.
 * Returns how many cells were changed.
 */
export function fillPitsAndSpikes(values, W, H, cellMetres) {
  if (W < 5 || H < 5) return 0;
  const limit = 100 + 3 * cellMetres;
  const src = values.slice();
  const patch = new Float32Array(25);
  let changed = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const c = src[i];
      // Cheap first look: the mean of the 8 neighbours.
      let sum = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if ((dx || dy) && xx >= 0 && xx < W) { sum += src[yy * W + xx]; n++; }
        }
      }
      if (Math.abs(c - sum / n) <= limit * 0.3) continue;
      // Closer look: the middle value of the 5 × 5 patch (clamped at edges).
      let k = 0;
      for (let dy = -2; dy <= 2; dy++) {
        const yy = Math.min(H - 1, Math.max(0, y + dy));
        for (let dx = -2; dx <= 2; dx++) {
          const xx = Math.min(W - 1, Math.max(0, x + dx));
          patch[k++] = src[yy * W + xx];
        }
      }
      patch.sort();
      const mid = patch[12];
      if (Math.abs(c - mid) > limit) { values[i] = mid; changed++; }
    }
  }
  return changed;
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
