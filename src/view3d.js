// 3D contour view: each contour line is lifted to its real height and drawn
// in perspective. A solid surface in the background colour hides lines
// behind the terrain, like a hidden-line drawing.

import * as THREE from "three";
import { PIN_SIZE as PIN } from "./pins.js";
import { planFlight } from "./flight.js";
import { PHONE } from "./phone.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";

const SIZE = 100; // the area's longer side, in scene units
const FINE_REACH = 34; // how far off Flyover's extra contours show, in scene units
// Surface mesh resolution cap (cells per side). At step 1 every contour lies
// exactly on a mesh edge, so the surface never covers a line it should show.
const MAX_SURFACE = 1100;
const EXPORT_SIZE = 3200; // PNG export: pixels on the longer side

// Numbers added one segment (six at a time) into one compact buffer. Plain
// arrays took four times the memory, enough to crash phones on dense lines.
class Floats {
  constructor(room = 6000) { this.a = new Float32Array(Math.max(6, room)); this.length = 0; }
  push(p, q, r, s, t, u) {
    let n = this.length;
    if (n + 6 > this.a.length) { const more = new Float32Array(this.a.length * 2); more.set(this.a); this.a = more; }
    const a = this.a;
    a[n++] = p; a[n++] = q; a[n++] = r; a[n++] = s; a[n++] = t; a[n++] = u;
    this.length = n;
  }
  done() { return this.length === this.a.length ? this.a : this.a.slice(0, this.length); }
}

export function createView3D(container) {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  // No preserveDrawingBuffer: keeping every frame costs phone GPUs a copy each
  // time. Exports and snapshots read the canvas right after drawing it, in the
  // same task, which works without it.
  // Always draw at 2× (retina screens already are): thin lines need the
  // extra pixels to look smooth rather than stepped on 1× screens.
  renderer.setPixelRatio(2);
  renderer.domElement.className = "scene3d-canvas";
  container.append(renderer.domElement);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(30, 1, 0.05, 40000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  // Higher settles sooner: drags stop close to where the fingers stop.
  controls.dampingFactor = 0.16;
  controls.maxPolarAngle = Math.PI * 0.495; // never look from below
  controls.minDistance = 1; // close enough for 50× zoom
  controls.maxDistance = 15000; // far enough for 0.05× zoom
  controls.autoRotateSpeed = 0.6;
  // Turning and panning are finer than the defaults, for precise framing.
  // Zoom is quick: a touchpad scroll or a wheel notch moves about 10%.
  // A touchpad pinch arrives as a ctrl-wheel that OrbitControls already
  // multiplies by 10, so it gets a lower speed to stay controllable.
  const SPEEDS = { rotateSpeed: 0.6, zoomSpeed: 2.4, panSpeed: 1 };
  const PINCH_ZOOM = 1.2;
  Object.assign(controls, SPEEDS);
  // Panning grabs the land: OrbitControls moves things at the depth of its
  // orbit centre, which up close often floats in front of the land, so the
  // land lagged behind the hand. When a drag starts, the pan is scaled by how
  // much farther the land under the pointer is, so that spot stays under it.
  let grabScale = 1;
  const pointers = new Map();
  function measureGrab() {
    const pts = [...pointers.values()];
    const x = pts.reduce((n, p) => n + p.x, 0) / pts.length;
    const y = pts.reduce((n, p) => n + p.y, 0) / pts.length;
    const hit = groundPoint(x, y);
    if (!hit) return 1;
    const forward = camera.getWorldDirection(new THREE.Vector3());
    const hitDepth = hit.sub(camera.position).dot(forward);
    const targetDepth = camera.position.distanceTo(controls.target);
    // Bounded, so a grab near the horizon doesn't fling the view.
    return THREE.MathUtils.clamp(hitDepth / targetDepth, 0.25, 4);
  }
  for (const type of ["pointerup", "pointercancel"]) {
    renderer.domElement.addEventListener(type, (e) => pointers.delete(e.pointerId), { capture: true });
  }
  // Hold Alt (Option) for fine control: drag, scroll and arrows move a quarter as much.
  const fineControls = (e) => {
    if (e.type === "pointerdown") {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      grabScale = measureGrab();
    }
    for (const [k, v] of Object.entries(SPEEDS)) controls[k] = e.altKey ? v / 4 : v;
    controls.panSpeed *= grabScale;
    if (e.type === "wheel" && e.ctrlKey) controls.zoomSpeed = e.altKey ? PINCH_ZOOM / 4 : PINCH_ZOOM;
  };
  for (const type of ["pointerdown", "pointermove", "wheel"]) {
    renderer.domElement.addEventListener(type, fineControls, { capture: true, passive: true });
  }

  // Heights are built at 1×; exaggeration scales this group, so the slider is instant.
  const terrain = new THREE.Group();
  scene.add(terrain);

  const lineMat = new LineMaterial({ color: 0xffffff, linewidth: 1, vertexColors: true });
  // Ridgelines are sized in scene units, so near lines draw thicker than far ones.
  const ridgeMat = new LineMaterial({ color: 0xffffff, linewidth: 0.3, vertexColors: true, worldUnits: true });
  // Ridgeline width: opts.ridgeWidth is in pixels at the middle of the view.
  // With ridgePerspective on, widths are in scene units, so lines nearer the
  // camera draw thicker and farther ones thinner around that middle width.
  function applyRidgeWidth() {
    ridgeMat.worldUnits = opts.ridgePerspective;
    if (!opts.ridgePerspective) {
      ridgeMat.linewidth = opts.ridgeWidth;
      updateSurfacePush();
      return;
    }
    const h = container.clientHeight || 1;
    const dist = camera.position.distanceTo(controls.target);
    const unitsPerPx = (2 * dist * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / h;
    ridgeMat.linewidth = opts.ridgeWidth * unitsPerPx;
    updateSurfacePush();
  }
  const indexMat = new LineMaterial({ color: 0xffffff, linewidth: 2, vertexColors: true });
  // Smooth line edges: each pixel at a line's edge is covered in proportion
  // to how much of it the line covers (alpha to coverage, with the canvas's
  // multisampling), instead of on/off. three.js does this for world-width
  // lines; pixel-width lines get the same treatment along their sides.
  function smoothEdges(mat) {
    mat.alphaToCoverage = true;
    mat.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        "// artifacts appear on some hardware if a derivative is taken within a conditional",
        `float sideW = fwidth( vUv.x );
          alpha *= 1.0 - smoothstep( 1.0 - sideW, 1.0 + sideW, abs( vUv.x ) );
          // artifacts appear on some hardware if a derivative is taken within a conditional`,
      );
    };
  }
  for (const m of [lineMat, ridgeMat, indexMat]) smoothEdges(m);
  // Flyover's extra contours: full close to the camera, gone into the
  // background farther off, where the drawn ones are close enough together.
  const fineMat = new LineMaterial({ color: 0xffffff, linewidth: 1, vertexColors: true });
  const fineFade = { uNear: { value: 0 }, uInk: { value: new THREE.Color() }, uFrom: { value: 12 }, uTo: { value: FINE_REACH } };
  smoothEdges(fineMat);
  {
    const smoothed = fineMat.onBeforeCompile;
    fineMat.onBeforeCompile = (shader) => {
      smoothed(shader);
      Object.assign(shader.uniforms, fineFade);
      shader.fragmentShader = shader.fragmentShader
        .replace("void main() {", "uniform float uNear, uFrom, uTo; uniform vec3 uInk;\nvoid main() {")
        .replace("gl_FragColor = vec4( diffuseColor.rgb, alpha );", `float closeBy = uNear * ( 1.0 - smoothstep( uFrom, uTo, 1.0 / gl_FragCoord.w ) );
          if ( closeBy < 0.02 ) discard;
          gl_FragColor = vec4( mix( uInk, diffuseColor.rgb, closeBy ), alpha );`);
    };
  }
  const surfaceMat = new THREE.MeshBasicMaterial({
    color: 0x000000,
    side: THREE.DoubleSide,
    polygonOffset: true, // push the surface back so lines lying on it stay visible
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 2,
  });
  // Lines are flat ribbons drawn at the land's height; on slopes part of a
  // thick ribbon would fall behind the surface and get bitten off. So the
  // surface is pushed away from the camera by about half the widest line:
  // a fixed amount in scene units plus an amount in screen pixels.
  const push = {
    uPushWorld: { value: 0 },
    uPushPx: { value: 1 },
    uPxScale: { value: 0.01 }, // scene units per px, per unit of distance
  };
  // Hill shading: the surface, in the background colour, is darkened on
  // slopes facing away from the sun and lightened on slopes facing it.
  // Flat ground keeps the background colour. Normals are smoothed across
  // the triangles and bent by the height exaggeration in the shader.
  const shade = {
    uShade: { value: 0 },
    uShadeLight: { value: new THREE.Vector3(-0.5, 0.7, -0.5).normalize() },
    uShadeExtent: { value: new THREE.Vector2(1, 1) },
    uShadeFade: { value: 0 },
  };
  surfaceMat.extensions = { derivatives: true };
  surfaceMat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, push, shade);
    shader.fragmentShader =
      "uniform float uShade;\nuniform vec3 uShadeLight;\nuniform vec2 uShadeExtent;\nuniform float uShadeFade;\nvarying vec3 vShadeWorld;\nvarying vec2 vShadeLocal;\nvarying vec3 vShadeNormal;\n" +
      shader.fragmentShader.replace(
        "#include <dithering_fragment>",
        `#include <dithering_fragment>
        if ( uShade > 0.0 ) {
          vec3 n = normalize( vShadeNormal );
          float lit = max( dot( n, uShadeLight ), 0.0 );
          float flatLit = uShadeLight.y; // how lit flat ground is
          float dark = clamp( ( flatLit - lit ) / flatLit, 0.0, 1.0 );
          float bright = clamp( ( lit - flatLit ) / ( 1.0 - flatLit ), 0.0, 1.0 );
          float k = uShade;
          if ( uShadeFade > 0.0 ) {
            vec2 d = 1.0 - abs( vShadeLocal ) / uShadeExtent;
            k *= smoothstep( 0.0, uShadeFade, min( d.x, d.y ) );
          }
          gl_FragColor.rgb = mix( gl_FragColor.rgb, vec3( 0.0 ), dark * 0.7 * k );
          gl_FragColor.rgb = mix( gl_FragColor.rgb, vec3( 1.0 ), bright * 0.45 * k );
        }`,
      );
    shader.vertexShader =
      "uniform float uPushWorld;\nuniform float uPushPx;\nuniform float uPxScale;\nvarying vec3 vShadeWorld;\nvarying vec2 vShadeLocal;\nvarying vec3 vShadeNormal;\n" +
      shader.vertexShader.replace(
        "#include <project_vertex>",
        `vShadeWorld = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
        // Smooth normals, bent by the height exaggeration (the group's scale).
        vShadeNormal = transpose( inverse( mat3( modelMatrix ) ) ) * normal;
        vShadeLocal = transformed.xz;
        vec4 mvPosition = modelViewMatrix * vec4( transformed, 1.0 );
        float pushBy = uPushWorld + uPushPx * ( -mvPosition.z ) * uPxScale;
        mvPosition.xyz += normalize( mvPosition.xyz ) * pushBy;
        gl_Position = projectionMatrix * mvPosition;`,
      );
  };
  function updateSurfacePush() {
    const h = container.clientHeight || 1;
    push.uPxScale.value = (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / h;
    const MARGIN_PX = 0.75;
    if (opts.lineStyle === "ridges" && opts.ridgePerspective) {
      push.uPushWorld.value = ridgeMat.linewidth * 0.6;
      push.uPushPx.value = MARGIN_PX;
    } else {
      const widest = opts.lineStyle === "ridges" ? opts.ridgeWidth : Math.max(style.width, style.indexWidth);
      push.uPushWorld.value = 0;
      push.uPushPx.value = widest * 0.6 + MARGIN_PX;
    }
  }

  let data = null;
  let dirty = false;
  let reframe = false;
  let framed = false; // the camera has been framed once; later areas keep its angle // frame the camera on the next build (a new area)
  let moved = false; // the camera has left the framed overview since the last framing
  let keptPlace = null; // where the camera was, in real-world terms, across an area change
  let visible = false;
  let frame = 0;
  let surface = null;
  let surfaceOf = null; // the land it was made from: { values, W, H, min, cellMetres }
  let lines = null;
  let lineSets = [];
  let ditherMesh = null;

  /* ---------- Dither ----------
     The land as a lit surface, its shading turned into an ordered (8×8
     Bayer) dot pattern: ink where the land is dark, background where lit.
     Normals are smoothed across the triangles, as in hill shading, and bent
     by the height exaggeration; edge fade lightens the land toward its edges. */
  // Shader patterns, by uPattern index. "ordered" is Bayer 8×8 (its old name).
  const DITHER_PATTERNS = ["ordered", "halftone", "lines", "crosshatch", "noise", "bayer2", "bayer4"];
  const DOT_SHAPES = ["square", "round", "diamond", "plus"];
  // One cell's dot as an SVG path, in cell units (x, y: its top-left corner).
  const DOT_PATH = {
    round: (x, y) => `M${x} ${y + 0.5}a.5 .5 0 1 0 1 0a.5 .5 0 1 0 -1 0z`,
    diamond: (x, y) => `M${x + 0.5} ${y}l.5 .5l-.5 .5l-.5 -.5z`,
    plus: (x, y) => `M${x + 0.33} ${y}h.34v1h-.34zM${x} ${y + 0.33}h1v.34h-1z`,
  };
  /* Error diffusion: each cell is set to ink or paper, and the difference
     is passed on to the cells not yet visited, in these proportions
     ([dx, dy, weight], dy = rows below). Too serial for a shader, so the
     shading is drawn at one pixel per cell, diffused here, and drawn back. */
  const DIFFUSION = {
    "floyd-steinberg": { div: 16, k: [[1, 0, 7], [-1, 1, 3], [0, 1, 5], [1, 1, 1]] },
    atkinson: { div: 8, k: [[1, 0, 1], [2, 0, 1], [-1, 1, 1], [0, 1, 1], [1, 1, 1], [0, 2, 1]] },
    jarvis: { div: 48, k: [[1, 0, 7], [2, 0, 5], [-2, 1, 3], [-1, 1, 5], [0, 1, 7], [1, 1, 5], [2, 1, 3], [-2, 2, 1], [-1, 2, 3], [0, 2, 5], [1, 2, 3], [2, 2, 1]] },
    stucki: { div: 42, k: [[1, 0, 8], [2, 0, 4], [-2, 1, 2], [-1, 1, 4], [0, 1, 8], [1, 1, 4], [2, 1, 2], [-2, 2, 1], [-1, 2, 2], [0, 2, 4], [1, 2, 2], [2, 2, 1]] },
    sierra: { div: 32, k: [[1, 0, 5], [2, 0, 3], [-2, 1, 2], [-1, 1, 4], [0, 1, 5], [1, 1, 4], [2, 1, 2], [-1, 2, 2], [0, 2, 3], [1, 2, 2]] },
    burkes: { div: 32, k: [[1, 0, 8], [2, 0, 4], [-2, 1, 2], [-1, 1, 4], [0, 1, 8], [1, 1, 4], [2, 1, 2]] },
  };
  const ditherMat = new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    extensions: { derivatives: true },
    uniforms: {
      uBg: { value: new THREE.Color("#ffffff") },
      uLight: { value: new THREE.Vector3(-0.5, 0.7, -0.5).normalize() },
      uContrast: { value: 1 },
      uCell: { value: 2 },
      uExtent: { value: new THREE.Vector2(1, 1) },
      uFade: { value: 0 },
      uPattern: { value: 0 },
      uShape: { value: 0 }, // dot shape in cell patterns: 0 square, 1 round, 2 diamond, 3 plus
      uShadeOut: { value: 0 }, // 1: write ink colour + shade (alpha) for diffusion
    },
    vertexShader: `
      attribute vec3 color;
      varying vec3 vInk;
      varying vec3 vWorld;
      varying vec2 vLocal;
      varying vec3 vNormal;
      void main() {
        vInk = color;
        vLocal = position.xz;
        vec4 w = modelMatrix * vec4( position, 1.0 );
        vWorld = w.xyz;
        // Smooth normals, bent by the height exaggeration, as in hill shading.
        vNormal = transpose( inverse( mat3( modelMatrix ) ) ) * normal;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: `
      uniform vec3 uBg;
      uniform vec3 uLight;
      uniform float uContrast;
      uniform float uCell;
      uniform vec2 uExtent;
      uniform float uFade;
      uniform int uPattern;
      uniform int uShape;
      uniform float uShadeOut;
      varying vec3 vInk;
      varying vec3 vWorld;
      varying vec2 vLocal;
      varying vec3 vNormal;
      float bayer2( vec2 a ) { a = floor( a ); return fract( a.x / 2.0 + a.y * a.y * 0.75 ); }
      float bayer4( vec2 a ) { return bayer2( 0.5 * a ) * 0.25 + bayer2( a ); }
      float bayer8( vec2 a ) { return bayer4( 0.5 * a ) * 0.25 + bayer2( a ); }
      float hash( vec2 p ) { p = fract( p * vec2( 123.34, 456.21 ) ); p += dot( p, p + 45.32 ); return fract( p.x * p.y ); }
      // A screen grid turned 45°, in cells of the given size.
      vec2 turned( vec2 frag, float size ) { return mat2( 0.7071, -0.7071, 0.7071, 0.7071 ) * frag / size; }
      // Where in its cell a dot of the chosen shape covers (p: -0.5 … 0.5).
      bool inShape( vec2 p ) {
        vec2 a = abs( p );
        if ( uShape == 1 ) return length( p ) < 0.5;
        if ( uShape == 2 ) return a.x + a.y < 0.5;
        if ( uShape == 3 ) return min( a.x, a.y ) < 0.17;
        return true;
      }
      bool cellShape() { return inShape( fract( gl_FragCoord.xy / uCell ) - 0.5 ); }
      // True where ink goes, for darkness "ink" (0 lit … 1 dark).
      bool inked( float ink ) {
        vec2 f = gl_FragCoord.xy;
        if ( uPattern == 1 ) { // halftone: round dots that grow with darkness
          vec2 c = fract( turned( f, uCell * 3.0 ) ) - 0.5;
          return length( c ) < sqrt( ink / 3.14159 );
        }
        if ( uPattern == 2 ) { // lines: parallel strokes that thicken
          float y = fract( turned( f, uCell * 3.0 ).y ) - 0.5;
          return abs( y ) < ink * 0.5;
        }
        if ( uPattern == 3 ) { // crosshatch: a layer of strokes per tone
          float p = uCell * 3.0;
          vec2 a = turned( f, p );
          bool l1 = abs( fract( a.y ) - 0.5 ) < 0.14;
          bool l2 = abs( fract( a.x ) - 0.5 ) < 0.14;
          bool l3 = abs( fract( f.y / p ) - 0.5 ) < 0.14;
          bool l4 = abs( fract( f.x / p + 0.5 ) - 0.5 ) < 0.14;
          return ( ink > 0.2 && l1 ) || ( ink > 0.42 && l2 ) || ( ink > 0.62 && l3 ) || ( ink > 0.82 && l4 );
        }
        if ( uPattern == 4 ) { // noise: random threshold, a grainy print
          return ink > hash( floor( f / uCell ) ) && cellShape();
        }
        if ( uPattern == 5 ) return ink > 1.0 - ( bayer2( f / uCell ) + 0.5 / 4.0 ) && cellShape();
        if ( uPattern == 6 ) return ink > 1.0 - ( bayer4( f / uCell ) + 0.5 / 16.0 ) && cellShape();
        return ink > 1.0 - ( bayer8( f / uCell ) + 0.5 / 64.0 ) && cellShape(); // ordered (Bayer)
      }
      void main() {
        vec3 n = normalize( vNormal );
        float lit = 0.26 + 0.74 * max( dot( n, uLight ), 0.0 );
        lit = clamp( ( lit - 0.5 ) * uContrast + 0.5, 0.0, 1.0 );
        if ( uFade > 0.0 ) {
          vec2 d = 1.0 - abs( vLocal ) / uExtent; // 1 at the middle, 0 at the edge
          float edge = min( d.x, d.y );
          lit = mix( 1.0, lit, smoothstep( 0.0, uFade, edge ) );
        }
        if ( uShadeOut > 0.5 ) { gl_FragColor = vec4( vInk, lit ); return; }
        gl_FragColor = vec4( inked( 1.0 - lit ) ? vInk : uBg, 1.0 );
        // Colours are linear here; convert for the screen, as built-in materials do.
        #include <colorspace_fragment>
      }`,
  });

  // Normals for lighting (hill shading and dither), from a lightly blurred
  // copy of the heights: lighting picks out every small kink in the land,
  // and dither turns those into hard pattern edges along the triangles.
  function shadingNormals({ W, H, values, X, Y }, step, cols, rows) {
    const B = [1, 4, 6, 4, 1];
    const tmp = new Float32Array(W * H);
    const soft = new Float32Array(W * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let sum = 0, wsum = 0;
        for (let k = -2; k <= 2; k++) {
          const xx = x + k;
          if (xx < 0 || xx >= W) continue;
          sum += values[y * W + xx] * B[k + 2]; wsum += B[k + 2];
        }
        tmp[y * W + x] = sum / wsum;
      }
    }
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let sum = 0, wsum = 0;
        for (let k = -2; k <= 2; k++) {
          const yy = y + k;
          if (yy < 0 || yy >= H) continue;
          sum += tmp[yy * W + x] * B[k + 2]; wsum += B[k + 2];
        }
        soft[y * W + x] = sum / wsum;
      }
    }
    const s = X(1) - X(0); // scene units per cell
    const perMetre = Y(1) - Y(0); // scene units per metre
    const out = new Float32Array(cols * rows * 3);
    for (let r = 0; r < rows; r++) {
      const gy = r * step;
      const ya = Math.max(0, gy - step), yb = Math.min(H - 1, gy + step);
      for (let q = 0; q < cols; q++) {
        const gx = q * step;
        const xa = Math.max(0, gx - step), xb = Math.min(W - 1, gx + step);
        const dx = ((soft[gy * W + xb] - soft[gy * W + xa]) * perMetre) / ((xb - xa) * s || 1);
        const dz = ((soft[yb * W + gx] - soft[ya * W + gx]) * perMetre) / ((yb - ya) * s || 1);
        const len = Math.hypot(dx, 1, dz);
        const i = (r * cols + q) * 3;
        out[i] = -dx / len;
        out[i + 1] = 1 / len;
        out[i + 2] = -dz / len;
      }
    }
    return out;
  }

  function addDither({ W, H, values, X, Y, Z }) {
    const step = Math.max(1, Math.ceil(Math.max(W, H) / MAX_SURFACE));
    const cols = Math.floor((W - 1) / step) + 1;
    const rows = Math.floor((H - 1) / step) + 1;
    const pos = new Float32Array(cols * rows * 3);
    const col = new Float32Array(cols * rows * 3);
    const c = new THREE.Color(style.color);
    for (let r = 0; r < rows; r++) {
      for (let q = 0; q < cols; q++) {
        const gx = q * step;
        const gy = r * step;
        const v = values[gy * W + gx];
        const i = (r * cols + q) * 3;
        pos[i] = X(gx);
        pos[i + 1] = Y(v);
        pos[i + 2] = Z(gy);
        if (style.byHeight) c.set(style.colorFor(v));
        col[i] = c.r;
        col[i + 1] = c.g;
        col[i + 2] = c.b;
      }
    }
    const idx = new Uint32Array((cols - 1) * (rows - 1) * 6);
    let k = 0;
    for (let r = 0; r < rows - 1; r++) {
      for (let q = 0; q < cols - 1; q++) {
        const a = r * cols + q;
        const d = a + cols;
        idx[k++] = a; idx[k++] = d; idx[k++] = a + 1;
        idx[k++] = a + 1; idx[k++] = d; idx[k++] = d + 1;
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(col, 3));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.setAttribute("normal", new THREE.BufferAttribute(shadingNormals({ W, H, values, X, Y }, step, cols, rows), 3));
    ditherMesh = new THREE.Mesh(geo, ditherMat);
    // Dot size follows the pixel ratio, so exports keep the on-screen look.
    ditherMesh.onBeforeRender = (r) => {
      ditherMat.uniforms.uCell.value = cellOverride ?? Math.max(1, opts.ditherSize * r.getPixelRatio());
    };
    terrain.add(ditherMesh);
  }

  // Sun: from the given compass direction, 40° above the horizon.
  function sunVector(target) {
    const az = THREE.MathUtils.degToRad(opts.ditherLight);
    const el = THREE.MathUtils.degToRad(40);
    return target.set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el)).normalize();
  }
  // The diffusion pass: a small target for the shading, and a screen quad
  // that draws the diffused cells back, unfiltered, at full size.
  const diff = {
    target: new THREE.WebGLRenderTarget(1, 1, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: true }),
    buf: new Uint8Array(4),
    lum: new Float32Array(1),
    tex: null,
    quad: null,
    cam: new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1),
  };
  diff.mat = new THREE.ShaderMaterial({
    uniforms: { tMap: { value: null }, uCells: { value: new THREE.Vector2(1, 1) }, uBg: { value: new THREE.Color("#ffffff") }, uShape: { value: 0 } },
    depthTest: false,
    depthWrite: false,
    vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }",
    // Each cell drawn full size; an inked cell as a dot of the chosen shape.
    fragmentShader: `
      uniform sampler2D tMap;
      uniform vec2 uCells;
      uniform vec3 uBg;
      uniform int uShape;
      varying vec2 vUv;
      void main() {
        vec3 c = texture2D( tMap, vUv ).rgb;
        vec2 p = fract( vUv * uCells ) - 0.5;
        vec2 a = abs( p );
        bool inside = uShape == 1 ? length( p ) < 0.5 : uShape == 2 ? a.x + a.y < 0.5 : uShape == 3 ? min( a.x, a.y ) < 0.17 : true;
        gl_FragColor = vec4( inside ? c : uBg, 1.0 );
        #include <colorspace_fragment>
      }`,
  });
  diff.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), diff.mat);
  diff.quad.frustumCulled = false;
  diff.scene = new THREE.Scene().add(diff.quad);
  const drawSize = new THREE.Vector2();
  let cellOverride = null; // dither cell size for an off-screen render (SVG export)

  /* ---------- Dither as vectors ----------
     Cell patterns (Bayer, Grain, error diffusion) are rendered at one pixel
     per cell; each row's runs of ink become rectangles, by colour. Halftone
     dots become real circles, sized by the shade at their centre. Lines and
     Hatch are traced at screen resolution. */
  function renderToBuffer(W, H, { shade = false, cell = null } = {}) {
    const target = new THREE.WebGLRenderTarget(W, H, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    const buf = new Uint8Array(W * H * 4);
    const bg = scene.background;
    const clear = renderer.getClearColor(new THREE.Color());
    const clearAlpha = renderer.getClearAlpha();
    scene.background = null;
    cellOverride = cell;
    ditherMat.uniforms.uShadeOut.value = shade ? 1 : 0;
    renderer.setRenderTarget(target);
    renderer.setClearColor(0x000000, shade ? 1 : 0); // shade: off the land is lit; else: empty
    renderer.clear();
    renderer.render(scene, camera);
    renderer.readRenderTargetPixels(target, 0, 0, W, H, buf);
    renderer.setRenderTarget(null);
    renderer.setClearColor(clear, clearAlpha);
    scene.background = bg;
    cellOverride = null;
    ditherMat.uniforms.uShadeOut.value = 0;
    target.dispose();
    return buf;
  }
  // Buffers hold linear colour (as the shaders work); SVG wants sRGB.
  const SRGB8 = Array.from({ length: 256 }, (_, i) => {
    const c = i / 255;
    return Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055));
  });
  const hex2 = (n) => SRGB8[n].toString(16).padStart(2, "0");

  function ditherSvg(w, h) {
    const pat = opts.ditherPattern;
    const u = ditherMat.uniforms;
    const bgBytes = [u.uBg.value.r, u.uBg.value.g, u.uBg.value.b].map((v) => Math.round(v * 255));
    if (pat === "halftone") return halftoneSvg(w, h);
    let W, H, px;
    if (DIFFUSION[pat]) {
      // The diffusion pass at screen scale (one pixel per cell).
      renderView();
      W = diff.target.width;
      H = diff.target.height;
      px = diff.out;
    } else if (pat === "lines" || pat === "crosshatch") {
      W = w;
      H = h;
      px = renderToBuffer(W, H, { cell: opts.ditherSize });
    } else {
      W = Math.max(1, Math.round(w / opts.ditherSize));
      H = Math.max(1, Math.round(h / opts.ditherSize));
      px = renderToBuffer(W, H, { cell: 1 });
    }
    // Runs of one ink colour along each row (the buffer is bottom-up).
    const paths = new Map();
    for (let y = 0; y < H; y++) {
      const row = H - 1 - y;
      let x = 0;
      while (x < W) {
        const o = (y * W + x) * 4;
        const empty = px[o + 3] === 0 || (px[o] === bgBytes[0] && px[o + 1] === bgBytes[1] && px[o + 2] === bgBytes[2]);
        if (empty) { x++; continue; }
        const r = px[o], g = px[o + 1], b = px[o + 2];
        let end = x + 1;
        while (end < W) {
          const e = (y * W + end) * 4;
          if (px[e + 3] === 0 || px[e] !== r || px[e + 1] !== g || px[e + 2] !== b) break;
          end++;
        }
        const key = `#${hex2(r)}${hex2(g)}${hex2(b)}`;
        if (!paths.has(key)) paths.set(key, []);
        const dot = DOT_PATH[opts.ditherShape];
        if (dot) for (let i = x; i < end; i++) paths.get(key).push(dot(i, row));
        else paths.get(key).push(`M${x} ${row}h${end - x}v1h-${end - x}z`);
        x = end;
      }
    }
    const crisp = DOT_PATH[opts.ditherShape] ? "" : ` shape-rendering="crispEdges"`;
    const out = [`<g transform="scale(${(w / W).toFixed(5)} ${(h / H).toFixed(5)})"${crisp}>`];
    for (const [fill, d] of paths) out.push(`<path fill="${fill}" d="${d.join("")}"/>`);
    out.push(`</g>`);
    return out;
  }

  function halftoneSvg(w, h) {
    // Shade (alpha) and ink colour at every screen pixel.
    const buf = renderToBuffer(w, h, { shade: true });
    const P = opts.ditherSize * 3; // dot spacing, as in the shader
    const R = Math.SQRT1_2;
    // The 45° grid's extent over the screen.
    const corners = [[0, 0], [w, 0], [0, h], [w, h]].map(([x, y]) => [(R * (x + y)) / P, (R * (y - x)) / P]);
    const [i0, i1] = [Math.floor(Math.min(...corners.map((c) => c[0]))), Math.ceil(Math.max(...corners.map((c) => c[0])))];
    const [j0, j1] = [Math.floor(Math.min(...corners.map((c) => c[1]))), Math.ceil(Math.max(...corners.map((c) => c[1])))];
    const dots = new Map();
    for (let i = i0; i <= i1; i++) {
      for (let j = j0; j <= j1; j++) {
        const tx = i + 0.5;
        const ty = j + 0.5;
        const fx = R * (tx - ty) * P;
        const fy = R * (tx + ty) * P;
        if (fx < 0 || fy < 0 || fx >= w || fy >= h) continue;
        const o = (Math.floor(fy) * w + Math.floor(fx)) * 4;
        const ink = 1 - buf[o + 3] / 255;
        if (ink < 0.004) continue;
        const r = Math.sqrt(ink / Math.PI) * P;
        const key = `#${hex2(buf[o])}${hex2(buf[o + 1])}${hex2(buf[o + 2])}`;
        if (!dots.has(key)) dots.set(key, []);
        // SVG y runs down; the buffer's runs up.
        dots.get(key).push(`<circle cx="${fx.toFixed(2)}" cy="${(h - fy).toFixed(2)}" r="${r.toFixed(2)}"/>`);
      }
    }
    const out = [];
    for (const [fill, cs] of dots) out.push(`<g fill="${fill}">${cs.join("")}</g>`);
    return out;
  }
  const clearColour = new THREE.Color();
  // A kernel as typed arrays (offsets and weights), made once per kernel.
  const kernelCache = new Map();
  function kernelArrays(kernel) {
    let a = kernelCache.get(kernel);
    if (!a) {
      a = {
        dx: Int32Array.from(kernel.k, (e) => e[0]),
        dy: Int32Array.from(kernel.k, (e) => e[1]),
        wt: Float32Array.from(kernel.k, (e) => e[2] / kernel.div),
      };
      kernelCache.set(kernel, a);
    }
    return a;
  }

  /** Renders the view: as is, or through error diffusion when that's the dither. */
  function renderView() {
    const kernel = ditherMesh && DIFFUSION[opts.ditherPattern];
    if (!kernel) { renderer.render(scene, camera); return; }
    renderer.getDrawingBufferSize(drawSize);
    const cell = Math.max(1, opts.ditherSize * renderer.getPixelRatio());
    const w = Math.max(1, Math.round(drawSize.x / cell));
    const h = Math.max(1, Math.round(drawSize.y / cell));
    if (diff.target.width !== w || diff.target.height !== h) {
      diff.target.setSize(w, h);
      diff.buf = new Uint8Array(w * h * 4);
      diff.lum = new Float32Array(w * h);
      diff.out = new Uint8Array(w * h * 4);
      diff.tex?.dispose();
      diff.tex = new THREE.DataTexture(diff.out, w, h, THREE.RGBAFormat);
      diff.tex.magFilter = diff.tex.minFilter = THREE.NearestFilter;
      diff.mat.uniforms.tMap.value = diff.tex;
      diff.mat.uniforms.uCells.value.set(w, h);
    }
    // 1. Shade (alpha) and ink colour per cell. Off the land: lit, no ink.
    const u = ditherMat.uniforms;
    const bg = scene.background;
    renderer.getClearColor(clearColour);
    const clearAlpha = renderer.getClearAlpha();
    scene.background = null;
    u.uShadeOut.value = 1;
    renderer.setRenderTarget(diff.target);
    renderer.setClearColor(0x000000, 1);
    renderer.clear();
    renderer.render(scene, camera);
    renderer.readRenderTargetPixels(diff.target, 0, 0, w, h, diff.buf);
    renderer.setRenderTarget(null);
    renderer.setClearColor(clearColour, clearAlpha);
    scene.background = bg;
    u.uShadeOut.value = 0;
    // 2. Diffuse, top row first (the buffer is bottom-up), serpentine.
    // Whole pixels as 32-bit words (little-endian RGBA), shade in 0–255.
    const { buf, lum, out } = diff;
    const buf32 = new Uint32Array(buf.buffer);
    const out32 = new Uint32Array(out.buffer);
    for (let i = 0; i < w * h; i++) lum[i] = buf[i * 4 + 3];
    const bgPx = (0xff000000 | (Math.round(u.uBg.value.b * 255) << 16) | (Math.round(u.uBg.value.g * 255) << 8) | Math.round(u.uBg.value.r * 255)) >>> 0;
    const { dx: KX, dy: KY, wt: KW } = kernelArrays(kernel);
    const kn = KX.length;
    for (let row = 0; row < h; row++) {
      const y = h - 1 - row;
      const dir = row & 1 ? -1 : 1;
      const base = y * w;
      for (let c = 0, x = dir > 0 ? 0 : w - 1; c < w; c++, x += dir) {
        const i = base + x;
        const v = lum[i];
        let err;
        if (v < 127.5) { out32[i] = buf32[i] | 0xff000000; err = v; }
        else { out32[i] = bgPx; err = v - 255; }
        if (err === 0) continue;
        for (let n = 0; n < kn; n++) {
          const nx = x + dir * KX[n];
          if (nx < 0 || nx >= w || KY[n] > y) continue;
          lum[i - KY[n] * w + dir * KX[n]] += err * KW[n];
        }
      }
    }
    diff.tex.needsUpdate = true;
    // 3. Draw the cells at full size; DOM overlays (peaks, pins) sit on top.
    renderer.render(diff.scene, diff.cam);
    // A flight's line and marker go on top, whole: diffusion would break them up.
    if (flightObjs.length) {
      const back = scene.background;
      scene.background = null;
      ditherMesh.visible = false;
      renderer.autoClear = false;
      renderer.render(scene, camera);
      renderer.autoClear = true;
      ditherMesh.visible = true;
      scene.background = back;
    }
  }

  function applyShade() {
    shade.uShade.value = opts.lineStyle === "dither" || !opts.hillShade ? 0 : opts.hillShadeStrength;
    sunVector(shade.uShadeLight.value);
    shade.uShadeFade.value = opts.edgeFade;
    shade.uShadeExtent.value.set(extent?.x || 1, extent?.z || 1);
    // Shading needs the land drawn, even when lines behind hills show.
    if (surface) surface.visible = opts.hideHidden || shade.uShade.value > 0;
  }
  function applyDither() {
    const u = ditherMat.uniforms;
    u.uPattern.value = Math.max(0, DITHER_PATTERNS.indexOf(opts.ditherPattern));
    u.uShape.value = Math.max(0, DOT_SHAPES.indexOf(opts.ditherShape));
    diff.mat.uniforms.uShape.value = u.uShape.value;
    diff.mat.uniforms.uBg.value.set(opts.background);
    u.uBg.value.set(opts.background);
    u.uContrast.value = opts.ditherContrast;
    u.uFade.value = opts.edgeFade;
    u.uExtent.value.set(extent?.x || 1, extent?.z || 1);
    sunVector(u.uLight.value);
  } // the built segments ({ pos, col, mat }), kept for SVG export
  let indexLines = null;
  let maxY = 0;
  let extent = { x: SIZE / 2, z: SIZE / 2 }; // half the area's width and depth
  // Grid ↔ scene mapping of the current build (at 1× height).
  let toScene = null;

  // Peaks: HTML markers and labels laid over the canvas, placed each frame.
  const peakLayer = document.createElement("div");
  peakLayer.className = "peaks3d";
  container.append(peakLayer);
  // User pins, drawn over the peaks.
  const pinLayer = document.createElement("div");
  pinLayer.className = "pins3d";
  container.append(pinLayer);
  let pins = [];
  let peaks = []; // [{ gx, gy, ele, name, el, label, w, h }]
  let peakText = { names: true, heights: true };
  const opts = {
    exportAspect: "view", // "view" (as on screen) or "w:h"
    exaggeration: 1.5,
    background: "#ffffff",
    hideHidden: true,
    spin: false,
    lineStyle: "contours", // "contours" | "ridges" (parallel profile lines) | "dither"
    ditherSize: 2, // px per dither cell
    ditherLight: 315, // sun direction, degrees clockwise from north
    ditherContrast: 1,
    ditherPattern: "ordered",
    ditherShape: "square", // dot shape in cell patterns: square | round | diamond | plus
    hillShade: false,
    hillShadeStrength: 0.6,
    ridgeSpacing: 100, // metres between ridgelines, on a grid fixed to the ground
    ridgeAngle: 45, // their direction, in degrees from east
    ridgeWidth: 1.5, // px at the middle of the view
    ridgePerspective: true, // thicker up close
    edgeFade: 0, // 0 = off; else the share of the area (from each edge) where lines dissolve
  };
  // Options that change the lines themselves (the rest only restyle them).
  const SHAPE_OPTS = ["lineStyle", "ridgeSpacing", "ridgeAngle", "edgeFade"];
  let style = { color: "#ffffff", width: 1, indexWidth: 2.25, byHeight: false, colorFor: () => "#ffffff" };

  function clear() {
    if (ditherMesh) {
      terrain.remove(ditherMesh);
      ditherMesh.geometry.dispose();
      ditherMesh = null;
    }
    for (const obj of [lines, indexLines]) {
      if (!obj) continue;
      terrain.remove(obj);
      obj.geometry.dispose();
    }
    lines = indexLines = null;
  }
  function clearSurface() {
    if (!surface) return;
    terrain.remove(surface);
    surface.geometry.dispose();
    surface = surfaceOf = null;
  }

  /* ---------- Routes ----------
     Each route is a line along the land: its points are resampled about
     once a cell, so it follows the ground between them, and lifted a hair
     so contour lines don't cut through it. Own material per route (width,
     dashes); the SVG export draws them with the hidden-line pass too. */
  let routeInput = []; // [{ id, colour, width, dashed, segments: [[[gx, gy]...]] }]
  let routeObjs = [];
  let routeSets = []; // { pos, col, mat, dashed }, like lineSets
  function elevationAt(gx, gy) {
    const { W, H, values } = toScene;
    if (gx < 0 || gy < 0 || gx > W - 1 || gy > H - 1) return null;
    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    const x1 = Math.min(W - 1, x0 + 1);
    const y1 = Math.min(H - 1, y0 + 1);
    const fx = gx - x0;
    const fy = gy - y0;
    const v = (x, y) => values[y * W + x];
    return (v(x0, y0) * (1 - fx) + v(x1, y0) * fx) * (1 - fy) + (v(x0, y1) * (1 - fx) + v(x1, y1) * fx) * fy;
  }
  function buildRoutes() {
    for (const o of routeObjs) {
      terrain.remove(o);
      o.geometry.dispose();
      o.material.dispose();
    }
    routeObjs = [];
    routeSets = [];
    if (!toScene) return;
    const { X, Y, Z, s } = toScene;
    const lift = s * 0.15;
    const w = container.clientWidth || 1;
    const h = container.clientHeight || 1;
    for (const r of routeInput) {
      if (r.id === flightSpec?.id) continue; // drawn by its flight
      const pos = [];
      for (const seg of r.segments) {
        for (let i = 0; i < seg.length - 1; i++) {
          const [x0, y0] = seg[i];
          const [x1, y1] = seg[i + 1];
          const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
          for (let j = 0; j < n; j++) {
            const ax = x0 + ((x1 - x0) * j) / n;
            const ay = y0 + ((y1 - y0) * j) / n;
            const bx = x0 + ((x1 - x0) * (j + 1)) / n;
            const by = y0 + ((y1 - y0) * (j + 1)) / n;
            const ea = elevationAt(ax, ay);
            const eb = elevationAt(bx, by);
            if (ea == null || eb == null) continue; // outside the area
            pos.push(X(ax), Y(ea) + lift, Z(ay), X(bx), Y(eb) + lift, Z(by));
          }
        }
      }
      if (!pos.length) continue;
      const c = new THREE.Color(r.colour);
      const col = [];
      for (let i = 0; i < pos.length / 3; i++) col.push(c.r, c.g, c.b);
      const mat = new LineMaterial({ color: 0xffffff, linewidth: r.width, vertexColors: true, dashed: r.dashed, dashSize: SIZE / 120, gapSize: SIZE / 160 });
      smoothEdges(mat);
      mat.resolution.set(w, h);
      const geo = new LineSegmentsGeometry();
      geo.setPositions(pos);
      geo.setColors(col);
      const obj = new LineSegments2(geo, mat);
      obj.computeLineDistances();
      obj.renderOrder = 1; // over the contour lines where they meet
      terrain.add(obj);
      routeObjs.push(obj);
      routeSets.push({ pos, col, mat, dashed: r.dashed });
    }
    applyRouteDash();
    buildFlight();
  }

  /* ---------- Flight ----------
     Following a route: a pale line for the whole route, a full one that
     draws itself up to a marker, and the camera planned by flight.js.
     flightSpec: { id, colour, width, points: [[gx, gy]...], from, to (0…1
     along it), reverse, style, duration, closing }. closing(aspect): where
     the route sits in the last scene's frame, as [x, y, w, h] shares of it;
     the flight then ends on that view. */
  let flightSpec = null;
  let flight = null; // the plan: { duration, pose, timeAt }
  let flightObjs = [];
  let flightLine = null; // { obj, ends: distance along at each piece's end }
  let flightTime = 0;
  let flightScale = 0; // the height exaggeration it was planned at
  let posed = false; // the camera stands where the flight put it
  const FLIGHT_FOV = 42; // wider than the map view: more sense of moving
  const markerGeo = new THREE.SphereGeometry(1, 24, 16);
  const marker = new THREE.Group();
  const markerRim = new THREE.Mesh(markerGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false }));
  const markerDot = new THREE.Mesh(markerGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false }));
  markerDot.scale.setScalar(0.68);
  markerRim.renderOrder = 10;
  markerDot.renderOrder = 11;
  marker.add(markerRim, markerDot);
  marker.visible = false;
  scene.add(marker);

  // The land's height (scene units, exaggerated), smooth between cells.
  function landAt(x, z) {
    const { s, W, H, Y } = toScene;
    const e = elevationAt(x / s + W / 2, z / s + H / 2);
    return e == null ? null : Y(e) * opts.exaggeration;
  }
  function buildFlight() {
    for (const o of flightObjs) {
      terrain.remove(o);
      o.geometry.dispose();
      o.material.dispose();
    }
    flightObjs = [];
    flightLine = null;
    flight = null;
    marker.visible = false;
    if (!flightSpec || !toScene || !data) { dropFineLines(); return; }
    const { X, Y, Z, s } = toScene;
    const lift = s * 0.15;
    // The route as pieces about a cell long, with the distance along it.
    const whole = { x: [], z: [], s: [] };
    let along = 0;
    const { points } = flightSpec;
    for (let i = 0; i < points.length; i++) {
      const [x1, y1] = points[i];
      const [x0, y0] = points[Math.max(0, i - 1)];
      const len = Math.hypot(x1 - x0, y1 - y0);
      const n = Math.max(1, Math.ceil(len));
      for (let j = i ? 1 : n; j <= n; j++) {
        whole.x.push(X(x0 + ((x1 - x0) * j) / n));
        whole.z.push(Z(y0 + ((y1 - y0) * j) / n));
        whole.s.push(along + (len * s * j) / n);
      }
      along += len * s;
    }
    if (whole.x.length < 2 || !along) return;
    // The part being flown, in its direction.
    const a = flightSpec.from * along;
    const b = flightSpec.to * along;
    const part = { x: [], z: [], s: [] };
    const put = (x, z, d) => { part.x.push(x); part.z.push(z); part.s.push(d); };
    const cut = (d) => {
      let i = 0;
      while (i < whole.s.length - 2 && whole.s[i + 1] < d) i++;
      const k = (d - whole.s[i]) / (whole.s[i + 1] - whole.s[i] || 1);
      put(whole.x[i] + (whole.x[i + 1] - whole.x[i]) * k, whole.z[i] + (whole.z[i + 1] - whole.z[i]) * k, d);
    };
    cut(a);
    for (let i = 0; i < whole.s.length; i++) if (whole.s[i] > a && whole.s[i] < b) put(whole.x[i], whole.z[i], whole.s[i]);
    cut(b);
    if (flightSpec.reverse) { part.x.reverse(); part.z.reverse(); part.s.reverse(); }
    const start = part.s[0];
    part.s = part.s.map((d) => Math.abs(d - start));

    const line = (path, order, width) => {
      const pos = [];
      const ends = [];
      const y = (i) => elevationAt(path.x[i] / s + toScene.W / 2, path.z[i] / s + toScene.H / 2);
      let ey = y(0);
      for (let i = 1; i < path.x.length; i++) {
        const next = y(i);
        if (ey != null && next != null) {
          pos.push(path.x[i - 1], Y(ey) + lift, path.z[i - 1], path.x[i], Y(next) + lift, path.z[i]);
          ends.push(path.s[i]);
        }
        ey = next;
      }
      if (!pos.length) return null;
      const mat = new LineMaterial({ color: 0xffffff, linewidth: width });
      smoothEdges(mat);
      mat.resolution.set(container.clientWidth || 1, container.clientHeight || 1);
      const geo = new LineSegmentsGeometry();
      geo.setPositions(pos);
      const obj = new LineSegments2(geo, mat);
      obj.frustumCulled = false;
      obj.renderOrder = order;
      terrain.add(obj);
      flightObjs.push(obj);
      return { obj, ends, pos };
    };
    const base = line(whole, 1, flightSpec.width);
    flightLine = line(part, 2, flightSpec.width + 1);
    if (!base || !flightLine) return;
    // For the SVG export and double-taps: the route in its own colour.
    const c = new THREE.Color(flightSpec.colour);
    routeSets.push({ pos: base.pos, col: base.pos.map((_, i) => [c.r, c.g, c.b][i % 3]), mat: base.obj.material, dashed: false });
    colourFlight();
    addFineLines(whole);
    planFlightPath(part);
    flightPath = part;
    marker.visible = true;
  }
  // The extra contours near the route. Rebuilt only when the land, the lines or
  // their colour change, not as the route is trimmed.
  let fine = null; // { obj, key }
  function dropFineLines() {
    if (!fine) return;
    terrain.remove(fine.obj);
    fine.obj.geometry.dispose();
    fine = null;
  }
  function addFineLines(path) {
    const levels = opts.lineStyle === "contours" ? flightSpec.fine?.() : null;
    if (!levels) { dropFineLines(); return; }
    const key = [flightSpec.id, levels, data, style];
    if (fine && key.every((k, i) => k === fine.key[i])) return;
    dropFineLines();
    const { X, Z, Y } = toScene;
    // Squares of land within reach of the camera.
    const cell = 4;
    const reach = Math.ceil((FINE_REACH + 8) / cell);
    const near = new Set();
    const id = (i, j) => i * 1000 + j;
    let last = null;
    for (let n = 0; n < path.x.length; n++) {
      const i = Math.floor(path.x[n] / cell) + 400;
      const j = Math.floor(path.z[n] / cell) + 400;
      if (last === id(i, j)) continue;
      last = id(i, j);
      for (let a = -reach; a <= reach; a++) for (let b = -reach; b <= reach; b++) if (a * a + b * b <= reach * reach) near.add(id(i + a, j + b));
    }
    const pos = new Floats(60000);
    const col = new Floats(60000);
    const c = new THREE.Color();
    for (const { level, lines: polylines } of levels) {
      const y = Y(level);
      c.set(style.byHeight ? style.colorFor(level) : style.color);
      for (const line of polylines) {
        for (let i = 0; i < line.length - 2; i += 2) {
          const x = X(line[i]);
          const z = Z(line[i + 1]);
          if (!near.has(id(Math.floor(x / cell) + 400, Math.floor(z / cell) + 400))) continue;
          pos.push(x, y, z, X(line[i + 2]), y, Z(line[i + 3]));
          col.push(c.r, c.g, c.b, c.r, c.g, c.b);
        }
      }
    }
    const obj = makeLines({ pos: pos.done(), col: col.done() }, fineMat);
    if (obj) { obj.frustumCulled = false; fine = { obj, key }; }
  }
  let flightPath = null;
  // In tall frames the field of view opens up, so as much land shows across
  // the frame as a square one would.
  const flightFov = () => deg(2 * Math.atan(Math.tan(rad(FLIGHT_FOV / 2)) / Math.min(1, camera.aspect)));
  function planFlightPath(path) {
    flightScale = opts.exaggeration;
    landingView = null;
    flight = planFlight({
      path,
      ground: landAt,
      style: flightSpec.style,
      duration: flightSpec.duration,
      landing: !!flightSpec.closing,
      overview: {
        target: [0, (maxY * opts.exaggeration) / 2, 0],
        radius: (frameK / Math.tan(rad(FLIGHT_FOV / 2))) * 0.92,
        phi: rad(90 - 40),
      },
    });
  }
  // The view the flight ends on: from straight above with north up, or for
  // ridgelines, which are flat stripes from there, leaning and facing across
  // them. Moved until the route fills its place in the frame.
  let landingView = null; // { key, target, radius, phi, theta, points }
  function landing() {
    if (!flightSpec?.closing || !flightPath) return null;
    const ridges = opts.lineStyle === "ridges";
    const key = [camera.aspect, camera.fov, opts.exaggeration, ridges && opts.ridgeAngle].join();
    if (landingView?.key === key) return landingView;
    const turn = ((opts.ridgeAngle % 180) + 180) % 180;
    const phi = ridges ? rad(90 - 55) : 0.002;
    const theta = ridges ? rad(turn > 90 ? turn - 180 : turn) : 0;
    const pts = flightPath.x.map((x, i) => new THREE.Vector3(x, landAt(x, flightPath.z[i]) ?? 0, flightPath.z[i]));
    const some = pts.filter((_, i) => i % Math.ceil(pts.length / 400) === 0 || i === pts.length - 1);
    const mid = new THREE.Box3().setFromPoints(some).getCenter(new THREE.Vector3());
    const cam = new THREE.PerspectiveCamera(camera.fov, camera.aspect, 0.05, 40000);
    const tan = Math.tan(rad(camera.fov / 2));
    const [bx, by, bw, bh] = flightSpec.closing(camera.aspect);
    let radius = SIZE * 3;
    const p = new THREE.Vector3();
    const aim = () => {
      cam.position.setFromSphericalCoords(radius, phi, theta).add(mid);
      cam.lookAt(mid);
      cam.updateMatrixWorld();
    };
    for (let i = 0; i < 30; i++) {
      aim();
      let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
      for (const q of some) {
        p.copy(q).project(cam);
        x0 = Math.min(x0, p.x); x1 = Math.max(x1, p.x);
        y0 = Math.min(y0, p.y); y1 = Math.max(y1, p.y);
      }
      const fit = THREE.MathUtils.clamp(Math.max((x1 - x0) / (2 * bw), (y1 - y0) / (2 * bh)), 0.4, 2.5);
      const dx = ((x0 + x1) / 2 - (2 * bx + bw - 1)) * radius * tan * camera.aspect;
      const dy = (((y0 + y1) / 2 - (1 - 2 * by - bh)) * radius * tan) / Math.cos(phi);
      mid.x += Math.cos(theta) * dx - Math.sin(theta) * dy;
      mid.z += -Math.sin(theta) * dx - Math.cos(theta) * dy;
      radius = Math.max(4, radius * fit);
    }
    aim();
    landingView = {
      key, radius, phi, theta, cam,
      target: mid.toArray(),
      points: pts.map((q) => { p.copy(q).project(cam); return [(p.x + 1) / 2, (1 - p.y) / 2]; }),
    };
    return landingView;
  }
  /** The last scene's view in the area's grid cells and metres: { fov, eye, at,
      box: the land in the frame [x0, y0, x1, y1], points: the flown route in
      the frame (0…1) }. */
  function closing() {
    const end = flight && landing();
    if (!end) return null;
    const { s, W, H, Y } = toScene;
    const perMetre = (Y(1) - Y(0)) * opts.exaggeration;
    const cell = (q) => [q.x / s + W / 2, q.z / s + H / 2, q.y / perMetre + data.grid.min];
    const eye = end.cam.position;
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    const top = maxY * opts.exaggeration;
    for (const x of [-1, 1]) for (const y of [-1, 1]) for (const level of [top, -top / 2]) {
      const ray = new THREE.Vector3(x, y, 0.5).unproject(end.cam).sub(eye).normalize();
      const far = ray.y < 0 ? Math.min(end.radius * 4, Math.max(0, (level - eye.y) / ray.y)) : end.radius * 4;
      const [gx, gy] = cell(ray.multiplyScalar(far).add(eye));
      box[0] = Math.min(box[0], gx); box[2] = Math.max(box[2], gx);
      box[1] = Math.min(box[1], gy); box[3] = Math.max(box[3], gy);
    }
    return { fov: end.cam.fov, eye: cell(eye), at: cell(new THREE.Vector3().fromArray(end.target)), box, points: end.points };
  }
  function colourFlight() {
    if (!flightObjs.length) return;
    const c = new THREE.Color(flightSpec.colour);
    flightObjs[0].material.color.copy(c).lerp(new THREE.Color(opts.background), 0.6);
    flightObjs[1]?.material.color.copy(c);
    markerDot.material.color.copy(c);
  }
  // Puts the camera, the marker and the drawn line where they are at t seconds.
  function flyAt(t) {
    if (!flight) return null;
    flightTime = THREE.MathUtils.clamp(t, 0, flight.duration);
    const p = flight.pose(flightTime, landing());
    cancelAnimationFrame(flyFrame);
    cancelAnimationFrame(turnFrame);
    gliding = false;
    moved = true;
    posed = true;
    controls.target.fromArray(p.target);
    camera.position.copy(controls.target).add(offset.setFromSpherical(sph.set(p.radius, p.phi, p.theta)));
    const g = landAt(camera.position.x, camera.position.z);
    if (g != null) camera.position.y = Math.max(camera.position.y, g + 0.4);
    updateControls();
    fineFade.uNear.value = p.near;
    if (fine) fine.obj.visible = p.near > 0.02;
    marker.position.fromArray(p.marker);
    marker.position.y += 0.05;
    const done = p.progress * flightPath.s[flightPath.s.length - 1];
    const { obj, ends } = flightLine;
    let lo = 0;
    let hi = ends.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (ends[m] <= done) lo = m + 1; else hi = m; }
    obj.geometry.instanceCount = lo;
    sizeMarker();
    return p.progress;
  }
  // The marker keeps its size on screen.
  function sizeMarker() {
    if (!marker.visible) return;
    const h = container.clientHeight || 1;
    const perPx = (2 * Math.tan(rad(camera.fov / 2))) / h;
    marker.scale.setScalar(9 * perPx * camera.position.distanceTo(marker.position));
  }
  // Touching the view takes the camera back from the flight.
  for (const type of ["pointerdown", "wheel", "keydown"]) {
    renderer.domElement.addEventListener(type, () => { posed = false; }, { capture: true, passive: true });
  }

  const lineMats = () => [lineMat, indexMat, ridgeMat, fineMat, ...routeObjs.map((o) => o.material), ...flightObjs.map((o) => o.material)];
  // Dashes keep about the same length on screen as you zoom (sized at the
  // middle of the view, in scene units).
  function applyRouteDash() {
    if (!routeObjs.length) return;
    const h = container.clientHeight || 1;
    const dist = camera.position.distanceTo(controls.target);
    const unitsPerPx = (2 * dist * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / h;
    for (const o of routeObjs) {
      const w = o.material.linewidth;
      o.material.dashSize = w * 3 * unitsPerPx;
      o.material.gapSize = w * 2.5 * unitsPerPx;
    }
  }
  // The route point nearest a screen point (within 16 px), as a place to fly to.
  const rv = new THREE.Vector3();
  function routeAt(clientX, clientY) {
    if (!toScene || !routeSets.length) return null;
    const r = renderer.domElement.getBoundingClientRect();
    const px = clientX - r.left;
    const py = clientY - r.top;
    terrain.updateMatrixWorld();
    let best = null;
    let bd = 16;
    for (const { pos } of routeSets) {
      for (let i = 0; i < pos.length; i += 3) {
        rv.set(pos[i], pos[i + 1], pos[i + 2]).applyMatrix4(terrain.matrixWorld).project(camera);
        if (rv.z > 1) continue;
        const d = Math.hypot(((rv.x + 1) / 2) * r.width - px, ((1 - rv.y) / 2) * r.height - py);
        if (d < bd) { bd = d; best = i; }
      }
      if (best != null) { const { s, W, H } = toScene; const set = pos; return { id: `route:${set[best].toFixed(2)},${set[best + 2].toFixed(2)}`, gx: set[best] / s + W / 2, gy: set[best + 2] / s + H / 2 }; }
    }
    return null;
  }

  function makeLines(set, mat) {
    if (!set.pos.length) return null;
    const geo = new LineSegmentsGeometry();
    geo.setPositions(set.pos); // shared, not copied
    geo.setColors(set.col);
    const obj = new LineSegments2(geo, mat);
    terrain.add(obj);
    return obj;
  }

  // Edge fade: toward the area's edges, lines break into dashes that get
  // shorter and further apart, so the drawing dissolves rather than stopping
  // at a hard cut. Returns keep(gx, gy, along, seed), or null when off.
  function makeFade(W, H) {
    if (!opts.edgeFade) return null;
    const width = (opts.edgeFade * Math.min(W, H)) / 2;
    const period = Math.max(W, H) / 70; // dash + gap length, in grid cells
    const keep = (gx, gy, along, seed) => {
      const d = Math.min(gx, W - 1 - gx, gy, H - 1 - gy) / width;
      if (d >= 1) return true;
      if (d <= 0) return false;
      const duty = d * d * (3 - 2 * d); // smooth: long dashes inside, short near the edge
      const t = (along / period + seed) % 1;
      return (t < 0 ? t + 1 : t) < duty; // wrap: "along" can be negative (ridgelines)
    };
    keep.piece = period / 8; // longest piece a segment is cut into
    return keep;
  }
  // Spreads dash phases so neighbouring lines don't break in step.
  const phase = (n) => (n * 0.6180339887) % 1;

  // Ridgelines: the land cut into parallel slices at opts.ridgeAngle, each
  // slice drawn as a profile line at the land's height.
  // The lines sit on a grid fixed to the ground (multiples of the spacing,
  // measured in metres from a fixed origin), so resizing or moving the area
  // adds or removes lines at its edges but never shifts the others.
  const MAX_RIDGES = 600;
  function addRidges(set, { W, H, values, X, Y, Z }) {
    const height = (gx, gy) => {
      // Bilinear sample of the (smoothed) grid.
      const x0 = Math.min(W - 2, Math.floor(gx));
      const y0 = Math.min(H - 2, Math.floor(gy));
      const fx = gx - x0;
      const fy = gy - y0;
      const i = y0 * W + x0;
      const top = values[i] * (1 - fx) + values[i + 1] * fx;
      const bottom = values[i + W] * (1 - fx) + values[i + W + 1] * fx;
      return top * (1 - fy) + bottom * fy;
    };
    const a = THREE.MathUtils.degToRad(opts.ridgeAngle);
    const dx = Math.cos(a);
    const dy = -Math.sin(a); // grid y points south
    const nx = -dy;
    const ny = dx;
    const cx = (W - 1) / 2;
    const cy = (H - 1) / 2;
    // Reach of the grid along the slice normal and along the slices.
    const half = (Math.abs(nx) * (W - 1) + Math.abs(ny) * (H - 1)) / 2;
    const reach = (Math.abs(dx) * (W - 1) + Math.abs(dy) * (H - 1)) / 2;
    const g = data.grid;
    const px0 = g.px0 ?? 0;
    const py0 = g.py0 ?? 0;
    // Metres per grid cell, at a latitude fixed for the region (the middle
    // of its band of 16 Mercator rows), not the area's own middle: that
    // moves when an edge does, and even a tiny change in scale shifts lines
    // far from the origin.
    let metres = data.cellMetres;
    if (g.scale) {
      const band = (Math.floor(((py0 + cy) / g.scale) * 16) + 0.5) / 16;
      const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * band)));
      metres = (40075016 * Math.cos(lat)) / g.scale;
    }
    // The area's middle along the slice normal, in metres from the origin.
    const mid = (nx * (cx + px0 + 0.5) + ny * (cy + py0 + 0.5)) * metres;
    const halfM = half * metres;
    let spacing = Math.max(1, opts.ridgeSpacing);
    while ((2 * halfM) / spacing > MAX_RIDGES) spacing *= 2; // keep huge areas drawable
    const first = Math.ceil((mid - halfM) / spacing);
    const last = Math.floor((mid + halfM) / spacing);
    const step = Math.max(0.35, Math.max(W, H) / 900); // fine sampling along a slice
    const c = new THREE.Color();
    const inside = (gx, gy) => gx >= 0 && gy >= 0 && gx <= W - 1 && gy <= H - 1;
    const fade = makeFade(W, H);
    // Heights along a line are smoothed with a binomial kernel, so profiles
    // read as smooth curves rather than the grid's small kinks.
    const KERNEL = [1, 8, 28, 56, 70, 56, 28, 8, 1].map((w) => w / 256);
    const R = (KERNEL.length - 1) / 2;
    const flush = (run, seed) => {
      if (run.length < 2) return;
      const n = run.length;
      const smooth = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        let sum = 0;
        for (let k = -R; k <= R; k++) sum += run[Math.min(n - 1, Math.max(0, i + k))].e * KERNEL[k + R];
        // Never below the land: smoothing rounds crests down, and a line
        // inside the land is hidden by it (gaps on sharp ridges and peaks).
        smooth[i] = Math.max(sum, run[i].e);
      }
      for (let i = 1; i < n; i++) {
        const a = run[i - 1];
        const b = run[i];
        if (fade && !fade((a.gx + b.gx) / 2, (a.gy + b.gy) / 2, (a.u + b.u) / 2, seed)) continue;
        set.pos.push(X(a.gx), Y(smooth[i - 1]), Z(a.gy), X(b.gx), Y(smooth[i]), Z(b.gy));
        const ca = c.set(style.byHeight ? style.colorFor(smooth[i - 1]) : style.color);
        const { r, g, b: blue } = ca; // c is reused below
        const cb = c.set(style.byHeight ? style.colorFor(smooth[i]) : style.color);
        set.col.push(r, g, blue, cb.r, cb.g, cb.b);
      }
    };
    for (let k = first; k <= last; k++) {
      const seed = phase(((k % 1000) + 1000) % 1000);
      const t = (k * spacing - mid) / metres;
      let run = [];
      for (let u = -reach; u <= reach + step; u += step) {
        const gx = cx + nx * t + dx * u;
        const gy = cy + ny * t + dy * u;
        if (!inside(gx, gy)) {
          flush(run, seed);
          run = [];
          continue;
        }
        run.push({ gx, gy, u, e: height(gx, gy) });
      }
      flush(run, seed);
    }
  }

  // Surface, in the background colour: hides lines that are behind hills.
  function addSurface({ W, H, values, X, Y, Z }) {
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
    geo.setAttribute("normal", new THREE.BufferAttribute(shadingNormals({ W, H, values, X, Y }, step, cols, rows), 3));
    surface = new THREE.Mesh(geo, surfaceMat);
    surface.visible = opts.hideHidden;
    terrain.add(surface);
    applyShade();
  }

  function build() {
    invalidate();
    dirty = false;
    clear();
    if (!data) return clearSurface();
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
    const space = { W, H, values, X, Y, Z };
    // New lines on the same land (spacing, colour, line style) keep its surface.
    const land = { values, W, H, min: grid.min, cellMetres };
    if (opts.lineStyle === "dither" || (surfaceOf && Object.keys(land).some((k) => land[k] !== surfaceOf[k]))) clearSurface();

    if (opts.lineStyle === "dither") {
      lineSets = [];
      addDither(space);
      applyDither();
      buildRoutes();
      return;
    }
    if (opts.lineStyle === "ridges") {
      const drawn = { pos: new Floats(), col: new Floats() };
      addRidges(drawn, space);
      const set = { pos: drawn.pos.done(), col: drawn.col.done() };
      lines = makeLines(set, ridgeMat);
      lineSets = [{ ...set, mat: ridgeMat }];
    } else {
      // Contours: one segment list for regular lines, one for bold (index) lines.
      const room = { normal: 0, index: 0 };
      for (const { lines: polylines, index } of levels) for (const line of polylines) room[index ? "index" : "normal"] += (line.length / 2 - 1) * 6;
      const start = (n) => ({ pos: new Floats(n), col: new Floats(n) });
      const sets = { normal: start(room.normal), index: start(room.index) };
      const c = new THREE.Color();
      const fade = makeFade(W, H);
      let lineNo = 0;
      for (const { level, lines: polylines, index } of levels) {
        const set = index ? sets.index : sets.normal;
        const y = Y(level);
        c.set(style.byHeight ? style.colorFor(level) : style.color);
        const push = (x0, z0, x1, z1) => {
          set.pos.push(X(x0), y, Z(z0), X(x1), y, Z(z1));
          set.col.push(c.r, c.g, c.b, c.r, c.g, c.b);
        };
        for (const line of polylines) {
          const seed = phase(lineNo++);
          let along = 0;
          for (let i = 0; i < line.length - 2; i += 2) {
            const x0 = line[i], z0 = line[i + 1], x1 = line[i + 2], z1 = line[i + 3];
            if (!fade) { push(x0, z0, x1, z1); continue; }
            // Cut into short pieces so dashes can start and stop mid-segment.
            const len = Math.hypot(x1 - x0, z1 - z0);
            const n = Math.max(1, Math.ceil(len / fade.piece));
            for (let j = 0; j < n; j++) {
              const a = j / n;
              const b = (j + 1) / n;
              const m = (a + b) / 2;
              if (!fade(x0 + (x1 - x0) * m, z0 + (z1 - z0) * m, along + len * m, seed)) continue;
              push(x0 + (x1 - x0) * a, z0 + (z1 - z0) * a, x0 + (x1 - x0) * b, z0 + (z1 - z0) * b);
            }
            along += len;
          }
        }
      }
      for (const set of Object.values(sets)) { set.pos = set.pos.done(); set.col = set.col.done(); }
      lines = makeLines(sets.normal, lineMat);
      indexLines = makeLines(sets.index, indexMat);
      lineSets = [{ ...sets.normal, mat: lineMat }, { ...sets.index, mat: indexMat }];
    }
    if (!surface) { addSurface(space); surfaceOf = land; }
    buildRoutes();
    applyOptions();
  }

  function applyStyle(before, later) {
    lineMat.linewidth = style.width;
    indexMat.linewidth = style.indexWidth;
    fineMat.linewidth = style.width * 0.75; // a step lighter than the drawn ones
    updateSurfacePush();
    invalidate();
    // Colours are per vertex (to allow colour by height), so those rebuild;
    // widths don't.
    if (data && (style.byHeight || before.byHeight || style.color !== before.color)) dirty = true;
    if (visible && dirty && !later) build();
  }

  function applyOptions() {
    scene.background = new THREE.Color(opts.background);
    const { ink, halo } = peakInk();
    peakLayer.style.setProperty("--peak-ink", ink);
    peakLayer.style.setProperty("--peak-halo", halo);
    pinLayer.style.setProperty("--peak-ink", ink);
    pinLayer.style.setProperty("--peak-halo", halo);
    surfaceMat.color.set(opts.background);
    fineFade.uInk.value.set(opts.background);
    applyRidgeWidth();
    terrain.scale.y = opts.exaggeration;
    controls.autoRotate = opts.spin && !flightSpec;
    applyDither();
    applyShade();
    colourFlight();
    if (flight && flightScale !== opts.exaggeration) {
      planFlightPath(flightPath);
      if (posed) flyAt(flightTime);
      else marker.position.y = (landAt(marker.position.x, marker.position.z) ?? 0) + 0.05;
    }
  }

  /* ---------- Camera ----------
     Tilt: degrees above the horizon (89 = looking straight down).
     Turn: degrees around the area, 0 = looking north from the south.
     Zoom: how large the area looks, 1 = framed by Reset view; it holds
     while the field of view changes (a dolly zoom). */
  const ZOOM_MIN = 0.05;
  const ZOOM_MAX = 50;
  const MIN_TILT = 1;
  const MAX_TILT = 89;
  const deg = THREE.MathUtils.radToDeg;
  const rad = THREE.MathUtils.degToRad;
  const sph = new THREE.Spherical();
  const offset = new THREE.Vector3();
  let frameK = SIZE * 2 * Math.tan(rad(15)); // distance × tan(fov/2) when framed
  const cameraListeners = new Set();
  const lookListeners = new Set();
  let roll = 0; // degrees the view is turned about its own axis
  // OrbitControls re-aims the camera on every update; turn it about its axis after.
  function updateControls() {
    controls.update();
    keepAboveGround();
    if (roll) camera.rotateZ(rad(roll));
  }

  // The camera never goes into the land. The point it looks at is kept on
  // or above the surface (panning into a hill); then, if the camera sits
  // lower than a small gap above the ground under it, it tilts up around
  // that point (same distance, same direction) until it clears it.
  const CLEARANCE = 0.15; // scene units; less than the ground-level eye height
  function groundUnder(x, z) {
    // Highest of the cells around the point, so it can't slip between them.
    const h = toScene.s / 2;
    let top = null;
    for (const [dx, dz] of [[-h, -h], [h, -h], [-h, h], [h, h]]) {
      const g = heightAt(x + dx, z + dz);
      if (g != null && (top == null || g > top)) top = g;
    }
    return top;
  }
  let overview = null; // height the whole-area view looks at, before the height setting
  function keepAboveGround() {
    // Flights and the ground-level eye place the camera on purpose.
    if (!toScene || gliding || posed || onGround()) return;
    const t = controls.target;
    const cam = camera.position;
    let gt = groundUnder(t.x, t.z);
    // The overview may look at a point inside the land, so a high middle
    // doesn't push everything down the view. Zooming in brings it back up.
    if (gt != null && overview) {
      const out = cam.distanceTo(t) * Math.tan(rad(camera.fov / 2)) / frameK;
      const level = overview.y * opts.exaggeration;
      if (level < gt) gt -= (gt - level) * THREE.MathUtils.smoothstep(out, 0.35, 0.9);
    }
    if (gt != null && t.y < gt - 1e-6) {
      const lift = gt - t.y;
      t.y += lift;
      cam.y += lift;
    }
    const g = groundUnder(cam.x, cam.z);
    if (g == null || cam.y >= g + CLEARANCE) return;
    sph.setFromVector3(offset.copy(cam).sub(t));
    const rise = g + CLEARANCE - t.y; // height the camera needs above the target
    if (rise >= sph.radius) cam.y = g + CLEARANCE; // only straight up would do
    else {
      sph.phi = Math.min(sph.phi, Math.acos(rise / sph.radius));
      cam.copy(t).add(offset.setFromSpherical(sph));
    }
    camera.lookAt(t);
    for (const fn of cameraListeners) fn(); // the camera panel shows the real tilt
  }
  // Zooming keeps the ridgeline width you set at the middle of the view.
  controls.addEventListener("change", () => {
    applyRidgeWidth();
    applyRouteDash();
    for (const fn of cameraListeners) fn();
  });

  function getCamera() {
    sph.setFromVector3(offset.copy(camera.position).sub(controls.target));
    return {
      tilt: 90 - deg(sph.phi),
      turn: (deg(sph.theta) % 360 + 360) % 360,
      zoom: frameK / (sph.radius * Math.tan(rad(camera.fov / 2))),
      fov: camera.fov,
      roll,
    };
  }

  function setCamera({ tilt, turn, zoom, fov, roll: nextRoll } = {}) {
    moved = true;
    posed = false;
    const now = getCamera();
    if (nextRoll != null) roll = THREE.MathUtils.clamp(nextRoll, -180, 180);
    if (fov != null) {
      camera.fov = THREE.MathUtils.clamp(fov, 10, 90);
      camera.updateProjectionMatrix();
    }
    // At a pin the camera stays attached: on the ground it turns in place
    // (around the eye, which stays at the pin); above the pin it keeps
    // looking at it.
    const ground = onGround();
    const atPin = ground || (!!pinStop && controls.target.distanceTo(pinStop.target) < 0.05);
    if (ground) {
      // Same tilt range as dragging on the ground (it can look up); zoom has
      // no meaning here, so the look point stays just in front of the eye.
      const lowest = 90 - deg(GROUND_MAX_POLAR);
      const t = THREE.MathUtils.clamp(tilt ?? now.tilt, lowest, MAX_TILT);
      const eye = camera.position.clone();
      sph.set(offset.copy(camera.position).sub(controls.target).length(), rad(90 - t), rad(turn ?? now.turn));
      controls.target.copy(eye).sub(offset.setFromSpherical(sph));
      camera.position.copy(eye);
    } else {
      const t = THREE.MathUtils.clamp(tilt ?? now.tilt, MIN_TILT, MAX_TILT);
      const z = THREE.MathUtils.clamp(zoom ?? now.zoom, ZOOM_MIN, ZOOM_MAX);
      sph.set(frameK / (z * Math.tan(rad(camera.fov / 2))), rad(90 - t), rad(turn ?? now.turn));
      camera.position.copy(controls.target).add(offset.setFromSpherical(sph));
    }
    updateControls();
    if (atPin) pinStop.target.copy(controls.target); // still at the same pin
    if (nextRoll != null) for (const fn of cameraListeners) fn(); // roll alone doesn't move the camera
  }

  // Turns the camera to look north (north at the top), keeping tilt and zoom.
  let turnFrame = 0;
  function northUp() {
    cancelAnimationFrame(turnFrame);
    const from = getCamera().turn;
    const delta = from > 180 ? 360 - from : -from; // shortest way round
    if (Math.abs(delta) < 0.1) return;
    const start = performance.now();
    const DURATION = 450;
    const ease = (t) => 1 - (1 - t) ** 3;
    const stepTurn = (now) => {
      const t = Math.min(1, (now - start) / DURATION);
      setCamera({ turn: from + delta * ease(t) });
      if (t < 1) turnFrame = requestAnimationFrame(stepTurn);
    };
    turnFrame = requestAnimationFrame(stepTurn);
  }

  // Glides the camera to a new target and spherical offset (radius on a
  // log scale, angles the short way round). Pins use it.
  let flyFrame = 0;
  let gliding = false;
  function glide(toTarget, { radius, phi, theta }, done) {
    moved = true;
    cancelAnimationFrame(flyFrame);
    gliding = true;
    posed = false;
    cancelAnimationFrame(turnFrame);
    const fromTarget = controls.target.clone();
    const from = new THREE.Spherical().setFromVector3(offset.copy(camera.position).sub(controls.target));
    let dTheta = (theta - from.theta) % (2 * Math.PI);
    if (dTheta > Math.PI) dTheta -= 2 * Math.PI;
    if (dTheta < -Math.PI) dTheta += 2 * Math.PI;
    const t0 = performance.now();
    const DURATION = 800;
    const ease = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);
    const step = (now) => {
      const k = ease(Math.min(1, (now - t0) / DURATION));
      controls.target.lerpVectors(fromTarget, toTarget, k);
      sph.set(from.radius * (radius / from.radius) ** k, from.phi + (phi - from.phi) * k, from.theta + dTheta * k);
      camera.position.copy(controls.target).add(offset.setFromSpherical(sph));
      updateControls();
      if (k < 1) flyFrame = requestAnimationFrame(step);
      else {
        gliding = false;
        done?.();
      }
    };
    flyFrame = requestAnimationFrame(step);
  }
  // A grab of the view stops the glide.
  renderer.domElement.addEventListener("pointerdown", () => {
    cancelAnimationFrame(flyFrame);
    gliding = false;
  }, { capture: true });

  // Named views: [tilt, turn].
  const VIEWS = { corner: [32, 335], front: [24, 0], low: [10, 0], top: [89, 0] };
  function setViewPreset(name) {
    const [tilt, turn] = VIEWS[name];
    setCamera({ tilt, turn, zoom: 1, roll: 0 });
  }

  // The camera in real-world terms (Web Mercator for the ground, metres
  // for height and offset), so it can be put back after the area changes.
  function capturePlace() {
    if (!data || !toScene || !framed) return null;
    const { grid, cellMetres } = data;
    const { s, W, H } = toScene;
    const perMetre = s / cellMetres;
    const toGeo = (v) => ({
      mx: (v.x / s + W / 2 + grid.px0 + 0.5) / grid.scale,
      my: (v.z / s + H / 2 + grid.py0 + 0.5) / grid.scale,
      e: v.y / (perMetre * opts.exaggeration) + grid.min,
    });
    const off = camera.position.clone().sub(controls.target).divideScalar(perMetre);
    return {
      target: toGeo(controls.target),
      off,
      ground: onGround() ? { stop: pinStop, at: toGeo(pinStop.target) } : null,
    };
  }
  function restorePlace(place) {
    const { grid, cellMetres } = data;
    const { s, W, H } = toScene;
    const perMetre = s / cellMetres;
    const fromGeo = ({ mx, my, e }) => new THREE.Vector3(
      (mx * grid.scale - grid.px0 - 0.5 - W / 2) * s,
      (e - grid.min) * perMetre * opts.exaggeration,
      (my * grid.scale - grid.py0 - 0.5 - H / 2) * s,
    );
    const t = fromGeo(place.target);
    if (Math.abs(t.x) > extent.x || Math.abs(t.z) > extent.z) return false; // that ground left the area
    controls.target.copy(t);
    // off may come back from JSON (a saved view) as a plain { x, y, z }.
    camera.position.copy(t).add(new THREE.Vector3().copy(place.off).multiplyScalar(perMetre));
    if (place.ground) {
      pinStop = { ...place.ground.stop, target: fromGeo(place.ground.at) };
      syncGroundControls();
    }
    updateControls();
    return true;
  }
  // Any move by hand or by a glide leaves the overview.
  controls.addEventListener("start", () => { moved = true; });

  // Frames the area. A new area keeps your camera (tilt, turn, zoom, field
  // of view); Reset view (keepAngle false) goes back to the corner view.
  let pendingCamera = null;
  // Frame a new area; a camera passed with its data (e.g. restored) wins.
  function frameNew() {
    reframe = false;
    const place = keptPlace;
    keptPlace = null;
    resetView({ keepAngle: framed });
    framed = true;
    // Resizing or nudging the area keeps you looking at the same ground from
    // the same distance, as long as that ground is still in the area.
    if (place && !pendingCamera && restorePlace(place)) return;
    moved = false;
    if (pendingCamera) {
      setCamera(pendingCamera);
      // A saved view (getView) also knows where it stood: go back there.
      if (pendingCamera.place) restorePlace(pendingCamera.place);
      pendingCamera = null;
    }
  }
  function resetView({ keepAngle = false } = {}) {
    const kept = keepAngle ? getCamera() : null;
    resize(); // the view may have just been revealed; frame for its real shape
    const sheetZoom = camera.zoom;
    camera.zoom = 1; // framed for the whole view, sheet or not
    camera.updateProjectionMatrix();
    const halfY = (maxY * opts.exaggeration) / 2;
    controls.target.set(0, halfY, 0);
    // Far enough back that a sphere around the whole area fits the view's shape.
    const radius = Math.hypot(extent.x, extent.z, halfY);
    const vHalf = rad(camera.fov / 2);
    const hHalf = Math.atan(Math.tan(vHalf) * camera.aspect);
    let dist = (radius / Math.sin(Math.min(vHalf, hHalf))) * 0.8;
    // Tighten to the land itself as seen from the corner view: points over it,
    // centred up and down. In narrow views its two side corners, which are the
    // least of it, may run past the edges so the rest isn't tiny.
    {
      const [tilt, turn] = VIEWS.corner;
      const land = [];
      const { X, Z, Y, W, H, values } = toScene;
      const at = (gx, gy) => land.push(new THREE.Vector3(X(gx), Y(values[gy * W + gx]) * opts.exaggeration, Z(gy)));
      for (let j = 0; j <= 24; j++) {
        for (let i = 0; i <= 24; i++) at(Math.round((i / 24) * (W - 1)), Math.round((j / 24) * (H - 1)));
      }
      // And the highest point: summits fall between those.
      let top = 0;
      for (let k = 1; k < values.length; k++) if (values[k] > values[top]) top = k;
      at(top % W, Math.floor(top / W));
      // Room above for a summit's name and height, which don't scale with the view.
      const roomTop = Math.min(0.5, Math.max(0.16, 96 / container.clientHeight));
      const roomBottom = 0.16;
      const wide = THREE.MathUtils.clamp(1.3 - 0.4 * camera.aspect, 0.94, 1.16);
      const fit = new THREE.Spherical();
      const p = new THREE.Vector3();
      for (let i = 0; i < 6; i++) {
        fit.set(dist, rad(90 - tilt), rad(turn));
        camera.position.copy(controls.target).add(offset.setFromSpherical(fit));
        camera.lookAt(controls.target);
        camera.updateMatrixWorld();
        let [x, lo, hi] = [0, Infinity, -Infinity];
        for (const c of land) {
          p.copy(c).project(camera);
          x = Math.max(x, Math.abs(p.x));
          lo = Math.min(lo, p.y);
          hi = Math.max(hi, p.y);
        }
        controls.target.y += (((lo + hi) / 2 + (roomTop - roomBottom) / 2) * dist * Math.tan(vHalf)) / Math.cos(rad(tilt));
        const grow = Math.max(x / wide, (hi - lo) / (2 - roomTop - roomBottom));
        dist *= grow;
        fitHalf = Math.max(0.2, (hi - lo) / 2 / grow);
      }
    }
    camera.zoom = sheetZoom;
    camera.updateProjectionMatrix();
    frameK = dist * Math.tan(vHalf);
    overview = { y: controls.target.y / opts.exaggeration };
    if (kept) {
      setCamera(kept);
      return;
    }
    const [tilt, turn] = VIEWS.corner;
    setCamera({ tilt, turn, zoom: 1, roll: 0 });
  }

  // Keyboard: arrows turn and tilt (Shift for bigger steps, Alt for fine), + and − zoom.
  renderer.domElement.tabIndex = 0;
  renderer.domElement.setAttribute("aria-label", "3D view. Arrow keys turn and tilt, plus and minus zoom.");
  renderer.domElement.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 10 : e.altKey ? 0.25 : 2;
    const zk = e.shiftKey ? 1.25 : e.altKey ? 1.01 : 1.06;
    const c = getCamera();
    const moves = {
      ArrowLeft: { turn: c.turn - step },
      ArrowRight: { turn: c.turn + step },
      ArrowUp: { tilt: c.tilt + step },
      ArrowDown: { tilt: c.tilt - step },
      "+": { zoom: c.zoom * zk },
      "=": { zoom: c.zoom * zk },
      "-": { zoom: c.zoom / zk },
      "_": { zoom: c.zoom / zk },
    };
    // Alt changes e.key on a Mac (Alt+= types ≠), so fall back to the key's position.
    const key = moves[e.key] ? e.key : { Equal: "=", Minus: "-", NumpadAdd: "+", NumpadSubtract: "-" }[e.code];
    if (!moves[key]) return;
    e.preventDefault();
    if (onGround() && (key === "-" || key === "_")) { upFromGround(); return; }
    setCamera(moves[key]);
  });

  let cover = 0; // CSS px of the view under an open sheet (phones)
  let fitHalf = 0.84; // how far up the view the land reached when framed, 0 to 1
  function resize() {
    if (exporting) return; // sizes are borrowed; it runs again after
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    // A sheet covers part of the view: the land keeps its size as far as it
    // fits, instead of shrinking with the height. (camera.zoom is for this
    // alone: the zoom you set is a distance.)
    const fits = (1 - 72 / h) / fitHalf;
    camera.zoom = cover && !flightSpec ? THREE.MathUtils.clamp(Math.min((h + cover) / h, fits), 1, 1.6) : 1;
    if (flightSpec) camera.fov = flightFov();
    camera.updateProjectionMatrix();
    // Line widths are in CSS pixels of the view.
    for (const m of lineMats()) m.resolution.set(w, h);
    applyRidgeWidth();
    // Setting the size clears the canvas; draw now rather than next frame,
    // so it never shows blank while the panel is being resized.
    if (visible && !exporting) {
      renderView();
      drawPreview(true);
      placePeaks();
    }
  }
  const resizeObserver = new ResizeObserver(() => { if (visible) resize(); }); // show() sizes it too
  resizeObserver.observe(container);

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
  // Pins stand on the land, at the point they mark.
  // How far a name moves sideways to stay inside the view, still over its mark.
  function nudge(x, width, w) {
    const inside = Math.min(Math.max(x, width / 2 + 4), w - width / 2 - 4);
    return Math.max(-width / 2, Math.min(width / 2, inside - x));
  }

  function projectPins(w, h) {
    const out = [];
    if (!toScene) return out;
    const { X, Z } = toScene;
    for (const p of pins) {
      const x = X(p.gx);
      const z = Z(p.gy);
      const ground = heightAt(x, z);
      if (ground == null) continue;
      const s = projectGround(x, ground + 0.05, z, w, h);
      if (s) out.push({ p, ...s, dx: p.w ? nudge(s.sx, p.w, w) : 0 });
    }
    return out;
  }

  // At ground level the camera may also look up (the view orbits a point
  // just in front of the eye, so it turns almost in place).
  const LEVEL_MAX_POLAR = Math.PI * 0.495; // never look from below
  const GROUND_MAX_POLAR = Math.PI * 0.85; // ~63° above the horizon
  const onGround = () => pinStop?.stage === 2 && controls.target.distanceTo(pinStop.target) < 0.05;
  function syncGroundControls() {
    const ground = onGround();
    controls.maxPolarAngle = ground ? GROUND_MAX_POLAR : LEVEL_MAX_POLAR;
    controls.minDistance = ground ? 0.05 : 1;
    controls.enableZoom = !ground; // scrolling would walk into the look point
  }

  // Double-tapping a pin takes the camera there in two steps:
  // 1. close above the pin, looking at it (keeping the angle you had);
  // 2. down to the ground at the pin, looking out the way you were facing.
  // A double-tap anywhere then goes back up to step 1.
  let pinStop = null; // { id, stage, target }
  const EYE = 0.4; // eye height above the ground, scene units
  function flyToPin(p) {
    if (!toScene) return;
    const x = toScene.X(p.gx);
    const z = toScene.Z(p.gy);
    const ground = heightAt(x, z);
    if (ground == null) return;
    const here = !!pinStop && pinStop.id === p.id && controls.target.distanceTo(pinStop.target) < 0.05;
    const stage = here && pinStop.stage === 1 ? 2 : 1;
    const now = new THREE.Spherical().setFromVector3(offset.copy(camera.position).sub(controls.target));
    let target;
    let to;
    if (stage === 1) {
      target = new THREE.Vector3(x, ground, z);
      // Coming back up from the ground: a pleasant oblique view, else keep the angle.
      const phi = here && pinStop.stage === 2 ? rad(90 - 35) : now.phi;
      to = { radius: SIZE / 12, phi, theta: now.theta };
    } else {
      // Stand at the pin, eye height above the land; look out nearly level,
      // at a point just ahead, so dragging looks around from where you stand.
      const R = 0.2; // small, so looking around turns nearly in place
      to = { radius: R, phi: rad(90 - 3), theta: now.theta };
      const eye = new THREE.Vector3(x, ground + EYE, z);
      target = eye.clone().sub(offset.setFromSpherical(new THREE.Spherical(to.radius, to.phi, to.theta)));
    }
    pinStop = { id: p.id, place: { id: p.id, gx: p.gx, gy: p.gy }, stage, target: target.clone() };
    controls.minDistance = 0.05; // let the glide reach its distance; limits follow on landing
    glide(target, to, () => {
      syncGroundControls();
      container.dispatchEvent(new CustomEvent("arrive", { detail: { stage } }));
    });
  }
  // Leaving the ground: back up above the pin (step 1).
  function upFromGround() {
    if (gliding || !onGround()) return false;
    flyToPin(pinStop.place);
    return true;
  }
  // Zooming out on the ground (scroll, pinch or −) goes back up; zooming in
  // stays put, since there is nowhere closer to go.
  renderer.domElement.addEventListener("wheel", (e) => {
    if (!onGround()) return;
    e.preventDefault();
    if (e.deltaY > 0) upFromGround();
  }, { capture: true, passive: false });
  {
    const touches = new Map();
    let startGap = 0;
    const gap = () => { const [a, b] = [...touches.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
    renderer.domElement.addEventListener("pointerdown", (e) => {
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size === 2) startGap = gap();
    }, { capture: true });
    renderer.domElement.addEventListener("pointermove", (e) => {
      if (!touches.has(e.pointerId)) return;
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size === 2 && onGround() && startGap - gap() > 40) {
        startGap = 0;
        upFromGround();
      }
    }, { capture: true });
    for (const t of ["pointerup", "pointercancel"]) renderer.domElement.addEventListener(t, (e) => touches.delete(e.pointerId), { capture: true });
  }

  // Pin mode: a tap (not a drag) on the land reports the grid point under it.
  let pinMode = false;
  {
    let down = null;
    renderer.domElement.addEventListener("pointerdown", (e) => { down = e.isPrimary ? { x: e.clientX, y: e.clientY } : null; });
    renderer.domElement.addEventListener("pointerup", (e) => {
      if (!pinMode || !down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) return;
      const hit = groundAt(e.clientX, e.clientY);
      if (hit) container.dispatchEvent(new CustomEvent("groundtap", { detail: hit }));
    });
  }
  // The land under a screen point: march along the view ray until it dips
  // below the surface, then narrow it down. Grid cells, or null for sky.
  const ray = new THREE.Raycaster();
  function groundAt(clientX, clientY) {
    const p = groundPoint(clientX, clientY);
    if (!p) return null;
    const { s, W, H } = toScene;
    return { gx: p.x / s + W / 2, gy: p.z / s + H / 2 };
  }
  // The same, as a point in the scene, or null for sky.
  function groundPoint(clientX, clientY) {
    if (!toScene) return null;
    const r = renderer.domElement.getBoundingClientRect();
    ray.setFromCamera(new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1), camera);
    const { origin, direction } = ray.ray;
    const p = new THREE.Vector3();
    const below = (t) => { p.copy(origin).addScaledVector(direction, t); const g = heightAt(p.x, p.z); return g != null && p.y <= g; };
    const far = camera.position.distanceTo(controls.target) * 4 + SIZE * 3;
    const steps = 3000;
    let prev = 0;
    for (let i = 1; i <= steps; i++) {
      const t = (far * i * i) / (steps * steps); // finer near the eye
      if (below(t)) {
        let a = prev;
        let b = t;
        for (let k = 0; k < 24; k++) { const m = (a + b) / 2; if (below(m)) b = m; else a = m; }
        return p.copy(origin).addScaledVector(direction, b);
      }
      prev = t;
    }
    return null;
  }

  // On the ground the pin is underfoot, out of sight: a double-tap
  // anywhere in the view goes back up above it.
  let lastViewTap = 0;
  renderer.domElement.addEventListener("pointerup", (e) => {
    const quick = e.timeStamp - lastViewTap < 350;
    lastViewTap = quick ? 0 : e.timeStamp;
    if (!quick) return;
    if (pinStop?.stage === 2 && controls.target.distanceTo(pinStop.target) <= 0.05) { flyToPin(pinStop.place); return; }
    // Double-tap a route: go to that point on it, like a pin.
    const hit = routeAt(e.clientX, e.clientY);
    if (hit) flyToPin(hit);
  });

  // Screen point of a scene point, or null if a hill hides it or it's off screen.
  function projectGround(x, y, z, w, h) {
    const cam = camera.position;
    if (opts.hideHidden) {
      for (let i = 1; i < 48; i++) {
        const t = 0.03 + (i / 48) * 0.94;
        const g = heightAt(cam.x + (x - cam.x) * t, cam.z + (z - cam.z) * t);
        if (g != null && cam.y + (y - cam.y) * t < g - 0.05) return null;
      }
    }
    v.set(x, y, z).project(camera);
    if (v.z > 1 || Math.abs(v.x) > 1.1 || Math.abs(v.y) > 1.1) return null;
    return { sx: ((v.x + 1) / 2) * w, sy: ((1 - v.y) / 2) * h };
  }

  // guesses: with the faint placeholders, which only the screen shows.
  function projectPeaks(w, h, { guesses = false } = {}) {
    const out = [];
    if (!toScene) return out;
    const { X, Z, Y } = toScene;
    const cam = camera.position;
    for (const p of peaks) {
      if (p.guess && !guesses) continue;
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
    // Your pins come first, then the highest peaks: a peak whose mark would sit
    // on one of those is left out (zoom in for it), or goes without its name
    // when only that would overlap.
    const placed = [];
    const clear = (a) => !placed.some((b) => a.x0 < b.x1 + 3 && a.x1 > b.x0 - 3 && a.y0 < b.y1 + 2 && a.y1 > b.y0 - 2);
    for (const { p, sx, sy, dx } of projectPins(w, h)) {
      placed.push({ x0: sx - PIN / 2, x1: sx + PIN / 2, y0: sy - PIN, y1: sy });
      if (p.w) placed.push({ x0: sx + dx - p.w / 2, x1: sx + dx + p.w / 2, y0: sy - PIN - 2 - p.h, y1: sy - PIN - 2 });
    }
    return out.filter((o) => {
      if (o.p.guess) return true;
      o.showLabel = false;
      o.dx = 0;
      const mark = { x0: o.sx - 5, x1: o.sx + 5, y0: o.sy - 6, y1: o.sy };
      if (!clear(mark)) return false;
      if (o.p.w) {
        const dx = nudge(o.sx, o.p.w, w);
        const box = { x0: o.sx + dx - o.p.w / 2, x1: o.sx + dx + o.p.w / 2, y0: o.sy - 12 - o.p.h, y1: o.sy - 9 };
        // Cut by the view's edge, it's left off too.
        if (box.y0 >= 2 && box.x0 >= 0 && box.x1 <= w && clear(box)) {
          placed.push(box);
          o.dx = dx;
          o.showLabel = true;
        }
      }
      placed.push(mark);
      return true;
    });
  }

  function placePeaks() {
    const w = container.clientWidth;
    const h = container.clientHeight;
    for (const p of peaks) p.el.hidden = true;
    for (const o of projectPeaks(w, h, { guesses: true })) {
      o.p.el.hidden = false;
      o.p.el.style.transform = `translate(${o.sx.toFixed(1)}px, ${o.sy.toFixed(1)}px)`;
      if (!o.p.guess) {
        o.p.label.hidden = !o.showLabel;
        o.p.label.style.translate = o.dx ? `${o.dx.toFixed(1)}px` : "";
      }
    }
    for (const p of pins) p.el.hidden = true;
    for (const o of projectPins(w, h)) {
      o.p.el.hidden = false;
      o.p.labelEl.style.translate = o.dx ? `${o.dx.toFixed(1)}px` : "";
      o.p.el.style.transform = `translate(${o.sx.toFixed(1)}px, ${o.sy.toFixed(1)}px)`;
    }
  }

  let pinTapTimer = 0;
  function buildPinEls() {
    pinLayer.replaceChildren();
    const { ink, halo } = peakInk();
    pinLayer.style.setProperty("--peak-ink", ink);
    pinLayer.style.setProperty("--peak-halo", halo);
    for (const p of pins) {
      const el = document.createElement("div");
      el.className = "pin3d";
      el.dataset.id = p.id;
      const img = Object.assign(document.createElement("img"), { alt: "", src: p.url });
      const label = Object.assign(document.createElement("div"), { className: "pin3d-label", textContent: p.label });
      label.hidden = !p.label;
      el.append(label, img);
      // Double-click or double-tap a pin to fly to it.
      img.title = p.label ? `${p.label}: click to edit, double-click to go there` : "Click to edit, double-click to go there";
      onDoubleTap(img, () => { clearTimeout(pinTapTimer); flyToPin(p); });
      // One tap: edit it, once it's clear no second tap is coming.
      let down = null;
      img.addEventListener("pointerdown", (e) => { down = { x: e.clientX, y: e.clientY }; });
      img.addEventListener("pointerup", (e) => {
        if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) return;
        clearTimeout(pinTapTimer);
        pinTapTimer = setTimeout(() => container.dispatchEvent(new CustomEvent("pintap", { detail: { id: p.id } })), 360);
      });
      pinLayer.append(el);
      p.el = el;
      p.labelEl = label;
      p.w = label.offsetWidth; // 0 without one
      p.h = label.offsetHeight;
      p.img = new Image();
      p.img.src = p.url;
    }
  }

  // Text reads on any background: dark ink on light, light on dark.
  /* ---------- SVG export ----------
     The view as vector lines. Hidden lines: a depth pass renders the land
     surface (pushed back exactly as on screen) to a float target, then each
     line is cut into ~1px pieces and a piece is kept only if it is in front
     of the land at its pixel. Pieces join into paths by colour and width. */
  const depthMat = new THREE.ShaderMaterial({
    side: THREE.DoubleSide,
    uniforms: { ...push, uFar: { value: 1 } },
    vertexShader: `
      uniform float uPushWorld;
      uniform float uPushPx;
      uniform float uPxScale;
      varying float vDepth;
      void main() {
        vec4 mv = modelViewMatrix * vec4( position, 1.0 );
        float pushBy = uPushWorld + uPushPx * ( -mv.z ) * uPxScale;
        mv.xyz += normalize( mv.xyz ) * pushBy;
        vDepth = -mv.z;
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      uniform float uFar;
      varying float vDepth;
      void main() { gl_FragColor = vec4( vDepth / uFar, 0.0, 0.0, 1.0 ); }`,
  });

  // Distance to the land at each pixel (in view units), or null when lines aren't hidden.
  function readSurfaceDepth(w, h) {
    if (!surface || !opts.hideHidden) return null;
    const target = new THREE.WebGLRenderTarget(w, h, { type: THREE.FloatType });
    const saved = { bg: scene.background, mat: surface.material, clear: renderer.getClearColor(new THREE.Color()), alpha: renderer.getClearAlpha() };
    const shown = [lines, indexLines].filter(Boolean);
    depthMat.uniforms.uFar.value = camera.far;
    surface.material = depthMat;
    scene.background = null;
    for (const o of shown) o.visible = false;
    renderer.setRenderTarget(target);
    renderer.setClearColor(0xffffff, 1);
    renderer.clear();
    renderer.render(scene, camera);
    const px = new Float32Array(w * h * 4);
    renderer.readRenderTargetPixels(target, 0, 0, w, h, px);
    renderer.setRenderTarget(null);
    renderer.setClearColor(saved.clear, saved.alpha);
    for (const o of shown) o.visible = true;
    surface.material = saved.mat;
    scene.background = saved.bg;
    target.dispose();
    const depth = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) depth[i] = px[i * 4] * camera.far;
    return depth; // rows from the bottom, as WebGL reads them
  }

  // onProgress(0..1) is called between chunks; the work yields to the page
  // every ~30 ms, so a dense view never freezes it.
  function toSvg(options = {}) {
    return withFrame((W, H) => svgInFrame(W, H, options));
  }
  async function svgInFrame(w, h, { onProgress } = {}) {
    scene.updateMatrixWorld(true);
    camera.updateMatrixWorld(true);
    if (ditherMesh) {
      // Dither: the dots as shapes, at screen size (pixel ratio 1).
      const ratio = renderer.getPixelRatio();
      renderer.setPixelRatio(1);
      renderer.setSize(w, h, false);
      let body;
      try {
        body = ditherSvg(w, h);
      } finally {
        renderer.setPixelRatio(ratio);
      }
      onProgress?.(1);
      return svgDocument(w, h, body);
    }
    const depth = readSurfaceDepth(w, h);
    const toWorld = terrain.matrixWorld;
    const view = camera.matrixWorldInverse;
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    const p = new THREE.Vector3();
    const q = new THREE.Vector3();
    const col = new THREE.Color();
    // Screen position and view distance of a scene point (terrain space).
    const screen = (x, y, z) => {
      p.set(x, y, z).applyMatrix4(toWorld);
      const dist = -q.copy(p).applyMatrix4(view).z;
      p.project(camera);
      return { x: ((p.x + 1) / 2) * w, y: ((1 - p.y) / 2) * h, z: dist, inFront: p.z < 1 && dist > 0 };
    };
    const visible = (x, y, z) => {
      if (x < 0 || y < 0 || x >= w || y >= h) return false;
      if (!depth) return true;
      return z <= depth[(h - 1 - Math.floor(y)) * w + Math.floor(x)] * 1.0005 + 0.01;
    };
    // Paths keyed by stroke colour and width. Visibility is tested every
    // ~1.5 px along a line, but only real bends (segment ends) and the
    // places a line hides or changes width become points in the file.
    const groups = new Map();
    const f = (n) => Math.round(n * 10) / 10;
    let run = null; // the open path: { key, parts, px, py, pending }
    const close = () => {
      if (!run) return;
      if (run.pending) run.parts.push(`L${f(run.px)} ${f(run.py)}`);
      if (run.parts.length > 1) {
        if (!groups.has(run.key)) groups.set(run.key, []);
        groups.get(run.key).push(run.parts.join(""));
      }
      run = null;
    };
    const sets = [...lineSets, ...routeSets];
    const total = sets.reduce((n, set) => n + set.pos.length / 6, 0);
    let done = 0;
    let lastYield = performance.now();
    for (const { pos, col: colours, mat, dashed } of sets) {
      const perspective = mat.worldUnits;
      let prev = null; // the previous segment's end, reused when lines continue
      for (let i = 0; i < pos.length; i += 6) {
        if (++done % 2000 === 0 && performance.now() - lastYield > 30) {
          onProgress?.(done / total);
          await new Promise((r) => setTimeout(r));
          lastYield = performance.now();
        }
        const continues = prev && prev.src[0] === pos[i] && prev.src[1] === pos[i + 1] && prev.src[2] === pos[i + 2];
        const sa = continues ? prev.s : screen(pos[i], pos[i + 1], pos[i + 2]);
        const sb = screen(pos[i + 3], pos[i + 4], pos[i + 5]);
        prev = { src: [pos[i + 3], pos[i + 4], pos[i + 5]], s: sb };
        if (!continues) close();
        if (!sa.inFront || !sb.inFront) { close(); continue; }
        const n = Math.max(1, Math.ceil(Math.hypot(sb.x - sa.x, sb.y - sa.y) / 1.5));
        const hex = "#" + col.setRGB(colours[i], colours[i + 1], colours[i + 2]).getHexString();
        for (let k = 0; k < n; k++) {
          const t0 = k / n;
          const t1 = (k + 1) / n;
          const tm = (t0 + t1) / 2;
          const mx = sa.x + (sb.x - sa.x) * tm;
          const my = sa.y + (sb.y - sa.y) * tm;
          const mz = sa.z + (sb.z - sa.z) * tm;
          if (!visible(mx, my, mz)) { close(); continue; }
          // Width on screen: fixed px, or scene units seen at this distance.
          const px = perspective ? (mat.linewidth * h) / (2 * mz * tanHalf) : mat.linewidth;
          const key = `${hex}|${Math.max(0.1, Math.round(px * 4) / 4)}|${dashed ? 1 : 0}`;
          const x0 = sa.x + (sb.x - sa.x) * t0;
          const y0 = sa.y + (sb.y - sa.y) * t0;
          const x1 = sa.x + (sb.x - sa.x) * t1;
          const y1 = sa.y + (sb.y - sa.y) * t1;
          if (!(run && run.key === key && Math.abs(run.px - x0) < 0.05 && Math.abs(run.py - y0) < 0.05)) {
            close();
            run = { key, parts: [`M${f(x0)} ${f(y0)}`], px: x1, py: y1, pending: true };
          } else {
            run.px = x1;
            run.py = y1;
            run.pending = true;
          }
        }
        // A bend: write the segment's end as a point.
        if (run?.pending) {
          run.parts.push(`L${f(run.px)} ${f(run.py)}`);
          run.pending = false;
        }
      }
      close();
    }
    onProgress?.(1);
    const body = [`<g fill="none" stroke-linecap="round" stroke-linejoin="round">`];
    for (const [key, paths] of groups) {
      const [stroke, width, dashed] = key.split("|");
      const dash = dashed === "1" ? ` stroke-dasharray="${+width * 3} ${+width * 2.5}" stroke-linecap="butt"` : "";
      body.push(`<path stroke="${stroke}" stroke-width="${width}"${dash} d="${paths.join("")}"/>`);
    }
    body.push(`</g>`);
    return svgDocument(w, h, body);
  }

  // The SVG file: background, the drawing, then peaks and pins on top.
  function svgDocument(w, h, body) {
    const esc = (t) => String(t).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]);
    const parts = [
      `<?xml version="1.0" encoding="UTF-8"?>`,
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`,
      `<rect width="100%" height="100%" fill="${esc(opts.background)}"/>`,
      ...body,
    ];
    // Peaks, as shown on screen.
    const peaksShown = projectPeaks(w, h);
    if (peaksShown.length) {
      const { ink, halo } = peakInk();
      parts.push(`<g font-family="Inter, Helvetica, Arial, sans-serif" text-anchor="middle" fill="${ink}">`);
      for (const o of peaksShown) {
        const x = o.sx.toFixed(1);
        parts.push(`<path d="M${x} ${(o.sy - 7).toFixed(1)}l4.5 8h-9z"/>`);
        if (!o.showLabel) continue;
        const rows = [
          o.p.name && `<tspan font-size="11" font-weight="600">${esc(o.p.name)}</tspan>`,
          o.p.height && `<tspan font-size="10">${esc(o.p.height)}</tspan>`,
        ].filter(Boolean);
        let y = o.sy - 11 - (rows.length - 1) * 12;
        for (const row of rows) {
          parts.push(`<text x="${(o.sx + o.dx).toFixed(1)}" y="${y.toFixed(1)}" stroke="${halo}" stroke-width="3" paint-order="stroke" stroke-linejoin="round">${row}</text>`);
          y += 12;
        }
      }
      parts.push(`</g>`);
    }
    const pinsShown = projectPins(w, h);
    if (pinsShown.length) {
      const { ink, halo } = peakInk();
      parts.push(`<g font-family="Inter, Helvetica, Arial, sans-serif" text-anchor="middle" font-size="11" font-weight="600" fill="${ink}">`);
      for (const o of pinsShown) {
        parts.push(`<image href="${esc(o.p.url)}" x="${(o.sx - PIN / 2).toFixed(1)}" y="${(o.sy - PIN).toFixed(1)}" width="${PIN}" height="${PIN}"/>`);
        if (o.p.label) parts.push(`<text x="${(o.sx + o.dx).toFixed(1)}" y="${(o.sy - PIN - 4).toFixed(1)}" stroke="${halo}" stroke-width="3" paint-order="stroke" stroke-linejoin="round">${esc(o.p.label)}</text>`);
      }
      parts.push(`</g>`);
    }
    parts.push(`</svg>`);
    return parts.join("\n");
  }

  function peakInk() {
    const c = new THREE.Color(opts.background);
    const lum = 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    return lum > 0.45 ? { ink: "#1d1b1f", halo: opts.background } : { ink: "#ffffff", halo: opts.background };
  }

  // Double-click or double-tap (pointerup twice within 350 ms).
  function onDoubleTap(el, fn) {
    let last = 0;
    el.addEventListener("pointerup", (e) => {
      if (e.timeStamp - last < 350) {
        last = 0;
        fn();
      } else last = e.timeStamp;
    });
  }

  let peakIds = new Set(); // the peaks on show: new ones fade in
  function buildPeakEls() {
    // Placeholders fade out where they are as the last peaks come in.
    const leaving = peaks.some((p) => p.guess) ? [] : [...peakLayer.querySelectorAll(".is-guess:not([hidden])")];
    for (const el of leaving) { el.classList.add("is-leaving"); setTimeout(() => el.remove(), 300); }
    peakLayer.replaceChildren(...leaving);
    const before = peakIds;
    peakIds = new Set(peaks.map((p) => p.id));
    const { ink, halo } = peakInk();
    peakLayer.style.setProperty("--peak-ink", ink);
    peakLayer.style.setProperty("--peak-halo", halo);
    for (const p of peaks) {
      const el = document.createElement("div");
      el.className = p.guess ? "peak3d is-guess" : before.has(p.id) ? "peak3d" : "peak3d is-new";
      if (p.guess) {
        el.append(Object.assign(document.createElement("i"), { className: "peak3d-mark" }));
        peakLayer.append(el);
        Object.assign(p, { el, label: el, w: 0 });
        continue;
      }
      const label = document.createElement("div");
      label.className = "peak3d-label";
      const name = peakText.names && p.name ? p.name : "";
      const height = peakText.heights ? `${Math.round(p.ele).toLocaleString()} m` : "";
      if (name) label.append(Object.assign(document.createElement("b"), { textContent: name }));
      if (height) label.append(Object.assign(document.createElement("span"), { textContent: height }));
      const mark = Object.assign(document.createElement("i"), { className: "peak3d-mark" });
      el.append(label, mark);
      // Double-tap a peak (its mark or its label) to go there, like a pin:
      // once to fly close, again to stand on the summit.
      const place = { id: `peak:${p.gx},${p.gy}`, gx: p.gx, gy: p.gy };
      const tip = `${name || "This peak"}: double-click to go there`;
      for (const t of [mark, label]) {
        t.title = tip;
        onDoubleTap(t, () => flyToPin(place));
      }
      peakLayer.append(el);
      Object.assign(p, { el, label, name, height });
      p.w = 0;
      if (name || height) {
        p.w = label.offsetWidth;
        p.h = label.offsetHeight;
      }
    }
  }

  /* ---------- Export frame ----------
     Exports can use another aspect ratio than the view. The frame always
     contains the view: narrower adds room above and below, wider adds room
     at the sides, so nothing on screen is cut off. */
  function exportAspect() {
    const [a, b] = String(opts.exportAspect).split(":").map(Number);
    return a > 0 && b > 0 ? a / b : null;
  }
  /** CSS size of the export frame. */
  function frameSize() {
    const w = container.clientWidth;
    const h = container.clientHeight;
    const a = exportAspect();
    if (!a) return { W: w, H: h };
    return a > w / h ? { W: Math.round(h * a), H: h } : { W: w, H: Math.round(w / a) };
  }
  /** Points the camera (and line widths) at a W×H frame; returns an undo. */
  function enterFrame(W, H) {
    const saved = { fov: camera.fov, aspect: camera.aspect, zoom: camera.zoom };
    camera.zoom = 1; // exports are the whole view
    const viewAspect = camera.aspect;
    const a = W / H;
    if (a < viewAspect) {
      // Keep the view's width in sight: widen the vertical field of view.
      const halfH = Math.atan(Math.tan(rad(camera.fov / 2)) * viewAspect);
      camera.fov = deg(2 * Math.atan(Math.tan(halfH) / a));
    }
    camera.aspect = a;
    camera.updateProjectionMatrix();
    for (const m of lineMats()) m.resolution.set(W, H);
    return () => {
      camera.fov = saved.fov;
      camera.aspect = saved.aspect;
      camera.zoom = saved.zoom;
      camera.updateProjectionMatrix();
      const w = container.clientWidth;
      const h = container.clientHeight;
      for (const m of lineMats()) m.resolution.set(w, h);
    };
  }
  // While an export renders, the live view pauses (the camera is borrowed).
  let exporting = false;
  async function withFrame(fn) {
    updateControls();
    const { W, H } = frameSize();
    exporting = true;
    const leave = enterFrame(W, H);
    try {
      return await fn(W, H);
    } finally {
      leave();
      exporting = false;
      resize();
    }
  }

  /* The corner preview: the export frame, drawn small in the view's corner.
     It is rendered a few times larger off-screen and averaged down, so lines
     thinner than a pixel read as tone (as in a scaled-down image) rather
     than filling in. Redrawn a few times a second. */
  const previewEl = document.createElement("div");
  previewEl.className = "export-preview";
  previewEl.hidden = true;
  previewEl.innerHTML = `<canvas></canvas><span class="export-preview-label"></span>`;
  container.append(previewEl);
  const previewCanvas = previewEl.firstElementChild;
  const previewTarget = new THREE.WebGLRenderTarget(1, 1);
  previewTarget.texture.colorSpace = THREE.SRGBColorSpace; // as on screen
  let previewAt = 0;
  const phoneMQ = window.matchMedia(PHONE);
  let previewBuf = new Uint8Array(4);
  // Returns false when it waited (throttled), so the caller can try again.
  // ss: supersampling. While the camera moves the preview is drawn at 1×
  // (cheap, a ninth of the pixels to read back); once it settles, sharp at 3×.
  function drawPreview(force = false, ss = 3) {
    const a = exportAspect();
    previewEl.hidden = !a || !data || !!flightSpec; // following a route, the view is the frame
    if (previewEl.hidden) return true;
    const now = performance.now();
    if (!force && now - previewAt < 150) return false;
    previewAt = now;
    const w = container.clientWidth;
    const h = container.clientHeight;
    const { W, H } = frameSize();
    const box = Math.min(160, w * 0.36, h * 0.36);
    const s = box / Math.max(W, H);
    const pw = Math.max(8, Math.round(W * s));
    const ph = Math.max(8, Math.round(H * s));
    const m = 12;
    // Phones: top right (the scene buttons sit along the bottom); else bottom right.
    const top = phoneMQ.matches ? m : Math.max(m, h - ph - m);
    Object.assign(previewEl.style, { left: `${w - pw - m}px`, top: `${top}px`, width: `${pw}px`, height: `${ph}px` });
    previewEl.lastElementChild.textContent = opts.exportAspect;
    paintFrame(previewCanvas, pw, ph, ss);
    return true;
  }
  // Renders the export frame into a canvas pw × ph CSS px: off-screen at SS×
  // its device pixels, then box-averaged, so thin lines read as tone.
  function paintFrame(canvas, pw, ph, SS) {
    const { W, H } = frameSize();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const cw = Math.round(pw * dpr);
    const ch = Math.round(ph * dpr);
    const RW = cw * SS;
    const RH = ch * SS;
    if (previewTarget.width !== RW || previewTarget.height !== RH) {
      previewTarget.setSize(RW, RH);
    }
    if (previewBuf.length !== RW * RH * 4) previewBuf = new Uint8Array(RW * RH * 4);
    const leave = enterFrame(W, H);
    cellOverride = Math.max(1, opts.ditherSize * (RW / W));
    renderer.setRenderTarget(previewTarget);
    renderer.render(scene, camera);
    renderer.readRenderTargetPixels(previewTarget, 0, 0, RW, RH, previewBuf);
    renderer.setRenderTarget(null);
    cellOverride = null;
    leave();
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    const ctx = canvas.getContext("2d");
    const img = ctx.createImageData(cw, ch);
    const n = SS * SS;
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        let r = 0, g = 0, b = 0;
        for (let sy = 0; sy < SS; sy++) {
          // The buffer is bottom-up; the canvas top-down.
          const row = RH - 1 - (y * SS + sy);
          let o = (row * RW + x * SS) * 4;
          for (let sx = 0; sx < SS; sx++, o += 4) { r += previewBuf[o]; g += previewBuf[o + 1]; b += previewBuf[o + 2]; }
        }
        const d = (y * cw + x) * 4;
        img.data[d] = r / n;
        img.data[d + 1] = g / n;
        img.data[d + 2] = b / n;
        img.data[d + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    canvas.style.aspectRatio = `${W} / ${H}`;
  }

  // Draw on demand: only when the camera moved or something changed
  // (invalidate). An idle view costs nothing, so the page stays smooth.
  let hotUntil = 0;
  function invalidate(ms = 300) {
    hotUntil = Math.max(hotUntil, performance.now() + ms);
  }
  const lastView = new Float32Array(32);
  let previewStale = true;
  let movedAt = 0; // when the view last changed
  // Touch devices (phones, tablets) skip the preview while moving: reading
  // pixels back stalls their GPUs more than a desktop's.
  const touch = window.matchMedia("(pointer: coarse)");
  let seenMoving = 0; // when the view last changed by enough to see
  function cameraMoved() {
    camera.updateMatrixWorld();
    const m = camera.matrixWorld.elements;
    const p = camera.projectionMatrix.elements;
    let moved = false;
    // A drag eases out in steps too small to see: those don't count as visible.
    const reach = camera.position.distanceTo(controls.target) || 1;
    for (let i = 0; i < 15; i++) {
      if (Math.abs(lastView[i] - m[i]) > (i < 12 ? 5e-4 : 5e-4 * reach)) { seenMoving = performance.now(); break; }
    }
    for (let i = 0; i < 16; i++) {
      if (lastView[i] !== Math.fround(m[i]) || lastView[16 + i] !== Math.fround(p[i])) { moved = true; break; }
    }
    if (moved) { lastView.set(m); lastView.set(p, 16); }
    return moved;
  }
  // A phone that can't keep up draws with fewer pixels while the view moves,
  // and sharp again once it stops.
  const FULL = renderer.getPixelRatio();
  let frameMs = 16; // running average while moving
  let drawnAt = 0;
  let soft = false;
  function setSharpness(ratio) {
    soft = ratio < FULL;
    frameMs = 16;
    renderer.setPixelRatio(ratio);
  }
  function keepPace() {
    const now = performance.now();
    const gap = now - drawnAt;
    drawnAt = now;
    if (gap > 250) return; // the first frame of a move
    frameMs = frameMs * 0.8 + gap * 0.2;
    if (frameMs > 32 && renderer.getPixelRatio() > 1) setSharpness(renderer.getPixelRatio() > 1.4 ? 1.4 : 1);
  }
  // Phones can take the graphics away from a page in the background; three.js
  // sets up again when they come back, then the scene needs drawing.
  renderer.domElement.addEventListener("webglcontextrestored", () => { lastView.fill(0); invalidate(); });
  function loop() {
    frame = requestAnimationFrame(loop);
    if (exporting) return;
    if (!gliding) syncGroundControls(); // limits wait while the camera is moving
    updateControls();
    const moving = cameraMoved();
    if (moving && touch.matches && performance.now() - seenMoving < 50) keepPace();
    if (moving || performance.now() < hotUntil) {
      sizeMarker();
      renderView();
      placePeaks();
      previewStale = true;
      movedAt = performance.now();
    }
    if (soft && performance.now() - seenMoving > 250) { setSharpness(FULL); renderView(); }
    // The corner preview is slower to draw: while the view changes, a cheap
    // one a few times a second; once it has settled, one sharp one.
    if (previewStale) {
      if (performance.now() - movedAt < 200) { if (!touch.matches) drawPreview(false, 1); }
      else if (drawPreview(true)) previewStale = false;
    }
  }

  const api = {
    /**
     * data: { grid, values, levels, cellMetres } or null.
     * newArea: frame the camera on it; otherwise the current view is kept.
     * camera: a camera ({ tilt, turn, zoom, fov, roll }) to use once framed.
     */
    setData(next, { newArea = false, camera = null } = {}) {
      if (newArea && next && moved) keptPlace = capturePlace() ?? keptPlace;
      data = next;
      dirty = true;
      if (newArea && next) reframe = true;
      if (camera) pendingCamera = camera;
      if (visible) {
        build();
        if (reframe) frameNew();
      }
    },
    /** later: new data follows right away, so leave the drawing to that. */
    setStyle(next, { later = false } = {}) {
      const before = style;
      style = { ...style, ...next };
      applyStyle(before, later);
      for (const fn of lookListeners) fn();
    },
    setOptions(next) {
      const reshape = SHAPE_OPTS.some((k) => k in next && next[k] !== opts[k]);
      Object.assign(opts, next);
      applyOptions();
      if (visible && !exporting) drawPreview(true);
      if (reshape && data) {
        dirty = true;
        if (visible) build();
      }
      for (const fn of lookListeners) fn();
    },
    resetView,
    /** Glides to a point on the land ({ id, gx, gy } in grid cells), like a double tap on a pin. */
    flyTo(p) { flyToPin(p); },
    getCamera,
    setCamera,
    /** The camera exactly: its angles plus where it stands, in real-world terms. */
    getView: () => ({ ...getCamera(), place: capturePlace() }),
    /** Puts back a getView() camera; waits for the area to be framed if need be. */
    setView(view) {
      if (!view) return;
      if (!data || !framed || reframe) { pendingCamera = view; return; }
      moved = true;
      setCamera(view);
      if (view.place) restorePlace(view.place);
      invalidate();
    },
    setViewPreset,
    northUp,
    /** Calls fn whenever the camera moves (drag, keys, spin, sliders). Returns an unsubscribe. */
    onCameraChange(fn) {
      cameraListeners.add(fn);
      return () => cameraListeners.delete(fn);
    },
    /** list: [{ id, colour, width, dashed, segments: [[[gx, gy], ...], ...] }] */
    setRoutes(list) {
      routeInput = list;
      buildRoutes();
    },
    /** Follows a route (see flightSpec), or stops with null. True when it can fly. */
    setFlight(spec) {
      if (spec && !flightSpec) {
        roll = 0;
        pinStop = null;
        syncGroundControls();
        setCamera({ fov: flightFov() });
      }
      flightSpec = spec;
      if (!spec) posed = false;
      controls.autoRotate = opts.spin && !spec;
      buildRoutes();
      return !!flight;
    },
    /** The camera and marker at t seconds; returns how far along (0…1). */
    flyAt,
    flightTimeAt: (p) => flight?.timeAt(p) ?? 0,
    /** Ink and halo colours that read on the scene's background. */
    getInk: () => peakInk(),
    /** The view a flight with a closing frame ends on (see closing). */
    getClosing: closing,
    /** Calls fn when the look changes (setStyle, setOptions). */
    onLook(fn) { lookListeners.add(fn); return () => lookListeners.delete(fn); },
    /** Builds what's changed now, for a view that isn't shown. */
    build() { if (dirty) build(); },
    /** One picture of the view's own size at k px per CSS px, from eye to at
        (both [gx, gy, metres]), as a new canvas. The view needn't be shown. */
    still({ fov, eye, at }, k) {
      if (dirty) build();
      const ratio = renderer.getPixelRatio();
      renderer.setPixelRatio(k);
      camera.fov = fov;
      resize();
      const { s, W, H, Y } = toScene;
      const point = ([gx, gy, e]) => [(gx - W / 2) * s, Y(e) * opts.exaggeration, (gy - H / 2) * s];
      camera.position.fromArray(point(eye));
      controls.target.fromArray(point(at));
      camera.lookAt(controls.target);
      camera.updateMatrixWorld();
      applyRidgeWidth();
      renderView();
      const out = document.createElement("canvas");
      out.width = renderer.domElement.width;
      out.height = renderer.domElement.height;
      out.getContext("2d").drawImage(renderer.domElement, 0, 0);
      renderer.setPixelRatio(ratio);
      // Not on screen: give back the memory its full-size picture took.
      if (!visible) renderer.setSize(1, 1, false);
      return out;
    },
    /**
     * Draws the flight frame by frame at the export frame's shape, `short` px on
     * its shorter side. start(canvas) is called once, then frame(i, count) after
     * each one is drawn (awaited). overlay(ctx, W, H, progress, t) draws on top.
     * tail: seconds after the flight; the land isn't drawn once it's been
     * covered (`covered` seconds in), so the overlay must fill the frame.
     */
    renderFlight({ fps, short, start, frame, overlay, tail = 0, covered = Infinity }) {
      if (!flight) throw new Error("There's no route to follow");
      return withFrame(async (W, H) => {
        const ratio = renderer.getPixelRatio();
        const k = Math.min(short / Math.min(W, H), (short * 2) / Math.max(W, H));
        const out = document.createElement("canvas");
        out.width = Math.round((W * k) / 2) * 2; // video sizes are even
        out.height = Math.round((H * k) / 2) * 2;
        const ctx = out.getContext("2d");
        try {
          renderer.setPixelRatio(k);
          renderer.setSize(W, H, false);
          await start(out);
          await Promise.all(pins.map((p) => p.img.decode().catch(() => {})));
          const count = Math.round((flight.duration + tail) * fps);
          for (let i = 0; i < count; i++) {
            const t = i / fps;
            const progress = flyAt(t); // stays at the finish after the flight
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            if (t < flight.duration + covered) {
              renderView();
              ctx.drawImage(renderer.domElement, 0, 0, out.width, out.height);
            }
            ctx.scale(out.width / W, out.height / H);
            if (t < flight.duration + covered) drawMarks(ctx, projectPeaks(W, H), projectPins(W, H));
            overlay?.(ctx, W, H, progress, t);
            await frame(i, count);
          }
        } finally {
          renderer.setPixelRatio(ratio);
        }
      });
    },
    /** In pin mode a tap on the land fires "groundtap" with { gx, gy }. */
    setPinMode(on) {
      pinMode = on;
      container.classList.toggle("is-pinning", on);
    },
    /** list: [{ id, gx, gy, label, url }] */
    setPins(list) {
      pins = list.map((p) => ({ ...p }));
      buildPinEls();
    },
    /** list: [{ id, gx, gy, ele, name, guess }], highest first is not required.
        guess: a faint placeholder while the named peaks load; never exported. */
    setPeaks(list, text) {
      peakText = { ...peakText, ...text };
      peaks = [...list].sort((a, b) => b.ele - a.ele).map((p) => ({ ...p }));
      buildPeakEls();
    },
    show() {
      visible = true;
      resize();
      if (dirty) build();
      if (reframe && data) frameNew();
      cancelAnimationFrame(frame);
      loop();
    },
    hide() {
      visible = false;
      cancelAnimationFrame(frame);
    },
    hasData: () => !!data,
    /** The current view as a PNG data URL, at `scale` × its size (for thumbnails). */
    snapshot(scale = 2) {
      const ratio = renderer.getPixelRatio();
      renderer.setPixelRatio(scale);
      resize();
      renderView();
      const url = renderer.domElement.toDataURL("image/png");
      renderer.setPixelRatio(ratio);
      return url;
    },
    /** Stops the view and frees its WebGL context. */
    dispose() {
      visible = false;
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      clear();
      clearSurface();
      controls.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
    // Renders the current view at EXPORT_SIZE and returns a PNG blob.
    /** Draws the export frame into canvas, fitting a box of maxW × maxH CSS px. */
    renderPreview(canvas, maxW, maxH) {
      if (!data || !visible) return false;
      const { W, H } = frameSize();
      const k = Math.min(maxW / W, maxH / H);
      const pw = Math.max(8, Math.round(W * k));
      paintFrame(canvas, pw, Math.max(8, Math.round(H * k)), 2);
      canvas.style.width = `${pw}px`;
      // Peaks and pins, sized as they'll be in the file.
      const leave = enterFrame(W, H);
      const shown = [projectPeaks(W, H), projectPins(W, H)];
      leave();
      const ctx = canvas.getContext("2d");
      ctx.save();
      ctx.scale(canvas.width / W, canvas.height / H);
      drawMarks(ctx, ...shown);
      ctx.restore();
      return true;
    },
    /** Takes the container's size now, rather than at the next frame. */
    resize,
    /** How much of the view an open sheet covers, in CSS px. */
    setCover(px) { cover = px; },
    toSvg,
    toPng() {
      return withFrame((W, H) => pngInFrame(W, H));
    },
  };
  // Whatever a call changes (data, style, options, pins), draw it.
  for (const [k, fn] of Object.entries(api)) {
    if (typeof fn === "function") api[k] = (...args) => { invalidate(); const out = fn(...args); invalidate(); return out; };
  }

  // Peaks and pins, as they're shown on screen (in CSS px of the frame).
  function drawMarks(ctx, peaksShown, pinsShown) {
    const { ink, halo } = peakInk();
    ctx.textAlign = "center";
    ctx.lineJoin = "round";
    for (const o of peaksShown) {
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
        ctx.strokeText(line.text, o.sx + o.dx, y);
        ctx.fillText(line.text, o.sx + o.dx, y);
        y += 12;
      }
    }
    // Pins: icon on the point, label above it.
    for (const o of pinsShown) {
      if (!o.p.img.naturalWidth) continue; // its picture didn't load
      ctx.drawImage(o.p.img, o.sx - PIN / 2, o.sy - PIN, PIN, PIN);
      if (!o.p.label) continue;
      ctx.font = "600 11px Inter, sans-serif";
      ctx.fillStyle = ink;
      ctx.strokeStyle = halo;
      ctx.lineWidth = 3;
      ctx.strokeText(o.p.label, o.sx + o.dx, o.sy - PIN - 4);
      ctx.fillText(o.p.label, o.sx + o.dx, o.sy - PIN - 4);
    }
  }

  async function pngInFrame(w, h) {
    {
      const ratio = renderer.getPixelRatio();
      const k = EXPORT_SIZE / Math.max(w, h);
      renderer.setPixelRatio(k);
      renderer.setSize(w, h, false);
      renderView();
      // Copy the render and draw the peaks over it, as they're shown on screen.
      const out = document.createElement("canvas");
      out.width = renderer.domElement.width;
      out.height = renderer.domElement.height;
      const ctx = out.getContext("2d");
      ctx.drawImage(renderer.domElement, 0, 0);
      // Where peaks and pins fall in the frame, before the camera goes back.
      const peaksShown = projectPeaks(w, h);
      const pinsShown = projectPins(w, h);
      // Back to screen size straight away (the live view resumes after).
      renderer.setPixelRatio(ratio);
      await Promise.all(pinsShown.map((o) => o.p.img.decode().catch(() => {})));
      ctx.scale(k, k);
      drawMarks(ctx, peaksShown, pinsShown);
      return new Promise((r) => out.toBlob(r, "image/png"));
    }
  }
  return api;
}
