// The camera's flight along a route: worked out in full before it plays, so
// scrubbing, playback and the video all show exactly the same frames.
// No three.js here: positions are plain scene units (y up, z south).

const FPS = 30;

/* The ways to follow: camera distance (× the base), tilt above the horizon,
   how far round to the side it sits, and how far ahead of the marker it looks. */
export const FLIGHT_STYLES = {
  chase: { distance: 1, tilt: 24, side: 0, ahead: 0.22 },
  high: { distance: 2.4, tilt: 52, side: 0, ahead: 0.12 },
  side: { distance: 1.5, tilt: 20, side: 70, ahead: 0.05 },
};

const rad = (d) => (d * Math.PI) / 180;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smoothstep = (t) => t * t * (3 - 2 * t);
const smoother = (t) => t * t * t * (t * (6 * t - 15) + 10); // starts and stops softer still

// Steady speed with a short ease at both ends (0…1 → 0…1).
const RAMP = 0.06;
function eased(u) {
  const v = 1 / (1 - RAMP);
  if (u < RAMP) return (v * u * u) / (2 * RAMP);
  if (u > 1 - RAMP) return 1 - (v * (1 - u) ** 2) / (2 * RAMP);
  return v * (u - RAMP / 2);
}

// Weighted average over ± radius samples; the ends repeat.
function smooth(values, radius) {
  const r = Math.max(1, Math.round(radius));
  const weights = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-0.5 * ((i - r) / (r / 2)) ** 2));
  const sum = weights.reduce((a, b) => a + b);
  const n = values.length;
  return Float64Array.from(values, (_, i) => {
    let v = 0;
    for (let k = -r; k <= r; k++) v += values[clamp(i + k, 0, n - 1)] * weights[k + r];
    return v / sum;
  });
}
function highest(values, radius) {
  const r = Math.max(1, Math.round(radius));
  return Float64Array.from(values, (_, i) => {
    let m = -Infinity;
    for (let k = Math.max(0, i - r); k <= Math.min(values.length - 1, i + r); k++) m = Math.max(m, values[k]);
    return m;
  });
}

/**
 * path: { x, z, s }: points and the distance along them (scene units).
 * ground(x, z): the land's height there, or null off the area.
 * overview: { target: [x, y, z], radius, phi }: the wide shot it opens and closes on.
 * landing: it closes on a view of its own instead, given to pose, and takes
 * longer over it.
 * Returns { duration, pose(t, end), timeAt(p) }: pose gives the camera and
 * marker at t seconds, and how near the land it is (0 on the wide shots, 1 following); end is the landing view { target, radius, phi, theta }.
 * timeAt gives when the marker is p (0…1) of the way along.
 */
export function planFlight({ path, ground, style = "chase", duration = 30, overview, landing = false }) {
  const look = FLIGHT_STYLES[style] ?? FLIGHT_STYLES.chase;
  const intro = Math.min(2.5, duration * 0.12);
  const outro = landing ? clamp(duration * 0.24, 2, 4.5) : Math.min(3, duration * 0.16);
  const fly = duration - intro - outro;
  const n = Math.max(3, Math.round(fly * FPS) + 1);
  const at = (seconds) => seconds * FPS;
  const total = path.s[path.s.length - 1];

  // The marker, evenly paced.
  const progress = new Float64Array(n);
  const mx = new Float64Array(n);
  const mz = new Float64Array(n);
  const my = new Float64Array(n);
  let j = 0;
  for (let i = 0; i < n; i++) {
    const p = (progress[i] = eased(i / (n - 1)));
    const d = p * total;
    while (j < path.s.length - 2 && path.s[j + 1] < d) j++;
    const k = clamp((d - path.s[j]) / (path.s[j + 1] - path.s[j] || 1), 0, 1);
    mx[i] = path.x[j] + (path.x[j + 1] - path.x[j]) * k;
    mz[i] = path.z[j] + (path.z[j + 1] - path.z[j]) * k;
    my[i] = ground(mx[i], mz[i]) ?? (i ? my[i - 1] : 0);
  }

  // The camera follows a calmer copy of the path, so GPS wiggles don't shake it.
  const px = smooth(mx, at(0.6));
  const pz = smooth(mz, at(0.6));
  const py = smooth(my, at(0.9));

  // Heading, unwrapped so it never spins the long way round, then smoothed:
  // switchbacks become a gentle sway.
  const heading = new Float64Array(n);
  const reach = Math.max(1, Math.round(at(0.4)));
  let last = null;
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - reach);
    const b = Math.min(n - 1, i + reach);
    const dx = px[b] - px[a];
    const dz = pz[b] - pz[a];
    if (Math.hypot(dx, dz) > (total / n) * 0.2) {
      let h = Math.atan2(dx, dz);
      if (last != null) h = last + Math.atan2(Math.sin(h - last), Math.cos(h - last));
      last = h;
    }
    heading[i] = last ?? NaN;
  }
  const first = heading.find((h) => !Number.isNaN(h)) ?? 0;
  for (let i = 0; i < n && Number.isNaN(heading[i]); i++) heading[i] = first;
  const course = smooth(heading, at(2.4));

  // Shorter videos cover ground faster, so they watch from farther back.
  const distance = clamp((total / fly) * 0.9, 7, 18) * look.distance;
  const theta = course.map((h) => h + Math.PI + rad(look.side));

  const tx = px.map((v, i) => v + Math.sin(course[i]) * distance * look.ahead);
  const tz = pz.map((v, i) => v + Math.cos(course[i]) * distance * look.ahead);
  const ty = smooth(tx.map((x, i) => Math.max(py[i], ground(x, tz[i]) ?? py[i])), at(0.9));

  // Tilt: as low as the style likes, higher where a hill would come between
  // the camera and the marker. The rise starts early and ends late.
  const clear = (i, tilt) => {
    const flat = Math.cos(tilt) * distance;
    const cx = tx[i] + Math.sin(theta[i]) * flat;
    const cz = tz[i] + Math.cos(theta[i]) * flat;
    const cy = ty[i] + Math.sin(tilt) * distance;
    const top = my[i] + 0.3;
    for (let k = 0; k <= 16; k++) {
      const f = (k / 16) * 0.94;
      const g = ground(cx + (mx[i] - cx) * f, cz + (mz[i] - cz) * f);
      if (g != null && cy + (top - cy) * f < g + 0.5 * (1 - f)) return false;
    }
    return true;
  };
  const need = Float64Array.from(tx, (_, i) => {
    let tilt = look.tilt;
    while (tilt < 80 && !clear(i, rad(tilt))) tilt += 4;
    return rad(tilt);
  });
  const tilt = smooth(highest(need, at(0.9)), at(0.9));

  const sample = (a, f) => {
    const i = Math.min(a.length - 2, Math.floor(f));
    return a[i] + (a[i + 1] - a[i]) * (f - i);
  };
  const mix = (a, b, k) => a + (b - a) * k;

  return {
    duration,
    pose(t, end) {
      const f = clamp((t - intro) / fly, 0, 1) * (n - 1);
      if (landing && end && t > duration - outro) {
        // The marker is there. Rise and turn to the last scene's view: the
        // target moves in step with the distance, so the finish stays in
        // sight, and the turn goes the short way round.
        const k = smoother(clamp((t - duration + outro) / outro, 0, 1));
        const last = n - 1;
        const radius = distance * (end.radius / distance) ** k;
        const m = Math.abs(end.radius / distance - 1) > 0.05 ? (radius - distance) / (end.radius - distance) : k;
        const turn = end.theta - theta[last];
        return {
          progress: 1,
          near: 1 - smoothstep(Math.min(1, k * 3)), // gone well before the last scene
          marker: [mx[last], my[last], mz[last]],
          target: [mix(tx[last], end.target[0], m), mix(ty[last], end.target[1], m), mix(tz[last], end.target[2], m)],
          radius,
          phi: mix(Math.PI / 2 - tilt[last], end.phi, k),
          theta: theta[last] + Math.atan2(Math.sin(turn), Math.cos(turn)) * k,
        };
      }
      // 0 on the wide shot, 1 following the marker.
      const k = smoothstep(clamp(Math.min(t / intro, (duration - t) / outro), 0, 1));
      const [ox, oy, oz] = overview.target;
      return {
        progress: sample(progress, f),
        near: k,
        marker: [sample(mx, f), sample(my, f), sample(mz, f)],
        target: [mix(ox, sample(tx, f), k), mix(oy, sample(ty, f), k), mix(oz, sample(tz, f), k)],
        radius: overview.radius * (distance / overview.radius) ** k,
        phi: mix(overview.phi, Math.PI / 2 - sample(tilt, f), k),
        theta: sample(theta, f),
      };
    },
    timeAt(p) {
      let i = 0;
      while (i < n - 1 && progress[i] < p) i++;
      const before = progress[Math.max(0, i - 1)];
      const part = i ? clamp((p - before) / (progress[i] - before || 1), 0, 1) - 1 : 0;
      return intro + ((i + part) / (n - 1)) * fly;
    },
  };
}
