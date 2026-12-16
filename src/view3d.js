// 3D contour view: each contour line is lifted to its real height and drawn
// in perspective. A solid surface in the background colour hides lines
// behind the terrain, like a hidden-line drawing.

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";

const SIZE = 100; // the area's longer side, in scene units
// Surface mesh resolution cap (cells per side). At step 1 every contour lies
// exactly on a mesh edge, so the surface never covers a line it should show.
const MAX_SURFACE = 1100;
const EXPORT_SIZE = 3200; // PNG export: pixels on the longer side

export function createView3D(container) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
  renderer.domElement.className = "scene3d-canvas";
  container.append(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(30, 1, 0.5, 5000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI * 0.495; // never look from below
  controls.minDistance = 15;
  controls.maxDistance = 800;
  controls.autoRotateSpeed = 0.6;

  // Heights are built at 1×; exaggeration scales this group, so the slider is instant.
  const terrain = new THREE.Group();
  scene.add(terrain);

  const lineMat = new LineMaterial({ color: 0xffffff, linewidth: 1, vertexColors: true });
  const indexMat = new LineMaterial({ color: 0xffffff, linewidth: 2, vertexColors: true });
  const surfaceMat = new THREE.MeshBasicMaterial({
    color: 0x000000,
    side: THREE.DoubleSide,
    polygonOffset: true, // push the surface back so lines lying on it stay visible
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 2,
  });

  let data = null;
  let dirty = false;
  let reframe = false; // frame the camera on the next build (a new area)
  let visible = false;
  let frame = 0;
  let surface = null;
  let lines = null;
  let indexLines = null;
  let maxY = 0;
  let extent = { x: SIZE / 2, z: SIZE / 2 }; // half the area's width and depth
  // Grid ↔ scene mapping of the current build (at 1× height).
  let toScene = null;

  // Peaks: HTML markers and labels laid over the canvas, placed each frame.
  const peakLayer = document.createElement("div");
  peakLayer.className = "peaks3d";
  container.append(peakLayer);
  let peaks = []; // [{ gx, gy, ele, name, el, label, w, h }]
  let peakText = { names: true, heights: true };
  const opts = { exaggeration: 1.5, background: "#ffffff", hideHidden: true, spin: false };
  let style = { color: "#ffffff", width: 1, indexWidth: 2.25, byHeight: false, colorFor: () => "#ffffff" };

  function clear() {
    for (const obj of [surface, lines, indexLines]) {
      if (!obj) continue;
      terrain.remove(obj);
      obj.geometry.dispose();
    }
    surface = lines = indexLines = null;
  }

  function build() {
    dirty = false;
    clear();
    if (!data) return;
    const { grid, values, levels, cellMetres } = data;
    const { W, H } = grid;
    const s = SIZE / Math.max(W, H);
    const perMetre = s / cellMetres; // true scale; exaggeration scales the group
    const X = (gx) => (gx - W / 2) * s;
    const Z = (gy) => (gy - H / 2) * s;
    const Y = (e) => (e - grid.min) * perMetre;
    maxY = Y(grid.max);
    extent = { x: (W * s) / 2, z: (H * s) / 2 };
    toScene = { X, Z, Y, s, W, H, values };

    // Lines: one segment list for regular lines, one for bold (index) lines.
    const sets = { normal: { pos: [], col: [] }, index: { pos: [], col: [] } };
    const c = new THREE.Color();
    for (const { level, lines: polylines, index } of levels) {
      const set = index ? sets.index : sets.normal;
      const y = Y(level);
      c.set(style.byHeight ? style.colorFor(level) : style.color);
      for (const line of polylines) {
        for (let i = 0; i < line.length - 1; i++) {
          const [x0, z0] = line[i];
          const [x1, z1] = line[i + 1];
          set.pos.push(X(x0), y, Z(z0), X(x1), y, Z(z1));
          set.col.push(c.r, c.g, c.b, c.r, c.g, c.b);
        }
      }
    }
    const makeLines = (set, mat) => {
      if (!set.pos.length) return null;
      const geo = new LineSegmentsGeometry();
      geo.setPositions(set.pos);
      geo.setColors(set.col);
      const obj = new LineSegments2(geo, mat);
      obj.computeLineDistances();
      terrain.add(obj);
      return obj;
    };
    lines = makeLines(sets.normal, lineMat);
    indexLines = makeLines(sets.index, indexMat);

    // Surface, in the background colour: hides lines that are behind hills.
    const step = Math.max(1, Math.ceil(Math.max(W, H) / MAX_SURFACE));
    const cols = Math.floor((W - 1) / step) + 1;
    const rows = Math.floor((H - 1) / step) + 1;
    const pos = new Float32Array(cols * rows * 3);
    for (let r = 0; r < rows; r++) {
      for (let q = 0; q < cols; q++) {
        const gx = q * step;
        const gy = r * step;
        const i = (r * cols + q) * 3;
        pos[i] = X(gx);
        pos[i + 1] = Y(values[gy * W + gx]);
        pos[i + 2] = Z(gy);
      }
    }
    const idx = new Uint32Array((cols - 1) * (rows - 1) * 6);
    let k = 0;
    for (let r = 0; r < rows - 1; r++) {
      for (let q = 0; q < cols - 1; q++) {
        const a = r * cols + q;
        const b = a + 1;
        const d = a + cols;
        const e = d + 1;
        idx[k++] = a; idx[k++] = d; idx[k++] = b;
        idx[k++] = b; idx[k++] = d; idx[k++] = e;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    surface = new THREE.Mesh(geo, surfaceMat);
    surface.visible = opts.hideHidden;
    terrain.add(surface);

    applyOptions();
  }

  function applyStyle() {
    lineMat.linewidth = style.width;
    indexMat.linewidth = style.indexWidth;
    // Colours are per vertex (to allow colour by height), so rebuild.
    if (data) dirty = true;
    if (visible && dirty) build();
  }

  function applyOptions() {
    scene.background = new THREE.Color(opts.background);
    const { ink, halo } = peakInk();
    peakLayer.style.setProperty("--peak-ink", ink);
    peakLayer.style.setProperty("--peak-halo", halo);
    surfaceMat.color.set(opts.background);
    terrain.scale.y = opts.exaggeration;
    if (surface) surface.visible = opts.hideHidden;
    controls.autoRotate = opts.spin;
  }

  function resetView() {
    resize(); // the view may have just been revealed; frame for its real shape
    const halfY = (maxY * opts.exaggeration) / 2;
    controls.target.set(0, halfY, 0);
    // A low, three-quarter view, like a drawing of the land, far enough
    // back that a sphere around the whole area fits the view's shape.
    const radius = Math.hypot(extent.x, extent.z, halfY);
    const vHalf = THREE.MathUtils.degToRad(camera.fov / 2);
    const hHalf = Math.atan(Math.tan(vHalf) * camera.aspect);
    const dist = (radius / Math.sin(Math.min(vHalf, hHalf))) * 0.8;
    const polar = THREE.MathUtils.degToRad(58);
    const azimuth = THREE.MathUtils.degToRad(-25);
    camera.position.set(
      dist * Math.sin(polar) * Math.sin(azimuth),
      controls.target.y + dist * Math.cos(polar),
      dist * Math.sin(polar) * Math.cos(azimuth),
    );
    controls.update();
  }

  function resize() {
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    // Line widths are in CSS pixels of the view.
    lineMat.resolution.set(w, h);
    indexMat.resolution.set(w, h);
    // Setting the size clears the canvas; draw now rather than next frame,
    // so it never shows blank while the panel is being resized.
    if (visible) {
      renderer.render(scene, camera);
      placePeaks();
    }
  }
  new ResizeObserver(resize).observe(container);

  // Surface height (scene units, exaggerated) under a scene x/z, or null off the area.
  function heightAt(x, z) {
    const { s, W, H, values, Y } = toScene;
    const gx = Math.round(x / s + W / 2);
    const gy = Math.round(z / s + H / 2);
    if (gx < 0 || gy < 0 || gx >= W || gy >= H) return null;
    return Y(values[gy * W + gx]) * opts.exaggeration;
  }

  // Where each peak lands on screen this frame, and whether it's in sight.
  const v = new THREE.Vector3();
  function projectPeaks(w, h) {
    const out = [];
    if (!toScene) return out;
    const { X, Z, Y } = toScene;
    const cam = camera.position;
    for (const p of peaks) {
      const x = X(p.gx);
      const z = Z(p.gy);
      const ground = heightAt(x, z);
      if (ground == null) continue;
      // Stand on the summit, even where the mapped height and the terrain differ.
      const y = Math.max(Y(p.ele) * opts.exaggeration, ground) + 0.15;
      // Hidden behind a hill? Walk the line of sight over the height field.
      let hidden = false;
      if (opts.hideHidden) {
        for (let i = 1; i < 48 && !hidden; i++) {
          const t = 0.03 + (i / 48) * 0.94;
          const qx = cam.x + (x - cam.x) * t;
          const qy = cam.y + (y - cam.y) * t;
          const qz = cam.z + (z - cam.z) * t;
          const g = heightAt(qx, qz);
          if (g != null && qy < g - 0.05) hidden = true;
        }
      }
      if (hidden) continue;
      v.set(x, y, z).project(camera);
      if (v.z > 1 || Math.abs(v.x) > 1.1 || Math.abs(v.y) > 1.1) continue;
      out.push({ p, sx: ((v.x + 1) / 2) * w, sy: ((1 - v.y) / 2) * h });
    }
    // Labels: highest peaks first; a label that would overlap another is left off.
    const placed = [];
    for (const o of out) {
      o.showLabel = false;
      if (!o.p.w) continue;
      const box = { x0: o.sx - o.p.w / 2, x1: o.sx + o.p.w / 2, y0: o.sy - 12 - o.p.h, y1: o.sy - 9 };
      if (placed.some((b) => box.x0 < b.x1 + 3 && box.x1 > b.x0 - 3 && box.y0 < b.y1 + 2 && box.y1 > b.y0 - 2)) continue;
      placed.push(box);
      o.showLabel = true;
    }
    return out;
  }

  function placePeaks() {
    const w = container.clientWidth;
    const h = container.clientHeight;
    for (const p of peaks) p.el.hidden = true;
    for (const o of projectPeaks(w, h)) {
      o.p.el.hidden = false;
      o.p.el.style.transform = `translate(${o.sx.toFixed(1)}px, ${o.sy.toFixed(1)}px)`;
      o.p.label.hidden = !o.showLabel;
    }
  }

  // Text reads on any background: dark ink on light, light on dark.
  function peakInk() {
    const c = new THREE.Color(opts.background);
    const lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    return lum > 0.45 ? { ink: "#1d1b1f", halo: opts.background } : { ink: "#ffffff", halo: opts.background };
  }

  function buildPeakEls() {
    peakLayer.replaceChildren();
    const { ink, halo } = peakInk();
    peakLayer.style.setProperty("--peak-ink", ink);
    peakLayer.style.setProperty("--peak-halo", halo);
    for (const p of peaks) {
      const el = document.createElement("div");
      el.className = "peak3d";
      const label = document.createElement("div");
      label.className = "peak3d-label";
      const name = peakText.names && p.name ? p.name : "";
      const height = peakText.heights ? `${Math.round(p.ele).toLocaleString()} m` : "";
      if (name) label.append(Object.assign(document.createElement("b"), { textContent: name }));
      if (height) label.append(Object.assign(document.createElement("span"), { textContent: height }));
      el.append(label, Object.assign(document.createElement("i"), { className: "peak3d-mark" }));
      peakLayer.append(el);
      Object.assign(p, { el, label, name, height });
      p.w = 0;
      if (name || height) {
        p.w = label.offsetWidth;
        p.h = label.offsetHeight;
      }
    }
  }

  function loop() {
    frame = requestAnimationFrame(loop);
    controls.update();
    renderer.render(scene, camera);
    placePeaks();
  }

  return {
    /**
     * data: { grid, values, levels, cellMetres } or null.
     * newArea: frame the camera on it; otherwise the current view is kept.
     */
    setData(next, { newArea = false } = {}) {
      data = next;
      dirty = true;
      if (newArea && next) reframe = true;
      if (visible) {
        build();
        if (reframe) { reframe = false; resetView(); }
      }
    },
    setStyle(next) {
      style = { ...style, ...next };
      applyStyle();
    },
    setOptions(next) {
      Object.assign(opts, next);
      applyOptions();
    },
    resetView,
    /** list: [{ gx, gy, ele, name }], highest first is not required. */
    setPeaks(list, text) {
      peakText = { ...peakText, ...text };
      peaks = [...list].sort((a, b) => b.ele - a.ele).map((p) => ({ ...p }));
      buildPeakEls();
    },
    show() {
      visible = true;
      resize();
      if (dirty) build();
      if (reframe && data) { reframe = false; resetView(); }
      cancelAnimationFrame(frame);
      loop();
    },
    hide() {
      visible = false;
      cancelAnimationFrame(frame);
    },
    hasData: () => !!data,
    // Renders the current view at EXPORT_SIZE and returns a PNG blob.
    async toPng() {
      const w = container.clientWidth;
      const h = container.clientHeight;
      const ratio = renderer.getPixelRatio();
      const k = EXPORT_SIZE / Math.max(w, h);
      renderer.setPixelRatio(k);
      renderer.setSize(w, h, false);
      renderer.render(scene, camera);
      // Copy the render and draw the peaks over it, as they're shown on screen.
      const out = document.createElement("canvas");
      out.width = renderer.domElement.width;
      out.height = renderer.domElement.height;
      const ctx = out.getContext("2d");
      ctx.drawImage(renderer.domElement, 0, 0);
      const { ink, halo } = peakInk();
      ctx.scale(k, k);
      ctx.textAlign = "center";
      ctx.lineJoin = "round";
      for (const o of projectPeaks(w, h)) {
        ctx.fillStyle = ink;
        ctx.beginPath();
        ctx.moveTo(o.sx, o.sy - 7);
        ctx.lineTo(o.sx + 4.5, o.sy + 1);
        ctx.lineTo(o.sx - 4.5, o.sy + 1);
        ctx.closePath();
        ctx.fill();
        if (!o.showLabel) continue;
        const lines = [
          o.p.name && { text: o.p.name, font: "600 11px Inter, sans-serif" },
          o.p.height && { text: o.p.height, font: "400 10px Inter, sans-serif" },
        ].filter(Boolean);
        let y = o.sy - 11 - (lines.length - 1) * 12;
        for (const line of lines) {
          ctx.font = line.font;
          ctx.strokeStyle = halo;
          ctx.lineWidth = 3;
          ctx.strokeText(line.text, o.sx, y);
          ctx.fillText(line.text, o.sx, y);
          y += 12;
        }
      }
      const blob = await new Promise((r) => out.toBlob(r, "image/png"));
      renderer.setPixelRatio(ratio);
      renderer.setSize(w, h, false);
      renderer.render(scene, camera);
      return blob;
    },
  };
}
