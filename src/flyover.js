// Route flyover: the camera follows a route across the land, with a player
// over the scene, and the same flight exports as a video.
//
// Each route keeps its own setup in route.fly, so it's saved, undone and
// stored in compositions with the route:
//   { start, end (0…1 along it), reverse, camera, length (s), stats }
import { download } from "./export.js";

const FPS = 30;
const SHORT_SIDE = 1080; // video px on its shorter side
const STEPS = 400; // profile samples along the route
const MIN_SECTION = 0.02;
export const FLY_DEFAULTS = { start: 0, end: 1, reverse: false, camera: "chase", length: 30, stats: true };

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
 * app: the page's root. getRoute(id), getView() → the 3D view or null,
 * getGrid() → the loaded elevation or null, toGrid(lon, lat) → [gx, gy],
 * heightAt(lon, lat) → metres, hasArea(), getAreaKey(), isInside(route), fitArea(route), save(),
 * setStatus(text, state), fileName(route).
 */
export function createFlyover(host) {
  const { app } = host;
  const el = $("#flyover");
  const stats = $("#flyover-stats");
  const track = $("#flyover-track");
  const playBtn = $("#flyover-play");
  const handles = Object.fromEntries([...track.querySelectorAll("[data-handle]")].map((b) => [b.dataset.handle, b]));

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
    return { points: points.map((p) => [p.gx, p.gy]), length, heights };
  }
  const heightOf = (p) => {
    const f = clamp(p, 0, 1) * STEPS;
    const i = Math.min(STEPS - 1, Math.floor(f));
    return line.heights[i] + (line.heights[i + 1] - line.heights[i]) * (f - i);
  };
  // Climb from the section's start up to p along the route (wiggles under 5 m don't count).
  function climbTo(p, { start, end, reverse }) {
    const from = reverse ? end : start;
    const n = Math.max(1, Math.round(Math.abs(p - from) * STEPS));
    let low = heightOf(from);
    let up = 0;
    for (let i = 1; i <= n; i++) {
      const h = heightOf(from + ((p - from) * i) / n);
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

  /* ---------- Drawing the player ---------- */
  function drawProfile() {
    const lo = Math.min(...line.heights);
    const span = Math.max(20, Math.max(...line.heights) - lo);
    const d = line.heights.map((h, i) => `${i ? "L" : "M"}${i} ${(38 - ((h - lo) / span) * 34).toFixed(1)}`).join("");
    track.querySelector(".flyover-profile").setAttribute("d", `${d}L${STEPS} 40L0 40Z`);
  }
  function sync() {
    const r = route();
    if (!r) return;
    const f = setup(r);
    $("#flyover-name").textContent = r.name || "Route";
    for (const group of el.querySelectorAll(".choices[data-fly]")) {
      for (const b of group.children) b.setAttribute("aria-pressed", String(b.dataset.value === String(f[group.dataset.fly])));
    }
    for (const input of el.querySelectorAll("input[data-fly]")) input.checked = f[input.dataset.fly];
    if (!line) return;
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
    time = clamp(t, 0, setup().length);
    along = host.getView()?.flyAt(time) ?? 0;
    syncTime();
  }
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
    return view.setFlight({
      id: r.id, colour: r.colour, width: r.width, points: line.points,
      from: f.start, to: f.end, reverse: f.reverse, style: f.camera, duration: f.length,
    });
  }

  /* ---------- Opening and closing ---------- */
  function open(r) {
    if (exporting) return;
    if (id != null && id !== r.id) close();
    if (id === r.id) { play(); return; }
    id = r.id;
    time = 0;
    along = 0;
    app.dataset.flyover = "on";
    if (!host.isInside(r)) {
      host.fitArea(r); // it starts once the land has loaded (refresh)
      host.setStatus("Area fitted to the route, to follow all of it", "hint");
    } else refresh();
  }
  function close() {
    if (id == null) return;
    pause();
    id = null;
    line = null;
    delete app.dataset.flyover;
    el.hidden = stats.hidden = true;
    app.style.removeProperty("--flyover-h");
    const view = host.getView();
    if (!view) return;
    view.setFlight(null);
    view.setPreviewInset(0);
    if (home && homeArea === host.getAreaKey()) view.setView(home);
    else { view.setCamera({ fov: 30 }); view.resetView(); }
    home = homeArea = null;
  }
  /** The routes, the area or the land changed: take it in. */
  function refresh() {
    if (id == null || exporting) return;
    const r = route();
    if (!r || !r.visible || !host.hasArea()) { close(); return; }
    const view = host.getView();
    const grid = host.getGrid();
    if (!view?.hasData() || !grid) { pause(); return; } // still loading
    line = measure(r, grid);
    if (!line) {
      host.setStatus("The route isn't in this area", "error");
      close();
      return;
    }
    const first = el.hidden;
    if (first) { home = view.getView(); homeArea = host.getAreaKey(); }
    if (!plan()) { close(); return; }
    el.hidden = false;
    drawProfile();
    sync();
    seek(time);
    if (first) { fit(); play(); }
  }
  // The corner preview and notes sit above the player.
  function fit() {
    if (el.hidden) return;
    const h = el.offsetHeight + 12;
    app.style.setProperty("--flyover-h", `${h}px`);
    host.getView()?.setPreviewInset(h);
  }
  new ResizeObserver(fit).observe(el);

  /* ---------- Controls ---------- */
  playBtn.addEventListener("click", () => (playing ? pause() : play()));
  $("#flyover-close").addEventListener("click", close);
  el.addEventListener("click", (e) => {
    const b = e.target.closest(".choices[data-fly] [data-value]");
    if (!b) return;
    const key = b.parentElement.dataset.fly;
    const share = time / setup().length;
    change({ [key]: key === "length" ? +b.dataset.value : b.dataset.value });
    replan(() => share * setup().length);
  });
  el.addEventListener("change", (e) => {
    const key = e.target.dataset?.fly;
    if (!key) return;
    change({ [key]: e.target.checked });
    if (key === "reverse") replan(() => 0);
    else sync();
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
    return clamp((pointerX - b.left) / b.width, 0, 1);
  };
  track.addEventListener("pointerdown", (e) => {
    if (!line || e.button) return;
    e.preventDefault();
    pause();
    dragging = e.target.closest("[data-handle]")?.dataset.handle ?? "at";
    handles[dragging].focus({ preventScroll: true });
    track.setPointerCapture(e.pointerId);
    pointerX = e.clientX;
    if (dragging === "at") moveHandle("at", pointerAt());
  });
  track.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    pointerX = e.clientX;
    // Once a frame: trimming plans the flight again.
    queued ||= requestAnimationFrame(() => { queued = 0; if (dragging && line) moveHandle(dragging, pointerAt()); });
  });
  for (const type of ["pointerup", "pointercancel"]) track.addEventListener(type, () => { dragging = null; });
  track.addEventListener("keydown", (e) => {
    const which = e.target.dataset?.handle;
    const by = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
    if (!which || !by || !line) return;
    e.preventDefault();
    pause();
    const f = setup();
    moveHandle(which, (which === "at" ? position(f) : f[which]) + by * (e.shiftKey ? 0.05 : 0.01));
  });

  // Touching the scene stops the flight, to look around; play picks it up again.
  for (const type of ["pointerdown", "wheel"]) {
    $("#scene3d").addEventListener(type, (e) => {
      if (playing && !e.target.closest("#flyover, .scene3d-tools")) pause();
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
  const shareBtn = $("#video-share");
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
    exporting = true;
    stopped = false;
    result = null;
    stage.replaceChildren();
    bar.style.width = "0%";
    $("#video-title").textContent = "Making your video";
    note.textContent = "Starting…";
    cancelBtn.textContent = "Cancel";
    saveBtn.hidden = shareBtn.hidden = true;
    dialog.showModal();
    let video = null;
    try {
      const { startVideo } = await import("./video.js");
      await document.fonts.ready;
      await view.renderFlight({
        fps: FPS,
        short: SHORT_SIDE,
        async start(canvas) {
          stage.replaceChildren(canvas);
          video = await startVideo(canvas, FPS);
        },
        overlay(ctx, W, H, progress) {
          along = progress;
          if (f.stats) drawStats(ctx, W, H);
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
      note.textContent = `${result.name} · ${(result.size / 1e6).toFixed(1)} MB`;
      cancelBtn.textContent = "Close";
      saveBtn.hidden = false;
      // Phones: straight to Photos, Instagram and so on.
      shareBtn.hidden = !(matchMedia("(pointer: coarse)").matches && navigator.canShare?.({ files: [result] }));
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
  $("#flyover-export").addEventListener("click", exportVideo);
  const stop = () => {
    if (exporting) { stopped = true; note.textContent = "Stopping…"; }
    else dialog.close();
  };
  cancelBtn.addEventListener("click", stop);
  dialog.addEventListener("cancel", (e) => { e.preventDefault(); stop(); }); // Esc
  dialog.addEventListener("keydown", (e) => e.stopPropagation()); // no undo or play behind it
  dialog.addEventListener("close", () => { stage.replaceChildren(); result = null; });
  saveBtn.addEventListener("click", () => { if (result) download(result, result.name); });
  shareBtn.addEventListener("click", () => { if (result) navigator.share({ files: [result] }).catch(() => {}); });

  return {
    open,
    close,
    refresh,
    /** The camera to save: the one from before the flight, while following. */
    camera: () => (id != null ? home : null),
    get active() { return id != null; },
  };
}
