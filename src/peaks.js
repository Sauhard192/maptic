// Mountain peaks.
// Named peaks come from OpenStreetMap through Nominatim's search, limited
// to the area (natural=peak). If that fails, summits are found in the
// elevation grid itself, so peaks still show (with heights, without names).

const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
const PAGE_SIZE = 40; // Nominatim's maximum per request
const MAX_PAGES = 8; // up to 320 peaks; pages are a second apart (Nominatim policy)
const PAGE_GAP_MS = 1100; // Nominatim asks for at most one request per second
const PAGE_WAIT_MS = 15000; // a page that takes longer has failed

// OSM "ele" is usually metres ("8848.86"), sometimes "8848 m" or feet ("29029 ft").
function parseEle(raw) {
  if (!raw) return null;
  const m = String(raw).replace(",", ".").match(/-?\d+(\.\d+)?/);
  if (!m) return null;
  const v = Number(m[0]);
  return /ft|feet|'/.test(raw) ? v * 0.3048 : v;
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });

// One page of results; gives up when the search stops or the service hangs.
async function fetchPage(url, signal) {
  const page = new AbortController();
  const stop = () => page.abort(signal.reason);
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop, { once: true });
  const late = setTimeout(() => page.abort(new Error("Peak search took too long")), PAGE_WAIT_MS);
  try {
    const res = await fetch(url, { signal: page.signal, headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`Peak search failed (${res.status})`);
    return await res.json();
  } finally {
    clearTimeout(late);
    signal?.removeEventListener("abort", stop);
  }
}

/** Named OSM peaks in the area: [{ id, name, ele (m or null), lon, lat }].
    onPage(peaks so far) is called while there's more to come. */
export async function fetchPeaks(bounds, signal, onPage) {
  const { west, south, east, north } = bounds;
  const seen = new Set();
  const peaks = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    if (page) await sleep(PAGE_GAP_MS, signal);
    const params = new URLSearchParams({
      q: "[natural=peak]",
      format: "jsonv2",
      limit: String(PAGE_SIZE),
      extratags: "1",
      bounded: "1",
      viewbox: `${west},${north},${east},${south}`,
      "accept-language": "en",
    });
    if (seen.size) params.set("exclude_place_ids", [...seen].join(","));
    const results = await fetchPage(`${NOMINATIM_URL}?${params}`, signal);
    for (const r of results) {
      seen.add(r.place_id);
      if (r.category !== "natural") continue;
      peaks.push({
        id: r.osm_id ?? r.place_id,
        name: r.name || null,
        ele: parseEle(r.extratags?.ele),
        lon: Number(r.lon),
        lat: Number(r.lat),
      });
    }
    if (results.length < PAGE_SIZE) break;
    if (page < MAX_PAGES - 1) onPage?.([...peaks]);
  }
  return peaks;
}

/**
 * Summits found in the elevation grid: cells that are the highest within a
 * window around them. Returns up to `limit` of the highest, in grid
 * coordinates: [{ gx, gy, ele }].
 */
export function findSummits(values, W, H, limit = 60) {
  const R = Math.max(4, Math.round(Math.min(W, H) / 24));
  // Separable sliding-window maximum: rows, then columns.
  const rowMax = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let m = -Infinity;
      for (let k = Math.max(0, x - R); k <= Math.min(W - 1, x + R); k++) m = Math.max(m, values[y * W + k]);
      rowMax[y * W + x] = m;
    }
  }
  const summits = [];
  for (let y = R; y < H - R; y++) {
    for (let x = R; x < W - R; x++) {
      const v = values[y * W + x];
      if (v !== rowMax[y * W + x]) continue;
      let isMax = true;
      for (let k = y - R; k <= y + R && isMax; k++) if (rowMax[k * W + x] > v) isMax = false;
      if (isMax) summits.push({ gx: x, gy: y, ele: v });
    }
  }
  summits.sort((a, b) => b.ele - a.ele);
  // Flat tops can give neighbouring cells the same height: keep one.
  const kept = [];
  for (const s of summits) {
    if (kept.every((k) => Math.abs(k.gx - s.gx) > R || Math.abs(k.gy - s.gy) > R)) kept.push(s);
    if (kept.length >= limit) break;
  }
  return kept;
}
