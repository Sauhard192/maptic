// Contour tracing: marching squares over an elevation grid, joined into
// polylines. Each cell only visits the levels between its own min and max,
// so small intervals stay fast.

// Box-blur passes to soften tile noise before tracing.
export function smoothGrid(values, W, H, passes) {
  if (passes <= 0) return values;
  let src = Float32Array.from(values);
  let tmp = new Float32Array(src.length);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const l = src[row + Math.max(0, x - 1)];
        const r = src[row + Math.min(W - 1, x + 1)];
        tmp[row + x] = (l + src[row + x] + r) / 3;
      }
    }
    for (let y = 0; y < H; y++) {
      const up = Math.max(0, y - 1) * W;
      const dn = Math.min(H - 1, y + 1) * W;
      const row = y * W;
      for (let x = 0; x < W; x++) {
        src[row + x] = (tmp[up + x] + tmp[row + x] + tmp[dn + x]) / 3;
      }
    }
  }
  return src;
}

export function countLevels(min, max, interval) {
  return Math.max(0, Math.floor(max / interval) - Math.floor(min / interval));
}

/**
 * Returns [{ level, lines: [[[x, y], ...], ...] }] in grid coordinates.
 * With fine, each level also has fineLines: the same lines barely simplified,
 * for the 3D view (see FINE).
 * A cell crosses level L when some corner is below L and some is at or above it.
 */
export function traceContours(values, W, H, interval, { fine = false } = {}) {
  const levels = new Map(); // k -> flat segment list [keyA, ax, ay, keyB, bx, by, ...]

  for (let j = 0; j < H - 1; j++) {
    for (let i = 0; i < W - 1; i++) {
      const a = values[j * W + i];
      const b = values[j * W + i + 1];
      const c = values[(j + 1) * W + i + 1];
      const d = values[(j + 1) * W + i];
      const mn = Math.min(a, b, c, d);
      const mx = Math.max(a, b, c, d);
      const k0 = Math.floor(mn / interval) + 1;
      const k1 = Math.floor(mx / interval);
      if (k1 < k0) continue;

      // Edge keys are shared by neighbouring cells so segments can be joined.
      const kTop = (j * W + i) * 2;
      const kBottom = ((j + 1) * W + i) * 2;
      const kLeft = (j * W + i) * 2 + 1;
      const kRight = (j * W + i + 1) * 2 + 1;

      for (let k = k0; k <= k1; k++) {
        const L = k * interval;
        if (L <= mn) continue;
        const code = (a >= L ? 8 : 0) | (b >= L ? 4 : 0) | (c >= L ? 2 : 0) | (d >= L ? 1 : 0);
        if (code === 0 || code === 15) continue;

        let segs = levels.get(k);
        if (!segs) levels.set(k, (segs = []));

        const top = () => [kTop, i + (L - a) / (b - a), j];
        const right = () => [kRight, i + 1, j + (L - b) / (c - b)];
        const bottom = () => [kBottom, i + (L - d) / (c - d), j + 1];
        const left = () => [kLeft, i, j + (L - a) / (d - a)];
        const add = (p, q) => segs.push(p[0], p[1], p[2], q[0], q[1], q[2]);

        switch (code) {
          case 1: case 14: add(left(), bottom()); break;
          case 2: case 13: add(bottom(), right()); break;
          case 3: case 12: add(left(), right()); break;
          case 4: case 11: add(top(), right()); break;
          case 6: case 9: add(top(), bottom()); break;
          case 7: case 8: add(top(), left()); break;
          case 5:
          case 10: {
            // Saddle: the cell centre decides which corners connect.
            const centreAbove = (a + b + c + d) / 4 >= L;
            if ((code === 5) === centreAbove) {
              add(top(), left());
              add(bottom(), right());
            } else {
              add(top(), right());
              add(left(), bottom());
            }
            break;
          }
        }
      }
    }
  }

  const out = [];
  for (const [k, segs] of levels) {
    const raw = joinSegments(segs);
    const level = { level: roundLevel(k * interval), lines: raw.map((l) => simplify(l, COARSE)) };
    if (fine) level.fineLines = raw.map((l) => simplify(l, FINE));
    out.push(level);
  }
  out.sort((x, y) => x.level - y.level);
  return out;
}

function roundLevel(v) {
  return Math.round(v * 100) / 100;
}

function joinSegments(segs) {
  const n = segs.length / 6;
  const ends = new Map();
  for (let s = 0; s < n; s++) {
    for (const off of [0, 3]) {
      const key = segs[s * 6 + off];
      const list = ends.get(key);
      if (list) list.push(s);
      else ends.set(key, [s]);
    }
  }
  const used = new Uint8Array(n);

  // Follows the chain from `key`, leaving segment `from`.
  const walk = (key, from) => {
    const pts = [];
    let cur = from;
    let k = key;
    for (;;) {
      const list = ends.get(k);
      let next = -1;
      for (const s of list) if (s !== cur && !used[s]) { next = s; break; }
      if (next < 0) break;
      used[next] = 1;
      const base = next * 6;
      const far = segs[base] === k ? 3 : 0;
      pts.push([segs[base + far + 1], segs[base + far + 2]]);
      k = segs[base + far];
      cur = next;
    }
    return pts;
  };

  const lines = [];
  for (let s = 0; s < n; s++) {
    if (used[s]) continue;
    used[s] = 1;
    const base = s * 6;
    const forward = walk(segs[base + 3], s);
    const backward = walk(segs[base], s);
    const line = backward.reverse();
    line.push([segs[base + 1], segs[base + 2]], [segs[base + 4], segs[base + 5]], ...forward);
    if (line.length >= 3) lines.push(line);
  }
  return lines;
}

// Simplification tolerances, in grid cells. The map's lines are flat, so a
// quarter cell is invisible there. In 3D a line sits at its level on the land,
// and a straightened line can cut into a hill and be hidden by the surface
// (gaps on steep slopes, worse up close), so 3D lines keep nearly every point.
const COARSE = 0.25;
const FINE = 0.02;

// Ramer–Douglas–Peucker, iterative. Tolerance is in grid cells.
function simplify(points, tolerance) {
  if (points.length < 4) return points;
  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  const t2 = tolerance * tolerance;
  while (stack.length) {
    const [s, e] = stack.pop();
    const [x1, y1] = points[s];
    const [x2, y2] = points[e];
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len2 = dx * dx + dy * dy || 1e-12;
    let maxD = 0;
    let idx = -1;
    for (let i = s + 1; i < e; i++) {
      const [px, py] = points[i];
      const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
      const ex = x1 + t * dx - px;
      const ey = y1 + t * dy - py;
      const d = ex * ex + ey * ey;
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > t2 && idx > 0) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  return points.filter((_, i) => keep[i]);
}
