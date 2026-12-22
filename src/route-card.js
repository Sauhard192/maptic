// The video's last scene. The flight ends on this scene's own view, so the
// land only spreads to fill the frame and softens; the route stays where it is
// and thickens, and its distance counts up over a fade of the background
// colour. Drawn on a 2D canvas, so the player and the video show the same thing.

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const ease = (t) => 1 - (1 - clamp01(t)) ** 3;
const easeBoth = (t) => { t = clamp01(t); return t * t * (3 - 2 * t); };
const FONT = "Inter, sans-serif";

export const CARD_COVERS = 0.9; // seconds until the 3D view is fully covered

/** How long the last scene lasts, in a video of this many seconds. */
export const cardLength = (seconds) => (seconds <= 15 ? 3.5 : 4.5);

/** The flown part of a route: points [[x, y]...] cut to from…to (0…1), in its direction. */
export function routeShape(points, at, from, to, reverse) {
  const length = at[at.length - 1];
  const cut = (d) => {
    let i = 0;
    while (i < at.length - 2 && at[i + 1] < d) i++;
    const k = (d - at[i]) / (at[i + 1] - at[i] || 1);
    return points[i].map((v, n) => v + (points[i + 1][n] - v) * k);
  };
  const out = [cut(from * length), ...points.filter((_, i) => at[i] > from * length && at[i] < to * length), cut(to * length)];
  return reverse ? out.reverse() : out;
}

const isWide = (W, H) => W / H > 1.45;
const isTall = (W, H) => H / W > 1.4;

/** Where the route goes in a frame, as shares of it: beside the words, or above them. */
export function cardFrame(aspect) {
  if (isWide(aspect, 1)) return [0.44, 0.1, 0.5, 0.78];
  if (isTall(aspect, 1)) return [0.12, 0.13, 0.76, 0.46];
  return [0.17, 0.08, 0.66, 0.5];
}

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
// Text on one line: smaller when it doesn't fit, then cut short.
function write(ctx, text, x, y, size, weight, max) {
  const font = (s) => { ctx.font = `${weight} ${s}px ${FONT}`; };
  font(size);
  const w = ctx.measureText(text).width;
  if (w > max) font(size * Math.max(0.65, max / w));
  if (ctx.measureText(text).width > max + 1) {
    while (text.length > 1 && ctx.measureText(`${text}…`).width > max) text = text.slice(0, -1);
    text = `${text.trimEnd()}…`;
  }
  ctx.fillText(text, x, y);
}

/**
 * Draws the scene t seconds in, over a W × H frame that already shows the end
 * of the flight. card: { points: the route in the frame (0…1), width: its px
 * in the flight, colour, name, distance, climb, top (metres), digits (of the
 * km), ink, background, land(W, H, k): a picture of the frame's land, k px per
 * px of it, or null to leave what's there }.
 */
export function drawCard(ctx, W, H, t, card) {
  const u = Math.min(W, H) / 100;
  const mix = (a, b, k) => a + (b - a) * k;
  ctx.save();
  const land = card.land(W, H, ctx.getTransform().a);
  if (land) {
    ctx.globalAlpha = easeBoth(t / CARD_COVERS);
    ctx.drawImage(land, 0, 0, W, H);
  }
  // The land steps back, so the route and the words lead.
  ctx.globalAlpha = 0.4 * easeBoth((t - 0.2) / 1.2);
  ctx.fillStyle = card.background;
  ctx.fillRect(0, 0, W, H);

  // Behind the words: the background colour, rising from the foot and fading
  // out at its top edge.
  const rise = ease((t - 0.7) / 0.8);
  const fadeH = H * (isWide(W, H) ? 0.56 : isTall(W, H) ? 0.46 : 0.58);
  const fade = ctx.createLinearGradient(0, H, 0, H - fadeH);
  const [r, g, b] = rgb(card.background);
  for (let i = 0; i <= 12; i++) fade.addColorStop(i / 12, `rgba(${r},${g},${b},${1 - easeBoth((i / 12 - 0.42) / 0.58)})`);
  ctx.globalAlpha = easeBoth((t - 0.5) / 0.7);
  ctx.fillStyle = fade;
  ctx.fillRect(0, H - fadeH, W, fadeH);

  // The route: where the flight left it, growing to its size here.
  const grow = easeBoth(t / 1.2);
  const px = card.points.map(([x, y]) => [x * W, y * H]);
  const path = new Path2D();
  px.forEach((p, i) => (i ? path.lineTo(...p) : path.moveTo(...p)));
  ctx.globalAlpha = easeBoth(t / 0.4);
  ctx.lineCap = ctx.lineJoin = "round";
  ctx.strokeStyle = card.background;
  ctx.lineWidth = mix(card.width, 2.6 * u, grow);
  ctx.stroke(path);
  ctx.strokeStyle = card.colour;
  ctx.lineWidth = mix(card.width, 1.15 * u, grow);
  ctx.stroke(path);
  const dot = ([x, y], size, fill) => {
    ctx.beginPath();
    ctx.arc(x, y, size, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
  };
  // Finish: a solid dot, taking over from the marker. Start: a ring, on top,
  // so it still shows where a loop closes.
  const end = px[px.length - 1];
  dot(end, mix(9, 2.3 * u, grow), card.background);
  dot(end, mix(6.1, 1.7 * u, grow), card.colour);
  const ring = ease((t - 0.3) / 0.6) * u;
  dot(px[0], 2.5 * ring, card.background);
  dot(px[0], 1.9 * ring, card.colour);
  dot(px[0], 0.8 * ring, card.background);

  // The name, the distance counting up, then climb and highest point.
  const left = 7 * u;
  const foot = H - (isTall(W, H) ? 14 : 7.5) * u; // tall videos have buttons over the foot
  const max = (isWide(W, H) ? W * 0.44 : W - 7 * u) - left;
  const drop = (1 - rise) * 3 * u;
  const count = ease((t - 0.9) / 1.4);
  const m = (v) => `${Math.round(v * count).toLocaleString()} m`;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = card.ink;
  ctx.globalAlpha = rise * 0.72;
  write(ctx, `${m(card.climb)} climb  ·  ${m(card.top)} highest point`, left, foot + drop, 3.7 * u, 500, max);
  ctx.globalAlpha = rise;
  write(ctx, card.name, left, foot - 26 * u + drop, 4.8 * u, 600, max);
  const km = (v) => (v / 1000).toFixed(card.digits);
  const big = (size) => {
    ctx.font = `700 ${size}px ${FONT}`;
    ctx.letterSpacing = `${-0.042 * size}px`;
  };
  big(19 * u);
  const room = max - 13 * u; // for "km"
  const size = 19 * u * Math.min(1, room / ctx.measureText(km(card.distance)).width);
  big(size);
  ctx.fillText(km(card.distance * count), left - 0.058 * size, foot - 8 * u + drop);
  // Past the final number, or a wider one on the way there.
  const unit = left + Math.max(...[card.distance, card.distance * count].map((v) => ctx.measureText(km(v)).width)) + 0.06 * size;
  ctx.letterSpacing = "0px";
  ctx.font = `600 ${7.5 * u}px ${FONT}`;
  ctx.fillText("km", unit, foot - 8 * u + drop);
  ctx.restore();
}
