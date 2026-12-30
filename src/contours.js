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
 * Returns [{ level, lines, fineLines }] in grid coordinates. fineLines are for
 * the 3D view: barely simplified (see FINE), each a flat Float32Array of
 * x, y, x, y… since there can be a million points, too many for an array each
 * on a phone. lines are for the flat map and exports: [[[x, y], ...], ...],
 * simplified further, and only worked out when asked for.
 * A cell crosses level L when some corner is below L and some is at or above it.
 */
export function traceContours(values, W, H, interval) {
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

        const top = () => segs.push(kTop, i + (L - a) / (b - a), j);
        const right = () => segs.push(kRight, i + 1, j + (L - b) / (c - b));
        const bottom = () => segs.push(kBottom, i + (L - d) / (c - d), j + 1);
        const left = () => segs.push(kLeft, i, j + (L - a) / (d - a));

        switch (code) {
          case 1: case 14: left(); bottom(); break;
          case 2: case 13: bottom(); right(); break;
          case 3: case 12: left(); right(); break;
          case 4: case 11: top(); right(); break;
          case 6: case 9: top(); bottom(); break;
          case 7: case 8: top(); left(); break;
          case 5:
          case 10: {
            // Saddle: the cell centre decides which corners connect.
            const centreAbove = (a + b + c + d) / 4 >= L;
            if ((code === 5) === centreAbove) {
              top(); left();
              bottom(); right();
            } else {
              top(); right();
              left(); bottom();
            }
            break;
          }
        }
      }
    }
  }

  const out = [];
  for (const [k, segs] of levels) {
    levels.set(k, null); // each level's segments can go as soon as they're joined
    out.push(new Level(roundLevel(k * interval), joinSegments(segs)));
  }
  out.sort((x, y) => x.level - y.level);
  return out;
}

class Level {
  #lines = null;
  constructor(level, fineLines) {
    this.level = level;
    this.fineLines = fineLines;
  }
  get lines() {
    return (this.#lines ??= this.fineLines.map((l) => pairs(simplify(l, COARSE))));
  }
}
function pairs(flat) {
  const out = new Array(flat.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = [flat[i * 2], flat[i * 2 + 1]];
  return out;
}

function roundLevel(v) {
  return Math.round(v * 100) / 100;
}

// Segment s has two ends, 2s and 2s + 1. A cell edge is shared by at most two
// segments of a level, so each end has at most one partner to carry on from.
function joinSegments(segs) {
  const n = segs.length / 6;
  const partner = new Int32Array(n * 2).fill(-1);
  const waiting = new Map(); // edge key -> the end seen there first
  for (let e = 0; e < n * 2; e++) {
    const key = segs[e * 3];
    const other = waiting.get(key);
    if (other === undefined) { waiting.set(key, e); continue; }
    partner[e] = other;
    partner[other] = e;
    waiting.delete(key);
  }
  const used = new Uint8Array(n);
  // Follows the line on from end e; each step adds the far end of the next segment.
  const walk = (e, ends) => {
    for (let p = partner[e]; p >= 0 && !used[p >> 1]; p = partner[p ^ 1]) {
      used[p >> 1] = 1;
      ends.push(p ^ 1);
    }
  };

  const lines = [];
  const back = [];
  const ends = [];
  for (let s = 0; s < n; s++) {
    if (used[s]) continue;
    used[s] = 1;
    back.length = ends.length = 0;
    const forward = [];
    walk(s * 2 + 1, forward);
    walk(s * 2, back);
    for (let i = back.length - 1; i >= 0; i--) ends.push(back[i]);
    ends.push(s * 2, s * 2 + 1);
    for (const e of forward) ends.push(e);
    if (ends.length < 3) continue;
    const line = new Float32Array(ends.length * 2);
    for (let i = 0; i < ends.length; i++) {
      line[i * 2] = segs[ends[i] * 3 + 1];
      line[i * 2 + 1] = segs[ends[i] * 3 + 2];
    }
    lines.push(simplify(line, FINE));
  }
  return lines;
}

// Simplification tolerances, in grid cells. The map's lines are flat, so a
// quarter cell is invisible there. In 3D a line sits at its level on the land,
// and a straightened line can cut into a hill and be hidden by the surface
// (gaps on steep slopes, worse up close), so 3D lines keep nearly every point.
const COARSE = 0.25;
const FINE = 0.02;

// Ramer–Douglas–Peucker, iterative, on flat x, y, x, y… Tolerance is in grid cells.
function simplify(points, tolerance) {
  const n = points.length / 2;
  if (n < 4) return points;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  let kept = 2;
  const stack = [0, n - 1];
  const t2 = tolerance * tolerance;
  while (stack.length) {
    const e = stack.pop();
    const s = stack.pop();
    const x1 = points[s * 2];
    const y1 = points[s * 2 + 1];
    const dx = points[e * 2] - x1;
    const dy = points[e * 2 + 1] - y1;
    const len2 = dx * dx + dy * dy || 1e-12;
    let maxD = 0;
    let idx = -1;
    for (let i = s + 1; i < e; i++) {
      const px = points[i * 2] - x1;
      const py = points[i * 2 + 1] - y1;
      const t = Math.max(0, Math.min(1, (px * dx + py * dy) / len2));
      const ex = t * dx - px;
      const ey = t * dy - py;
      const d = ex * ex + ey * ey;
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > t2 && idx > 0) {
      keep[idx] = 1;
      kept++;
      stack.push(s, idx, idx, e);
    }
  }
  if (kept === n) return points;
  const out = new Float32Array(kept * 2);
  for (let i = 0, k = 0; i < n; i++) {
    if (!keep[i]) continue;
    out[k++] = points[i * 2];
    out[k++] = points[i * 2 + 1];
  }
  return out;
}
