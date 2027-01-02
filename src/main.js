import { mapArt } from "./map-art.js";
import * as maplibregl from "maplibre-gl";
// MapLibre finds its worker next to its own file, which a bundled build
// moves; ship the worker as an asset and point MapLibre at it.
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
maplibregl.setWorkerUrl(maplibreWorkerUrl);
import "maplibre-gl/dist/maplibre-gl.css";
import "./styles.css";
import { GRADIENTS, DEFAULT_GRADIENT, cleanStops, colourAt, gradientCss, gradientKey } from "./gradient.js";
import { createColourPicker, toHex, SAVE_ICON, REMOVE_ICON } from "./colour-picker.js";
import { loadElevation, gridToLngLat, sampleGrid, lonToX, latToY, TERRARIUM_URL, xToLon, yToLat } from "./elevation.js";
import { fetchPeaks, findSummits } from "./peaks.js";
import { smoothGrid, traceContours, countLevels } from "./contours.js";
import { attachOverlayScrollbar } from "./overlay-scrollbar.js";
import { exportSvg, exportPng, exportGeoJson, download, buildSvg } from "./export.js";
import { createSelect, initTooltips, INFO_ICON } from "./ui.js";
import { recent } from "./recent.js";
import { compositions } from "./compositions.js";
import { ICONS, PIN_COLOURS, iconUrl, readIconFile, parseCoordinates } from "./pins.js";
import { parseRouteFile, isRouteFile, routeBounds, climbStats, formatDistance } from "./routes.js";
import { createFlyover } from "./flyover.js";
import { PHONE, PHONE_SIDE } from "./phone.js";

// Phones crash on more: they have far less memory for the lines.
const MAX_LEVELS = matchMedia("(pointer: coarse)").matches ? 400 : 1500;
const DENSE_LEVELS = 250;
// Cells across, at most, when a wide area is read more finely (see detailFor).
const MAX_DETAIL = matchMedia("(pointer: coarse)").matches ? 900 : 1600;
// Auto spacing: the smallest of these that keeps the levels near this count.
const NICE_INTERVALS = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000];
const AUTO_TARGET_LEVELS = 25;
const SMOOTHING_NAMES = ["Off", "Low", "Medium", "High", "Max"];

/* ---------- State ---------- */
// Document state: what the contours are made from.
const settings = {
  detail: 600,
  interval: "auto", // "auto", "custom" or metres
  customInterval: 10,
  indexEvery: 0, // bold (index) lines: off by default
  smoothing: 1,
  labels: true,
  byHeight: false,
  color: "#7a3e12",
  width: 1,
  indexWidth: 2.25,
  basemap: "muted",
  hillshade: false,
  peaks: true,
  peakNames: true,
  peakHeights: true,
  pinHeights: true,
  peakMin: null, // metres; null = lowest in the area
  peakMax: null,
  sceneColours: true, // the flat map (on the map and in export) takes the scene's line colour
  mapContours: true, // contours drawn on the map, to look around
};
const DEFAULTS = structuredClone(settings);
let flyover = null; // following a route in 3D (made with the routes, below)
let pendingArea = null; // restored area, waiting for the map to load
// UI / working state.
const ui = {
  tool: "pan",
  area: null, // { west, south, east, north }
  grid: null, // raw elevation grid
  smoothed: null,
  smoothedPasses: -1,
  result: null, // { grid, levels: [{ level, lines, index }] }
  geojson: null,
  loadId: 0,
  abort: null,
  // Peaks for the current area: { key, list: [{ id, name, ele, lon, lat }] }
  peaks: null,
  peaksAbort: null,
};

const $ = (sel) => document.querySelector(sel);
const stage = $(".stage");

/* ---------- Map ---------- */
const map = new maplibregl.Map({
  container: "map",
  center: [86.925, 27.988],
  zoom: 11,
  attributionControl: { compact: true },
  pixelRatio: Math.min(2, window.devicePixelRatio || 1), // 3x phones: no sharper to the eye, twice the memory
  style: {
    version: 8,
    glyphs: "https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf",
    sources: {
      osm: {
        type: "raster",
        tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
        tileSize: 256,
        maxzoom: 19,
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      },
      dem: {
        type: "raster-dem",
        tiles: [TERRARIUM_URL],
        encoding: "terrarium",
        tileSize: 256,
        maxzoom: 15,
        attribution: 'Elevation: <a href="https://mapterhorn.com/attribution">Mapterhorn and its sources</a>, Mapzen Terrain Tiles',
      },
    },
    layers: [
      { id: "bg", type: "background", paint: { "background-color": "#f8f9fb" } },
      { id: "osm", type: "raster", source: "osm" },
      {
        id: "hillshade",
        type: "hillshade",
        source: "dem",
        layout: { visibility: "none" },
        paint: { "hillshade-exaggeration": 0.4, "hillshade-shadow-color": "#434a57" },
      },
    ],
  },
});
// Zoom, plus a compass: it shows north and turns the map back to it.
map.addControl(new maplibregl.NavigationControl({ showCompass: true, visualizePitch: true }), "top-right");
map.addControl(new maplibregl.ScaleControl({ unit: "metric" }), "bottom-left");

const empty = { type: "FeatureCollection", features: [] };

map.on("load", () => {
  queueMicrotask(() => {
    if (pendingArea) {
      const area = pendingArea;
      pendingArea = null;
      setArea(area);
    }
  });
  map.addSource("contours", { type: "geojson", data: empty });
  map.addSource("area", { type: "geojson", data: empty });
  map.addLayer({ id: "area-fill", type: "fill", source: "area", paint: { "fill-color": "#2f7bff", "fill-opacity": 0.06 } });
  map.addLayer({
    id: "contour-lines",
    type: "line",
    source: "contours",
    layout: { "line-join": "round", "line-cap": "round" },
  });
  map.addLayer({
    id: "contour-labels",
    type: "symbol",
    source: "contours",
    layout: {
      "symbol-placement": "line",
      "symbol-spacing": 320,
      "text-field": ["concat", ["number-format", ["get", "elev"], {}], " m"], // 8,849 m, as in the scene
      "text-font": ["Open Sans Semibold"],
      "text-size": 11,
      "text-max-angle": 30,
      "text-padding": 8,
    },
    paint: { "text-halo-color": "#ffffff", "text-halo-width": 1.5 },
  });
  // Routes: a white casing under each so it reads on any contour colour.
  map.addSource("routes", { type: "geojson", data: routesGeoJson() });
  map.addLayer({ id: "routes-casing", type: "line", source: "routes", layout: { "line-join": "round", "line-cap": "round" }, paint: { "line-color": "#ffffff", "line-width": ["+", ["get", "width"], 3], "line-opacity": 0.9 } });
  map.addLayer({ id: "routes-solid", type: "line", source: "routes", filter: ["==", ["get", "dashed"], 0], layout: { "line-join": "round", "line-cap": "round" }, paint: { "line-color": ["get", "colour"], "line-width": ["get", "width"] } });
  map.addLayer({ id: "routes-dashed", type: "line", source: "routes", filter: ["==", ["get", "dashed"], 1], layout: { "line-join": "round" }, paint: { "line-color": ["get", "colour"], "line-width": ["get", "width"], "line-dasharray": [3, 2.5] } });
  map.addImage("peak", peakIcon(), { sdf: true, pixelRatio: 2 });
  map.addSource("peaks", { type: "geojson", data: empty });
  map.addLayer({
    id: "peaks",
    type: "symbol",
    source: "peaks",
    layout: {
      "icon-image": "peak",
      "icon-size": 1,
      "icon-allow-overlap": true,
      "icon-anchor": "bottom",
      "text-font": ["Open Sans Semibold"],
      "text-size": 11,
      "text-anchor": "top",
      "text-offset": [0, 0.3],
      "text-optional": true,
      "text-max-width": 10,
      // Taller peaks claim label space first.
      "symbol-sort-key": ["-", 0, ["get", "ele"]],
    },
    paint: {
      "icon-color": "#262a32",
      "icon-halo-color": "#ffffff",
      "icon-halo-width": 1.5,
      "text-color": "#262a32",
      "text-halo-color": "#ffffff",
      "text-halo-width": 1.5,
    },
  });
  map.addLayer({
    id: "area-line",
    type: "line",
    source: "area",
    paint: { "line-color": "#2f7bff", "line-width": 1.5, "line-dasharray": [3, 2] },
  });
  // Anything set before the style finished loading.
  if (ui.area) map.getSource("area").setData(areaPolygon(ui.area));
  mapLinesStale = true;
  syncMapLines();
  applyBasemap();
  applyContourStyle();
  applyPeaks();
});

// Peak marker: a small filled triangle, drawn as an SDF so it takes icon-color.
function peakIcon() {
  const size = 24;
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#000";
  ctx.beginPath();
  ctx.moveTo(size / 2, 3);
  ctx.lineTo(size - 3, size - 4);
  ctx.lineTo(3, size - 4);
  ctx.closePath();
  ctx.fill();
  return ctx.getImageData(0, 0, size, size);
}

/* ---------- Status ---------- */
// A short note at the bottom of the map: notes fade on their own, errors
// and progress stay until the next one.
let mapLinesStale = false; // new contour lines the map hasn't been given
let statusTimer = 0;
// The top bar's main button: needs contours to export, except in Flyover
// without a route, where it adds one.
let canExport = false;
function syncExport(can = canExport) {
  canExport = can;
  $("#export-btn").disabled = !can || (!!flyover?.shown && !flyover.active);
}
let heldStatus = null; // a note posted while the loader is up, shown once it goes
// action: { label, run }, something to press in the note (Undo).
function setStatus(text, state = "idle", action = null) {
  const el = $("#status");
  clearTimeout(statusTimer);
  // The loader and a note never show together: while it's up, notes wait
  // (working notes are dropped; the loader says what's happening). Errors show.
  heldStatus = null;
  if (text && state !== "error" && !$("#loader").hidden) {
    if (state !== "busy") heldStatus = { text, state };
    el.hidden = true;
    return;
  }
  el.dataset.state = state;
  el.querySelector("span").textContent = text;
  const press = el.querySelector(".status-action");
  press.hidden = !action;
  press.textContent = action?.label ?? "";
  press.onclick = action ? () => { el.hidden = true; action.run(); } : null;
  // Notes fade after a moment; errors and progress stay.
  el.hidden = !text;
  if (text && (state === "ready" || state === "idle")) statusTimer = setTimeout(() => { el.hidden = true; }, action ? 8000 : 2500);
  if (text && state === "hint") statusTimer = setTimeout(() => { el.hidden = true; }, 6000);
}

/* ---------- First-time tips ----------
   One short card at the moment a feature becomes useful, pointing at it.
   Each shows once: "Got it", using the feature, or carrying on with something
   else puts it away. It never opens over a panel. */
const tips = (() => {
  const viewNow = () => document.querySelector(".app").dataset.view;
  const key = (k) => `maptic:tip:${k}`;
  const seen = (k) => !!localStorage.getItem(key(k));
  const done = (k) => {
    localStorage.setItem(key(k), "1");
    if (cur?.k === k) close();
  };
  let cur = null; // { k, el, anchor, raf, at }
  const SHEETS = "#export-menu, #help-panel, #saved-panel, #camera-panel, #frame-panel, #more-menu, #layers-menu, #search-results, .colour-picker, .pin-editor, .select-menu, dialog[open]";
  const busy = () => {
    const { sheet, areaMode } = document.querySelector(".app").dataset;
    return (sheet && sheet !== "closed") || areaMode === "on" || [...document.querySelectorAll(SHEETS)].some((e) => e.checkVisibility());
  };
  // The next thing you do puts it away: for good if there was time to read it.
  const moveOn = (e) => {
    if (!cur || (e.target instanceof Node && cur.el.contains(e.target))) return;
    if (performance.now() - cur.at > 1500) done(cur.k);
    else close();
  };
  for (const type of ["pointerdown", "wheel", "keydown"]) window.addEventListener(type, moveOn, { capture: true, passive: true });
  function close() {
    if (!cur) return;
    cancelAnimationFrame(cur.raf);
    cur.el.remove();
    cur = null;
  }
  // Follow the anchor (pins move with the camera); hide while it's out of sight.
  function place() {
    if (!cur) return;
    const { k, el, anchor, side } = cur;
    if (anchor && !anchor.isConnected) { close(); return; }
    const box = anchor ? anchor.getBoundingClientRect() : $("#scene3d").getBoundingClientRect();
    const shown = (k === "draw" || !busy()) && box.width > 0 && (!anchor || anchor.checkVisibility?.({ visibilityProperty: true }) !== false);
    el.style.visibility = shown ? "" : "hidden";
    if (shown) {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      const gap = 10;
      let left;
      let top;
      if (!anchor) { // no anchor: low in the 3D view, centred
        left = box.left + box.width / 2 - w / 2;
        top = box.bottom - h - (matchMedia(PHONE_SIDE).matches ? 12 : 72); // sideways: between the buttons
      } else if ((side === "right" || (box.right < 120 && box.width < 100)) && box.right + gap + w < innerWidth - 8) { // beside it
        left = box.right + gap;
        top = box.top + box.height / 2 - h / 2;
        el.dataset.side = "right";
        el.style.setProperty("--arrow-y", `${Math.round(h / 2)}px`);
      } else {
        left = box.left + box.width / 2 - w / 2;
        const below = side === "below" || (side !== "above" && box.top + box.height / 2 < innerHeight / 2);
        top = below ? box.bottom + gap : box.top - h - gap;
        el.dataset.side = below ? "below" : "above";
        el.style.setProperty("--arrow-x", `${Math.round(box.left + box.width / 2 - Math.max(8, Math.min(left, innerWidth - w - 8)))}px`);
      }
      el.style.left = `${Math.round(Math.max(8, Math.min(left, innerWidth - w - 8)))}px`;
      el.style.top = `${Math.round(Math.max(8, Math.min(top, innerHeight - h - 8)))}px`;
    }
    cur.raf = requestAnimationFrame(place);
  }
  function show(k, text, anchor = null, side = "") {
    if (seen(k) || cur || (busy() && k !== "draw")) return; // one at a time; the other comes up next time
    if (document.getElementById("loading-screen")) { setTimeout(() => show(k, text, anchor, side), 800); return; }
    close();
    const el = document.createElement("div");
    el.className = "tip";
    el.setAttribute("role", "status");
    if (!anchor) el.dataset.side = "none";
    el.innerHTML = `<p></p><button type="button" class="tip-ok">Got it</button>`;
    el.firstElementChild.textContent = text;
    el.lastElementChild.addEventListener("click", (e) => { e.stopPropagation(); done(k); });
    el.addEventListener("pointerdown", (e) => e.stopPropagation()); // leave open menus be
    document.body.append(el);
    cur = { k, el, anchor, side, raf: 0, at: performance.now() };
    place();
  }
  // Pins and peaks arrive a moment after the 3D view opens: look for one a few times.
  let hunt = 0;
  function in3D() {
    if (cur?.k === "area3d") done("area3d");
    else localStorage.setItem(key("area3d"), "1"); // found 3D on their own
    if (seen("fly")) return;
    clearTimeout(hunt);
    let tries = 0;
    const look = () => {
      if (viewNow() !== "3d" || seen("fly")) return;
      const scene = $("#scene3d").getBoundingClientRect();
      const inView = (e) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && !e.closest("[hidden]") && r.left > scene.left + 20 && r.right < scene.right - 20 && r.top > scene.top + 60 && r.bottom < scene.bottom - 60;
      };
      const near = (q) => [...document.querySelectorAll(q)].some(inView);
      const [tap, twice] = matchMedia("(pointer: coarse)").matches ? ["Tap", "double-tap"] : ["Click", "double-click"];
      // What it says depends on what's there, and it stays low, off the land.
      const text = cur || busy() || flyover?.shown ? null
        : near(".pin3d img") ? `${tap} a pin to edit it · ${twice} to go there`
        : near(".peak3d:not(.is-guess) .peak3d-mark") ? `${twice[0].toUpperCase()}${twice.slice(1)} a peak to go there` : null;
      if (text) show("fly", text);
      else if (++tries < 10) hunt = setTimeout(look, 1000);
    };
    hunt = setTimeout(look, 1200);
  }
  return {
    show,
    done,
    in3D,
    areaPicked() {},
    arrived(stage) {
      done("fly");
      if (stage === 2) show("ground", "Drag to look around · zoom out or double-tap to go back up");
      else if (cur?.k === "ground") done("ground"); // went back up, as it said
    },
    // The map opened with nothing picked: point at drawing.
    onMap() {
      if (ui.area) return;
      if (!seen("pick")) localStorage.setItem(key("pick"), "1"); // they followed it here
      setTimeout(() => { if (!ui.area && $("#draw-btn").offsetWidth) show("draw", `${matchMedia("(pointer: coarse)").matches ? "Tap" : "Click"} here, then drag on the map to pick your area`, $("#draw-btn")); }, 400);
    },
    leftView() { clearTimeout(hunt); if (cur && cur.k !== "keep") close(); },
  };
})();

/* ---------- Feature dots ----------
   A small dot on a tool you haven't tried yet, one at a time: it moves on to
   the next once you use it. */
{
  const ids = ["pin3d-btn", "camera-btn", "frame-btn"];
  const k = (id) => `maptic:dot:${id}`;
  const sync = () => {
    const next = ids.find((id) => !localStorage.getItem(k(id)));
    for (const id of ids) document.getElementById(id).classList.toggle("has-dot", id === next);
  };
  for (const id of ids) document.getElementById(id).addEventListener("click", () => { localStorage.setItem(k(id), "1"); sync(); });
  sync();
}

/* ---------- Area selection ---------- */
const handles = ["nw", "ne", "se", "sw"].map((corner) => {
  const el = document.createElement("div");
  el.className = "area-handle";
  el.setAttribute("aria-label", `Resize area (${corner})`);
  const marker = new maplibregl.Marker({ element: el, draggable: true });
  marker.on("dragstart", () => { dragFrom = ui.area; });
  marker.on("drag", () => {
    if (!dragFrom) return;
    const { lng, lat } = marker.getLngLat();
    const a = { ...dragFrom };
    if (corner.includes("n")) a.north = lat; else a.south = lat;
    if (corner.includes("w")) a.west = lng; else a.east = lng;
    if (altHeld) {
      // Alt/Option: all four sides move together, around the middle.
      const mid = areaMiddle(dragFrom);
      const [x, y] = [lonToX(lng), latToY(lat)];
      Object.assign(a, { west: lng, north: lat, east: xToLon(2 * mid.x - x), south: yToLat(2 * mid.y - y) });
    }
    setArea(normalise(a), { regenerate: false });
  });
  marker.on("dragend", () => { dragFrom = null; generate(); });
  return { corner, marker };
});
let dragFrom = null; // the area as the drag began
let altHeld = false;
for (const type of ["keydown", "keyup", "pointerdown", "pointermove"]) {
  window.addEventListener(type, (e) => { altHeld = e.altKey; }, { capture: true, passive: true });
}
window.addEventListener("blur", () => { altHeld = false; });
const areaMiddle = (a) => ({ x: (lonToX(a.west) + lonToX(a.east)) / 2, y: (latToY(a.north) + latToY(a.south)) / 2 });

// Moving the whole area at the same size: by the handle in its middle, or
// with Alt/Option and a drag from anywhere inside it.
const moveHandle = (() => {
  const el = document.createElement("div");
  el.className = "area-move";
  el.setAttribute("aria-label", "Move area");
  if (!matchMedia("(pointer: coarse)").matches) el.dataset.tip = "Drag to move the area. Or hold Alt (⌥) and drag anywhere inside it";
  el.innerHTML = `<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v12M2 8h12M6.25 3.75 8 2l1.75 1.75M6.25 12.25 8 14l1.75-1.75M3.75 6.25 2 8l1.75 1.75M12.25 6.25 14 8l-1.75 1.75" /></svg>`;
  const marker = new maplibregl.Marker({ element: el, draggable: true });
  marker.on("dragstart", () => { dragFrom = ui.area; });
  marker.on("drag", () => {
    if (!dragFrom) return;
    const { lng, lat } = marker.getLngLat();
    const mid = areaMiddle(dragFrom);
    moveArea(dragFrom, lonToX(lng) - mid.x, latToY(lat) - mid.y);
  });
  marker.on("dragend", () => { dragFrom = null; generate(); });
  return marker;
})();
// dx, dy in Web Mercator, so it keeps its size and shape on the map.
function moveArea(from, dx, dy) {
  const box = { x0: lonToX(from.west), x1: lonToX(from.east), y0: latToY(from.north), y1: latToY(from.south) };
  const keep = (d, lo, hi) => Math.max(lo, Math.min(hi, d));
  dy = keep(dy, latToY(85) - box.y0, latToY(-85) - box.y1);
  if (flyover?.route) {
    // In Flyover it stops at the route's edges instead of growing.
    const r = routeRoom(flyover.route);
    dx = keep(dx, Math.min(0, lonToX(r.east) - box.x1), Math.max(0, lonToX(r.west) - box.x0));
    dy = keep(dy, Math.min(0, latToY(r.south) - box.y1), Math.max(0, latToY(r.north) - box.y0));
  }
  setArea({ west: xToLon(box.x0 + dx), east: xToLon(box.x1 + dx), north: yToLat(box.y0 + dy), south: yToLat(box.y1 + dy) }, { regenerate: false });
}
const inArea = ({ lng, lat }) => !!ui.area && lng > ui.area.west && lng < ui.area.east && lat > ui.area.south && lat < ui.area.north;
map.on("mousedown", (e) => {
  if (!e.originalEvent.altKey || e.originalEvent.button !== 0 || ui.tool !== "pan" || !inArea(e.lngLat)) return;
  e.preventDefault(); // the map stays put
  const from = ui.area;
  const [x, y] = [lonToX(e.lngLat.lng), latToY(e.lngLat.lat)];
  let moved = false;
  const move = (ev) => {
    const box = map.getContainer().getBoundingClientRect();
    const p = map.unproject([ev.clientX - box.left, ev.clientY - box.top]);
    moved = true;
    moveArea(from, lonToX(p.lng) - x, latToY(p.lat) - y);
  };
  window.addEventListener("mousemove", move);
  window.addEventListener("mouseup", () => { window.removeEventListener("mousemove", move); if (moved) generate(); }, { once: true });
});
map.on("mousemove", (e) => { map.getCanvas().classList.toggle("can-move-area", e.originalEvent.altKey && ui.tool === "pan" && inArea(e.lngLat)); });
// Zoomed far out, the middle handle would cover the corners.
function syncMoveHandle() {
  if (!ui.area) return;
  const a = map.project([ui.area.west, ui.area.north]);
  const b = map.project([ui.area.east, ui.area.south]);
  moveHandle.getElement().classList.toggle("is-crowded", Math.min(b.x - a.x, b.y - a.y) < 72);
}
map.on("zoom", syncMoveHandle);
map.on("resize", syncMoveHandle);

function normalise(a) {
  return {
    west: Math.min(a.west, a.east),
    east: Math.max(a.west, a.east),
    south: Math.max(-85, Math.min(a.south, a.north)),
    north: Math.min(85, Math.max(a.south, a.north)),
  };
}

function areaPolygon(a) {
  const ring = [[a.west, a.north], [a.east, a.north], [a.east, a.south], [a.west, a.south], [a.west, a.north]];
  return { type: "Feature", geometry: { type: "Polygon", coordinates: [ring] }, properties: {} };
}

// The least area a followed route needs: its bounds and a little around them.
function routeRoom(route) {
  const r = routeBounds(route.segments);
  const mx = Math.max((r.east - r.west) * 0.04, 0.002);
  const my = Math.max((r.north - r.south) * 0.04, 0.0015);
  return { west: r.west - mx, east: r.east + mx, south: r.south - my, north: r.north + my };
}

function setArea(area, { regenerate = true } = {}) {
  const followed = area && flyover?.route;
  if (followed) {
    // In Flyover the area always holds the whole route: it stops at the
    // route's edges, or grows to take it in.
    const b = routeRoom(followed);
    const apart = area.west > b.east || area.east < b.west || area.south > b.north || area.north < b.south;
    if (apart && regenerate && ui.area) {
      setStatus("That area leaves out the route: switch to Poster to map somewhere else", "hint");
      return;
    }
    area = normalise({
      west: Math.min(area.west, b.west), east: Math.max(area.east, b.east),
      south: Math.min(area.south, b.south), north: Math.max(area.north, b.north),
    });
  }
  ui.area = area;
  map.getSource("area")?.setData(area ? areaPolygon(area) : empty);
  for (const { corner, marker } of handles) {
    if (!area) { marker.remove(); continue; }
    const lng = corner.includes("w") ? area.west : area.east;
    const lat = corner.includes("n") ? area.north : area.south;
    marker.setLngLat([lng, lat]);
    if (!marker._map) marker.addTo(map);
  }
  if (area) {
    const mid = areaMiddle(area);
    moveHandle.setLngLat([xToLon(mid.x), yToLat(mid.y)]);
    if (!moveHandle._map) moveHandle.addTo(map);
    syncMoveHandle();
  } else moveHandle.remove();
  $("#clear-area").hidden = !area;
  if (area) { tips.done("pick"); tips.done("draw"); tips.areaPicked(); }
  saveState();
  if (regenerate) generate();
}

function areaSize(a) {
  const midLat = ((a.north + a.south) / 2) * (Math.PI / 180);
  const w = (a.east - a.west) * 111.32 * Math.cos(midLat);
  const h = (a.north - a.south) * 110.57;
  const fmt = (km) => (km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(km < 10 ? 1 : 0)} km`);
  return `${fmt(w)} × ${fmt(h)}`;
}

let drag = null;
function startDraw(e) {
  if (ui.tool !== "select") return;
  e.preventDefault();
  drag = { start: e.lngLat };
}
function moveDraw(e) {
  if (!drag) return;
  const a = drag.start;
  const b = e.lngLat;
  setArea(normalise({ west: a.lng, east: b.lng, north: a.lat, south: b.lat }), { regenerate: false });
}
function endDraw(e) {
  if (!drag) return;
  const start = drag.start;
  drag = null;
  const p0 = map.project(start);
  const p1 = e.lngLat ? map.project(e.lngLat) : p0;
  if (Math.abs(p0.x - p1.x) < 8 || Math.abs(p0.y - p1.y) < 8) {
    // A click, not a drag: keep whatever area there was before.
    setArea(ui.lastArea ?? null, { regenerate: false });
    return;
  }
  setTool("pan");
  generate();
}
map.on("mousedown", (e) => { ui.lastArea = ui.area; startDraw(e); });
map.on("touchstart", (e) => { if (e.points.length === 1) { ui.lastArea = ui.area; startDraw(e); } });
map.on("mousemove", moveDraw);
map.on("touchmove", moveDraw);
map.on("mouseup", endDraw);
map.on("touchend", endDraw);

function setTool(tool) {
  ui.tool = tool;
  if (tool === "select") { tips.done("pick"); tips.done("draw"); }
  stage.classList.toggle("is-pinning", tool === "pin");
  $("#pin-btn").setAttribute("aria-pressed", String(tool === "pin"));
  $("#pin-add").classList.toggle("is-active", tool === "pin");
  $("#pin3d-btn").setAttribute("aria-pressed", String(tool === "pin"));
  view3d?.setPinMode(tool === "pin");
  const selecting = tool === "select";
  stage.classList.toggle("is-selecting", selecting);
  $("#stage-hint").hidden = !selecting;
  $("#draw-btn").setAttribute("aria-pressed", String(selecting));
  if (selecting) { map.dragPan.disable(); map.touchZoomRotate.disable(); }
  else { map.dragPan.enable(); map.touchZoomRotate.enable(); }
}
window.addEventListener("keydown", (e) => {
  if (e.target.closest?.("input")) return;
  if (e.key === "Escape") {
    closeMenus();
    if (ui.tool === "select" || ui.tool === "pin") setTool("pan");
  }
});

function useCurrentView() {
  const b = map.getBounds();
  const dx = (b.getEast() - b.getWest()) * 0.1;
  const dy = (b.getNorth() - b.getSouth()) * 0.1;
  setArea(normalise({ west: b.getWest() + dx, east: b.getEast() - dx, north: b.getNorth() - dy, south: b.getSouth() + dy }));
}

/* ---------- Empty 3D: "Use current view" ----------
   Picks the area, then the map panel glows and a tip points at the area. */
const areaTip = $("#area-tip");
let areaTipTimer = 0;
function placeAreaTip() {
  if (!ui.area || areaTip.hidden) return;
  const mapEl = $("#map");
  // In the middle of the area, kept inside the map panel.
  const p = map.project([(ui.area.west + ui.area.east) / 2, (ui.area.north + ui.area.south) / 2]);
  const x = Math.min(mapEl.clientWidth - 90, Math.max(90, p.x));
  const y = Math.min(mapEl.clientHeight - 40, Math.max(64, p.y));
  areaTip.style.left = `${mapEl.offsetLeft + x}px`;
  areaTip.style.top = `${mapEl.offsetTop + y}px`;
}
function showAreaTip() {
  const mapEl = $("#map");
  mapEl.classList.remove("is-highlighted");
  void mapEl.offsetWidth; // restart the glow
  mapEl.classList.add("is-highlighted");
  clearTimeout(areaTipTimer);
  areaTip.classList.remove("is-leaving");
  areaTip.hidden = false;
  placeAreaTip();
  areaTipTimer = setTimeout(() => {
    areaTip.classList.add("is-leaving");
    areaTipTimer = setTimeout(() => (areaTip.hidden = true), 250);
  }, 3500);
}
map.on("move", placeAreaTip);
$("#empty3d-view").addEventListener("click", () => {
  if (!map.getContainer().offsetWidth) { openMap(); return; } // the map is folded away: show it first
  setTool("pan");
  useCurrentView();
  showAreaTip();
});
// Phones: the map isn't on screen, so there's one way in.
$("#empty3d-area").addEventListener("click", () => { tips.done("pick"); openMap(); });
// Or draw on the map beside the scene.
$("#empty3d-draw").addEventListener("click", () => {
  tips.done("pick");
  openMap();
  setTool("select");
});

/* ---------- Map toolbar menus (Create contours, Export) ---------- */
const menus = [
  { button: $("#export-btn"), menu: $("#export-menu") },
  { button: $("#layers-btn"), menu: $("#layers-menu") },
];
function closeMenus(except) {
  for (const m of menus) {
    if (m === except) continue;
    m.menu.hidden = true;
    m.button.setAttribute("aria-expanded", "false");
  }
}
for (const m of menus) {
  m.button.addEventListener("click", () => {
    const open = m.menu.hidden;
    closeMenus(m);
    m.menu.hidden = !open;
    m.button.setAttribute("aria-expanded", String(open));
  });
}

$("#draw-btn").addEventListener("click", () => setTool(ui.tool === "select" ? "pan" : "select"));
$("#view-btn").addEventListener("click", () => { setTool("pan"); useCurrentView(); });

$("#clear-area").addEventListener("click", () => {
  const project = openProject;
  const undo = undoable();
  clearArea();
  setOpenProject(null); // what comes next isn't that project
  setStatus("Area cleared", "idle", { label: "Undo", run: () => { undo(); setOpenProject(project); } });
});
// The saved project you're working on, if any: saving can update it.
let openProject = Number(localStorage.getItem("maptic:project")) || null;
function setOpenProject(id) {
  openProject = id;
  if (id) localStorage.setItem("maptic:project", id);
  else localStorage.removeItem("maptic:project");
}
function clearArea() {
  ui.abort?.abort();
  ui.grid = ui.result = ui.geojson = null;
  setLoadFailed(false);
  setArea(null, { regenerate: false });
  $("#r-res").textContent = "";
  sync3D();
  map.getSource("contours")?.setData(empty);
  ui.peaksAbort?.abort();
  applyPeaks();
  syncExport(false);
  $("#interval-notice").hidden = true;
  setStatus("");
}

/* ---------- Elevation + contours ---------- */
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

async function generate() {
  if (!ui.area) return;
  ui.abort?.abort();
  const abort = (ui.abort = new AbortController());
  const id = ++ui.loadId;
  if (peakSearch && !searchHere()) ui.peaksAbort?.abort(); // for the area before
  setLoadFailed(false);
  setStatus("Fetching elevation…", "busy");
  showLoader("Building contours", "Fetching elevation…", 0.02);
  try {
    const grid = await loadElevation(ui.area, detailFor(ui.area), abort.signal, (done, total) => {
      if (id !== ui.loadId) return;
      updateLoader(`Fetching elevation · ${done} of ${total} tiles`, 0.05 + (done / total) * 0.8);
    });
    if (id !== ui.loadId) return;
    ui.grid = grid;
    ui.smoothedPasses = -1;
    rememberArea(ui.area);
    const metres = cellSizeMetres(grid);
    $("#r-res").textContent = `~${metres < 10 ? metres.toFixed(1) : Math.round(metres)} m spacing`;
    updateLoader("Tracing contour lines", 0.9);
    await nextFrame(); // let the loader paint before the synchronous trace
    if (id !== ui.loadId) return;
    rebuild();
    hideLoader();
    // Peaks arrive on their own: the contours shouldn't wait on the search.
    if (settings.peaks) loadPeaks();
  } catch (err) {
    if (id === ui.loadId) hideLoader();
    if (err.name === "AbortError") return;
    console.error(err);
    setLoadFailed(true);
  }
}
// The land didn't come: said in the scene when it's blank, else (older land
// still shows, or a phone's map covers the scene) in a note. Both try again.
function setLoadFailed(on) {
  ui.loadFailed = on;
  const blank = on && !ui.result;
  $("#load-failed").hidden = !blank;
  if (on && (!blank || app.dataset.areaMode === "on")) {
    setStatus("Couldn't load the land", "error", { label: "Try again", run: generate });
  } else if (on) setStatus("");
}
$("#load-retry").addEventListener("click", () => generate());

/* ---------- Loading card ---------- */
let pulseFrame = 0;
function showLoader(title, step, progress) {
  $("#loader-title").textContent = title;
  $("#loader").hidden = false;
  $("#status").hidden = true; // a new load supersedes the last note
  $("#stage-hint").hidden = true;
  stage.classList.add("is-loading");
  updateLoader(step, progress);
  // Breathe the area fill while it loads.
  cancelAnimationFrame(pulseFrame);
  const t0 = performance.now();
  const pulse = (t) => {
    if (map.getLayer("area-fill")) {
      map.setPaintProperty("area-fill", "fill-opacity", 0.06 + 0.08 * (0.5 - 0.5 * Math.cos((t - t0) / 350)));
    }
    pulseFrame = requestAnimationFrame(pulse);
  };
  if (!matchMedia("(prefers-reduced-motion: reduce)").matches) pulseFrame = requestAnimationFrame(pulse);
}
function updateLoader(step, progress) {
  $("#loader-step").textContent = step;
  $("#loader-bar").style.transform = `scaleX(${Math.max(0, Math.min(1, progress))})`;
}
function hideLoader() {
  $("#loader").hidden = true;
  if (heldStatus) setStatus(heldStatus.text, heldStatus.state);
  stage.classList.remove("is-loading");
  cancelAnimationFrame(pulseFrame);
  if (map.getLayer("area-fill")) map.setPaintProperty("area-fill", "fill-opacity", 0.06);
}
$("#loader-cancel").addEventListener("click", () => {
  ui.abort?.abort();
  ui.peaksAbort?.abort();
  ui.loadId++;
  hideLoader();
  setStatus("Cancelled");
});

/* ---------- Peaks ---------- */
const areaKey = (a) => [a.west, a.south, a.east, a.north].map((v) => v.toFixed(5)).join(",");
const sameArea = (a, b) => (a ? areaKey(a) : null) === (b ? areaKey(b) : null);

// Fetches peaks for the current area (cached per area), then shows them.
async function loadPeaks() {
  if (!settings.peaks || !ui.area) {
    ui.peaksAbort?.abort();
    return applyPeaks();
  }
  const key = areaKey(ui.area);
  if (ui.peaks?.key === key) return applyPeaks();
  ui.peaksAbort?.abort();
  const abort = (ui.peaksAbort = new AbortController());
  const search = (peakSearch = { key, list: [], guesses: [] });
  ui.peaksFailed = null;
  applyPeaks(); // the Peaks section says "Finding peaks…" right away
  hidePeakNote();
  // Quick searches just show their peaks. Slower ones say so over the scene,
  // with faint guesses at the summits until the named ones are in.
  peakNoteTimer = setTimeout(() => {
    if (ui.grid) search.guesses = summitsFromGrid(ui.grid).slice(0, 24).map((p) => ({ ...p, guess: true }));
    showPeakNote("busy", findingText());
    show3DPeaks();
  }, 400);
  try {
    let source = "osm";
    let list;
    try {
      list = await fetchPeaks(ui.area, abort.signal, (some) => {
        if (peakSearch !== search) return;
        search.list = some;
        applyPeaks({ arriving: true });
        if (!$("#peak-note").hidden) showPeakNote("busy", findingText());
      });
    } catch (err) {
      if (abort.signal.aborted) throw err;
      console.warn("Named peaks unavailable", err);
      list = search.list; // keep the ones that did come
      source = list.length ? "osm-part" : "dem-fallback";
    }
    if (peakSearch !== search) return;
    // No named peaks (or the search failed): find summits in the elevation data.
    if (!list.length && ui.grid) {
      list = summitsFromGrid(ui.grid);
      if (source === "osm") source = "dem";
    }
    const noted = !$("#peak-note").hidden;
    endPeakSearch();
    ui.peaks = { key, list, source };
    applyPeaks();
    updateExportPreview();
    if (source === "osm-part") showPeakNote("error", "Couldn't load all the peaks", { retry: true });
    else if (source === "dem-fallback") showPeakNote("error", "Couldn't load peak names", { retry: true });
    else if (noted) {
      showPeakNote("ready", !list.length ? "No peaks here" : source === "dem" ? "No named peaks here" : `${list.length} ${list.length === 1 ? "peak" : "peaks"} found`);
    }
  } catch (err) {
    if (peakSearch === search) endPeakSearch();
    if (abort.signal.aborted) { show3DPeaks(); return; }
    console.error(err);
    ui.peaksFailed = key;
    show3DPeaks();
    showPeakNote("error", "Couldn't load peaks", { retry: true });
    const retry = Object.assign(document.createElement("button"), { type: "button", className: "link-button", textContent: "Try again" });
    retry.addEventListener("click", retryPeaks);
    $("#peak-count").replaceChildren("Peaks couldn't be loaded. ", retry);
  }
}
function retryPeaks() {
  ui.peaks = null;
  loadPeaks();
}

// The search under way: { key, list: named peaks so far, guesses: summits
// from the elevation data, only ever drawn on screen }, or null.
let peakSearch = null;
const searchHere = () => (peakSearch && ui.area && peakSearch.key === areaKey(ui.area) ? peakSearch : null);
const findingText = () => (peakSearch?.list.length ? `Finding peaks… ${peakSearch.list.length} so far` : "Finding peaks…");
function endPeakSearch() {
  peakSearch = null;
  $("#export-peaks-note").hidden = true;
  hidePeakNote();
}
// The note over the scene: progress stays, results leave on their own.
let peakNoteTimer = 0;
function showPeakNote(state, text, { retry = false } = {}) {
  clearTimeout(peakNoteTimer);
  const el = $("#peak-note");
  el.dataset.state = state;
  el.querySelector("span").textContent = text;
  el.querySelector("button").hidden = !retry;
  el.hidden = false;
  if (state !== "busy") peakNoteTimer = setTimeout(hidePeakNote, retry ? 10000 : 2500);
}
function hidePeakNote() {
  clearTimeout(peakNoteTimer);
  $("#peak-note").hidden = true;
}
$("#peak-note button").addEventListener("click", retryPeaks);

function summitsFromGrid(grid) {
  return findSummits(grid.values, grid.W, grid.H).map((p, i) => {
    const [lon, lat] = gridToLngLat(grid, p.gx, p.gy);
    return { id: `dem-${i}`, name: null, ele: p.ele, lon, lat };
  });
}

// Peaks with a height: OSM's, else read from the elevation grid.
function peakList() {
  const list = ui.peaks && ui.area && ui.peaks.key === areaKey(ui.area) ? ui.peaks.list : searchHere()?.list ?? [];
  return list
    .map((p) => ({ ...p, ele: p.ele ?? (ui.grid ? sampleGrid(ui.grid, ui.grid.values, p.lon, p.lat) : null) }))
    .filter((p) => p.ele != null && Number.isFinite(p.ele))
    .map((p) => (p.ele > EVEREST_M ? { ...p, ele: EVEREST_M } : p));
}

// The range always tops out at Everest, so the scale stays the same
// from area to area; the bottom follows the area's lowest peak.
const EVEREST_M = 8849;
function peakBounds(list) {
  if (!list.length) return [0, EVEREST_M];
  const lo = Math.floor(Math.min(...list.map((p) => p.ele)) / 50) * 50;
  return [Math.min(lo, EVEREST_M - 50), EVEREST_M];
}

function visiblePeaks() {
  const list = peakList();
  const [lo, hi] = peakBounds(list);
  // A height range belongs to the area it was set in: elsewhere, all peaks.
  const own = settings.peakRangeFor === (ui.area ? areaKey(ui.area) : null);
  const min = own ? settings.peakMin ?? lo : lo;
  const max = own ? settings.peakMax ?? hi : hi;
  return { list, lo, hi, min, max, shown: list.filter((p) => p.ele >= min && p.ele <= max) };
}

const fmtM = (m) => `${Math.round(m).toLocaleString()} m`;

// Peaks placed on the elevation grid, for drawing in the same space as the lines.
function peaksOnGrid(list) {
  const grid = ui.result?.grid;
  if (!grid) return [];
  return list.map((p) => ({
    ...p,
    gx: lonToX(p.lon) * grid.scale - grid.px0 - 0.5,
    gy: latToY(p.lat) * grid.scale - grid.py0 - 0.5,
  }));
}

function show3DPeaks() {
  let list = [];
  if (settings.peaks) {
    list = peaksOnGrid(visiblePeaks().shown);
    // Guesses give way to the named peaks next to them.
    const near = (ui.result?.grid.W ?? 0) / 30;
    const guesses = peaksOnGrid(searchHere()?.guesses ?? []);
    list = [...list, ...guesses.filter((g) => !list.some((p) => Math.hypot(p.gx - g.gx, p.gy - g.gy) < near))];
  }
  view3d?.setPeaks(list, { names: settings.peakNames, heights: settings.peakHeights });
}
function push3DPeaks() {
  show3DPeaks();
  view3d?.setPins(pinsOnGrid());
  view3d?.setRoutes(routesOnGrid());
  flyover?.refresh();
  syncPinMarkers(); // map captions follow too (a height appears once elevation loads)
}

// arriving: more named peaks came in. Only they change, so a flyover under way
// isn't planned again for each batch.
function applyPeaks({ arriving = false } = {}) {
  $("#peak-options").hidden = !settings.peaks;
  $("#export-peaks-note").hidden = !settings.peaks || !searchHere();
  if (arriving) show3DPeaks();
  else push3DPeaks();
  const source = map.getSource("peaks");
  if (!settings.peaks) { source?.setData(empty); hidePeakNote(); return; }

  const { list, lo, hi, min, max, shown } = visiblePeaks();
  const minInput = $("#peak-min");
  const maxInput = $("#peak-max");
  for (const input of [minInput, maxInput]) { input.min = lo; input.max = hi; }
  minInput.value = min;
  maxInput.value = max;
  syncDualRange();
  $("#peak-range-value").textContent = list.length ? `${fmtM(min)} – ${fmtM(max)}` : "–";
  if (ui.area && ui.peaksFailed === areaKey(ui.area)) return; // keep the "Try again" message
  $("#peak-count").textContent = !ui.area
    ? "Draw an area to find its peaks."
    : ui.peaks?.key !== areaKey(ui.area)
      ? findingText()
      : !list.length
        ? "No peaks in this area."
        : ui.peaks.source.startsWith("osm")
          ? `Showing ${shown.length} of ${list.length} peaks`
          : `Showing ${shown.length} of ${list.length} summits found in the elevation data${
              ui.peaks.source === "dem-fallback" ? " (peak names are unavailable right now)" : " (no named peaks mapped here)"
            }.`;
  $("#peak-range").classList.toggle("is-disabled", list.length < 2);

  source?.setData({
    type: "FeatureCollection",
    features: shown.map((p) => ({
      type: "Feature",
      properties: { name: p.name ?? "", ele: Math.round(p.ele) },
      geometry: { type: "Point", coordinates: [p.lon, p.lat] },
    })),
  });
  if (!map.getLayer("peaks")) return;
  const name = ["get", "name"];
  const height = ["concat", ["number-format", ["get", "ele"], {}], " m"];
  let text = "";
  if (settings.peakNames && settings.peakHeights) {
    text = ["format", name, {}, ["case", ["==", name, ""], "", "\n"], {}, height, { "font-scale": 0.9, "text-font": ["literal", ["Open Sans Regular"]] }];
  } else if (settings.peakNames) text = name;
  else if (settings.peakHeights) text = height;
  map.setLayoutProperty("peaks", "text-field", text);
}

// Two range inputs share one track; the filled part sits between the thumbs.
function syncDualRange() {
  const minInput = $("#peak-min");
  const maxInput = $("#peak-max");
  const lo = Number(minInput.min);
  const span = Number(minInput.max) - lo || 1;
  const wrap = $("#peak-range");
  wrap.style.setProperty("--range-start", (Number(minInput.value) - lo) / span);
  wrap.style.setProperty("--range-end", (Number(maxInput.value) - lo) / span);
}
for (const input of [$("#peak-min"), $("#peak-max")]) {
  input.addEventListener("input", () => {
    const minInput = $("#peak-min");
    const maxInput = $("#peak-max");
    // Thumbs can't cross.
    if (input === minInput && Number(minInput.value) > Number(maxInput.value)) minInput.value = maxInput.value;
    if (input === maxInput && Number(maxInput.value) < Number(minInput.value)) maxInput.value = minInput.value;
    const { lo, hi } = visiblePeaks();
    const min = Number(minInput.value);
    const max = Number(maxInput.value);
    settings.peakMin = min <= lo ? null : min;
    settings.peakMax = max >= hi ? null : max;
    settings.peakRangeFor = ui.area ? areaKey(ui.area) : null;
    applyPeaks();
  });
}

function cellSizeMetres(grid) {
  const lat = gridToLngLat(grid, grid.W / 2, grid.H / 2)[1];
  return (40075016 * Math.cos((lat * Math.PI) / 180)) / grid.scale;
}

// Each cell covers more ground the wider the area, which would lose its ridges
// and valleys and simplify its lines. Past 12 km the land is read more finely.
function detailFor({ west, south, east, north }) {
  const km = Math.max((east - west) * 111.32 * Math.cos((((north + south) / 2) * Math.PI) / 180), (north - south) * 110.574);
  const finer = Math.max(1, km / 12) ** 0.5;
  return Math.max(settings.detail, Math.min(MAX_DETAIL, Math.round(settings.detail * finer)));
}

function autoInterval(grid) {
  const relief = Math.max(1, grid.max - grid.min);
  return NICE_INTERVALS.find((i) => relief / i <= AUTO_TARGET_LEVELS) ?? NICE_INTERVALS.at(-1);
}

// A spacing that would trace more levels than we can draw for this area.
function tooFine(m) {
  return !!ui.grid && typeof m === "number" && countLevels(ui.grid.min, ui.grid.max, m) > MAX_LEVELS;
}
// Finest spacing (to 0.1 m) this area can draw.
function finestInterval() {
  let m = Math.max(0.5, Math.ceil(((ui.grid.max - ui.grid.min) / MAX_LEVELS) * 10) / 10);
  while (tooFine(m)) m = Math.round((m + 0.1) * 10) / 10;
  return m;
}

// The spacing you chose, kept as is from area to area.
function chosenInterval() {
  if (settings.interval === "auto") return ui.grid ? autoInterval(ui.grid) : null;
  if (settings.interval === "custom") return settings.customInterval;
  return settings.interval;
}
// The spacing actually drawn: your choice, or Auto where it's too fine for
// this area (your choice comes back on an area that allows it).
function effectiveInterval() {
  const m = chosenInterval();
  return tooFine(m) ? autoInterval(ui.grid) : m;
}

// The lines as GeoJSON, for the map and its export: made when first needed.
function contourGeoJson() {
  if (ui.geojson || !ui.result) return ui.geojson ?? empty;
  const { grid, levels } = ui.result;
  const features = [];
  for (const { level, lines, index } of levels) {
    for (const line of lines) {
      features.push({
        type: "Feature",
        properties: { elev: level, index },
        geometry: { type: "LineString", coordinates: line.map(([x, y]) => gridToLngLat(grid, x, y)) },
      });
    }
  }
  return (ui.geojson = { type: "FeatureCollection", features });
}
// The map gets its lines while it's on screen. Hidden (folded away, or a
// closed Area sheet) it would only cost time and memory; it catches up on opening.
function syncMapLines() {
  const source = map.getSource("contours");
  if (!mapLinesStale || !source || !map.getContainer().offsetWidth) return;
  mapLinesStale = false;
  source.setData(contourGeoJson());
}
map.on("resize", syncMapLines);

// The contours between the drawn ones, for Flyover close to the land: up to
// eight times as many, fewer over wide areas, where the camera is farther off
// for the same picture, and half that on phones. Kept for the land drawn.
let fineKept = null; // { from: ui.result, lines }
function fineLines() {
  const from = ui.result;
  if (!from) return null;
  if (fineKept?.from === from) return fineKept.lines;
  const { grid } = from;
  const km = (Math.max(grid.W, grid.H) * cellSizeMetres(grid)) / 1000;
  const split = (km < 25 ? 8 : km < 80 ? 4 : 2) / (matchMedia("(pointer: coarse)").matches ? 2 : 1);
  if (split < 2) return null;
  const interval = effectiveInterval() / split;
  const lines = countLevels(grid.min, grid.max, interval) > MAX_LEVELS ? null
    : traceContours(ui.smoothed, grid.W, grid.H, interval)
      .filter(({ level }) => Math.round(level / interval) % split !== 0)
      .map(({ level, fineLines: lines }) => ({ level, lines }));
  fineKept = { from, lines };
  return lines;
}

// Re-traces contours from the cached grid (interval, smoothing, index changes).
function rebuild() {
  const grid = ui.grid;
  if (!grid) return;
  const { indexEvery } = settings;
  // A new area can make the chosen spacing too fine: draw Auto for now rather than fail.
  const fellBack = settings.interval !== "auto" && tooFine(chosenInterval()) ? chosenInterval() : null;
  const interval = effectiveInterval();
  intervalSelect.refresh();
  const notice = $("#interval-notice");

  const n = countLevels(grid.min, grid.max, interval);
  if (n > MAX_LEVELS) {
    notice.hidden = false;
    notice.textContent = `${interval} m would draw ${n.toLocaleString()} levels across ${Math.round(grid.max - grid.min)} m of height. Choose a wider spacing.`;
    map.getSource("contours")?.setData(empty);
    mapLinesStale = false;
    syncExport(false);
    setStatus("Spacing too small for this area", "error");
    return;
  }
  notice.hidden = n <= DENSE_LEVELS;
  if (n > DENSE_LEVELS) notice.textContent = `${n} levels: lines may crowd together. A wider spacing reads better here.`;
  if (fellBack != null) {
    notice.hidden = false;
    notice.textContent = `${fellBack} m is too fine for this area's height range, so it's drawn at ${interval} m. Your ${fellBack} m comes back on an area that allows it.`;
  }

  if (ui.smoothedPasses !== settings.smoothing) {
    ui.smoothed = smoothGrid(grid.values, grid.W, grid.H, settings.smoothing);
    ui.smoothedPasses = settings.smoothing;
  }
  const levels = traceContours(ui.smoothed, grid.W, grid.H, interval);
  for (const t of levels) t.index = indexEvery > 0 && Math.abs(Math.round(t.level / interval)) % indexEvery === 0;
  ui.result = { grid, levels };
  ui.geojson = null;
  mapLinesStale = true;
  syncMapLines();
  applyContourStyle(!!view3d);
  sync3D({ peaks: !settings.peaks });
  if (settings.peaks) applyPeaks(); // places them in 3D too
  syncExport(levels.length > 0);
  setStatus(levels.length ? "Contours ready" : "Area is flat at this spacing", "ready");
  if (levels.length) moveHint();
  // Once there's something to keep: where exporting lives.
  if (levels.length) setTimeout(() => {
    if (ui.area && !flyover?.shown) tips.show("export", "Export it as SVG or PNG when it looks right", $("#export-btn"));
  }, 2500);
}

/* ---------- Styling the preview ---------- */
// The gradient's colour, from 0 (lowest) to 1 (highest).
const rampColor = (t) => colourAt(settings3d.gradient, t);

function heightRange() {
  const levels = ui.result?.levels ?? [];
  const lo = levels[0]?.level ?? 0;
  const hi = levels.at(-1)?.level ?? 1;
  return [lo, hi > lo ? hi : lo + 1];
}

// The flat map's colour: the scene's, or the classic map colour.
const flatStyle = () => (settings.sceneColours ? settings3d : settings);
function colorFor(level) {
  const style = flatStyle();
  if (!style.byHeight) return style.color;
  const [lo, hi] = heightRange();
  return rampColor((level - lo) / (hi - lo));
}

// Ramp colour for a level, from the lowest to the highest traced level.
function heightColor(level) {
  const [lo, hi] = heightRange();
  return rampColor((level - lo) / (hi - lo));
}

// One line colour, the scene's: the Style swatches edit it. (settings.color is
// the classic map colour the flat map uses when "Use scene colours" is off.)
function activeLineStyle() {
  return settings3d;
}

function push3DStyle(later = false) {
  view3d?.setStyle({
    color: settings3d.color,
    byHeight: settings3d.byHeight,
    gradient: gradientKey(settings3d.gradient), // not drawn from; tells one look from another
    colorFor: heightColor,
    width: settings.width,
    indexWidth: settings.indexWidth,
  }, { later });
}

// later: new lines are on their way to the 3D view, which draws once with them.
function applyContourStyle(later = false) {
  syncSwatches();
  push3DStyle(later);
  if (!map.getLayer("contour-lines")) return;
  const flat = flatStyle();
  let color = flat.color;
  if (flat.byHeight) {
    const [lo, hi] = heightRange();
    color = ["interpolate", ["linear"], ["get", "elev"]];
    let last = -Infinity;
    for (const { at, colour } of settings3d.gradient) {
      // The map wants each stop above the one before, even for a hard edge.
      last = Math.max(lo + (hi - lo) * at, last + (hi - lo) * 1e-5);
      color.push(last, colour);
    }
  }
  map.setPaintProperty("contour-lines", "line-color", color);
  map.setPaintProperty("contour-lines", "line-width", ["case", ["get", "index"], settings.indexWidth, settings.width]);
  map.setPaintProperty("contour-labels", "text-color", color);
  map.setLayoutProperty("contour-lines", "visibility", settings.mapContours ? "visible" : "none");
  map.setLayoutProperty("contour-labels", "visibility", settings.mapContours && settings.labels ? "visible" : "none");
  map.setFilter("contour-labels", settings.indexEvery > 0 ? ["==", ["get", "index"], true] : null);
}

function applyBasemap() {
  if (!map.getLayer("osm")) return;
  const mode = settings.basemap;
  map.setPaintProperty("osm", "raster-saturation", mode === "muted" ? -1 : 0);
  map.setPaintProperty("osm", "raster-opacity", mode === "muted" ? 0.45 : 1);
  map.setLayoutProperty("hillshade", "visibility", settings.hillshade ? "visible" : "none");
}

// Base map cards preview the OSM tile under the map's centre.
function updateBasemapThumbs() {
  const z = Math.max(2, Math.min(16, Math.round(map.getZoom())));
  const n = 2 ** z;
  const { lng, lat } = map.getCenter();
  const x = Math.floor(lonToX(lng) * n);
  const y = Math.min(n - 1, Math.max(0, Math.floor(latToY(lat) * n)));
  const src = `https://tile.openstreetmap.org/${z}/${((x % n) + n) % n}/${y}.png`;
  for (const img of document.querySelectorAll(".basemap-thumb")) {
    if (img.getAttribute("src") !== src) img.src = src;
  }
}
map.on("moveend", updateBasemapThumbs);
updateBasemapThumbs();

/* ---------- Panel controls ---------- */
const NEEDS = {
  detail: generate,
  interval: rebuild,
  indexEvery: rebuild,
  smoothing: rebuild,
  labels: applyContourStyle,
  byHeight: applyContourStyle,
  color: applyContourStyle,
  width: applyContourStyle,
  indexWidth: applyContourStyle,
  basemap: applyBasemap,
  hillshade: applyBasemap,
  peaks: loadPeaks,
  peakNames: applyPeaks,
  peakHeights: applyPeaks,
  sceneColours: () => { applyContourStyle(); updateExportPreview(); },
  mapContours: applyContourStyle,
  pinHeights: () => { push3DPeaks(); updateExportPreview(); },
};

for (const el of document.querySelectorAll(".info")) el.innerHTML = INFO_ICON;
initTooltips();

const parseValue = (raw) => (raw === "true" ? true : raw === "false" ? false : isNaN(Number(raw)) ? raw : Number(raw));

function syncChoices(group) {
  const key = group.dataset.setting;
  for (const b of group.querySelectorAll("[data-value]")) {
    b.setAttribute("aria-pressed", String(parseValue(b.dataset.value) === settings[key]));
  }
}
for (const group of document.querySelectorAll(".choices[data-setting], .basemap-cards")) {
  const key = group.dataset.setting;
  syncChoices(group);
  group.addEventListener("click", (e) => {
    const b = e.target.closest("[data-value]");
    if (!b) return;
    settings[key] = parseValue(b.dataset.value);
    syncChoices(group);
    NEEDS[key]();
  });
}

// Contour spacing: Auto, presets, or a custom value in metres.
const intervalSelect = createSelect($("#interval-select"), {
  label: "interval-label",
  value: settings.interval,
  options: [
    { value: "auto", label: "Auto" },
    ...[1, 2, 5, 10, 20, 25, 50, 100, 200, 500].map((m) => ({ value: m, label: `${m} m` })),
    { value: "custom", label: "Custom…" },
  ],
  format: (v) => {
    if (v === "auto") {
      const m = effectiveInterval();
      return m ? `Auto (${m} m)` : "Auto";
    }
    if (v === "custom") return `Custom (${settings.customInterval} m)`;
    return `${v} m`;
  },
  disabledReason: (v) => (tooFine(v) ? "Too fine here" : ""),
  onChange: (v) => {
    const drawn = effectiveInterval();
    // Custom starts from the spacing on screen, so nothing redraws until you type one.
    if (v === "custom" && drawn) settings.customInterval = drawn;
    settings.interval = v;
    $("#custom-interval").hidden = v !== "custom";
    if (v === "custom") {
      intervalInput.value = settings.customInterval;
      intervalInput.focus();
      intervalInput.select();
    }
    if (ui.result && effectiveInterval() === drawn) intervalSelect.refresh();
    else rebuild();
  },
});

const indexSelect = createSelect($("#index-select"), {
  label: "index-label",
  value: settings.indexEvery,
  options: [
    { value: 0, label: "Off" },
    { value: 2, label: "2nd line" },
    { value: 4, label: "4th line" },
    { value: 5, label: "5th line" },
    { value: 10, label: "10th line" },
  ],
  onChange: (v) => {
    settings.indexEvery = v;
    syncBoldWidth();
    rebuild();
  },
});

// Colours and gradients of your own, kept for next time: one list of each,
// offered wherever a colour is picked.
const colourFields = []; // each field's sync
function savedList(key, max, clean, id) {
  let list = [];
  try {
    const kept = JSON.parse(localStorage.getItem(key) || "[]");
    if (Array.isArray(kept)) list = kept.map((v) => clean(v)).filter(Boolean).slice(0, max);
  } catch {}
  const has = (v) => list.some((x) => id(x) === id(v));
  return {
    list: () => list,
    has,
    full: () => list.length >= max,
    toggle(v) {
      list = has(v) ? list.filter((x) => id(x) !== id(v)) : [...list, v];
      try { localStorage.setItem(key, JSON.stringify(list)); } catch {}
      for (const sync of colourFields) sync();
    },
  };
}
const saved = savedList("maptic:colours", 24, toHex, (c) => c);
const savedGradients = savedList("maptic:gradients", 24, cleanStops, gradientKey);
const picker = createColourPicker({ saved, savedGradients });
// A colour in the panel: its chip and hex value, which open the picker, and
// save or remove for colours that aren't presets. Returns its sync.
function colourField(el, target) {
  const [open, keep] = el.children;
  const now = () => toHex(target.get().colour);
  open.addEventListener("click", () => picker.open(open, target));
  keep.addEventListener("click", () => { const { byHeight, gradient } = target.get(); if (byHeight) savedGradients.toggle(gradient); else saved.toggle(now()); });
  function sync() {
    const c = now();
    const { byHeight, gradient } = target.get();
    const text = byHeight ? "Gradient" : c.slice(1).toUpperCase();
    open.style.setProperty("--swatch", byHeight ? gradientCss(gradient) : c);
    open.lastElementChild.textContent = text;
    open.setAttribute("aria-label", `${open.dataset.name}: ${text}. Open the colour picker`);
    const kept = byHeight ? savedGradients.has(gradient) : saved.has(c);
    const preset = byHeight
      ? target.gradients.some((g) => gradientKey(g.stops) === gradientKey(gradient))
      : target.presets.some((p) => p.colour === c);
    keep.hidden = !kept && (preset || (byHeight ? savedGradients : saved).full());
    keep.innerHTML = kept ? REMOVE_ICON : SAVE_ICON;
    keep.dataset.tip = `${kept ? "Remove this saved" : "Save this"} ${byHeight ? "gradient" : "colour"}`;
    keep.setAttribute("aria-label", keep.dataset.tip);
    picker.sync();
  }
  colourFields.push(sync);
  return sync;
}

// Line colour: one colour, or a gradient by height.
const syncSwatches = colourField($("#swatches"), {
  title: "Line colour",
  presets: [
    { name: "Topo brown", colour: "#7a3e12" }, { name: "Ink", colour: "#262a32" }, { name: "Blue", colour: "#0b47ad" },
    { name: "Bright blue", colour: "#1f3fe0" }, { name: "Green", colour: "#1c7a4c" }, { name: "White", colour: "#ffffff" },
  ],
  gradients: GRADIENTS,
  get: () => ({ colour: settings3d.color, byHeight: settings3d.byHeight, gradient: settings3d.gradient }),
  pick: (color) => { Object.assign(settings3d, { byHeight: false, color }); applyContourStyle(); },
  pickGradient: (gradient) => { Object.assign(settings3d, { byHeight: true, gradient }); applyContourStyle(); },
  heightAt: (t) => {
    if (!ui.result?.levels.length) return null;
    const [lo, hi] = heightRange();
    return fmtM(lo + (hi - lo) * t);
  },
});

let rebuildTimer;
function setSlider(input) {
  const min = Number(input.min);
  const max = Number(input.max);
  const v = Number(input.value);
  input.style.setProperty("--control-progress", (v - min) / (max - min));
  const out = document.getElementById(`${input.dataset.setting}-value`);
  if (!out) return;
  out.textContent = input.dataset.setting === "smoothing" ? SMOOTHING_NAMES[v] : `${v} px`;
}
for (const input of document.querySelectorAll("input[data-setting]")) {
  const key = input.dataset.setting;
  if (input.type === "range") setSlider(input);
  input.addEventListener("input", () => {
    if (input.type === "checkbox") settings[key] = input.checked;
    else if (input.type === "range") { settings[key] = Number(input.value); setSlider(input); }
    else settings[key] = input.value;
    if (NEEDS[key] === rebuild) {
      clearTimeout(rebuildTimer);
      rebuildTimer = setTimeout(rebuild, 60);
    } else NEEDS[key]();
  });
}

const intervalInput = $("#interval-input");
function commitInterval() {
  const v = Number(intervalInput.value);
  const fine = Number.isFinite(v) && tooFine(v);
  const valid = Number.isFinite(v) && v >= 0.5 && !fine;
  intervalInput.setAttribute("aria-invalid", String(!valid));
  if (fine) {
    // Say what works instead of tracing an error.
    const notice = $("#interval-notice");
    notice.hidden = false;
    notice.textContent = `This area needs at least ${finestInterval()} m between lines.`;
    return;
  }
  if (!valid || v === settings.customInterval) return;
  settings.customInterval = v;
  rebuild();
  intervalSelect.refresh();
}
intervalInput.addEventListener("change", commitInterval);
intervalInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { commitInterval(); intervalInput.blur(); }
});

/* ---------- Views: Map and 3D ---------- */
const app = $(".app");
const scene3dEl = $("#scene3d");
let view3d = null; // created on first visit to the 3D tab (loads three.js then)
let view3dLoading = null;
// 3D look, kept apart from the contour settings.
const settings3d = {
  exaggeration: 1.5,
  background: "#ffffff",
  hideHidden: true,
  spin: false,
  color: "#1f3fe0", // line colour in 3D: blue on white by default
  byHeight: false,
  gradient: DEFAULT_GRADIENT, // for byHeight: see gradient.js
  lineStyle: "contours",
  ridgeSpacing: 100, // metres
  ridgeAngle: 45,
  ridgeWidth: 1.5,
  ridgePerspective: true,
  edgeFade: 0,
  ditherSize: 2,
  ditherLight: 315,
  ditherContrast: 1,
  ditherPattern: "ordered",
  ditherShape: "square",
  exportAspect: "view",
  hillShade: false,
  hillShadeStrength: 0.6,
};

const DEFAULTS3D = structuredClone(settings3d);
// Sliders that step through set values; the input holds the step's index.
const SLIDER_STEPS = {
  ridgeSpacing: [5, 10, 15, 20, 25, 30, 40, 50, 60, 75, 100, 125, 150, 200, 250, 300, 400, 500, 600, 750, 1000, 1500, 2000, 3000, 5000],
};
const stepIndex = (steps, v) => steps.reduce((best, s, i) => (Math.abs(s - v) < Math.abs(steps[best] - v) ? i : best), 0);
const formatMetres = (m) => (m >= 1000 ? `${+(m / 1000).toFixed(1)} km` : `${m} m`);
let last3DArea = null; // the area the 3D camera was last framed on
function sync3D({ peaks = true } = {}) {
  if (!view3d) return;
  const key = ui.result && ui.area ? areaKey(ui.area) : null;
  const newArea = key !== null && key !== last3DArea;
  if (key !== null) last3DArea = key;
  update3DEmpty(); // reveal the canvas first, so it has a size to frame
  view3d.setData(
    ui.result
      ? { grid: ui.result.grid, values: ui.smoothed, levels: ui.result.levels.map(({ level, fineLines, index }) => ({ level, index, lines: fineLines })), cellMetres: cellSizeMetres(ui.result.grid) }
      : null,
    { newArea, camera: newArea ? savedCamera : null },
  );
  if (newArea) savedCamera = null;
  if (peaks) push3DPeaks();
}

function update3DEmpty() {
  // A saved area still loading isn't "no area": show the scene (the loader says what's happening).
  const empty = !ui.area && !pendingArea;
  $("#empty3d").hidden = !empty || app.dataset.view !== "3d";
  scene3dEl.hidden = empty || app.dataset.view !== "3d";
}

async function ensureView3D() {
  if (view3d) return view3d;
  view3dLoading ??= import("./view3d.js").then(({ createView3D }) => {
    view3d = createView3D(scene3dEl);
    scene3dEl.addEventListener("arrive", (e) => tips.arrived(e.detail.stage));
    view3d.setPinMode(ui.tool === "pin");
    // Pin mode: a tap on the land drops a pin there, then opens its editor.
    scene3dEl.addEventListener("groundtap", (e) => {
      const grid = ui.result?.grid;
      if (!grid || ui.tool !== "pin") return;
      const [lng, lat] = gridToLngLat(grid, e.detail.gx, e.detail.gy);
      setTool("pan");
      addPin({ lng, lat });
      openMapEditor(pins.at(-1), "3d");
    });
    // One tap on a pin edits it (a double tap flies there instead).
    scene3dEl.addEventListener("pintap", (e) => {
      const p = pins.find((q) => q.id === e.detail.id);
      if (p) openMapEditor(p, "3d");
    });
    renderStyleThumbs(createView3D);
    view3d.setOptions(settings3d);
    push3DStyle();
    view3d.onCameraChange(syncCompass);
    view3d.onCameraChange(() => { if (!flyover?.active) saveState(); });
    sync3D();
    push3DPeaks();
    return view3d;
  });
  return view3dLoading;
}

async function setView() {
  app.dataset.view = "3d";
  closeMapEditor();
  closeMenus();
  syncSwatches();
  queueMicrotask(syncResets);
  map.resize();
  update3DEmpty();
  const v = await ensureView3D();
  update3DEmpty();
  v.show();
  tips.in3D();
  moveHint();
}
// First land on a touch screen: how to move around it.
function moveHint() {
  if (!ui.result || !view3d || flyover?.shown || app.dataset.areaMode === "on" || !matchMedia("(pointer: coarse)").matches || localStorage.getItem("maptic:hint3d")) return;
  localStorage.setItem("maptic:hint3d", "1");
  setStatus("Drag to turn · pinch to zoom", "hint");
}

/* ---------- The map: beside the scene, or folded away ----------
   Wide screens: the map sits beside the scene as its companion and can fold
   to a thin strip. Phones: it opens over the scene in Area mode. */
const phoneMQ = matchMedia(PHONE);
const FOLD_KEY = "maptic:mapFolded";
function setMapFolded(folded, save = true) {
  app.dataset.map = folded ? "folded" : "open";
  if (save && !flyover?.shown) localStorage.setItem(FOLD_KEY, folded ? "1" : "0");
  if (folded) closeMenus();
  requestAnimationFrame(() => map.resize().redraw());
}
// Tablets start with the map folded, so the scene has room.
function foldedByDefault() {
  const saved = localStorage.getItem(FOLD_KEY);
  return saved == null ? matchMedia("(max-width: 1024px)").matches : saved === "1";
}
setMapFolded(foldedByDefault(), false);
let areaClosing = 0;
function setAreaMode(on) {
  if (on) flyover?.pause();
  clearTimeout(areaClosing);
  // On phones the sheet slides away before it's gone.
  const slide = !on && phoneMQ.matches && ["on", "closing"].includes(app.dataset.areaMode);
  app.dataset.areaMode = on ? "on" : slide ? "closing" : "off";
  const settle = () => { if (!on) app.dataset.areaMode = "off"; $("#area-sheet").style.removeProperty("--drag"); };
  if (slide) areaClosing = setTimeout(settle, 200);
  else settle();
  $("#nav-area")?.setAttribute("aria-pressed", String(on));
  closeMenus();
  if (!on) setTool("pan");
  requestAnimationFrame(() => map.resize().redraw());
  if (on && ui.loadFailed) setLoadFailed(true); // the map covers the scene's message
  if (on) tips.onMap();
  else if (slide) {
    moveHint(); // back to the scene, with land to turn
    if (ui.loadFailed) setLoadFailed(true); // the scene says it from here
  }
}
setAreaMode(false);
// Brings the map on screen: unfolds it, or opens Area mode on phones.
function openMap() {
  if (phoneMQ.matches) setAreaMode(true);
  else if (app.dataset.map === "folded") setMapFolded(false);
  if (!phoneMQ.matches) tips.onMap();
}
$("#fold-map").addEventListener("click", () => setMapFolded(true));
$("#map-strip").addEventListener("click", () => setMapFolded(false));
$("#scene-area-btn").addEventListener("click", openMap);
$("#area-done-btn").addEventListener("click", () => setAreaMode(false));
$("#area-scrim").addEventListener("click", () => setAreaMode(false));
// Drag the sheet's head down to close it.
{
  const head = $("#area-head");
  const sheet = $("#area-sheet");
  let from = null;
  head.addEventListener("pointerdown", (e) => { from = e.clientY; head.setPointerCapture(e.pointerId); });
  head.addEventListener("pointermove", (e) => { if (from != null) sheet.style.setProperty("--drag", `${Math.max(0, e.clientY - from)}px`); });
  head.addEventListener("pointerup", (e) => {
    if (from == null) return;
    const far = e.clientY - from > 80;
    from = null;
    if (far) setAreaMode(false);
    else sheet.style.removeProperty("--drag");
  });
  head.addEventListener("pointercancel", () => { from = null; sheet.style.removeProperty("--drag"); });
}
phoneMQ.addEventListener("change", () => { if (!phoneMQ.matches) setAreaMode(false); requestAnimationFrame(() => map.resize()); });


// 3D settings
// 3D line style: contours or ridgelines.
const lineStyleGroup = $('[data-setting3d="lineStyle"]');
function syncLineStyle() {
  for (const b of lineStyleGroup.querySelectorAll("[data-value]")) {
    b.setAttribute("aria-pressed", String(b.dataset.value === settings3d.lineStyle));
  }
  $("#ridge-options").hidden = settings3d.lineStyle !== "ridges";
  $("#dither-options").hidden = settings3d.lineStyle !== "dither";
  syncShadeControls();
  app.dataset.lineStyle = settings3d.lineStyle;
  $("#contour-slot").dataset.lineStyle = settings3d.lineStyle;
}
// Hill shading is for line styles (dither is shading already); the light
// direction serves whichever is on.
function syncShadeControls() {
  const dither = settings3d.lineStyle === "dither";
  for (const el of document.querySelectorAll(".hillshade-only")) el.hidden = dither;
  $("#hillshade-strength").hidden = dither || !settings3d.hillShade;
  $("#light-row").hidden = !(dither || settings3d.hillShade);
}
const DITHER_PATTERNS = [
  { value: "bayer2", label: "Bayer 2×2" },
  { value: "bayer4", label: "Bayer 4×4" },
  { value: "ordered", label: "Bayer 8×8" },
  { value: "floyd-steinberg", label: "Floyd–Steinberg" },
  { value: "atkinson", label: "Atkinson (Macintosh)" },
  { value: "jarvis", label: "Jarvis–Judice–Ninke" },
  { value: "stucki", label: "Stucki" },
  { value: "sierra", label: "Sierra" },
  { value: "burkes", label: "Burkes" },
  { value: "halftone", label: "Halftone" },
  { value: "lines", label: "Lines" },
  { value: "crosshatch", label: "Hatch" },
  { value: "noise", label: "Grain" },
];
const ASPECTS = [
    { value: "view", label: "Match the view" },
    { value: "1:1", label: "Square 1:1" },
    { value: "4:5", label: "Portrait 4:5" },
    { value: "3:4", label: "Portrait 3:4" },
    { value: "2:3", label: "Portrait 2:3" },
    { value: "9:16", label: "Story 9:16" },
    { value: "3:2", label: "Landscape 3:2" },
    { value: "16:9", label: "Landscape 16:9" },
    { value: "21:9", label: "Wide 21:9" },
];
// One setter for the panel dropdown and the Export menu's frame picker.
function setExportAspect(v) {
  settings3d.exportAspect = v;
  view3d?.setOptions({ exportAspect: v });
  syncExportFrame();
  updateExportPreview(); // the Export dialog's preview takes the new shape
  syncResets();
  saveState();
}
// The same choices as small shapes: in the Export menu and in the 3D view's corner.
const frameGrids = [$("#export-frame-grid"), $("#frame-panel-grid")];
// The video bar has it as a dropdown.
const videoFrame = createSelect($("#video-frame"), {
  value: settings3d.exportAspect,
  options: ASPECTS,
  onChange: setExportAspect,
});
$("#video-frame .select-trigger").setAttribute("aria-label", "Video shape");
for (const frameGrid of frameGrids) for (const o of ASPECTS) {
  const [a, b] = o.value === "view" ? [0, 0] : o.value.split(":").map(Number);
  const k = a ? 14 / Math.max(a, b) : 0;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "export-frame-option";
  btn.dataset.value = o.value;
  btn.setAttribute("aria-label", o.label);
  btn.innerHTML = `<i style="width:${a ? Math.round(a * k) : 14}px;height:${a ? Math.round(b * k) : 10}px"${a ? "" : ' class="is-view"'}></i><span>${a ? o.value : "View"}</span>`;
  btn.addEventListener("click", (e) => { e.stopPropagation(); setExportAspect(o.value); });
  frameGrid.append(btn);
}
function syncExportFrame() {
  flyover?.fit(); // the route video's scene takes the shape
  videoFrame.set(settings3d.exportAspect);
  for (const grid of frameGrids) {
    for (const b of grid.children) b.setAttribute("aria-pressed", String(b.dataset.value === settings3d.exportAspect));
  }
  $("#frame-btn").classList.toggle("has-frame", settings3d.exportAspect !== "view");
  // The PNG's size, for the menu: 3200 px on the long side of the frame.
  const el = $("#scene3d");
  const w = el?.clientWidth || 4;
  const h = el?.clientHeight || 3;
  const [a, b] = settings3d.exportAspect === "view" ? [w, h] : settings3d.exportAspect.split(":").map(Number);
  const r = a / b;
  const fw = r > w / h ? h * r : w;
  const fh = r > w / h ? h : w / r;
  const k = 3200 / Math.max(fw, fh);
  $("#png-size-hint").textContent = `${Math.round(fw * k)} × ${Math.round(fh * k)} px`;
  $("#frame-panel-hint").textContent =
    settings3d.exportAspect === "view"
      ? "Exports match the view."
      : `Exports are ${Math.round(fw * k)} × ${Math.round(fh * k)} px. The preview in the corner shows the frame.`;
}
syncExportFrame();
$("#export-btn").addEventListener("click", syncExportFrame); // the view may have been resized
const patternSelect = createSelect($("#pattern-select"), {
  label: "ditherPattern-label",
  value: settings3d.ditherPattern,
  options: DITHER_PATTERNS,
  onChange: (v) => {
    settings3d.ditherPattern = v;
    view3d?.setOptions({ ditherPattern: v });
    syncDotShape();
    syncResets();
    saveState();
  },
});
// Dot shape: for grid patterns only (halftone is round already; strokes have none).
const dotShapes = $(".dot-shapes");
function syncDotShape() {
  for (const b of dotShapes.querySelectorAll("[data-value]")) {
    b.setAttribute("aria-pressed", String(b.dataset.value === settings3d.ditherShape));
  }
  $("#dot-shape-row").hidden = ["halftone", "lines", "crosshatch"].includes(settings3d.ditherPattern);
}
dotShapes.addEventListener("click", (e) => {
  const b = e.target.closest("[data-value]");
  if (!b) return;
  settings3d.ditherShape = b.dataset.value;
  view3d?.setOptions({ ditherShape: settings3d.ditherShape });
  syncDotShape();
  syncResets();
  saveState();
});
syncDotShape();
lineStyleGroup.addEventListener("click", (e) => {
  const b = e.target.closest("[data-value]");
  if (!b) return;
  settings3d.lineStyle = b.dataset.value;
  syncLineStyle();
  view3d?.setOptions({ lineStyle: settings3d.lineStyle });
});
syncLineStyle();

for (const input of document.querySelectorAll("input[data-setting3d]")) {
  const key = input.dataset.setting3d;
  if (input.type === "range") setSlider(input);
  input.addEventListener("input", () => {
    const steps = SLIDER_STEPS[key];
    settings3d[key] = input.type === "checkbox" ? input.checked : steps ? steps[Number(input.value)] : Number(input.value);
    if (key === "exaggeration") {
      setSlider(input);
      $("#exaggeration-value").textContent = `${settings3d.exaggeration}×`;
    }
    if (key === "edgeFade") {
      setSlider(input);
      const v = settings3d.edgeFade;
      $("#edgeFade-value").textContent = v === 0 ? "Off" : v <= 0.2 ? "Subtle" : v <= 0.4 ? "Medium" : "Strong";
    }
    if (key === "ridgeWidth") {
      setSlider(input);
      $("#ridgeWidth-value").textContent = `${settings3d.ridgeWidth} px`;
    }
    if (key === "ditherSize" || key === "ditherLight" || key === "ditherContrast") {
      setSlider(input);
      const v = settings3d[key];
      $(`#${key}-value`).textContent = key === "ditherSize" ? `${v} px` : key === "ditherLight" ? `${v}°` : `${v}×`;
    }
    if (key === "hillShade") syncShadeControls();
    if (key === "hillShadeStrength") {
      setSlider(input);
      $("#hillShadeStrength-value").textContent = `${Math.round(settings3d.hillShadeStrength * 100)}%`;
    }
    if (key === "ridgeSpacing" || key === "ridgeAngle") {
      setSlider(input);
      $(`#${key}-value`).textContent = key === "ridgeAngle" ? `${input.value}°` : formatMetres(settings3d.ridgeSpacing);
    }
    view3d?.setOptions({ [key]: settings3d[key] });
  });
}
const syncBgSwatches = colourField($("#bg-swatches"), {
  title: "Background",
  presets: [
    { name: "Charcoal", colour: "#1d1b1f" }, { name: "Night", colour: "#0f1a2e" },
    { name: "White", colour: "#ffffff" }, { name: "Paper", colour: "#f3efe6" },
  ],
  get: () => ({ colour: settings3d.background }),
  pick: (c) => setBackground(c),
});
function setBackground(color) {
  settings3d.background = color;
  syncBgSwatches();
  view3d?.setOptions({ background: color });
}
syncBgSwatches();

// Camera popover: views, tilt, turn, zoom, field of view. Sliders follow
// the camera as it moves (drag, keys, spin) while the popover is open.
const cameraBtn = $("#camera-btn");
const cameraPanel = $("#camera-panel");
const camInputs = Object.fromEntries([...cameraPanel.querySelectorAll("[data-camera]")].map((el) => [el.dataset.camera, el]));
let unfollowCamera = null;
function syncCameraPanel() {
  if (!view3d || cameraPanel.hidden) return;
  const c = view3d.getCamera();
  // Zoom slider is logarithmic: −4.32…5.64 is 0.05×…50×.
  const values = { zoom: Math.log2(c.zoom), fov: c.fov };
  for (const [key, input] of Object.entries(camInputs)) {
    if (document.activeElement !== input) input.value = values[key];
    setSlider(input);
  }
  syncOrbit(c);
  const zn = $("#cam-zoom-num");
  const fn = $("#cam-fov-num");
  if (document.activeElement !== zn) zn.value = String(+c.zoom.toFixed(c.zoom < 1 ? 3 : 2));
  if (document.activeElement !== fn) fn.value = String(+c.fov.toFixed(1));
}
function setCameraPanel(open) {
  cameraPanel.hidden = !open;
  cameraBtn.setAttribute("aria-expanded", String(open));
  unfollowCamera?.();
  unfollowCamera = open && view3d ? view3d.onCameraChange(syncCameraPanel) : null;
  syncCameraPanel();
  liftPreview();
}
// Phones: a bottom sheet doesn't cover the scene; the scene shrinks to the
// space above it, so you see what you change. One resize when a sheet opens
// or changes height, not during its slide. A full settings sheet covers the
// screen: the scene keeps its size behind it (no resize either way).
function liftPreview() {
  requestAnimationFrame(syncSceneCover);
}
function openSheet() {
  if (!phoneMQ.matches) return null;
  if (app.dataset.sheet === "half") return $(".panel.properties");
  // Not Export: its preview is the scene at its full size.
  return [cameraPanel, framePanel, $("#saved-panel"), document.querySelector(".pin-editor.is-docked")].find((el) => el && !el.hidden) ?? null;
}
const sideMQ = matchMedia(PHONE_SIDE); // sheets beside the scene
let sceneCover = -1;
let sceneSide = -1;
function syncSceneCover() {
  const sheet = openSheet() ?? (sideMQ.matches && app.dataset.sheet === "full" ? $(".panel.properties") : null);
  const side = sheet && sideMQ.matches ? Math.round(sheet.offsetWidth - (innerWidth - scene3dEl.parentElement.getBoundingClientRect().right)) : 0;
  if (side !== sceneSide) app.style.setProperty("--sheet-side", `${(sceneSide = side)}px`);
  if (sideMQ.matches) { if (sceneCover) app.style.setProperty("--sheet-cover", `${(sceneCover = 0)}px`); return; }
  if (phoneMQ.matches && app.dataset.sheet === "full") return;
  let cover = 0;
  // Where the sheet ends up (it may still be sliding in): on the bottom bar.
  if (sheet) cover = Math.max(0, Math.round(scene3dEl.parentElement.getBoundingClientRect().bottom - ($(".rail").getBoundingClientRect().top - sheet.offsetHeight)));
  if (cover === sceneCover) return;
  sceneCover = cover;
  view3d?.setCover(cover);
  app.style.setProperty("--sheet-cover", `${cover}px`);
}

cameraBtn.addEventListener("click", () => {
  setFramePanel(false);
  setCameraPanel(cameraPanel.hidden);
});
// Export frame: a corner button opens the frame picker. One popover at a time.
const frameBtn = $("#frame-btn");
const framePanel = $("#frame-panel");
function setFramePanel(open) {
  framePanel.hidden = !open;
  frameBtn.setAttribute("aria-expanded", String(open));
  if (open) syncExportFrame();
  liftPreview();
}
frameBtn.addEventListener("click", () => {
  setCameraPanel(false);
  setFramePanel(framePanel.hidden);
});
// The scene makes room for whichever sheet opens.
{
  const watch = new MutationObserver(liftPreview);
  watch.observe(app, { attributes: true, attributeFilter: ["data-sheet"] });
  for (const el of [cameraPanel, framePanel, $("#saved-panel"), $("#export-menu")]) watch.observe(el, { attributes: true, attributeFilter: ["hidden"] });
  const sizes = new ResizeObserver(liftPreview);
  for (const el of [cameraPanel, framePanel, $("#saved-panel"), $("#export-menu"), $(".panel.properties")]) sizes.observe(el);
  phoneMQ.addEventListener("change", liftPreview);
  sideMQ.addEventListener("change", liftPreview);
}
document.addEventListener("pointerdown", (e) => {
  if (!framePanel.hidden && !e.target.closest("#frame-panel, #frame-btn")) setFramePanel(false);
});
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !framePanel.hidden) setFramePanel(false);
});
for (const [key, input] of Object.entries(camInputs)) {
  input.addEventListener("input", () => {
    const v = Number(input.value);
    view3d?.setCamera({ [key]: key === "zoom" ? 2 ** v : v });
    syncCameraPanel();
  });
}
// Typed zoom and field of view, for exact values.
for (const [input, key] of [[$("#cam-zoom-num"), "zoom"], [$("#cam-fov-num"), "fov"]]) {
  input.addEventListener("input", () => {
    const v = Number(input.value);
    if (input.value === "" || !Number.isFinite(v) || v <= 0) return;
    view3d?.setCamera({ [key]: v });
  });
  input.addEventListener("change", () => syncCameraPanel());
}
// Orbit: tilt from straight down (−89…−1), turn (−180…180, 0 = north), roll.
const axisInputs = Object.fromEntries([...cameraPanel.querySelectorAll("[data-axis]")].map((el) => [el.dataset.axis, el]));
const tenth = (v) => Math.round(v * 10) / 10;
const signedTurn = (t) => tenth((((t + 540) % 360) + 360) % 360 - 180);
function syncOrbit(c) {
  const axes = { x: tenth(c.tilt - 90), y: signedTurn(c.turn), z: tenth(c.roll) };
  for (const [k, input] of Object.entries(axisInputs)) {
    if (document.activeElement !== input) input.value = axes[k];
  }
  // Ring handle sits at the turn; the globe's pole and equator show the tilt.
  const a = (c.turn * Math.PI) / 180;
  const handle = $(".orbit-handle");
  handle.setAttribute("cx", (50 + 44 * Math.sin(a)).toFixed(2));
  handle.setAttribute("cy", (50 - 44 * Math.cos(a)).toFixed(2));
  const fromTop = ((90 - c.tilt) * Math.PI) / 180;
  $(".orbit-pole").setAttribute("cy", (50 - 30 * Math.sin(fromTop)).toFixed(2));
  $(".orbit-equator").setAttribute("ry", Math.abs(30 * Math.cos(fromTop)).toFixed(2)); // looking up from the ground flips it
  $(".orbit-globe").setAttribute("transform", `rotate(${c.roll.toFixed(1)} 50 50)`);
}
for (const [k, input] of Object.entries(axisInputs)) {
  input.addEventListener("input", () => {
    const v = Number(input.value);
    if (!Number.isFinite(v) || input.value === "" || input.value === "-") return;
    view3d?.setCamera(k === "x" ? { tilt: v + 90 } : k === "y" ? { turn: (v + 360) % 360 } : { roll: v });
  });
  input.addEventListener("change", () => syncCameraPanel());
}
{
  const dial = $("#orbit-dial");
  let mode = null;
  const toDial = (e) => {
    const r = dial.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * 100, y: ((e.clientY - r.top) / r.height) * 100 };
  };
  const drag = (e) => {
    if (!view3d) return;
    const p = toDial(e);
    if (mode === "turn") {
      const turn = (Math.atan2(p.x - 50, -(p.y - 50)) * 180) / Math.PI;
      view3d.setCamera({ turn: (turn + 360) % 360 });
    } else {
      // The pole follows the pointer: higher on the globe = closer to the ground.
      const up = Math.min(0.9998, Math.max(0.0175, (50 - p.y) / 30));
      view3d.setCamera({ tilt: 90 - (Math.asin(up) * 180) / Math.PI });
    }
  };
  dial.addEventListener("pointerdown", (e) => {
    const p = toDial(e);
    mode = Math.hypot(p.x - 50, p.y - 50) > 36 ? "turn" : "tilt";
    dial.setPointerCapture(e.pointerId);
    dial.classList.add("is-dragging");
    drag(e);
  });
  dial.addEventListener("pointermove", (e) => { if (dial.hasPointerCapture(e.pointerId)) drag(e); });
  const end = () => { mode = null; dial.classList.remove("is-dragging"); };
  dial.addEventListener("pointerup", end);
  dial.addEventListener("lostpointercapture", end);
}
// Reset the angle only (the corner view); zoom and field of view stay.
// Reset: the whole area again, from the corner angle, at 1× zoom.
$("#orbit-reset").addEventListener("click", () => view3d?.resetView());

for (const b of cameraPanel.querySelectorAll("[data-view-preset]")) {
  b.addEventListener("click", () => view3d?.setViewPreset(b.dataset.viewPreset));
}
// Compass needle: points to north on screen.
const compassNeedle = $(".compass-needle");
function syncCompass() {
  const c = view3d.getCamera();
  compassNeedle.style.transform = `rotate(${(c.turn + c.roll).toFixed(1)}deg)`;
}
$("#north-btn").addEventListener("click", () => view3d?.northUp());

// Stays open while you work the scene; closes on Esc or a click elsewhere.
document.addEventListener("pointerdown", (e) => {
  if (!cameraPanel.hidden && !e.target.closest?.(".scene3d-tools, .scene3d-canvas")) setCameraPanel(false);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !cameraPanel.hidden) { setCameraPanel(false); cameraBtn.focus(); }
});

// Map | 3D split: drag the handle between the panels (up/down on phones).
const stageEl = $(".stage");
// Toolbar labels show whenever the map is wide enough, in either tab.
new ResizeObserver(() => {
  $(".stage-tools").classList.toggle("is-compact", $("#map").clientWidth < 560);
}).observe($("#map"));

const splitHandle = $("#split-handle");
const SPLIT_KEY = "maptic:split";
const phoneQuery = window.matchMedia(PHONE);
let resizeFrame = 0;
// Each panel keeps room for its own controls (the map's tool row and zoom buttons).
const MIN_MAP_PX = 300;
const MIN_3D_PX = 240;
const MIN_PHONE_PX = 160;
function splitLimits() {
  const r = stageEl.getBoundingClientRect();
  const size = phoneQuery.matches ? r.height : r.width;
  const lo = ((phoneQuery.matches ? MIN_PHONE_PX : MIN_MAP_PX) / size) * 100;
  const hi = 100 - ((phoneQuery.matches ? MIN_PHONE_PX : MIN_3D_PX) / size) * 100;
  return size && lo < hi ? [lo, hi] : [50, 50];
}
function setSplit(pct, save = true) {
  const [lo, hi] = splitLimits();
  const value = Math.round(Math.min(hi, Math.max(lo, pct)) * 10) / 10;
  stageEl.style.setProperty("--split", `${value}%`);
  splitHandle.setAttribute("aria-valuenow", String(Math.round(value)));
  splitHandle.setAttribute("aria-valuemin", String(Math.round(lo)));
  splitHandle.setAttribute("aria-valuemax", String(Math.round(hi)));
  splitHandle.setAttribute("aria-orientation", phoneQuery.matches ? "horizontal" : "vertical");
  if (save) localStorage.setItem(SPLIT_KEY, String(value));
  cancelAnimationFrame(resizeFrame);
  // Resize and draw in the same frame: a resize clears the map's canvas, and
  // drawing a frame later shows it blank for a moment (flicker).
  resizeFrame = requestAnimationFrame(() => map.resize().redraw()); // the 3D view follows by itself
}
let wantedSplit = Number(localStorage.getItem(SPLIT_KEY)) || 37; // the scene leads; the map is its companion
setSplit(wantedSplit, false);
// Keep the panels within their limits as the window changes size.
new ResizeObserver(() => setSplit(wantedSplit, false)).observe(stageEl);
splitHandle.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  e.preventDefault();
  splitHandle.setPointerCapture(e.pointerId);
  splitHandle.classList.add("is-dragging");
  document.body.classList.add("is-resizing");
});
splitHandle.addEventListener("pointermove", (e) => {
  if (!splitHandle.hasPointerCapture(e.pointerId)) return;
  const r = stageEl.getBoundingClientRect();
  wantedSplit = phoneQuery.matches ? ((e.clientY - r.top) / r.height) * 100 : ((e.clientX - r.left) / r.width) * 100;
  setSplit(wantedSplit);
});
const endSplitDrag = () => {
  splitHandle.classList.remove("is-dragging");
  document.body.classList.remove("is-resizing");
};
splitHandle.addEventListener("pointerup", endSplitDrag);
splitHandle.addEventListener("lostpointercapture", endSplitDrag);
splitHandle.addEventListener("dblclick", () => setSplit((wantedSplit = 37)));
splitHandle.addEventListener("keydown", (e) => {
  const now = Number(splitHandle.getAttribute("aria-valuenow"));
  const back = phoneQuery.matches ? "ArrowUp" : "ArrowLeft";
  const fwd = phoneQuery.matches ? "ArrowDown" : "ArrowRight";
  if (e.key === back || e.key === fwd) {
    e.preventDefault();
    setSplit((wantedSplit = now + (e.key === fwd ? 1 : -1) * (e.shiftKey ? 10 : 2)));
  } else if (e.key === "Home" || e.key === "End") {
    e.preventDefault();
    setSplit((wantedSplit = e.key === "End" ? 100 : 0));
  }
});

/* ---------- Export ---------- */
const exportMenu = $("#export-menu");
const exportNameInput = $("#export-name");

const slug = (t) =>
  String(t)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

// Suggested name: the area's name, the spacing and the date,
// e.g. "khumbu-contours-200m-2026-12-16".
function defaultExportName() {
  const area = recent.get().areas.find((a) => a.id === ui.recentAreaId);
  const place = area?.name && !/^-?\d/.test(area.name) ? slug(area.name) : "";
  const interval = effectiveInterval();
  const date = new Date().toISOString().slice(0, 10);
  return [place, "contours", interval ? `${String(interval).replace(".", "-")}m` : "", date].filter(Boolean).join("-");
}

// What the user typed, made safe for a file name; else the suggestion.
function exportName() {
  const typed = exportNameInput.value
    .trim()
    .replace(/\.(svg|png|geojson|json)$/i, "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-")
    .replace(/^[.\s-]+|[.\s-]+$/g, "");
  return typed || defaultExportName();
}

// 3D scene or Flat map: the menu shows the options for the one picked.
let exportKind = "3d";
let lastPane = "3d"; // the pane last worked in, on wide screens
map.getContainer().addEventListener("pointerdown", () => { lastPane = "flat"; }, { capture: true });
scene3dEl.addEventListener("pointerdown", () => { lastPane = "3d"; }, { capture: true });
function setExportKind(kind) {
  exportKind = kind;
  exportMenu.dataset.kind = kind;
  for (const b of exportMenu.querySelectorAll(".export-kind [data-kind]")) b.setAttribute("aria-pressed", String(b.dataset.kind === kind));
  exportNameInput.placeholder = defaultExportName();
  updateExportPreview();
}
for (const b of exportMenu.querySelectorAll(".export-kind [data-kind]")) {
  b.addEventListener("click", () => setExportKind(b.dataset.kind));
}
const closeExport = () => { closeMenus(); $("#export-btn").focus(); };
$("#export-close").addEventListener("click", closeExport);
window.addEventListener("keydown", (e) => {
  if (exportMenu.hidden) return;
  if (e.key === "Escape") closeExport();
  // Tab stays in the window: from the last control round to the first, and back.
  if (e.key !== "Tab") return;
  const stops = [...exportMenu.querySelectorAll("button, input")].filter((el) => !el.disabled && el.checkVisibility());
  const at = stops.indexOf(document.activeElement);
  if (at > 0 && at < stops.length - 1) return;
  if (at === 0 && !e.shiftKey) return;
  if (at === stops.length - 1 && e.shiftKey) return;
  e.preventDefault();
  stops.at(e.shiftKey ? -1 : 0).focus();
}, { capture: true }); // before the other Esc handlers close it
// The scene took a new size (a sheet closed): its preview follows.
new ResizeObserver(() => { if (exportKind === "3d") updateExportPreview(); }).observe(scene3dEl);
// Export preview: the flat map's SVG, or the 3D scene in its frame.
let previewUrl = null;
function updateExportPreview() {
  if (exportMenu.hidden || !ui.result) return;
  if (exportKind === "3d") {
    // Rendered after the dialog lays out, to fill its preview area.
    requestAnimationFrame(() => {
      const box = $(".export-stage").getBoundingClientRect();
      const wide = !phoneMQ.matches;
      view3d?.renderPreview($("#scene-preview"), Math.max(120, box.width - (wide ? 48 : 0)), wide ? Math.max(200, box.height - 48) : 200);
    });
    return;
  }
  const svg = buildSvg(ui.result, flatExportStyle());
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  $("#flat-preview").src = previewUrl;
}
function flatExportStyle() {
  return {
    colorFor,
    width: settings.width,
    indexWidth: settings.indexWidth,
    peaks: settings.peaks ? peaksOnGrid(visiblePeaks().shown) : [],
    peakNames: settings.peakNames,
    peakHeights: settings.peakHeights,
    pins: pinsOnGrid(),
    routes: routesOnGrid(),
  };
}

// Refresh the suggestion each time the menu opens.
$("#export-btn").addEventListener("click", () => {
  if (exportMenu.hidden) return;
  setExportKind(phoneMQ.matches ? "3d" : lastPane);
  // Not on touch screens: focusing would pop up the keyboard over the formats.
  if (!matchMedia("(pointer: coarse)").matches) exportNameInput.focus();
});
exportNameInput.addEventListener("keydown", (e) => {
  // Enter exports the first format (SVG).
  if (e.key === "Enter") { e.preventDefault(); exportMenu.querySelector("[data-export]").click(); }
});
exportMenu.addEventListener("click", async (e) => {
  const item = e.target.closest("[data-export]");
  if (!item || !ui.result) return;
  closeMenus();
  const style = flatExportStyle();
  const peaks = style.peaks;
  const name = exportName();
  if (exportKind === "3d") {
    if (item.dataset.export === "png" && view3d) {
      setStatus("Rendering the 3D view…", "busy");
      await nextFrame(); // let the status show before the heavy render
      download(await view3d.toPng(), `${name}-3d.png`);
      setStatus("PNG ready");
    }
    if (item.dataset.export === "svg" && view3d) {
      setStatus("Drawing the 3D view as vectors…", "busy");
      await nextFrame();
      const svg = await view3d.toSvg({
        onProgress: (p) => setStatus(`Drawing the 3D view as vectors… ${Math.round(p * 100)}%`, "busy"),
      });
      download(new Blob([svg], { type: "image/svg+xml" }), `${name}-3d.svg`);
      setStatus(settings3d.hillShade && settings3d.lineStyle !== "dither" ? "SVG ready: lines only, export PNG to keep hill shading" : "SVG ready");
    }
    return;
  }
  if (item.dataset.export === "svg") exportSvg(ui.result, style, name);
  if (item.dataset.export === "png") await exportPng(ui.result, style, name);
  if (item.dataset.export === "geojson") {
    exportGeoJson({
      type: "FeatureCollection",
      features: [
        ...contourGeoJson().features,
        ...peaks.map((p) => ({
          type: "Feature",
          properties: { kind: "peak", name: p.name, elev: Math.round(p.ele) },
          geometry: { type: "Point", coordinates: [p.lon, p.lat] },
        })),
        ...routes.filter((r) => r.visible).map((r) => ({
          type: "Feature",
          properties: { kind: "route", name: r.name },
          geometry: { type: "MultiLineString", coordinates: r.segments.map((s) => s.map(([lon, lat, ele]) => (ele == null ? [lon, lat] : [lon, lat, ele]))) },
        })),
      ],
    }, name);
  }
});
document.addEventListener("pointerdown", (e) => {
  if (!e.target.closest?.(".menu-wrap")) closeMenus();
  if (!e.target.closest?.(".search")) searchResults.hidden = true;
});

/* ---------- Place search (Nominatim) and recent history ---------- */
const searchForm = $("#search");
const searchInput = $("#search-input");
const searchResults = $("#search-results");
let searchTimer;
let searchAbort;

function menuItem(title, detail, onPick, icon = "") {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "menu-item";
  b.setAttribute("role", "option");
  b.innerHTML = `${icon}<span class="menu-item-text"><span></span><small></small></span>`;
  const text = b.querySelector(".menu-item-text");
  text.firstChild.textContent = title;
  text.lastChild.textContent = detail;
  b.addEventListener("click", onPick);
  return b;
}
const PIN_ICON = '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 14s4.5-4.2 4.5-7.5a4.5 4.5 0 0 0-9 0C3.5 9.8 8 14 8 14Z" /><circle cx="8" cy="6.5" r="1.5" /></svg>';
const AREA_ICON = '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="3.5" width="11" height="9" rx="1" stroke-dasharray="2 1.5" /></svg>';
const CLOCK_ICON = '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" /><path d="M8 5v3l2 1.5" /></svg>';

function sectionHeading(text, action) {
  const h = document.createElement("div");
  h.className = "menu-heading";
  h.textContent = text;
  if (action) h.append(action);
  return h;
}

// With an empty query the search menu lists recent places and areas.
function showRecent() {
  const { places, areas } = recent.get();
  if (!places.length && !areas.length) { searchResults.hidden = true; return; }
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "menu-heading-action";
  clear.textContent = "Clear";
  clear.addEventListener("click", () => { recent.clear(); searchResults.hidden = true; searchInput.focus(); });

  const items = [];
  if (places.length) {
    items.push(sectionHeading("Recent places", clear));
    for (const p of places) items.push(menuItem(p.name, p.detail, () => flyToPlace(p), CLOCK_ICON));
  }
  if (areas.length) {
    items.push(sectionHeading("Recent areas", places.length ? null : clear));
    for (const a of areas) {
      items.push(menuItem(a.name ?? "Unnamed area", areaSize(a.bounds), () => reopenArea(a), AREA_ICON));
    }
  }
  searchResults.replaceChildren(...items);
  searchResults.hidden = false;
}

// A line in the search menu: still looking, or couldn't.
function searchNote(text, help = "", action = null) {
  const el = document.createElement("div");
  el.className = "menu-empty";
  el.setAttribute("role", "status");
  el.append(text);
  if (help) el.append(Object.assign(document.createElement("span"), { className: "menu-empty-help", textContent: help }));
  if (action) {
    const b = Object.assign(document.createElement("button"), { type: "button", className: "ui-button ui-button--secondary menu-empty-action", textContent: action.label });
    b.addEventListener("click", action.run);
    el.append(b);
  }
  searchResults.replaceChildren(el);
  searchResults.hidden = false;
}
async function runSearch(q) {
  clearTimeout(searchTimer);
  searchNote("Searching…");
  searchAbort?.abort();
  searchAbort = new AbortController();
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=${encodeURIComponent(q)}`;
  try {
    const res = await fetch(url, { signal: searchAbort.signal, headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`Search answered ${res.status}`);
    const results = await res.json();
    searchResults.replaceChildren(
      ...(results.length
        ? results.map((r) => {
            const [name, ...rest] = r.display_name.split(", ");
            const [s, n, w, e] = r.boundingbox.map(Number);
            const place = { name, detail: rest.slice(0, 3).join(", "), bounds: { west: w, south: s, east: e, north: n }, lat: +r.lat, lon: +r.lon };
            return menuItem(place.name, place.detail, () => { recent.addPlace(place); flyToPlace(place); }, PIN_ICON);
          })
        : [noPlacesFound()]),
    );
    searchResults.hidden = false;
  } catch (err) {
    if (err.name === "AbortError") return;
    console.error(err);
    searchNote("Couldn't search", "Check your connection, then try again.", { label: "Try again", run: () => { searchInput.focus(); runSearch(q); } });
  }
}

/* ---------- Search pin: marks the chosen place until the search is cleared ---------- */
let placePin = null;
function setPlacePin(place) {
  placePin?.remove();
  placePin = null;
  if (!place) return;
  const b = place.bounds;
  // Older recent places have no point: use the middle of their bounds.
  const lon = Number.isFinite(place.lon) ? place.lon : (b.west + b.east) / 2;
  const lat = Number.isFinite(place.lat) ? place.lat : (b.south + b.north) / 2;
  const el = document.createElement("div");
  el.className = "place-pin";
  el.innerHTML = `
    <div class="place-pin-card">
      <span class="place-pin-name"></span>
      <button type="button" class="place-pin-keep"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.5v9M3.5 8h9" /></svg>Keep as pin</button>
    </div>
    <svg class="place-pin-mark" viewBox="0 0 24 32" aria-hidden="true"><path d="M12 31s10-10.2 10-18.5C22 6.4 17.5 2 12 2S2 6.4 2 12.5C2 20.8 12 31 12 31z"/><circle cx="12" cy="12.5" r="4"/></svg>`;
  el.querySelector(".place-pin-name").textContent = place.name;
  el.querySelector(".place-pin-keep").setAttribute("aria-label", `Keep ${place.name} as a pin`);
  // Clicking it keeps the place as one of your pins, named after it.
  el.addEventListener("click", (e) => {
    e.stopPropagation();
    tips.done("keep");
    setPlacePin(null);
    searchInput.value = "";
    addPin({ lat, lng: lon }, place.name);
    openMapEditor(pins.at(-1));
    setStatus(`${place.name} added to your pins`);
  });
  placePin = new maplibregl.Marker({ element: el, anchor: "bottom" }).setLngLat([lon, lat]).addTo(map);
  tips.show("keep", "Keep this place as one of your pins", el.querySelector(".place-pin-keep"));
  placePin.place = { name: place.name, bounds: b, lat, lon };
}

// Pasted coordinates or a map link: go there, or drop a pin there.
const fmtCoord = ({ lat, lon }) => `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
function showCoordinates(c) {
  searchAbort?.abort();
  const name = fmtCoord(c);
  const d = 0.01; // about 1 km around the point
  const place = { name, detail: "Coordinates", bounds: { west: c.lon - d, east: c.lon + d, south: c.lat - d, north: c.lat + d }, lat: c.lat, lon: c.lon };
  searchResults.replaceChildren(
    menuItem(name, "Go to these coordinates", () => flyToPlace(place), PIN_ICON),
    menuItem("Add a pin here", name, () => {
      searchResults.hidden = true;
      searchInput.value = "";
      setPlacePin(null);
      openMap();
      addPin({ lat: c.lat, lng: c.lon });
      map.easeTo({ center: [c.lon, c.lat], zoom: Math.max(map.getZoom(), 12), duration: 900 });
    }, PIN_ICON),
  );
  searchResults.hidden = false;
}

function flyToPlace(place) {
  searchResults.hidden = true;
  searchInput.value = place.name;
  setPlacePin(place);
  const b = place.bounds;
  const lon = Number.isFinite(place.lon) ? place.lon : (b.west + b.east) / 2;
  const lat = Number.isFinite(place.lat) ? place.lat : (b.south + b.north) / 2;
  const a = ui.area;
  const inArea = !!a && !!ui.result && lon >= a.west && lon <= a.east && lat >= a.south && lat <= a.north;
  // Inside the area: the scene goes there too.
  if (inArea && view3d) {
    const g = ui.result.grid;
    const gx = lonToX(lon) * g.scale - g.px0 - 0.5;
    const gy = latToY(lat) * g.scale - g.py0 - 0.5;
    view3d.flyTo({ id: `place:${lon},${lat}`, gx, gy });
  }
  // Phones show the scene: outside the area, open the map so the result is in sight.
  if (!map.getContainer().offsetWidth) {
    if (inArea) { setStatus(`${place.name} is in your area: open Area to keep it as a pin`, "hint"); return; }
    openMap();
    requestAnimationFrame(() => map.fitBounds([[b.west, b.south], [b.east, b.north]], { padding: 60, maxZoom: 14, duration: 0 }));
    setStatus(`${place.name} is outside your area: Use this view to move the area here`, "hint");
    return;
  }
  map.fitBounds([[b.west, b.south], [b.east, b.north]], { padding: 60, maxZoom: 14, duration: 1200 });
}

function reopenArea(a) {
  searchResults.hidden = true;
  searchInput.value = a.name ?? "";
  const b = a.bounds;
  map.fitBounds([[b.west, b.south], [b.east, b.north]], { padding: 80, duration: 1200 });
  setTool("pan");
  setArea(b);
}

// Names a newly used area: the searched place it sits in, else a reverse
// geocode of its centre, else its coordinates.
async function rememberArea(bounds) {
  const place = recent.placeFor(bounds);
  const id = recent.addArea(bounds, place?.name);
  ui.recentAreaId = id;
  if (place || recent.get().areas.find((x) => x.id === id)?.name) return;
  const lat = (bounds.south + bounds.north) / 2;
  const lon = (bounds.west + bounds.east) / 2;
  let name = `${lat.toFixed(3)}°, ${lon.toFixed(3)}°`;
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=12&lat=${lat}&lon=${lon}`;
    const r = await (await fetch(url, { headers: { Accept: "application/json" } })).json();
    const ad = r.address ?? {};
    name = ad.peak ?? ad.village ?? ad.town ?? ad.city ?? ad.municipality ?? ad.county ?? ad.state ?? r.name ?? name;
  } catch {
    // Offline or rate-limited: keep the coordinates.
  }
  recent.nameArea(id, name);
}

searchInput.addEventListener("focus", () => {
  if (!searchInput.value.trim()) showRecent();
});
searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  const q = searchInput.value.trim();
  searchAbort?.abort(); // for what was typed before
  if (!q) { setPlacePin(null); saveState(); showRecent(); return; }
  const coords = parseCoordinates(q);
  if (coords) { showCoordinates(coords); return; }
  if (q.length < 3) { searchResults.hidden = true; return; }
  // Nominatim asks for at most one request per second.
  searchNote("Searching…"); // not the recent ones: they aren't an answer
  searchTimer = setTimeout(() => runSearch(q), 600);
});
searchForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const first = searchResults.querySelector(".menu-item.is-active") ?? searchResults.querySelector(".menu-item");
  if (first && !searchResults.hidden) first.click();
  else if (searchInput.value.trim()) runSearch(searchInput.value.trim());
});
searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { searchResults.hidden = true; searchInput.blur(); return; }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const items = [...searchResults.querySelectorAll(".menu-item")];
  if (searchResults.hidden || !items.length) return;
  e.preventDefault();
  const i = items.findIndex((el) => el.classList.contains("is-active"));
  const next = e.key === "ArrowDown" ? (i + 1) % items.length : (i <= 0 ? items.length - 1 : i - 1);
  items.forEach((el, j) => el.classList.toggle("is-active", j === next));
  items[next].scrollIntoView({ block: "nearest" });
});

/* ---------- Empty art and loading screen ---------- */
for (const slot of document.querySelectorAll(".stage-empty .empty-art-slot")) slot.outerHTML = mapArt();
function noPlacesFound() {
  const el = document.createElement("div");
  el.className = "menu-empty menu-empty--art";
  el.innerHTML = `${mapArt({ compact: true })}No places found<span class="menu-empty-help">Check the spelling, or paste coordinates (27.9881, 86.9250) or a Google Maps link.</span>`;
  return el;
}

// Shortest time the bar fills on its own, so a fast load still shows it moving.
const MIN_VISIBLE_MS = 650;
// Bar fills to the end (0.3s), then the screen fades (0.25s after it).
const FINISH_MS = 550;
const MAX_WAIT_MS = 8000; // never hold the app back for slow tiles
{
  const screen = document.getElementById("loading-screen");
  const shownAt = performance.now();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    const wait = Math.max(0, MIN_VISIBLE_MS - (performance.now() - shownAt));
    setTimeout(() => {
      screen.classList.add("loading-screen--done");
      screen.setAttribute("aria-busy", "false");
      setTimeout(() => screen.remove(), FINISH_MS);
    }, wait);
  };
  // Ready once the fonts are in and the map has drawn its first view. Not
  // "idle": that also waits on peak searches and label glyphs, which the
  // app can show as they come (a saved area has its own loading card).
  Promise.all([document.fonts.ready, new Promise((r) => (map.loaded() ? r() : map.once("load", r)))]).then(finish);
  setTimeout(finish, MAX_WAIT_MS);
}

// The bold width only matters while bold lines are on.
function syncBoldWidth() {
  const input = document.querySelector('[data-setting="indexWidth"]');
  const off = settings.indexEvery === 0;
  input.disabled = off;
  input.closest(".slider-row").classList.toggle("is-disabled", off);
}
syncBoldWidth();

/* ---------- Panel tabs: Style and Places, remembered between visits ---------- */
// The phone's bottom bar picks the same two tabs (see setSheet).
const TAB_KEY = "maptic:panelTab";
function setPanelTab(group, { save = true } = {}) {
  if (app.dataset.sheetFor !== group) $("#settings-panel").scrollTop = 0;
  app.dataset.sheetFor = group;
  for (const t of document.querySelectorAll(".panel-tabs [role=tab]")) t.setAttribute("aria-selected", String(t.dataset.tab === group));
  if (save) localStorage.setItem(TAB_KEY, group);
}
setPanelTab(localStorage.getItem(TAB_KEY) === "places" ? "places" : "style", { save: false });
for (const t of document.querySelectorAll(".panel-tabs [role=tab]")) t.addEventListener("click", () => setPanelTab(t.dataset.tab));

/* ---------- Panel sections: accordions, remembered between visits ---------- */
{
  const KEY = "maptic:collapsed";
  const collapsed = new Set(JSON.parse(localStorage.getItem(KEY) || "[]"));
  for (const toggle of document.querySelectorAll(".section-toggle")) {
    const body = document.getElementById(toggle.getAttribute("aria-controls"));
    const set = (open) => {
      toggle.setAttribute("aria-expanded", String(open));
      body.hidden = !open;
    };
    set(!collapsed.has(body.id));
    toggle.addEventListener("click", () => {
      const open = toggle.getAttribute("aria-expanded") !== "true";
      set(open);
      if (open) collapsed.delete(body.id);
      else collapsed.add(body.id);
      localStorage.setItem(KEY, JSON.stringify([...collapsed]));
    });
  }
}

/* ---------- Line style thumbnails ----------
   Real renders of one simple scene (two hills and a saddle) in each line
   style, made with the 3D view itself the first time 3D opens. */
function renderStyleThumbs(createView3D) {
  // A small landscape (main peak with a shoulder, a saddle, a lower hill
  // and a valley), cropped so the land fills each card.
  const W = 120;
  const H = 90;
  const values = new Float32Array(W * H);
  const hill = (x, y, cx, cy, rx, ry, h) => h * Math.exp(-(((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2) / 2);
  let min = Infinity;
  let max = -Infinity;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const v =
        150 +
        hill(x, y, 52, 46, 14, 12, 950) + // main peak
        hill(x, y, 70, 36, 10, 8, 620) + // its shoulder
        hill(x, y, 90, 56, 12, 11, 780) + // lower hill across a saddle
        hill(x, y, 26, 30, 14, 11, 480) - // rolling ground
        hill(x, y, 66, 66, 20, 5, 120) + // a valley
        40 * Math.sin(x / 5) * Math.cos(y / 6); // texture
      values[y * W + x] = v;
      min = Math.min(min, v);
      max = Math.max(max, v);
    }
  }
  const grid = { W, H, min, max, values };
  const levels = traceContours(values, W, H, 80).map(({ level, fineLines }) => ({ level, lines: fineLines, index: false }));
  const box = Object.assign(document.createElement("div"), { className: "thumb-stage" });
  document.body.append(box);
  const view = createView3D(box);
  const ink = "#2b2f36";
  try {
    view.setStyle({ color: ink, byHeight: false, width: 1.3, indexWidth: 1.3, colorFor: () => ink });
    view.setOptions({
      background: "#ffffff", exaggeration: 1.5, hideHidden: true, edgeFade: 0,
      ridgeSpacing: (W * 40) / 22, ridgeWidth: 1.3, ridgePerspective: false, ridgeAngle: 0,
      ditherSize: 2, ditherLight: 270, ditherContrast: 1.15,
    });
    view.setData({ grid, values, levels, cellMetres: 40 }, { newArea: true });
    view.show();
    // Cropped: close in on the peaks so the land runs off every edge.
    view.setCamera({ tilt: 42, turn: 15, zoom: 1.65 });
    for (const style of ["contours", "ridges", "dither"]) {
      view.setOptions({ lineStyle: style });
      const img = document.querySelector(`[data-thumb="${style}"]`);
      if (img) img.src = view.snapshot(2);
    }
  } finally {
    view.dispose();
    box.remove();
  }
}

/* ---------- Options: reset, save, restore ----------
   Every option is registered once with how to read it, set it and its
   default. Its reset button (shown while it differs from the default) sets
   the default; on load a saved value is set the same way; Reset all resets
   them all. Setting goes through the control's own handlers, so everything
   that follows a change (labels, rebuilds, 3D) still runs. */
const RESET_ICON = '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.75 8a5.25 5.25 0 1 0 1.6-3.8M2.75 2.25v3h3" /></svg>';
const options = []; // { btn, isDefault, reset, key?, obj?, set? }
const same = (a, b) => String(a) === String(b);
function addOption(row, name, { isDefault, reset, key, obj, set }) {
  if (!row) {
    options.push({ btn: null, isDefault, reset, key, obj, set }); // restored and reset, no button
    return;
  }
  const label = row.querySelector(".field-label") ?? row;
  const after = label.querySelector(".info") ?? label.firstElementChild;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "reset-btn";
  btn.setAttribute("aria-label", `Reset ${name}`);
  btn.dataset.tip = "Reset to default";
  btn.innerHTML = RESET_ICON;
  btn.hidden = true;
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    reset();
    syncResets();
  });
  after.after(btn);
  options.push({ btn, isDefault, reset, key, obj, set });
}
function syncResets() {
  for (const o of options) if (o.btn) o.btn.hidden = o.isDefault();
}
const rowOf = (el) => el.closest(".field, .slider-row, .switch-label");
const nameOf = (row) => {
  if (!row) return "option";
  const el = row?.querySelector(".field-label > span:first-child") ?? row?.querySelector(":scope > span:first-child");
  return (el?.textContent ?? "option").trim().toLowerCase();
};
// An option stored as obj[key], with a setter that runs its control's handlers.
function keyedOption(row, obj, defs, key, set) {
  addOption(row, nameOf(row), { key, obj, set, isDefault: () => same(obj[key], defs[key]), reset: () => set(defs[key]) });
}

// An option's name belongs to its slider or switch. Left alone, a label goes to
// the first control inside it, which is its info or reset button.
document.querySelectorAll("label.slider-row, label.switch-label").forEach((row, i) => {
  const input = row.querySelector(":scope > input");
  if (!input) return;
  input.id ||= `option-${i}`;
  row.htmlFor = input.id;
  const name = (row.querySelector(".field-label > span:first-child") ?? row.querySelector(":scope > span:first-child"))?.textContent.trim();
  if (name && !input.hasAttribute("aria-label")) input.setAttribute("aria-label", name);
});

// Sliders and switches.
for (const [attr, obj, defs] of [["setting", settings, DEFAULTS], ["setting3d", settings3d, DEFAULTS3D]]) {
  for (const input of document.querySelectorAll(`input[data-${attr}]`)) {
    keyedOption(rowOf(input), obj, defs, input.dataset[attr], (v) => {
      const steps = SLIDER_STEPS[input.dataset[attr]];
      if (input.type === "checkbox") input.checked = v;
      else input.value = steps ? stepIndex(steps, v) : v;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }
  // Button groups and cards.
  for (const group of document.querySelectorAll(`[data-${attr}]:not(input)`)) {
    keyedOption(rowOf(group), obj, defs, group.dataset[attr], (v) => group.querySelector(`[data-value="${v}"]`)?.click());
  }
}
keyedOption(null, settings3d, DEFAULTS3D, "exportAspect", (v) => {
  settings3d.exportAspect = v;
  view3d?.setOptions({ exportAspect: v });
  syncExportFrame();
  updateExportPreview();
});
keyedOption(rowOf($("#pattern-select")), settings3d, DEFAULTS3D, "ditherPattern", (v) => {
  settings3d.ditherPattern = v;
  patternSelect.set(v);
  view3d?.setOptions({ ditherPattern: v });
  syncDotShape();
});
// Contour spacing and bold lines (dropdowns).
keyedOption(rowOf($("#interval-select")), settings, DEFAULTS, "interval", (v) => {
  settings.interval = v;
  $("#custom-interval").hidden = v !== "custom";
  intervalSelect.set(v);
  rebuild();
});
keyedOption(rowOf($("#index-select")), settings, DEFAULTS, "indexEvery", (v) => {
  settings.indexEvery = v;
  indexSelect.set(v);
  syncBoldWidth();
  rebuild();
});
// Line colour: each view has its own, with its own default.
function setLineColour(style, def) {
  style.byHeight = def.byHeight;
  style.color = def.color;
  style.gradient = def.gradient;
  applyContourStyle();
}
addOption(rowOf($("#swatches")), "line colour", {
  isDefault: () => settings3d.byHeight === DEFAULTS3D.byHeight && settings3d.color.toLowerCase() === DEFAULTS3D.color.toLowerCase(),
  reset: () => setLineColour(settings3d, DEFAULTS3D),
});
// 3D background.
addOption(rowOf($("#bg-swatches")), "background", {
  isDefault: () => same(settings3d.background.toLowerCase(), DEFAULTS3D.background),
  reset: () => setBackground(DEFAULTS3D.background),
});
// Peak height range.
function resetPeakRange() {
  settings.peakMin = settings.peakMax = null;
  settings.peakRangeFor = null;
  $("#peak-min").value = $("#peak-min").min;
  $("#peak-max").value = $("#peak-max").max;
  $("#peak-min").dispatchEvent(new Event("input", { bubbles: true }));
  syncDualRange();
}
addOption(rowOf($("#peak-range")), "height range", {
  isDefault: () => {
    const own = settings.peakRangeFor === (ui.area ? areaKey(ui.area) : null);
    return !own || (settings.peakMin == null && settings.peakMax == null);
  },
  reset: resetPeakRange,
});

// Reset all: every option and the 3D camera; the area stays.
$("#reset-all").addEventListener("click", () => {
  commitHistory(); // what Undo goes back to
  const camera = view3d?.hasData() ? view3d.getView() : null;
  for (const o of options) if (!o.isDefault()) o.reset();
  setLineColour(settings, DEFAULTS);
  setLineColour(settings3d, DEFAULTS3D);
  settings.customInterval = DEFAULTS.customInterval;
  view3d?.resetView();
  syncResets();
  saveState();
  setStatus("Settings reset", "idle", { label: "Undo", run: () => { stepHistory(-1); if (camera) view3d.setView(camera); } });
});

// Any change in the panel may change which resets show.
for (const type of ["input", "change", "click"]) {
  $("aside.properties").addEventListener(type, () => queueMicrotask(syncResets));
}

/* Saved state: settings, area, map position, tab and 3D camera are kept in
   this browser, so a reload (or an app update) carries on where you were. */
const STATE_KEY = "maptic:state";
let saveTimer = 0;
let restoring = false;
/* ---------- Pins ----------
   Places you mark. Each: { id, lat, lon, label, icon, colour }, where icon
   is a preset key or an uploaded image (data URL). Shown on the map as
   draggable markers, in 3D and in every export. */
let pins = [];

/* ---------- Routes (GPX, KML, GeoJSON, TCX) ----------
   { id, name, colour, width, dashed, visible, segments: [[[lon, lat, ele]...]],
     waypoints: [{ lon, lat, name }], stats, waypointsAdded } */
let routes = [];
let openRoute = null;
const ROUTE_COLOURS = ["#e5484d", "#1668f2", "#2f8a4c", "#f2a516", "#1d1b1f", "#8e4ec6"];
const ROUTE_WIDTHS = [["Thin", 2], ["Medium", 3], ["Thick", 5]];
function routesGeoJson() {
  return {
    type: "FeatureCollection",
    features: routes.filter((r) => r.visible).flatMap((r) => r.segments.map((s) => ({
      type: "Feature",
      properties: { colour: r.colour, width: r.width, dashed: r.dashed ? 1 : 0 },
      geometry: { type: "LineString", coordinates: s.map(([lon, lat]) => [lon, lat]) },
    }))),
  };
}
function routesOnGrid() {
  const grid = ui.result?.grid;
  if (!grid) return [];
  const gx = (lon) => lonToX(lon) * grid.scale - grid.px0 - 0.5;
  const gy = (lat) => latToY(lat) * grid.scale - grid.py0 - 0.5;
  return routes.filter((r) => r.visible).map((r) => ({
    id: r.id, colour: r.colour, width: r.width, dashed: r.dashed,
    segments: r.segments.map((s) => s.map(([lon, lat]) => [gx(lon), gy(lat)])),
  }));
}
function routesChanged({ save = true } = {}) {
  map.getSource("routes")?.setData(routesGeoJson());
  view3d?.setRoutes(routesOnGrid());
  flyover?.refresh();
  renderRouteList();
  if (save) saveState();
}
// The area around a route, with a margin (and at least ~1 km across).
function fitAreaToRoute(r) {
  const b = routeBounds(r.segments);
  const mx = Math.max((b.east - b.west) * 0.12, 0.006);
  const my = Math.max((b.north - b.south) * 0.12, 0.004);
  const area = normalise({ west: b.west - mx, east: b.east + mx, south: b.south - my, north: b.north + my });
  setArea(area);
  map.fitBounds([[area.west, area.south], [area.east, area.north]], { padding: 40, duration: 600 });
}
// Following a route: the player over the scene, and its video (flyover.js).
flyover = createFlyover({
  app,
  getRoutes: () => routes,
  getRoute: (id) => routes.find((r) => r.id === id),
  show: (r) => { r.visible = true; routesChanged(); },
  getShape: () => settings3d.exportAspect,
  rename: (r, name) => renameRoute(r, name),
  addRoute: () => $("#route-upload").click(),
  // Contours between the drawn ones, for flying close to the land.
  getFineLines: fineLines,
  foldMap: (on) => setMapFolded(on || foldedByDefault(), false),
  onFollow: () => renderRouteList(),
  clear: () => {
    if (phoneMQ.matches) { $("#sheet-close").click(); setAreaMode(false); }
    closeMenus();
    setCameraPanel(false);
    setFramePanel(false);
    if (ui.tool === "pin") setTool("pan");
  },
  phone: phoneMQ,
  getView: () => view3d,
  hasArea: () => !!(ui.area ?? pendingArea),
  // The land, once what's drawn is the area that's picked.
  getGrid: () => (ui.result && ui.area && last3DArea === areaKey(ui.area) ? ui.result.grid : null),
  getAreaKey: () => (ui.area ? areaKey(ui.area) : null),
  // How the 3D view draws the land, for the wider piece behind the ending.
  getLook: () => ({
    interval: effectiveInterval(),
    indexEvery: settings.indexEvery,
    smoothing: settings.smoothing,
    cellMetres: cellSizeMetres(ui.grid),
    range: heightRange(),
    options: settings3d,
    style: {
      color: settings3d.color,
      byHeight: settings3d.byHeight,
      gradient: gradientKey(settings3d.gradient),
      width: settings.width,
      indexWidth: settings.indexWidth,
      // The land around may go past the area's own heights.
      colorFor: (level) => {
        const [lo, hi] = heightRange();
        return heightColor(Math.min(hi, Math.max(lo, level)));
      },
    },
  }),
  // A video waits for the peaks: what the search says while it's under way, or null.
  findingPeaks: () => (settings.peaks && searchHere() ? findingText() : null),
  // And says so if some never came.
  peaksMissing: () => {
    if (!settings.peaks || !ui.area) return "";
    const here = areaKey(ui.area);
    if (ui.peaksFailed === here) return "Peaks couldn't be loaded, so they aren't in it.";
    if (ui.peaks?.key !== here) return "";
    return { "osm-part": "Some peaks couldn't be loaded, so they aren't in it.", "dem-fallback": "Peak names couldn't be loaded, so they aren't in it." }[ui.peaks.source] ?? "";
  },
  toGrid: (lon, lat) => {
    const { grid } = ui.result;
    return [lonToX(lon) * grid.scale - grid.px0 - 0.5, latToY(lat) * grid.scale - grid.py0 - 0.5];
  },
  heightAt: (lon, lat) => {
    const e = sampleGrid(ui.result.grid, ui.result.grid.values, lon, lat);
    return Number.isFinite(e) ? e : null;
  },
  isInside: (r) => !!ui.area && inside(routeBounds(r.segments), ui.area),
  fitArea: (r) => fitAreaToRoute(r),
  modeChanged: () => syncExport(),
  save: () => saveState(),
  setStatus: (text, state) => setStatus(text, state),
  fileName: (r) => (r.name || "Route").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").replace(/^[.\s-]+|[.\s-]+$/g, "") || "Route",
});
function followRoute(r) {
  flyover.show(r);
}
const inside = (b, a) => b.west >= a.west && b.east <= a.east && b.south >= a.south && b.north <= a.north;
async function importRouteFiles(files) {
  for (const file of files) {
    if (!isRouteFile(file)) { setStatus(`${file.name} isn't a route file: use GPX, KML, GeoJSON or TCX`, "error"); continue; }
    let parsed;
    try {
      parsed = parseRouteFile(await file.text(), file.name);
    } catch (err) {
      setStatus(`${file.name}: ${err.message || "couldn't be read"}`, "error");
      continue;
    }
    const r = {
      id: Math.random().toString(36).slice(2, 9),
      name: parsed.name,
      colour: ROUTE_COLOURS[routes.length % ROUTE_COLOURS.length],
      width: 3,
      dashed: false,
      visible: true,
      segments: parsed.segments,
      waypoints: parsed.waypoints,
      stats: parsed.stats,
      waypointsAdded: false,
    };
    routes.push(r);
    openRoute = r.id;
    routesChanged();
    tips.done("route");
    if (!ui.area) {
      // Nothing picked yet: the route picks the area, and 3D shows it.
      fitAreaToRoute(r);
      if (app.dataset.view !== "3d") setView("3d");
      setStatus(`${r.name} added`, "ready");
    } else if (!inside(routeBounds(r.segments), ui.area)) {
      setStatus(`${r.name} goes outside the area: Fit area in its row takes it all in`, "hint");
    } else setStatus(`${r.name} added`, "ready");
  }
}

const routeList = $("#route-list");
const EYE_ICON = `<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" /><circle cx="8" cy="8" r="2" /></svg>`;
const EYE_OFF_ICON = `<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 2.5l11 11M6.6 3.7A6 6 0 0 1 8 3.5C12 3.5 14.5 8 14.5 8a12 12 0 0 1-1.9 2.4M10.1 10.4A3 3 0 0 1 8 12.5C4 12.5 1.5 8 1.5 8a12 12 0 0 1 2.6-3" /></svg>`;
function routeStatsText(st) {
  if (!st) return "";
  const m = (v) => `${Math.round(v).toLocaleString()} m`;
  const parts = [formatDistance(st.distance)];
  if (st.ascent != null) parts.push(`↑ ${m(st.ascent)} ↓ ${m(st.descent)}`, `${Math.round(st.min).toLocaleString()}–${m(st.max)}`);
  return parts.join(" · ");
}
function renderRouteList() {
  const focused = document.activeElement?.closest?.("#route-list .route-name");
  const keep = focused ? { id: focused.closest("[data-route]").dataset.route, start: focused.selectionStart, end: focused.selectionEnd } : null;
  routeList.replaceChildren();
  $("#route-help").hidden = routes.length > 0;
  for (const r of routes) {
    const li = document.createElement("li");
    li.className = "pin-row route-row";
    li.dataset.route = r.id;
    const followed = flyover?.route === r;
    li.classList.toggle("is-followed", followed);
    if (followed) li.setAttribute("aria-current", "true");
    const open = openRoute === r.id;
    li.innerHTML = `
      <div class="pin-row-main">
        <button type="button" class="route-swatch" aria-label="Route style" aria-expanded="${open}" style="--swatch:${r.colour}"><i class="${r.dashed ? "is-dashed" : ""}"></i></button>
        <input class="pin-label route-name" type="text" spellcheck="false" aria-label="Route name" placeholder="Route" />
        <button type="button" class="pin-go route-fly" aria-label="Follow route in 3D" data-tip="Follow route in 3D"><svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 3.5v9l7-4.5z" /></svg></button>
        <button type="button" class="pin-go route-visible" aria-pressed="${!r.visible}" aria-label="${r.visible ? "Hide route" : "Show route"}" data-tip="${r.visible ? "Hide route" : "Show route"}">${r.visible ? EYE_ICON : EYE_OFF_ICON}</button>
        <button type="button" class="pin-remove route-remove" aria-label="Remove route" data-tip="Remove route"><svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 4.5 7 7M11.5 4.5l-7 7" /></svg></button>
      </div>
      <p class="route-stats"></p>
      ${open ? `<div class="route-style">
        <div class="pin-colours">${ROUTE_COLOURS.map((c) => `<button type="button" class="pin-colour" data-colour="${c}" style="--swatch:${c}" aria-label="Colour ${c}" aria-pressed="${r.colour === c}"></button>`).join("")}</div>
        <div class="choices" role="group" aria-label="Line width">${ROUTE_WIDTHS.map(([label, w]) => `<button type="button" class="choice-option" data-width="${w}" aria-pressed="${r.width === w}">${label}</button>`).join("")}</div>
        <div class="choices" role="group" aria-label="Line">${[["Solid", false], ["Dashed", true]].map(([label, d]) => `<button type="button" class="choice-option" data-dashed="${d}" aria-pressed="${r.dashed === d}">${label}</button>`).join("")}</div>
        <div class="route-actions">
          <button type="button" class="ui-button ui-button--secondary route-fit">Fit area to route</button>
          ${r.waypoints?.length && !r.waypointsAdded ? `<button type="button" class="ui-button ui-button--secondary route-waypoints">Add ${r.waypoints.length} waypoint${r.waypoints.length > 1 ? "s" : ""} as pins</button>` : ""}
        </div>
      </div>` : ""}`;
    li.querySelector(".route-name").value = r.name;
    li.querySelector(".route-stats").textContent = routeStatsText(r.stats);
    routeList.append(li);
  }
  if (keep) {
    const input = routeList.querySelector(`[data-route="${keep.id}"] .route-name`);
    input?.focus();
    input?.setSelectionRange(keep.start, keep.end);
  }
}
const routeFromEvent = (e) => routes.find((r) => r.id === e.target.closest("[data-route]")?.dataset.route);
routeList.addEventListener("input", (e) => {
  const r = routeFromEvent(e);
  if (!r || !e.target.matches(".route-name")) return;
  renameRoute(r, e.target.value);
});
routeList.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.matches(".route-name")) e.target.blur();
});
// Named in the Places list or the video sidebar: both follow.
function renameRoute(r, name) {
  r.name = name;
  const input = routeList.querySelector(`[data-route="${r.id}"] .route-name`);
  if (input && input.value !== name) input.value = name;
  flyover.renamed();
  saveState();
}
routeList.addEventListener("click", (e) => {
  const r = routeFromEvent(e);
  const t = e.target.closest("button");
  if (!r || !t) return;
  if (t.matches(".route-swatch")) { openRoute = openRoute === r.id ? null : r.id; renderRouteList(); return; }
  if (t.matches(".route-fly")) { followRoute(r); return; }
  if (t.matches(".route-visible")) r.visible = !r.visible;
  else if (t.matches(".route-remove")) {
    const undo = undoable();
    routes = routes.filter((q) => q !== r);
    if (openRoute === r.id) openRoute = null;
    setStatus(`Removed “${r.name || "Route"}”`, "idle", { label: "Undo", run: undo });
  }
  else if (t.dataset.colour) r.colour = t.dataset.colour;
  else if (t.dataset.width) r.width = +t.dataset.width;
  else if (t.dataset.dashed) r.dashed = t.dataset.dashed === "true";
  else if (t.matches(".route-fit")) { fitAreaToRoute(r); return; }
  else if (t.matches(".route-waypoints")) {
    for (const w of r.waypoints) pins.push({ id: Math.random().toString(36).slice(2, 9), lat: w.lat, lon: w.lon, label: w.name || `Pin ${pins.length + 1}`, ...pinStyle });
    r.waypointsAdded = true;
    pinsChanged();
    setStatus(`${r.waypoints.length} pins added`, "ready");
  } else return;
  routesChanged();
});
$("#route-add").addEventListener("click", () => $("#route-upload").click());
$("#route-upload").addEventListener("change", (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  importRouteFiles(files);
});
// Drop a route file anywhere on the page.
{
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes("Files");
  window.addEventListener("dragenter", (e) => { if (!hasFiles(e)) return; depth++; document.body.classList.add("is-dropping"); });
  window.addEventListener("dragleave", (e) => { if (!hasFiles(e)) return; if (--depth <= 0) { depth = 0; document.body.classList.remove("is-dropping"); } });
  window.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    document.body.classList.remove("is-dropping");
    importRouteFiles([...e.dataTransfer.files]);
  });
}
let customIcons = []; // uploaded icons, offered again in every pin's picker
let pinStyle = { icon: "pin", colour: PIN_COLOURS[0] }; // for the next new pin
let openPin = null; // id of the pin whose picker is open
const pinMarkers = new Map();
const pinList = $("#pin-list");

// A pin's height above sea level, from the loaded elevation (null outside it).
function pinHeight(p) {
  if (!ui.grid) return null;
  const e = sampleGrid(ui.grid, ui.grid.values, p.lon, p.lat);
  return Number.isFinite(e) ? e : null;
}
// What a pin shows: its label, and its height when that option is on.
function pinCaption(p) {
  const e = settings.pinHeights ? pinHeight(p) : null;
  const h = e == null ? "" : `${Math.round(e).toLocaleString()} m`;
  return [p.label, h].filter(Boolean).join(" · ");
}
function pinsOnGrid() {
  const grid = ui.result?.grid;
  if (!grid) return [];
  return pins.map((p) => ({
    id: p.id,
    label: pinCaption(p),
    url: iconUrl(p.icon, p.colour),
    gx: lonToX(p.lon) * grid.scale - grid.px0 - 0.5,
    gy: latToY(p.lat) * grid.scale - grid.py0 - 0.5,
  }));
}

function pinsChanged() {
  syncPinMarkers();
  renderPinList();
  renderMapEditor();
  push3DPeaks();
  saveState();
}

function syncPinMarkers() {
  for (const [id, m] of pinMarkers) {
    if (!pins.some((p) => p.id === id)) { m.remove(); pinMarkers.delete(id); }
  }
  for (const p of pins) {
    let m = pinMarkers.get(p.id);
    if (!m) {
      const el = document.createElement("div");
      el.className = "user-pin";
      let dragged = false;
      el.innerHTML = `<img alt="" draggable="false" /><span></span>`;
      m = new maplibregl.Marker({ element: el, anchor: "bottom", draggable: true }).setLngLat([p.lon, p.lat]).addTo(map);
      m.on("dragend", () => {
        const pin = pins.find((q) => q.id === p.id);
        if (!pin) return;
        ({ lng: pin.lon, lat: pin.lat } = m.getLngLat());
        setTimeout(() => { dragged = false; }); // after the click a drag may end with
        renderMapEditor();
        push3DPeaks();
        saveState();
      });
      m.on("dragstart", () => { dragged = true; el.classList.add("is-dragging"); document.body.classList.add("is-dragging-pin"); });
      m.on("dragend", () => { el.classList.remove("is-dragging"); document.body.classList.remove("is-dragging-pin"); });
      el.title = "Drag to move · click to edit";
      m.on("drag", () => {
        if (mapEditor?.id !== p.id) return;
        const { lng, lat } = m.getLngLat();
        mapEditor.lngLat = [lng, lat];
        placeMapEditor();
      });
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (dragged) return; // a drag isn't a click
        openMapEditor(pins.find((q) => q.id === p.id));
        openPin = p.id;
        setPanelTab("places");
        renderPinList();
        pinList.querySelector(`[data-pin="${p.id}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      });
      pinMarkers.set(p.id, m);
    }
    m.setLngLat([p.lon, p.lat]);
    m.getElement().querySelector("img").src = iconUrl(p.icon, p.colour);
    const caption = pinCaption(p);
    m.getElement().querySelector("span").textContent = caption;
    m.getElement().querySelector("span").hidden = !caption;
  }
}

function addPin(lngLat, label) {
  const id = Math.random().toString(36).slice(2, 9);
  pins.push({ id, lat: lngLat.lat, lon: lngLat.lng, label: label ?? `Pin ${pins.length + 1}`, ...pinStyle });
  pinsChanged(); // its editor opens next to it, so the list stays as it is
  setPanelTab("places"); // the new pin shows in the list
  if ($("#status").dataset.state === "hint") setStatus("");
}

const iconButton = (url, label, pressed) =>
  `<button type="button" class="pin-icon-choice" aria-label="${label}" aria-pressed="${pressed}"><img alt="" src="${url}" /></button>`;

// Icon and colour choices for a pin, shared by the panel and the map editor.
const pickerHTML = (p) => `<div class="pin-picker">
        <div class="pin-icons">${Object.entries(ICONS).map(([k, v]) => iconButton(iconUrl(k, p.colour), v.name, p.icon === k).replace("<button", `<button data-icon="${k}"`)).join("")}${customIcons.map((u, i) => iconButton(u, "Your icon", p.icon === u).replace("<button", `<button data-custom="${i}"`)).join("")}<button type="button" class="pin-upload" aria-label="Upload an icon" data-tip="Upload your own icon (PNG, JPG or SVG)"><svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 11V3M4.5 6.5 8 3l3.5 3.5M3 13.5h10" /></svg></button></div>
        <div class="pin-colours" ${p.icon.startsWith("data:") ? "hidden" : ""}>${PIN_COLOURS.map((c) => `<button type="button" class="pin-colour" data-colour="${c}" style="--swatch:${c}" aria-label="Colour ${c}" aria-pressed="${p.colour === c}"></button>`).join("")}</div>
      </div>`;

/* The editor that opens on the map when you click a pin. */
// It floats above the page (not inside the map, which clips), so it can
// open over the side panel; it follows its pin as the map moves.
let mapEditor = null; // { card, el, id, lngLat, where: "map" | "3d", raf }
const phoneLayout = matchMedia(PHONE);
function openMapEditor(p, where = "map") {
  closeMapEditor();
  const el = document.createElement("div");
  el.className = "pin-editor-body";
  el.dataset.pin = p.id;
  el.addEventListener("input", onPinInput);
  el.addEventListener("click", onPinClick);
  el.addEventListener("keydown", (e) => {
    if (e.key === "Escape" || (e.key === "Enter" && e.target.matches(".pin-label"))) { e.preventDefault(); closeMapEditor(); }
  });
  const card = document.createElement("div");
  card.className = "pin-editor";
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", "Edit pin");
  card.append(el);
  app.append(card); // inside the app, so it knows the bottom bar's height
  mapEditor = { card, id: p.id, el, lngLat: [p.lon, p.lat], where, raf: 0 };
  renderMapEditor();
  // The 3D view moves on its own (glides, spin): follow the pin each frame.
  if (where === "3d") {
    const follow = () => { placeMapEditor(); if (mapEditor?.card === card) mapEditor.raf = requestAnimationFrame(follow); };
    follow();
  }
  // Fine pointers type straight away; on touch the keyboard waits for a tap.
  if (matchMedia("(pointer: fine)").matches) {
    const input = el.querySelector(".pin-label");
    input.focus();
    input.select();
  }
}
function closeMapEditor() {
  const ed = mapEditor;
  mapEditor = null;
  if (!ed) return;
  cancelAnimationFrame(ed.raf);
  ed.card.remove();
  liftPreview();
}
// Beside the pin, where there's more room, so the land around it stays in
// sight; above or below it when neither side fits. Always inside the window.
function placeMapEditor() {
  if (!mapEditor) return;
  const { card, lngLat, where, id } = mapEditor;
  // Phones: a bottom sheet, within thumb reach.
  card.classList.toggle("is-docked", phoneLayout.matches);
  liftPreview();
  if (phoneLayout.matches) {
    card.hidden = false;
    card.style.left = "";
    card.style.top = "";
    return;
  }
  let x;
  let y;
  let name; // its label, which the editor keeps clear of
  let box;
  if (where === "3d") {
    const img = document.querySelector(`.pin3d[data-id="${id}"]:not([hidden]) img`);
    const r = img?.getBoundingClientRect();
    name = img?.parentElement.querySelector(".pin3d-label");
    box = scene3dEl.getBoundingClientRect();
    card.hidden = !r || !r.width;
    if (card.hidden) return;
    x = r.left + r.width / 2;
    y = r.bottom;
  } else {
    box = map.getContainer().getBoundingClientRect();
    name = pinMarkers.get(id)?.getElement().querySelector("span");
    const pt = map.project(lngLat);
    x = box.left + pt.x;
    y = box.top + pt.y;
    // Off the visible map: nothing to point at.
    card.hidden = !box.width || pt.x < 0 || pt.y < 0 || pt.x > box.width || pt.y > box.height;
    if (card.hidden) return;
  }
  const w = card.offsetWidth;
  const h = card.offsetHeight;
  const m = 8;
  const reach = Math.max(13, (name?.offsetWidth ?? 0) / 2) + 12; // half its width, and a gap
  const right = x + reach + w < window.innerWidth - m;
  const onLeft = x - reach - w > m;
  let top;
  let left;
  if (right || onLeft) {
    const useRight = right && (!onLeft || box.right - x >= x - box.left);
    left = useRight ? x + reach : x - reach - w;
    top = Math.max(m, y - 20 - h / 2);
  } else {
    top = y - 32 - 8 - h; // above the 26 px icon and its label
    if (top < m) top = y + 8;
    left = Math.min(window.innerWidth - w - m, Math.max(m, x - w / 2));
  }
  card.style.left = `${Math.round(left)}px`;
  card.style.top = `${Math.round(Math.min(top, window.innerHeight - h - m))}px`;
}
map.on("move", placeMapEditor);
window.addEventListener("resize", placeMapEditor);
// A click on the map (not a pin) closes it, as a popup would.
map.on("click", () => { if (ui.tool !== "pin") closeMapEditor(); });
document.addEventListener("pointerdown", (e) => {
  if (mapEditor && !e.target.closest(".pin-editor, .user-pin, .pin3d, .select-menu, #pin-list")) {
    if (!e.target.closest("#map") || mapEditor.where === "3d") closeMapEditor();
  }
});
function renderMapEditor() {
  if (!mapEditor) return;
  const p = pins.find((q) => q.id === mapEditor.id);
  if (!p) { closeMapEditor(); return; }
  const { el } = mapEditor;
  mapEditor.lngLat = [p.lon, p.lat];
  const focused = document.activeElement?.matches(".pin-label") && el.contains(document.activeElement);
  if (focused) {
    // Keep the field being typed in; redraw the rest.
    el.querySelector(".pin-picker").outerHTML = pickerHTML(p);
    placeMapEditor();
    return;
  }
  el.innerHTML = `
    <input class="pin-label" type="text" spellcheck="false" aria-label="Pin label" placeholder="No label" />
    ${pickerHTML(p)}
    <div class="pin-editor-actions">
      <span class="pin-editor-coords">${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}</span>
      <button type="button" class="ui-button ui-button--tertiary pin-remove-text">Remove</button>
    </div>`;
  el.querySelector(".pin-label").value = p.label;
  placeMapEditor();
}

function renderPinList() {
  pinList.replaceChildren();
  $("#pin-help").hidden = pins.length > 0 && ui.tool !== "pin";
  for (const p of pins) {
    const li = document.createElement("li");
    li.className = "pin-row";
    li.dataset.pin = p.id;
    const open = openPin === p.id;
    li.innerHTML = `
      <div class="pin-row-main">
        <button type="button" class="pin-icon-btn" aria-label="Change icon" aria-expanded="${open}"><img alt="" src="${iconUrl(p.icon, p.colour)}" /></button>
        <input class="pin-label" type="text" spellcheck="false" aria-label="Pin label" placeholder="No label" />
        <button type="button" class="pin-go" aria-label="Show on map" data-tip="Show on map"><svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="4.5" /><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2" /></svg></button>
        <button type="button" class="pin-remove" aria-label="Remove pin" data-tip="Remove pin"><svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 4.5 7 7M11.5 4.5l-7 7" /></svg></button>
      </div>
      ${open ? pickerHTML(p) : ""}`;
    li.querySelector(".pin-label").value = p.label;
    pinList.append(li);
  }
}

function pinFromEvent(e) {
  const id = e.target.closest("[data-pin]")?.dataset.pin;
  return pins.find((p) => p.id === id);
}
function onPinInput(e) {
  const p = pinFromEvent(e);
  if (!p || !e.target.matches(".pin-label")) return;
  p.label = e.target.value;
  // Keep the other editor's field in step.
  for (const input of document.querySelectorAll(`[data-pin="${p.id}"] .pin-label`)) if (input !== e.target) input.value = p.label;
  syncPinMarkers();
  push3DPeaks();
}
function onPinClick(e) {
  const p = pinFromEvent(e);
  if (!p) return;
  const t = e.target.closest("button");
  if (!t) return;
  if (t.matches(".pin-icon-btn")) { openPin = openPin === p.id ? null : p.id; renderPinList(); return; }
  if (t.matches(".pin-remove, .pin-remove-text")) { pins = pins.filter((q) => q !== p); if (openPin === p.id) openPin = null; pinsChanged(); return; }
  if (t.matches(".pin-go")) { map.easeTo({ center: [p.lon, p.lat], duration: 700 }); return; }
  if (t.matches(".pin-upload")) { $("#pin-upload").dataset.for = p.id; $("#pin-upload").click(); return; }
  if (t.dataset.icon) p.icon = t.dataset.icon;
  else if (t.dataset.custom) p.icon = customIcons[+t.dataset.custom];
  else if (t.dataset.colour) p.colour = t.dataset.colour;
  else return;
  pinStyle = { icon: p.icon, colour: p.colour };
  pinsChanged();
}
pinList.addEventListener("input", onPinInput);
pinList.addEventListener("click", onPinClick);
$("#pin-upload").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file) return;
  try {
    const url = await readIconFile(file);
    if (!customIcons.includes(url)) customIcons.push(url);
    const p = pins.find((q) => q.id === e.target.dataset.for);
    if (p) p.icon = url;
    pinStyle = { ...pinStyle, icon: url };
    pinsChanged();
  } catch {
    setStatus("That file couldn't be read as an image");
  }
});
const togglePinTool = () => {
  setTool(ui.tool === "pin" ? "pan" : "pin");
  if (ui.tool !== "pin") return;
  closeMapEditor();
  // Where to tap: the 3D view when that's what's on screen, else the map.
  const on3d = app.dataset.view === "3d";
  const onMap = !!map.getContainer().offsetWidth;
  const tap = matchMedia("(pointer: coarse)").matches ? "Tap" : "Click";
  setStatus(on3d && onMap ? `${tap} the map or the 3D land to place a pin` : on3d ? `${tap} the land to place a pin` : `${tap} the map to place a pin`, "hint");
};
$("#pin-btn").addEventListener("click", togglePinTool);
$("#pin3d-btn").addEventListener("click", togglePinTool);
$("#pin-add").addEventListener("click", () => {
  togglePinTool();
  renderPinList();
});
map.on("click", (e) => {
  if (ui.tool !== "pin") return;
  setTool("pan");
  addPin(e.lngLat);
  openMapEditor(pins.at(-1), "map");
});

function saveState() {
  if (restoring) return;
  recordHistory();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { localStorage.setItem(STATE_KEY, JSON.stringify(currentState())); } catch {}
  }, 300);
}
// Everything you've set up: the area, map position, exact 3D camera, every
// setting, pins and routes. Saved for reloads, and as compositions.
function currentState() {
  const c = map.getCenter();
  return {
    settings,
    settings3d,
    area: ui.area ?? pendingArea,
    view: app.dataset.view,
    map: { center: [c.lng, c.lat], zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() },
    camera: flyover?.camera() ?? (view3d?.hasData() ? view3d.getView() : savedCamera),
    pin: placePin?.place ?? null,
    pins,
    routes,
    customIcons,
    pinStyle,
  };
}
let savedCamera = null; // camera to apply once the 3D view frames the restored area
for (const type of ["input", "change", "click"]) {
  document.addEventListener(type, () => queueMicrotask(saveState));
}
map.on("moveend", saveState);

function restoreState() {
  let state;
  try { state = JSON.parse(localStorage.getItem(STATE_KEY) || "null"); } catch {}
  if (!state) return;
  restoring = true;
  try {
    applyDoc(state);
    if (state.map?.center) map.jumpTo(state.map);
    if (state.pin) { setPlacePin(state.pin); searchInput.value = state.pin.name; }
    if (state.pinStyle) pinStyle = state.pinStyle;
    savedCamera = state.camera ?? null;
  } finally {
    restoring = false;
    syncResets();
  }
}

/** Applies the parts of your work that undo covers: settings, area, pins. */
function applyDoc(state) {
  {
    const s = state.settings ?? {};
    const s3 = { ...(state.settings3d ?? {}) };
    // Older saves counted ridgelines across the area; turn that into a spacing.
    if (s3.ridgeSpacing === undefined && s3.ridgeCount && state.area) {
      const a = state.area;
      const lat = ((a.north + a.south) / 2) * (Math.PI / 180);
      const size = Math.max((a.east - a.west) * 111320 * Math.cos(lat), (a.north - a.south) * 110574);
      const steps = SLIDER_STEPS.ridgeSpacing;
      s3.ridgeSpacing = steps[stepIndex(steps, size / s3.ridgeCount)];
    }
    // Values with no control of their own.
    if ("customInterval" in s) settings.customInterval = s.customInterval;
    settings.peakMin = s.peakMin ?? null;
    settings.peakMax = s.peakMax ?? null;
    settings.peakRangeFor = s.peakRangeFor ?? null;
    for (const [style, saved] of [[settings, s], [settings3d, s3]]) {
      if ("color" in saved) style.color = saved.color;
      if ("byHeight" in saved) style.byHeight = saved.byHeight;
    }
    settings3d.gradient = cleanStops(s3.gradient) ?? DEFAULT_GRADIENT; // older saves have none
    // Every option with a control, through its own handlers.
    for (const o of options) {
      if (!o.key) continue;
      const saved = (o.obj === settings ? s : s3)[o.key];
      if (saved !== undefined && !same(saved, o.obj[o.key])) o.set(saved);
    }
    if (s3.background) setBackground(s3.background);
    applyContourStyle();
    if (Array.isArray(state.pins)) pins = structuredClone(state.pins);
    routes = Array.isArray(state.routes) ? structuredClone(state.routes) : [];
    for (const r of routes) if (r.stats?.ascent != null && !r.stats.smooth) r.stats = { ...r.stats, ...climbStats(r.segments) };
    if (openRoute && !routes.some((r) => r.id === openRoute)) openRoute = null;
    routesChanged({ save: false });
    if (Array.isArray(state.customIcons)) customIcons = [...state.customIcons];
    if (openPin && !pins.some((p) => p.id === openPin)) openPin = null;
    syncPinMarkers();
    renderPinList();
    renderMapEditor();
    push3DPeaks();
    // The area is drawn once the map's sources exist (see map "load").
    const current = ui.area ?? pendingArea ?? null;
    if (!sameArea(state.area ?? null, current)) {
      // Undone to an area without the followed route: that belongs to Poster.
      if (state.area && flyover?.route && !inside(routeBounds(flyover.route.segments), state.area)) flyover.close();
      if (!state.area) { pendingArea = null; clearArea(); }
      else if (map.getSource("area")) setArea(state.area);
      else pendingArea = state.area;
    }
  }
}

/* ---------- Undo / redo ----------
   Snapshots of your work (settings, area, pins), taken when changes settle,
   so dragging a slider is one step. The map position, 3D camera and tab are
   not part of it. */
const undoStack = [];
let historyAt = -1;
let historyTimer = 0;
let applyingHistory = false;
const docSnapshot = () =>
  JSON.stringify({ settings, settings3d, area: ui.area ?? pendingArea ?? null, pins, routes, customIcons });
function recordHistory() {
  if (applyingHistory || restoring) return;
  clearTimeout(historyTimer);
  historyTimer = setTimeout(commitHistory, 400);
}
function commitHistory() {
  clearTimeout(historyTimer);
  if (applyingHistory) return;
  const snap = docSnapshot();
  if (snap === undoStack[historyAt]) return;
  undoStack.splice(historyAt + 1);
  undoStack.push(snap);
  if (undoStack.length > 100) undoStack.shift();
  historyAt = undoStack.length - 1;
  syncHistoryButtons();
}
function stepHistory(by) {
  commitHistory(); // a change still settling counts as a step
  const to = historyAt + by;
  if (to < 0 || to >= undoStack.length) return;
  historyAt = to;
  applyingHistory = true;
  try {
    applyDoc(JSON.parse(undoStack[to]));
  } finally {
    // Controls report their changes in microtasks; let those pass first.
    setTimeout(() => {
      clearTimeout(historyTimer);
      undoStack[historyAt] = docSnapshot();
      applyingHistory = false;
      syncResets();
      syncHistoryButtons();
      saveState();
    });
  }
  setStatus(by < 0 ? "Undone" : "Redone");
}
/** Call before a change; what it returns takes your work back to here. */
function undoable() {
  commitHistory();
  const at = historyAt;
  return () => { commitHistory(); if (historyAt > at) stepHistory(at - historyAt); };
}
function syncHistoryButtons() {
  $("#undo-btn").disabled = historyAt <= 0;
  $("#redo-btn").disabled = historyAt >= undoStack.length - 1;
  $("#scene-undo").disabled = $("#undo-btn").disabled;
  $("#scene-redo").disabled = $("#redo-btn").disabled;
}
$("#undo-btn").addEventListener("click", () => stepHistory(-1));
$("#redo-btn").addEventListener("click", () => stepHistory(1));
$("#scene-undo").addEventListener("click", () => stepHistory(-1)); // phones
$("#scene-redo").addEventListener("click", () => stepHistory(1));
window.addEventListener("keydown", (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k !== "z" && k !== "y") return;
  // Text fields keep their own undo.
  if (e.target.closest?.('input[type="text"], input[type="search"], textarea, [contenteditable]')) return;
  e.preventDefault();
  stepHistory(k === "y" || e.shiftKey ? 1 : -1);
});
restoreState();
// The scene is the one place: start it up.
setView();
// First visit, nothing picked yet: where to start.
if (!ui.area) setTimeout(() => {
  if (ui.area) return;
  const empty = $(".stage-empty-actions.poster-empty");
  // Phones: the map opens from Area.
  if (phoneMQ.matches) return; // the empty scene has the one button
  if (empty.offsetWidth) tips.show("pick", "Start here: pick the area you want in 3D", empty, "below");
  else if ($("#draw-btn").offsetWidth) tips.show("pick", "Start here: draw the area you want", $("#draw-btn"));
}, 1200);
syncResets();
commitHistory(); // the starting point for undo

// Scrolling panels get overlay scrollbars that don't take content width.
for (const el of document.querySelectorAll(".panel, .camera-panel")) attachOverlayScrollbar(el);

// Phones: a shorter search hint that fits the narrow field.
{
  const input = $("#search-input");
  const full = input.placeholder;
  const phone = matchMedia(PHONE);
  const narrow = matchMedia("(max-width: 1024px)"); // tablets too
  const use = $("#view-btn");
  const sync = () => {
    input.placeholder = phone.matches || narrow.matches ? "Search a place" : full;
    use.setAttribute("aria-label", phone.matches ? "Use this map area" : "Use current view");
  };
  phone.addEventListener("change", sync);
  narrow.addEventListener("change", sync);
  sync();
}

// Tablets: the settings fold away, remembered between visits.
{
  const KEY = "maptic:panel";
  const btn = $("#panel-btn");
  const set = (open) => { app.dataset.panel = open ? "open" : "closed"; btn.setAttribute("aria-expanded", String(open)); };
  set(localStorage.getItem(KEY) === "open"); // the scene first
  btn.addEventListener("click", () => {
    const open = app.dataset.panel === "closed";
    set(open);
    localStorage.setItem(KEY, open ? "open" : "closed");
    requestAnimationFrame(() => map.resize());
  });
}

// Help and shortcuts: a popover from the top bar.
{
  const btn = $("#help-btn");
  const panel = $("#help-panel");
  const set = (open) => { panel.hidden = !open; btn.setAttribute("aria-expanded", String(open)); };
  btn.addEventListener("click", () => set(panel.hidden));
  document.addEventListener("pointerdown", (e) => { if (!panel.hidden && !e.target.closest(".help-wrap")) set(false); });
  window.addEventListener("keydown", (e) => { if (e.key === "Escape" && !panel.hidden) set(false); });
}

/* ---------- Saved compositions ----------
   The whole setup (area, exact camera, every setting, pins, routes) under a
   name, with a small picture of the 3D view, to open again later. */
{
  const btn = $("#saved-btn");
  const panel = $("#saved-panel");
  const list = $("#saved-list");
  const emptyBtn = $("#empty3d-saved");
  const set = (open) => {
    if (open) { closeMenus(); setCameraPanel(false); setFramePanel(false); }
    panel.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
    if (open) render();
    else deleted = null;
  };
  btn.addEventListener("click", () => set(panel.hidden));
  // No area yet: the empty screen offers them too.
  emptyBtn.addEventListener("click", () => set(panel.hidden));
  const syncEmpty = () => { emptyBtn.hidden = !compositions.list().length; };
  syncEmpty();
  document.addEventListener("pointerdown", (e) => {
    if (!panel.hidden && !e.target.closest("#saved-panel, #saved-btn, #empty3d-saved")) set(false);
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !panel.hidden && !e.target.closest(".saved-rename-input")) set(false);
  });

  let deleted = null; // { entry, index, updated }: the last one deleted or overwritten, until the panel closes
  let renaming = null; // id of the composition whose name is being edited
  const PENCIL = '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M10.5 3.5l2 2L6 12H4v-2zM9.5 4.5l2 2" /></svg>';
  const CROSS = '<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 4.5 7 7M11.5 4.5l-7 7" /></svg>';
  const when = (t) => new Date(t).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });

  // A small picture of the 3D view, framed as it would export.
  function thumbnail() {
    if (!view3d?.hasData()) return null;
    const c = document.createElement("canvas");
    if (!view3d.renderPreview(c, 240, 160)) return null;
    const out = document.createElement("canvas");
    out.width = c.width;
    out.height = c.height;
    const g = out.getContext("2d");
    g.fillStyle = settings3d.background || "#ffffff";
    g.fillRect(0, 0, out.width, out.height);
    g.drawImage(c, 0, 0);
    return out.toDataURL("image/jpeg", 0.8);
  }

  // The area's place name, numbered if that name is taken.
  function suggestName() {
    const area = recent.get().areas.find((a) => a.id === ui.recentAreaId);
    const base = area?.name && !/^-?\d/.test(area.name) ? area.name : "Project";
    const taken = new Set(compositions.list().map((c) => c.name));
    if (!taken.has(base)) return base;
    let n = 2;
    while (taken.has(`${base} ${n}`)) n++;
    return `${base} ${n}`;
  }

  // Nothing to keep yet: no area, pins or routes.
  const saveBtn = $("#saved-save");
  const help = $(".saved-help");
  const helpText = help.textContent;
  const updateBtn = $("#saved-update");
  const isEmpty = () => !(ui.area ?? pendingArea) && !pins.length && !routes.length;
  const current = () => compositions.list().find((c) => c.id === openProject) ?? null;
  function syncSave() {
    saveBtn.disabled = isEmpty();
    const open = current();
    updateBtn.hidden = !open || saveBtn.disabled;
    saveBtn.textContent = updateBtn.hidden ? "Save current" : "Save as new";
    saveBtn.classList.toggle("ui-button--primary", updateBtn.hidden);
    saveBtn.classList.toggle("ui-button--secondary", !updateBtn.hidden);
    help.textContent = saveBtn.disabled ? "Nothing to save yet. Pick an area, or add a pin or route first."
      : open ? `You're working on “${open.name}”.` : helpText;
  }
  const NO_ROOM = "Couldn't save: this browser's storage is full. Delete a project and try again.";
  updateBtn.addEventListener("click", () => {
    const entry = current();
    if (!entry || isEmpty()) { syncSave(); return; }
    const index = compositions.list().findIndex((c) => c.id === entry.id);
    try {
      compositions.update(entry.id, { thumb: thumbnail(), state: structuredClone(currentState()) });
      deleted = { entry, index, updated: true };
      render();
    } catch (err) {
      console.error(err);
      setStatus(NO_ROOM, "error");
    }
  });

  saveBtn.addEventListener("click", () => {
    if (isEmpty()) { syncSave(); return; } // cleared while the panel was open
    try {
      const entry = compositions.add({ name: suggestName(), thumb: thumbnail(), state: structuredClone(currentState()) });
      deleted = null;
      setOpenProject(entry.id);
      renaming = entry.id; // straight into naming it
      render();
      setStatus(`Saved “${entry.name}”`, "ready");
    } catch (err) {
      console.error(err);
      setStatus(NO_ROOM, "error");
    }
  });

  function open(entry) {
    flyover.close();
    const s = structuredClone(entry.state);
    const before = ui.area ?? pendingArea ?? null;
    restoring = true;
    try {
      applyDoc(s);
      if (s.map?.center) map.jumpTo(s.map);
      setPlacePin(s.pin ?? null);
      searchInput.value = s.pin?.name ?? "";
      if (s.pinStyle) pinStyle = s.pinStyle;
    } finally {
      restoring = false;
      syncResets();
    }
    // Same area, already drawn: move the camera now. Otherwise once the
    // area's contours are in and framed.
    if (s.area && sameArea(s.area, before) && view3d?.hasData()) view3d.setView(s.camera);
    else {
      savedCamera = s.camera ?? null;
      last3DArea = null;
    }
    saveState();
    setOpenProject(entry.id);
    set(false);
    setStatus(`Opened “${entry.name}”`, "ready");
  }

  function finishRename(id, input, keep) {
    if (renaming !== id) return;
    renaming = null;
    const name = input.value.trim();
    if (keep && name) {
      try { compositions.rename(id, name); } catch {}
    }
    render();
  }

  function render() {
    const items = compositions.list();
    syncEmpty();
    syncSave();
    list.replaceChildren();
    if (deleted) {
      const li = document.createElement("li");
      li.className = "saved-item saved-item--deleted";
      const undo = Object.assign(document.createElement("button"), { type: "button", className: "link-button", textContent: "Undo" });
      undo.addEventListener("click", () => {
        try { compositions.restore(deleted.entry, deleted.index); } catch {}
        deleted = null;
        render();
      });
      li.append(Object.assign(document.createElement("span"), { textContent: `${deleted.updated ? "Updated" : "Deleted"} “${deleted.entry.name}”` }), undo);
      list.append(li);
    }
    if (!items.length && !deleted) {
      const li = document.createElement("li");
      li.className = "saved-empty";
      li.innerHTML = `${mapArt({ compact: true })}<strong>No projects yet</strong><span>Set up a view you like, then save it here.</span>`;
      list.append(li);
      return;
    }
    for (const entry of items) {
      const li = document.createElement("li");
      li.className = "saved-item";
      if (entry.id === openProject) li.setAttribute("aria-current", "true");
      const thumb = entry.thumb
        ? Object.assign(document.createElement("img"), { className: "saved-thumb", src: entry.thumb, alt: "" })
        : Object.assign(document.createElement("span"), { className: "saved-thumb saved-thumb--none" });
      const text = document.createElement("span");
      text.className = "saved-text";
      const meta = Object.assign(document.createElement("span"), { className: "saved-meta", textContent: when(entry.at) });
      if (renaming === entry.id) {
        const input = Object.assign(document.createElement("input"), {
          type: "text", className: "saved-rename-input", value: entry.name, ariaLabel: "Project name", maxLength: 80,
        });
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") { e.preventDefault(); finishRename(entry.id, input, true); }
          if (e.key === "Escape") { e.preventDefault(); finishRename(entry.id, input, false); }
        });
        input.addEventListener("blur", () => finishRename(entry.id, input, true));
        text.append(input, meta);
        li.append(thumb, text);
        list.append(li);
        requestAnimationFrame(() => { input.focus(); input.select(); });
        continue;
      }
      const openBtn = Object.assign(document.createElement("button"), { type: "button", className: "saved-open" });
      openBtn.setAttribute("aria-label", `Open ${entry.name}`);
      text.append(Object.assign(document.createElement("span"), { className: "saved-name", textContent: entry.name }), meta);
      openBtn.append(thumb, text);
      openBtn.addEventListener("click", () => open(entry));
      const rename = Object.assign(document.createElement("button"), { type: "button", className: "ui-button ui-button--tertiary icon-button saved-action", innerHTML: PENCIL });
      rename.setAttribute("aria-label", `Rename ${entry.name}`);
      rename.dataset.tip = "Rename";
      rename.addEventListener("click", () => { renaming = entry.id; render(); });
      const del = Object.assign(document.createElement("button"), { type: "button", className: "ui-button ui-button--tertiary icon-button saved-action", innerHTML: CROSS });
      del.setAttribute("aria-label", `Delete ${entry.name}`);
      del.dataset.tip = "Delete";
      del.addEventListener("click", () => {
        const index = compositions.list().findIndex((c) => c.id === entry.id);
        try { compositions.remove(entry.id); } catch {}
        deleted = { entry, index };
        render();
      });
      li.append(openBtn, rename, del);
      list.append(li);
    }
  }
}

/* ---------- Phone: bottom bar and settings sheet ---------- */
{
  const phone = matchMedia(PHONE);
  const navPlaces = $("#nav-places");
  const navStyle = $("#nav-style");
  const navArea = $("#nav-area");
  const navVideo = $("#nav-video");
  const exportBtn = $("#export-btn");
  const panel = $("#settings-panel");
  const chips = $("#sheet-chips");
  const STATES = ["closed", "half", "full"];
  app.dataset.sheet = "closed";

  // One sheet, three homes: Places (peaks, pins, routes), Style (the scene's
  // look) and, in Flyover, Video (its settings and route).
  function setSheet(state, group = app.dataset.sheetFor || "style") {
    app.dataset.sheet = state;
    setPanelTab(group, { save: false });
    navPlaces.setAttribute("aria-pressed", String(state !== "closed" && group === "places"));
    navStyle.setAttribute("aria-pressed", String(state !== "closed" && group === "style"));
    navVideo.setAttribute("aria-pressed", String(state !== "closed" && group === "video"));
    if (state !== "closed") {
      closeMenus();
      setCameraPanel(false);
      setFramePanel(false);
      setAreaMode(false);
      buildChips();
      panel.scrollTop = 0;
    }
  }
  const toggleSheet = (group) => setSheet(app.dataset.sheet !== "closed" && app.dataset.sheetFor === group ? "closed" : "half", group);
  navPlaces.addEventListener("click", () => toggleSheet("places"));
  navStyle.addEventListener("click", () => toggleSheet("style"));
  navVideo.addEventListener("click", () => toggleSheet("video"));
  // Poster has no Video sheet.
  $("#mode-poster").addEventListener("click", () => { if (app.dataset.sheetFor === "video") setSheet("closed", "style"); });
  navArea.addEventListener("click", () => {
    setSheet("closed");
    setAreaMode(app.dataset.areaMode !== "on");
  });
  $("#sheet-close").addEventListener("click", () => setSheet("closed"));

  // Grip: drag up for taller, down for shorter or closed; a tap toggles half/full.
  {
    const grip = $("#sheet-grip");
    let y0 = null;
    grip.addEventListener("pointerdown", (e) => { y0 = e.clientY; grip.setPointerCapture(e.pointerId); });
    grip.addEventListener("pointerup", (e) => {
      if (y0 == null) return;
      const dy = e.clientY - y0;
      y0 = null;
      const i = STATES.indexOf(app.dataset.sheet);
      if (Math.abs(dy) < 8) setSheet(app.dataset.sheet === "full" ? "half" : "full");
      else setSheet(STATES[Math.max(0, Math.min(2, i + (dy < 0 ? 1 : -1)))]);
    });
    grip.addEventListener("pointercancel", () => { y0 = null; });
  }

  // Chips: one per section in this sheet; a tap scrolls to it (and opens it).
  function buildChips() {
    const sections = [...panel.querySelectorAll(".property-section")].filter((s) => getComputedStyle(s).display !== "none");
    chips.replaceChildren();
    if (app.dataset.sheetFor === "video") {
      chips.append(Object.assign(document.createElement("span"), { className: "sheet-title", textContent: "Video" }));
      return;
    }
    for (const sec of sections) {
      const toggle = sec.querySelector(".section-toggle");
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = toggle.textContent.trim();
      b.addEventListener("click", () => {
        if (toggle.getAttribute("aria-expanded") === "false") toggle.click();
        sec.scrollIntoView({ behavior: "smooth", block: "start" });
        for (const c of chips.children) c.setAttribute("aria-pressed", String(c === b));
      });
      chips.append(b);
    }
  }

  // Export, in the top bar: a picture in Poster, the video in Flyover. First
  // in line (capture), so the picture's menu doesn't open for a video.
  exportBtn.addEventListener("click", (e) => {
    if (phone.matches) {
      setSheet("closed");
      setAreaMode(false);
    }
    if (!flyover?.shown) return;
    e.stopImmediatePropagation();
    closeMenus();
    if (flyover.active) flyover.exportVideo();
    else $("#route-upload").click(); // the button says so
  }, { capture: true });

  // Popovers in the 3D corner close the sheet (they open above the bar too).
  for (const id of ["#camera-btn", "#frame-btn", "#pin-add", "#saved-btn"]) $(id).addEventListener("click", () => { if (phone.matches) setSheet("closed"); });
  // Adding a pin from the Places sheet: tap the land in the scene.

  // The bar's height, for sheets that sit above it.
  new ResizeObserver(() => app.style.setProperty("--nav-h", `${$(".rail").offsetHeight}px`)).observe($(".rail"));
  phone.addEventListener("change", () => { if (!phone.matches) setSheet("closed", app.dataset.sheetFor === "video" ? "style" : undefined); });
}

// Touch screens: the camera hint in touch words.
if (matchMedia("(pointer: coarse)").matches) {
  $(".camera-hint").textContent = "Drag to turn, drag with two fingers to move, pinch to zoom. Double-tap a pin to go there.";
}

// Phones: the ⋯ menu stands in for undo, redo and help.
{
  const btn = $("#more-btn");
  const menu = $("#more-menu");
  const set = (open) => { menu.hidden = !open; btn.setAttribute("aria-expanded", String(open)); };
  btn.addEventListener("click", () => {
    for (const item of menu.querySelectorAll("[data-proxy]")) item.disabled = $(`#${item.dataset.proxy}`).disabled;
    set(menu.hidden);
  });
  menu.addEventListener("click", (e) => {
    const item = e.target.closest("[data-proxy]");
    if (!item) return;
    set(false);
    // After this tap's pointerdown has passed, so help doesn't close at once.
    setTimeout(() => $(`#${item.dataset.proxy}`).click());
  });
  document.addEventListener("pointerdown", (e) => { if (!menu.hidden && !e.target.closest(".more-wrap")) set(false); });
}

// Peaks became on by default: turn them on once for settings saved before
// that (they remembered "off"); after this, the user's choice stands.
if (!localStorage.getItem("maptic:peaksDefaultOn")) {
  localStorage.setItem("maptic:peaksDefaultOn", "1");
  const cb = $('input[data-setting="peaks"]');
  if (!cb.checked) {
    cb.checked = true;
    cb.dispatchEvent(new Event("input", { bubbles: true }));
    cb.dispatchEvent(new Event("change", { bubbles: true }));
  }
}
