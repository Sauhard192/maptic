// Route video: the camera follows a route across the land and ends on a
// graphic of the route with its numbers. The right sidebar picks the route, the bar
// under the scene has the timeline and the video's settings, and the same frames export as a video.
//
// Each route keeps its own setup in route.fly, so it's saved, undone and
// stored in compositions with the route:
//   { start, end (0…1 along it), reverse, camera, length (s, all of it), stats, ending }
import { download } from "./export.js";
import { mapArt } from "./map-art.js";
import { cardFrame, cardLength, drawCard, routeShape, CARD_COVERS } from "./route-card.js";
import { createRouteLand } from "./route-land.js";
import { smoothHeights } from "./routes.js";

const FPS = 30;
const SHORT_SIDE = 1080; // video px on its shorter side
const STEPS = 400; // profile samples along the route
const MIN_SECTION = 0.02;
export const FLY_DEFAULTS = { start: 0, end: 1, reverse: false, camera: "chase", length: 30, stats: true, ending: true };

const $ = (q) => document.querySelector(q);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const metres = (v) => `${Math.round(v).toLocaleString()} m`;
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

function distance([lon0, lat0], [lon1, lat1]) {
  const r = Math.PI / 180;
  const h = Math.sin(((lat1 - lat0) * r) / 2) ** 2 + Math.cos(lat0 * r) * Math.cos(lat1 * r) * Math.sin(((lon1 - lon0) * r) / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(h));
}

/**
 * app: the page's root. getRoutes(), getRoute(id), show(route), rename(route, name), addRoute(),
 * getShape() → "view" or "w:h", clear() puts away menus and sheets,
 * phone: the phone media query, getFineLines() contours between the drawn ones,
 * getLook() how the 3D view draws the land (see route-land.js),
 * foldMap(on) folds the map away, or puts it back; onFollow() when the followed route changes, getView() → the 3D view or null,
 * getGrid() → the loaded elevation or null, toGrid(lon, lat) → [gx, gy],
 * heightAt(lon, lat) → metres, hasArea(), getAreaKey(), isInside(route), fitArea(route), save(),
 * setStatus(text, state), fileName(route), modeChanged() when what Export does changed.
 */
export function createFlyover(host) {
  const { app } = host;
  const el = $("#flyover");
  const stats = $("#flyover-stats");
  const lane = $("#flyover-lane"); // the timeline: the route, then the ending
  const track = $("#flyover-track");
  const endScene = $("#flyover-scene");
  const playBtn = $("#flyover-play");
  const handles = Object.fromEntries([...track.querySelectorAll("[data-handle]")].map((b) => [b.dataset.handle, b]));

  const panel = $("#video-panel");
  const endingCanvas = $("#flyover-ending");
  const scene = $("#scene3d");
  $(".video-empty-art").innerHTML = mapArt({ compact: true });

  let shown = false; // in Flyover mode, rather than Poster
  let routeCount = 0;
  let id = null; // the route being followed
  let home = null; // the camera from before, put back on close
  let homeArea = null; // the area it belongs to
  let line = null; // the part of the route in the area: see measure()
  let time = 0;
  let playing = false;
  let along = 0; // where the marker is, 0…1 of the section
  let exporting = false;

  const route = () => (id == null ? null : host.getRoute(id));
  const setup = (r = route()) => ({ ...FLY_DEFAULTS, ...r?.fly });
  // The flight, then the closing graphic, share the video's length.
  const endingLength = (f = setup()) => (f.ending ? cardLength(f.length) : 0);
  const flightLength = (f = setup()) => f.length - endingLength(f);
  function change(next) {
    const r = route();
    if (!r) return;
    r.fly = { ...setup(r), ...next };
    host.save();
  }

  /* ---------- The route, measured ---------- */
  // Its points in the area, and height and climb at even steps along it.
  function measure(r, grid) {
    const points = [];
    for (const [lon, lat, ele] of r.segments.flat()) {
      const [gx, gy] = host.toGrid(lon, lat);
      if (gx < 0 || gy < 0 || gx > grid.W - 1 || gy > grid.H - 1) continue;
      points.push({ lon, lat, ele, gx, gy });
    }
    if (points.length < 2) return null;
    const at = [0];
    for (let i = 1; i < points.length; i++) at.push(at[i - 1] + distance([points[i - 1].lon, points[i - 1].lat], [points[i].lon, points[i].lat]));
    const length = at[at.length - 1];
    if (!length) return null;
    // The file's own heights when it has them all, else the land's.
    const own = points.every((p) => p.ele != null);
    const heights = [];
    let j = 0;
    for (let i = 0; i <= STEPS; i++) {
      const d = (i / STEPS) * length;
      while (j < points.length - 2 && at[j + 1] < d) j++;
      const k = clamp((d - at[j]) / (at[j + 1] - at[j] || 1), 0, 1);
      const mix = (key) => points[j][key] + (points[j + 1][key] - points[j][key]) * k;
      heights.push(own ? mix("ele") : (host.heightAt(mix("lon"), mix("lat")) ?? heights.at(-1) ?? 0));
    }
    const steps = heights.map((_, i) => (i / STEPS) * length);
    return { points: points.map((p) => [p.gx, p.gy]), at, length, heights, eased: smoothHeights(steps, heights) };
  }
  const heightOf = (p, heights = line.heights) => {
    const f = clamp(p, 0, 1) * STEPS;
    const i = Math.min(STEPS - 1, Math.floor(f));
    return heights[i] + (heights[i + 1] - heights[i]) * (f - i);
  };
  // Climb from the section's start up to p along the route: heights smoothed,
  // and wiggles under 5 m don't count (as in routes.js).
  function climbTo(p, { start, end, reverse }) {
    const from = reverse ? end : start;
    const n = Math.max(1, Math.round(Math.abs(p - from) * STEPS));
    let low = heightOf(from, line.eased);
    let up = 0;
    for (let i = 1; i <= n; i++) {
      const h = heightOf(from + ((p - from) * i) / n, line.eased);
      if (h - low >= 5) { up += h - low; low = h; }
      else if (low - h >= 5) low = h;
    }
    return up;
  }
  // Where the marker is on the whole route.
  const position = (f = setup()) => (f.reverse ? f.end - along * (f.end - f.start) : f.start + along * (f.end - f.start));
  function readout() {
    const f = setup();
    const section = (f.end - f.start) * line.length;
    const digits = section < 10000 ? 2 : 1;
    const p = position(f);
    return `${((along * section) / 1000).toFixed(digits)} km · ${metres(heightOf(p))} · ↑ ${metres(climbTo(p, f))}`;
  }

  // What the last scene shows, for the section being flown and the frame it's in.
  function card() {
    const r = route();
    const f = setup(r);
    const view = host.getView();
    const { ink, halo } = view.getInk();
    const closing = view.getClosing();
    if (!closing) return null;
    const distance = (f.end - f.start) * line.length;
    const from = Math.round(f.start * STEPS);
    const to = Math.round(f.end * STEPS);
    const grid = host.getGrid();
    const look = host.getLook();
    const landed = !!land?.covers(closing, grid);
    let last = null; // the picture, kept while the frame keeps its size
    return {
      points: closing.points,
      width: r.width + 1,
      colour: r.colour,
      name: r.name || "Route",
      distance,
      digits: distance < 1000 ? 2 : 1,
      climb: climbTo(f.reverse ? f.start : f.end, f),
      top: Math.max(...line.heights.slice(from, to + 1)),
      ink,
      background: halo,
      // Without the wider land (still loading, or offline) the 3D view stays.
      land(W, H, k) {
        if (!landed) return null;
        const size = `${W}|${H}|${k}`;
        if (last?.size !== size) last = { size, canvas: land.picture(closing, grid, look.cellMetres, look, W, H, k) };
        return last.canvas;
      },
    };
  }
  let land = null; // the wider land behind it, once there's an ending
  let landTimer = 0;
  let looked = null; // stops listening to the 3D view's look
  async function getLand() {
    const view = host.getView();
    const grid = host.getGrid();
    const closing = setup().ending && grid && view?.getClosing();
    if (!closing) return;
    if (!land) {
      const { createView3D } = await import("./view3d.js");
      land ??= createRouteLand(createView3D);
    }
    await land.load(closing, grid);
  }
  // Soon, once: trimming, resizing and styling ask many times over. The
  // picture is drawn now rather than as the ending starts, which would stutter.
  function wantLand() {
    clearTimeout(landTimer);
    const mine = (landTimer = setTimeout(async () => {
      const go = () => mine === landTimer && !!line && !exporting && !!host.getGrid();
      if (!go()) return;
      await getLand();
      if (!go()) return;
      const look = host.getLook();
      if (setup().ending) await land?.prepare(host.getGrid(), look.cellMetres, look, go);
      if (!go()) return;
      endingCard = null;
      if (endingAt) { showEnding(endingAt); return; }
      if (!setup().ending || !scene.clientWidth) return;
      endingCard = card();
      endingCard?.land(scene.clientWidth, scene.clientHeight, dpr());
    }, 350));
  }

  /* ---------- Drawing the player ---------- */
  function drawProfile() {
    const lo = Math.min(...line.heights);
    const span = Math.max(20, Math.max(...line.heights) - lo);
    const d = line.heights.map((h, i) => `${i ? "L" : "M"}${i} ${(38 - ((h - lo) / span) * 34).toFixed(1)}`).join("");
    track.querySelector(".flyover-profile").setAttribute("d", `${d}L${STEPS} 40L0 40Z`);
  }
  // How the timeline is divided, where following the route stops, and the
  // ending as a small picture of the route's shape.
  function drawTimeline(f, r) {
    lane.firstElementChild.style.flexGrow = flightLength(f);
    endScene.style.flexGrow = endingLength(f);
    // Flown backwards, the profile is mirrored: time always runs to the right.
    track.classList.toggle("is-reversed", f.reverse);
    lane.style.setProperty("--finish", f.reverse ? 1 - f.start : f.end);
    if (!f.ending) return;
    const all = routeShape(line.points, line.at, f.start, f.end, f.reverse);
    const every = Math.ceil(all.length / 150);
    const shape = all.filter((_, i) => i % every === 0 || i === all.length - 1);
    const xs = shape.map((p) => p[0]);
    const ys = shape.map((p) => p[1]);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const k = Math.min(44 / (x1 - x0 || 1e-6), 24 / (y1 - y0 || 1e-6));
    const d = shape.map(([x, y], i) => `${i ? "L" : "M"}${(24 + (x - (x0 + x1) / 2) * k).toFixed(1)} ${(14 + (y - (y0 + y1) / 2) * k).toFixed(1)}`).join("");
    const path = endScene.querySelector("path");
    path.setAttribute("d", d);
    path.style.stroke = r.colour;
  }
  function sync() {
    const r = route();
    if (!r) return;
    const f = setup(r);
    for (const group of app.querySelectorAll(".choices[data-fly]")) {
      for (const b of group.children) b.setAttribute("aria-pressed", String(b.dataset.value === String(f[group.dataset.fly])));
    }
    for (const input of app.querySelectorAll("input[data-fly]")) input.checked = f[input.dataset.fly];
    for (const b of app.querySelectorAll("[data-fly-reset]")) b.hidden = b.dataset.flyReset.split(" ").every((k) => f[k] === FLY_DEFAULTS[k]);
    endScene.hidden = !f.ending;
    if (!line) return;
    drawTimeline(f, r);
    const section = (f.end - f.start) * line.length;
    $("#video-section").textContent = `${(section / 1000).toFixed(section < 10000 ? 2 : 1)} km · ↑ ${metres(climbTo(f.reverse ? f.start : f.end, f))}`;
    track.style.setProperty("--start", f.start);
    track.style.setProperty("--end", f.end);
    for (const k of ["start", "end"]) {
      handles[k].setAttribute("aria-valuenow", String(Math.round(f[k] * 100)));
      handles[k].setAttribute("aria-valuetext", `${((f[k] * line.length) / 1000).toFixed(1)} km`);
    }
    syncTime();
  }
  function syncTime() {
    const f = setup();
    const p = position(f);
    track.style.setProperty("--at", p);
    // The head moves on into the ending.
    const into = f.ending ? clamp((time - flightLength(f)) / endingLength(f), 0, 1) : 0;
    lane.classList.toggle("is-ending", into > 0);
    endScene.style.setProperty("--at", into);
    endScene.setAttribute("aria-valuenow", String(Math.round(into * 100)));
    handles.at.setAttribute("aria-valuenow", String(Math.round(p * 100)));
    handles.at.setAttribute("aria-valuetext", `${((p * line.length) / 1000).toFixed(1)} km`);
    $("#flyover-time").textContent = `${clock(time)} / ${clock(f.length)}`;
    stats.hidden = !f.stats;
    if (!f.stats) return;
    const { ink, halo } = host.getView().getInk();
    stats.style.setProperty("--peak-ink", ink);
    stats.style.setProperty("--peak-halo", halo);
    stats.firstElementChild.textContent = route().name || "Route";
    stats.lastElementChild.textContent = readout();
  }

  /* ---------- Playing ---------- */
  function seek(t) {
    const f = setup();
    time = clamp(t, 0, f.length);
    const flight = flightLength(f);
    along = host.getView()?.flyAt(Math.min(time, flight)) ?? 0;
    syncTime();
    showEnding(f.ending && time > flight ? time - flight : 0);
  }
  // The closing graphic, t seconds in, over the scene; 0 takes it away.
  let endingAt = 0;
  const dpr = () => Math.min(2, window.devicePixelRatio || 1);
  let endingCard = null; // worked out once, before it starts
  function showEnding(t) {
    if (t && line && !endingCard && !host.getGrid()) return; // the area is changing
    if (!t || !line) {
      if (!endingAt) return;
      endingAt = 0;
      endingCard = null;
      endingCanvas.hidden = true;
      delete app.dataset.videoEnding;
      return;
    }
    if (!endingAt) {
      endingCanvas.hidden = false;
      app.dataset.videoEnding = "on";
    }
    endingAt = t;
    endingCard ??= card();
    if (!endingCard) return;
    const W = endingCanvas.clientWidth;
    const H = endingCanvas.clientHeight;
    if (!W || !H) return;
    const w = Math.round(W * dpr());
    const h = Math.round(H * dpr());
    if (endingCanvas.width !== w || endingCanvas.height !== h) Object.assign(endingCanvas, { width: w, height: h });
    const ctx = endingCanvas.getContext("2d");
    ctx.setTransform(dpr(), 0, 0, dpr(), 0, 0);
    ctx.clearRect(0, 0, W, H);
    drawCard(ctx, W, H, t, endingCard);
  }
  new ResizeObserver(() => { if (endingAt) { endingCard = null; showEnding(endingAt); } }).observe(endingCanvas);
  function setPlaying(on) {
    playing = on;
    playBtn.dataset.playing = String(on);
    playBtn.setAttribute("aria-label", on ? "Pause" : "Play");
  }
  let frame = 0;
  let before = 0;
  function step(now) {
    if (!playing) return;
    // A hidden tab stops the frames; carry on from there, don't jump.
    const dt = Math.min(0.1, (now - before) / 1000);
    before = now;
    seek(time + dt);
    if (time >= setup().length) { setPlaying(false); return; }
    frame = requestAnimationFrame(step);
  }
  function play() {
    if (!line || exporting) return;
    if (time >= setup().length) time = 0;
    setPlaying(true);
    before = performance.now();
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(step);
  }
  const pause = () => setPlaying(false);

  // Hands the route to the 3D view; keeps the marker where it is on the route.
  function plan() {
    const r = route();
    const view = host.getView();
    const f = setup(r);
    endingCard = null;
    looked ??= view.onLook(wantLand);
    wantLand();
    return view.setFlight({
      id: r.id, colour: r.colour, width: r.width, points: line.points,
      from: f.start, to: f.end, reverse: f.reverse, style: f.camera, duration: flightLength(f),
      closing: f.ending ? cardFrame : null,
      fine: f.camera === "high" ? null : host.getFineLines, // from high up the drawn lines are enough
    });
  }

  /* ---------- Opening and closing ---------- */
  // The Routes section's own list and buttons, borrowed while in Flyover, so
  // there's one place for routes and nothing is built twice.
  const routeHome = $("#section-routes");
  const routeSlot = $("#video-routes");
  const routeTools = [$("#route-list"), $("#route-add"), $("#route-help")];
  /** A route's name changed: show it everywhere, without planning the flight again. */
  function renamed() {
    if (!shown) return;
    syncPanel();
    if (!line) return;
    endingCard = null;
    syncTime();
    if (endingAt) showEnding(endingAt);
  }
  function syncPanel() {
    panel.hidden = !shown;
    $("#mode-poster").setAttribute("aria-pressed", String(!shown));
    $("#mode-flyover").setAttribute("aria-pressed", String(shown));
    // One button, for the mode you're in and what it can do there.
    $("#export-label").textContent = shown ? "Export video" : "Export image";
    host.modeChanged();
    $("#flyover-start").hidden = !shown || host.getRoutes().length > 0;
    if (!shown) return;
    const routes = host.getRoutes();
    $("#video-empty").hidden = routes.length > 0;
    $("#video-route-group").hidden = !routes.length;
    for (const part of app.querySelectorAll("[data-needs-route]")) part.hidden = id == null;
  }
  /** Switches to Flyover, on this route or the likeliest one. */
  function show(r) {
    if (exporting) return;
    host.clear();
    const wasShown = shown;
    shown = true;
    app.dataset.video = "on";
    const routes = host.getRoutes();
    routeCount = routes.length;
    const pick = r ?? routes.find((q) => q.visible) ?? routes[0];
    syncPanel();
    if (!wasShown) {
      routeSlot.append(...routeTools);
      host.foldMap(true); // the scene leads; the strip beside it opens the map
    }
    if (pick && (r || id == null)) follow(pick);
  }
  /** Back to Poster, with the scene as it was. */
  function close() {
    if (!shown || exporting) return;
    leave();
    shown = false;
    host.setStatus(""); // what Flyover said doesn't concern Poster
    delete app.dataset.video;
    routeHome.prepend(...routeTools);
    syncPanel();
    host.foldMap(false);
  }
  function follow(r) {
    if (id === r.id) { play(); return; }
    leave();
    if (!r.visible) host.show(r);
    id = r.id;
    time = 0;
    along = 0;
    app.dataset.flyover = "on";
    syncPanel();
    host.onFollow();
    if (!host.isInside(r)) {
      host.fitArea(r); // it starts once the land has loaded (refresh)
      host.setStatus("Area fitted to the route, to follow all of it", "hint");
    } else refresh();
  }
  // Stops following; the mode stays.
  function leave() {
    if (id == null) return;
    pause();
    showEnding(0);
    id = null;
    line = null;
    clearTimeout(landTimer);
    looked?.();
    looked = null;
    land?.dispose();
    land = null;
    endingCard = null;
    delete app.dataset.flyover;
    el.hidden = stats.hidden = true;
    delete app.dataset.videoFrame;
    for (const k of ["--flyover-h", "--video-u"]) app.style.removeProperty(k);
    scene.removeAttribute("style");
    syncPanel();
    const view = host.getView();
    if (view) {
      view.setFlight(null);
      view.resize();
      if (home && homeArea === host.getAreaKey()) view.setView(home);
      else { view.setCamera({ fov: 30 }); view.resetView(); }
    }
    home = homeArea = null;
    host.onFollow();
  }
  /** The routes, the area or the land changed: take it in. */
  function refresh() {
    if (!shown || exporting) return;
    const routes = host.getRoutes();
    const added = routes.length > routeCount;
    const empty = !routeCount;
    routeCount = routes.length;
    // The first route, just added: follow it.
    if (id == null && added && empty) { follow(routes[routes.length - 1]); return; }
    syncPanel();
    if (id == null) return;
    const r = route();
    if (!r || !r.visible) {
      // It was removed or hidden: on to another, if there is one.
      leave();
      const next = routes.find((q) => q.visible);
      if (next) follow(next);
      return;
    }
    if (!host.hasArea()) { leave(); return; }
    const view = host.getView();
    const grid = host.getGrid();
    if (!view?.hasData() || !grid) { pause(); return; } // still loading
    line = measure(r, grid);
    if (!line) {
      host.setStatus("The route isn't in this area", "error");
      leave();
      return;
    }
    const first = el.hidden;
    if (first) { home = view.getView(); homeArea = host.getAreaKey(); }
    if (!plan()) { leave(); return; }
    el.hidden = false;
    drawProfile();
    sync();
    if (first) fit();
    seek(time);
    if (first) play();
  }
  // The scene takes the video's shape, as large as fits above the bar.
  const area = $("#video-area");
  function fit() {
    if (!el.offsetHeight || exporting) return; // hidden, or behind the map on phones
    app.style.setProperty("--flyover-h", `${el.offsetHeight + 12}px`);
    app.dataset.videoFrame = "on";
    const w = area.clientWidth;
    const h = area.clientHeight;
    if (w < 40 || h < 40) return;
    const [a, b] = host.getShape().split(":").map(Number); // "view" fills the room
    const shape = a && b ? a / b : w / h;
    const W = Math.round(Math.min(w, h * shape));
    const H = Math.round(Math.min(h, w / shape));
    Object.assign(scene.style, {
      left: `${area.offsetLeft + Math.round((w - W) / 2)}px`,
      top: `${area.offsetTop + Math.round((h - H) / 2)}px`,
      width: `${W}px`,
      height: `${H}px`,
    });
    app.style.setProperty("--video-u", `${Math.min(W, H) / 100}px`);
    host.getView()?.resize();
    endingCard = null;
    wantLand();
    if (line && !playing) seek(time);
  }
  const room = new ResizeObserver(fit);
  room.observe(el);
  room.observe(area);

  /* ---------- Controls ---------- */
  playBtn.addEventListener("click", () => (playing ? pause() : play()));
  $("#mode-poster").addEventListener("click", close);
  $("#mode-flyover").addEventListener("click", () => { if (!shown) show(); });
  for (const q of ["#video-add-route", "#flyover-start-btn", "#empty3d-route"]) $(q).addEventListener("click", () => host.addRoute());
  // Phones: the video settings live in the Video sheet, all in view; wider
  // screens have them under the timeline.
  const options = $("#flyover-options");
  const placeOptions = () => (host.phone.matches ? $("#video-options").append(options) : $(".flyover-controls").prepend(options));
  host.phone.addEventListener("change", placeOptions);
  placeOptions();

  // A setting changed: plan again if it moves the camera, and show the result.
  function apply(next) {
    const old = setup();
    const share = time / old.length;
    change(next);
    if ("start" in next || "reverse" in next) replan(() => 0);
    else if ("ending" in next) { if (next.ending) playEnding(); else { pause(); replan(() => setup().length); } }
    else if ("stats" in next) sync();
    else replan(() => share * setup().length);
  }
  function playEnding() {
    pause();
    replan(() => Math.max(0, flightLength() - 0.5)); // from just before it starts
    play();
  }
  app.addEventListener("click", (e) => {
    if (id == null) return;
    const reset = e.target.closest("[data-fly-reset]");
    if (reset) {
      e.preventDefault(); // inside a switch's label
      apply(Object.fromEntries(reset.dataset.flyReset.split(" ").map((k) => [k, FLY_DEFAULTS[k]])));
      return;
    }
    const b = e.target.closest(".choices[data-fly] [data-value]");
    if (!b) return;
    const key = b.parentElement.dataset.fly;
    apply({ [key]: key === "length" ? +b.dataset.value : b.dataset.value });
  });
  app.addEventListener("change", (e) => {
    const key = e.target.dataset?.fly;
    if (key && id != null) apply({ [key]: e.target.checked });
  });
  function replan(when) {
    if (!line || !plan()) return;
    seek(when());
    sync();
  }

  // The track: drag anywhere to move along the route, or an end to trim it.
  function moveHandle(which, p) {
    const f = setup();
    const view = host.getView();
    if (which === "at") {
      const q = clamp((p - f.start) / (f.end - f.start), 0, 1);
      seek(view.flightTimeAt(f.reverse ? 1 - q : q));
      return;
    }
    if (which === "start") change({ start: clamp(p, 0, f.end - MIN_SECTION) });
    else change({ end: clamp(p, f.start + MIN_SECTION, 1) });
    // Show the end being moved.
    replan(() => view.flightTimeAt((which === "start") !== f.reverse ? 0 : 1));
  }
  let dragging = null;
  let queued = 0;
  let pointerX = 0;
  const pointerAt = () => {
    const b = track.getBoundingClientRect();
    const p = clamp((pointerX - b.left) / b.width, 0, 1);
    return setup().reverse ? 1 - p : p;
  };
  function dragTo() {
    const b = endScene.getBoundingClientRect(); // no width while it's off
    if (dragging === "at" && b.width && pointerX >= b.left) {
      const f = setup();
      seek(flightLength(f) + clamp((pointerX - b.left) / b.width, 0, 1) * endingLength(f));
    } else moveHandle(dragging, pointerAt());
  }
  lane.addEventListener("pointerdown", (e) => {
    if (!line || e.button) return;
    e.preventDefault();
    pause();
    dragging = e.target.closest("[data-handle]")?.dataset.handle ?? "at";
    (endScene.contains(e.target) ? endScene : handles[dragging]).focus({ preventScroll: true });
    lane.setPointerCapture(e.pointerId);
    pointerX = e.clientX;
    if (dragging === "at") dragTo();
  });
  lane.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    pointerX = e.clientX;
    // Once a frame: trimming plans the flight again.
    queued ||= requestAnimationFrame(() => { queued = 0; if (dragging && line) dragTo(); });
  });
  for (const type of ["pointerup", "pointercancel"]) lane.addEventListener(type, () => { dragging = null; });
  lane.addEventListener("keydown", (e) => {
    const which = endScene.contains(e.target) ? "ending" : e.target.dataset?.handle;
    const by = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
    if (!which || !by || !line) return;
    e.preventDefault();
    pause();
    const f = setup();
    const flight = flightLength(f);
    // In the ending, or stepping into it: by time.
    if (which === "ending" || (which === "at" && (time > flight || (by > 0 && time >= flight - 0.01)))) {
      seek(Math.max(which === "ending" ? flight : 0, time, by > 0 ? flight : 0) + by * (e.shiftKey ? 1 : 0.25));
      return;
    }
    const step = by * (e.shiftKey ? 0.05 : 0.01) * (f.reverse ? -1 : 1);
    moveHandle(which, (which === "at" ? position(f) : f[which]) + step);
  });

  // Touching the scene stops the flight, to look around; play picks it up again.
  for (const type of ["pointerdown", "wheel"]) {
    $("#scene3d").addEventListener(type, (e) => {
      if (id == null || e.target.closest("#flyover, .scene3d-tools")) return;
      if (playing) pause();
      if (endingAt) seek(flightLength()); // back to the land, to look around
    }, { capture: true, passive: true });
  }
  window.addEventListener("keydown", (e) => {
    if (e.code !== "Space" || el.hidden || exporting) return;
    if (e.target.closest?.("button, input, textarea, select, a, dialog, [contenteditable]")) return;
    e.preventDefault();
    if (playing) pause();
    else play();
  });

  /* ---------- Video ---------- */
  const dialog = $("#video-dialog");
  const stage = $("#video-stage");
  const note = $("#video-note");
  const bar = $("#video-bar");
  const cancelBtn = $("#video-cancel");
  const saveBtn = $("#video-save");
  let stopped = false;
  let result = null; // the finished File

  // The stats, at the bottom left of the video.
  function drawStats(ctx, W, H) {
    const { ink, halo } = host.getView().getInk();
    const u = Math.min(W, H) / 100;
    ctx.textAlign = "left";
    ctx.lineJoin = "round";
    ctx.fillStyle = ink;
    ctx.strokeStyle = halo;
    ctx.lineWidth = u;
    const rows = [
      { text: route().name || "Route", font: `600 ${4.4 * u}px Inter, sans-serif`, y: H - 11 * u },
      { text: readout(), font: `500 ${3.4 * u}px Inter, sans-serif`, y: H - 6 * u },
    ];
    for (const { text, font, y } of rows) {
      ctx.font = font;
      ctx.strokeText(text, 6 * u, y, W - 12 * u);
      ctx.fillText(text, 6 * u, y, W - 12 * u);
    }
  }
  async function exportVideo() {
    if (!line || exporting) return;
    pause();
    const view = host.getView();
    const resume = time;
    const f = setup();
    let last = null;
    showEnding(0);
    exporting = true;
    stopped = false;
    result = null;
    stage.replaceChildren();
    bar.style.width = "0%";
    $("#video-title").textContent = "Making your video";
    note.textContent = "Starting…";
    cancelBtn.textContent = "Cancel";
    saveBtn.hidden = true;
    dialog.showModal();
    let video = null;
    try {
      const { startVideo } = await import("./video.js");
      await document.fonts.ready;
      // Every peak from the first frame on, rather than popping in partway.
      for (let text; !stopped && (text = host.findingPeaks()); ) {
        if (note.textContent !== text) note.textContent = text;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (stopped) throw new DOMException("Cancelled", "AbortError");
      const missing = host.peaksMissing();
      if (f.ending) {
        note.textContent = "Loading the land for the ending…";
        await Promise.race([getLand(), new Promise((r) => setTimeout(r, 10000))]);
        if (stopped) throw new DOMException("Cancelled", "AbortError");
      }
      const landed = f.ending && land?.covers(view.getClosing(), host.getGrid());
      await view.renderFlight({
        fps: FPS,
        short: SHORT_SIDE,
        async start(canvas) {
          stage.replaceChildren(canvas);
          video = await startVideo(canvas, FPS);
        },
        tail: endingLength(f),
        covered: landed ? CARD_COVERS : Infinity, // without it, the 3D view stays in the picture
        overlay(ctx, W, H, progress, t) {
          along = progress;
          const ending = t - flightLength(f);
          if (f.stats && ending < CARD_COVERS) drawStats(ctx, W, H);
          if (f.ending && ending > 0) drawCard(ctx, W, H, ending, (last ??= card()));
        },
        async frame(i, count) {
          await video.add(i / FPS, 1 / FPS);
          if (i % 5 === 0) {
            bar.style.width = `${((i + 1) / count) * 100}%`;
            note.textContent = `Frame ${i + 1} of ${count}. Keep this tab open.`;
            await new Promise((r) => setTimeout(r)); // let the page draw, and Cancel through
          }
          if (stopped) throw new DOMException("Cancelled", "AbortError");
        },
      });
      note.textContent = "Finishing…";
      const blob = await video.finish();
      if (stopped) throw new DOMException("Cancelled", "AbortError");
      result = new File([blob], `${host.fileName(route())}.${video.ext}`, { type: blob.type });
      bar.style.width = "100%";
      $("#video-title").textContent = "Your video is ready";
      note.textContent = `${result.name} · ${(result.size / 1e6).toFixed(1)} MB${missing ? `. ${missing}` : ""}`;
      cancelBtn.textContent = "Close";
      saveBtn.hidden = false;
      saveBtn.focus();
    } catch (err) {
      await video?.cancel();
      if (stopped) dialog.close();
      else {
        console.error(err);
        $("#video-title").textContent = "Couldn't make the video";
        note.textContent = err?.message || "Something went wrong. Try a shorter one.";
        cancelBtn.textContent = "Close";
      }
    } finally {
      exporting = false;
      refresh();
      if (id != null && line) seek(resume);
    }
  }
  const stop = () => {
    if (exporting) { stopped = true; note.textContent = "Stopping…"; }
    else dialog.close();
  };
  cancelBtn.addEventListener("click", stop);
  dialog.addEventListener("cancel", (e) => { e.preventDefault(); stop(); }); // Esc
  dialog.addEventListener("keydown", (e) => e.stopPropagation()); // no undo or play behind it
  dialog.addEventListener("close", () => { stage.replaceChildren(); result = null; });
  saveBtn.addEventListener("click", () => { if (result) download(result, result.name); });

  return {
    show,
    fit,
    exportVideo,
    pause,
    /** In Flyover mode? */
    get shown() { return shown; },
    /** The route being followed, if any. */
    get route() { return route(); },
    renamed,
    close,
    refresh,
    /** The camera to save: the one from before the flight, while following. */
    camera: () => (id != null ? home : null),
    get active() { return id != null; },
  };
}
