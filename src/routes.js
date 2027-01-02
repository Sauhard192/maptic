// Route files: GPX, KML, GeoJSON and TCX, read in the browser (no libraries).
// A route is one or more segments of [lon, lat, ele | null] points, plus any
// waypoints the file carries.

export const ROUTE_EXTENSIONS = [".gpx", ".kml", ".geojson", ".json", ".tcx"];
export const isRouteFile = (file) => ROUTE_EXTENSIONS.some((ext) => file.name.toLowerCase().endsWith(ext));

const num = (v) => (v == null || v === "" ? null : Number.isFinite(+v) ? +v : null);

// Children by local name, so namespaced tags (gpx:trkpt, gx:coord) match too.
const all = (root, name) => [...root.getElementsByTagNameNS("*", name)];
const text = (el, name) => all(el, name)[0]?.textContent?.trim() || "";

function parseXml(source) {
  const doc = new DOMParser().parseFromString(source, "application/xml");
  if (doc.getElementsByTagName("parsererror").length) throw new Error("That file isn't valid XML");
  return doc;
}

function fromGpx(doc) {
  const segments = [];
  for (const seg of all(doc, "trkseg")) {
    segments.push(all(seg, "trkpt").map((p) => [num(p.getAttribute("lon")), num(p.getAttribute("lat")), num(text(p, "ele"))]));
  }
  for (const rte of all(doc, "rte")) {
    segments.push(all(rte, "rtept").map((p) => [num(p.getAttribute("lon")), num(p.getAttribute("lat")), num(text(p, "ele"))]));
  }
  const waypoints = all(doc, "wpt").map((p) => ({ lon: num(p.getAttribute("lon")), lat: num(p.getAttribute("lat")), name: text(p, "name") }));
  const name = text(all(doc, "trk")[0] ?? doc, "name") || text(all(doc, "metadata")[0] ?? doc, "name");
  return { name, segments, waypoints };
}

function fromKml(doc) {
  const segments = [];
  const coords = (s) => s.trim().split(/\s+/).map((c) => c.split(",").map(num)).map(([lon, lat, ele]) => [lon, lat, ele ?? null]);
  for (const ls of all(doc, "LineString")) segments.push(coords(text(ls, "coordinates")));
  // Google's gx:Track: "lon lat ele" per gx:coord.
  for (const tr of all(doc, "Track")) {
    segments.push(all(tr, "coord").map((c) => c.textContent.trim().split(/\s+/).map(num)).map(([lon, lat, ele]) => [lon, lat, ele ?? null]));
  }
  const waypoints = [];
  for (const pm of all(doc, "Placemark")) {
    const pt = all(pm, "Point")[0];
    if (!pt) continue;
    const [c] = coords(text(pt, "coordinates"));
    if (c) waypoints.push({ lon: c[0], lat: c[1], name: text(pm, "name") });
  }
  return { name: text(all(doc, "Document")[0] ?? doc, "name"), segments, waypoints };
}

function fromTcx(doc) {
  const segments = [];
  for (const track of all(doc, "Track")) {
    segments.push(all(track, "Trackpoint")
      .filter((p) => all(p, "Position").length)
      .map((p) => [num(text(p, "LongitudeDegrees")), num(text(p, "LatitudeDegrees")), num(text(p, "AltitudeMeters"))]));
  }
  // Courses carry their points the same way.
  const name = text(all(doc, "Course")[0] ?? doc, "Name") || text(all(doc, "Activity")[0] ?? doc, "Id");
  return { name, segments, waypoints: [] };
}

function fromGeoJson(json) {
  const segments = [];
  const waypoints = [];
  let lineName = "";
  const pt = (c) => [num(c[0]), num(c[1]), num(c[2])];
  const visit = (geom, props = {}) => {
    if (!geom) return;
    if (/LineString/.test(geom.type)) lineName ||= props.name ?? props.title ?? "";
    if (geom.type === "LineString") segments.push(geom.coordinates.map(pt));
    else if (geom.type === "MultiLineString") for (const l of geom.coordinates) segments.push(l.map(pt));
    else if (geom.type === "Point") waypoints.push({ lon: num(geom.coordinates[0]), lat: num(geom.coordinates[1]), name: props.name ?? props.title ?? "" });
    else if (geom.type === "GeometryCollection") for (const g of geom.geometries) visit(g, props);
  };
  if (json.type === "FeatureCollection") for (const f of json.features ?? []) visit(f.geometry, f.properties ?? {});
  else if (json.type === "Feature") visit(json.geometry, json.properties ?? {});
  else visit(json);
  return { name: lineName || json.name || json.properties?.name || "", segments, waypoints };
}

/** Reads a route file. Throws with a readable message when it has no route. */
export function parseRouteFile(source, fileName = "") {
  const lower = fileName.toLowerCase();
  let out;
  if (lower.endsWith(".geojson") || lower.endsWith(".json") || /^\s*[{[]/.test(source)) {
    let json;
    try { json = JSON.parse(source); } catch { throw new Error("That file isn't valid GeoJSON"); }
    out = fromGeoJson(json);
  } else {
    const doc = parseXml(source);
    const root = doc.documentElement.localName;
    out = root === "kml" ? fromKml(doc) : root === "TrainingCenterDatabase" ? fromTcx(doc) : fromGpx(doc);
  }
  const ok = (p) => Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[1]) <= 90 && Math.abs(p[0]) <= 180;
  const segments = out.segments.map((s) => s.filter(ok)).filter((s) => s.length > 1);
  if (!segments.length) throw new Error("No route found in that file");
  const waypoints = out.waypoints.filter((w) => Number.isFinite(w.lon) && Number.isFinite(w.lat));
  const fallback = fileName.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
  return { name: out.name || fallback || "Route", segments: segments.map(simplify), waypoints, stats: routeStats(segments) };
}

/* ---------- Stats ---------- */
const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
function metres(a, b) {
  const dLat = rad(b[1] - a[1]);
  const dLon = rad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
// Recorded heights jitter by a few metres from point to point, and adding
// every jump up makes the climb far too big. Each height becomes the average
// of the SPAN around it (by distance, so dense and sparse tracks agree).
const SPAN = 120; // metres
/** at: distance along at each point; heights: same length. */
export function smoothHeights(at, heights) {
  // Area under the height line up to each point, so any stretch averages fast.
  const sum = [0];
  for (let i = 1; i < at.length; i++) sum.push(sum[i - 1] + ((heights[i] + heights[i - 1]) / 2) * (at[i] - at[i - 1]));
  let j = 0;
  const upTo = (d) => {
    while (j < at.length - 2 && at[j + 1] < d) j++;
    while (j > 0 && at[j] > d) j--;
    const len = at[j + 1] - at[j];
    const k = len ? (d - at[j]) / len : 0;
    const h = heights[j] + (heights[j + 1] - heights[j]) * k;
    return sum[j] + ((heights[j] + h) / 2) * (d - at[j]);
  };
  const end = at.at(-1);
  return heights.map((h, i) => {
    // The same reach both ways, shorter near the ends: they keep their height.
    const r = Math.min(SPAN / 2, at[i] - at[0], end - at[i]);
    return r > 0 && at.length > 2 ? (upTo(at[i] + r) - upTo(at[i] - r)) / (2 * r) : h;
  });
}

/** Climb and descent: heights smoothed, and wiggles under 5 m ignored. */
export function climbStats(segments) {
  let ascent = 0;
  let descent = 0;
  for (const s of segments) {
    const at = [];
    const heights = [];
    let d = 0;
    for (let i = 0; i < s.length; i++) {
      if (i) d += metres(s[i - 1], s[i]);
      if (s[i][2] == null) continue;
      at.push(d);
      heights.push(s[i][2]);
    }
    let ref = null; // last height counted
    for (const e of smoothHeights(at, heights)) {
      if (ref == null) ref = e;
      else if (e - ref >= 5) { ascent += e - ref; ref = e; }
      else if (ref - e >= 5) { descent += ref - e; ref = e; }
    }
  }
  return { ascent, descent, smooth: true };
}

/** Distance, climb and descent, lowest and highest point. */
export function routeStats(segments) {
  let distance = 0;
  let min = Infinity;
  let max = -Infinity;
  for (const s of segments) {
    for (let i = 0; i < s.length; i++) {
      if (i) distance += metres(s[i - 1], s[i]);
      const e = s[i][2];
      if (e == null) continue;
      min = Math.min(min, e);
      max = Math.max(max, e);
    }
  }
  return min <= max ? { distance, ...climbStats(segments), min, max } : { distance };
}

export function routeBounds(segments) {
  const b = { west: Infinity, east: -Infinity, south: Infinity, north: -Infinity };
  for (const s of segments) for (const [lon, lat] of s) {
    b.west = Math.min(b.west, lon);
    b.east = Math.max(b.east, lon);
    b.south = Math.min(b.south, lat);
    b.north = Math.max(b.north, lat);
  }
  return b;
}

/* ---------- Simplify ----------
   Douglas–Peucker in metres, about 2 m, then coarser until a segment has at
   most 4000 points, so long tracks stay light to save and draw. */
function simplify(points) {
  let tol = 2;
  let out = dp(points, tol);
  while (out.length > 4000) out = dp(points, (tol *= 2));
  return out.map(([lon, lat, ele]) => [+lon.toFixed(6), +lat.toFixed(6), ele == null ? null : Math.round(ele * 10) / 10]);
}
function dp(points, tol) {
  const lat0 = rad(points[0][1]);
  const k = Math.cos(lat0);
  const xy = points.map(([lon, lat]) => [rad(lon) * k * R, rad(lat) * R]);
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = xy[a];
    const [bx, by] = xy[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy || 1e-12;
    let far = -1;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const t = Math.max(0, Math.min(1, ((xy[i][0] - ax) * dx + (xy[i][1] - ay) * dy) / len2));
      const d = Math.hypot(xy[i][0] - ax - t * dx, xy[i][1] - ay - t * dy);
      if (d > far) { far = d; at = i; }
    }
    if (far > tol) {
      keep[at] = 1;
      stack.push([a, at], [at, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

/* ---------- Text ---------- */
export function formatDistance(m) {
  return m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} km`;
}
