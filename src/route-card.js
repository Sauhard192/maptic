// The video's last scene: the land gives way to a plain ground, the route
// draws itself as a flat shape, and its numbers count up below it. Drawn on
// a 2D canvas, so the player and the video show the same thing.

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const ease = (t) => 1 - (1 - clamp01(t)) ** 3;
const easeBoth = (t) => { t = clamp01(t); return t * t * (3 - 2 * t); };
const FONT = "Inter, sans-serif";

export const CARD_COVERS = 0.6; // seconds until the land is fully hidden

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

/**
 * Draws the scene t seconds in, over a W × H frame. bottom: px kept clear at
 * the foot. card: { shape, colour, name, distance, climb, top (metres),
 * digits (of the km), ink, background }.
 */
export function drawCard(ctx, W, H, t, card, { bottom = 0 } = {}) {
  const h = Math.max(80, H - bottom);
  const u = Math.min(W, h) / 100;
  ctx.save();
  ctx.globalAlpha = easeBoth(t / CARD_COVERS);
  ctx.fillStyle = card.background;
  ctx.fillRect(0, 0, W, H);

  // The route, fitted above the words.
  const xs = card.shape.map((p) => p[0]);
  const ys = card.shape.map((p) => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  // Tall frames keep the drawing and its numbers together, in the middle.
  const boxW = Math.min(W - 24 * u, 130 * u);
  const words = 33 * u;
  const boxH = Math.min(h - words - 20 * u, 90 * u);
  const k = Math.min(boxW / (x1 - x0 || 1e-6), boxH / (y1 - y0 || 1e-6));
  const drawnH = Math.min(boxH, Math.max(24 * u, (y1 - y0) * k));
  const top = (h - drawnH - words) / 2;
  const px = card.shape.map(([x, y]) => [W / 2 + (x - (x0 + x1) / 2) * k, top + drawnH / 2 + (y - (y0 + y1) / 2) * k]);

  // It draws itself from start to finish.
  const steps = [0];
  for (let i = 1; i < px.length; i++) steps.push(steps[i - 1] + Math.hypot(px[i][0] - px[i - 1][0], px[i][1] - px[i - 1][1]));
  const reach = easeBoth((t - 0.45) / 1.4) * steps[steps.length - 1];
  ctx.globalAlpha = 1;
  if (reach > 0) {
    let end = px[0];
    ctx.beginPath();
    ctx.moveTo(...px[0]);
    for (let i = 1; i < px.length; i++) {
      if (steps[i] <= reach) end = px[i];
      else {
        const f = (reach - steps[i - 1]) / (steps[i] - steps[i - 1] || 1);
        end = [px[i - 1][0] + (px[i][0] - px[i - 1][0]) * f, px[i - 1][1] + (px[i][1] - px[i - 1][1]) * f];
      }
      ctx.lineTo(...end);
      if (steps[i] > reach) break;
    }
    ctx.lineCap = ctx.lineJoin = "round";
    ctx.strokeStyle = card.colour;
    ctx.lineWidth = 1.3 * u;
    ctx.stroke();
    // Start: a ring. Finish: a solid dot that leads the line.
    const dot = ([x, y], r, fill) => {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
    };
    dot(px[0], 1.9 * u, card.colour);
    dot(px[0], 0.9 * u, card.background);
    dot(end, 2.5 * u, card.background);
    dot(end, 1.9 * u, card.colour);
  }

  // The name, then the numbers in a row, counting up.
  const words0 = top + drawnH + 13 * u;
  const rise = ease((t - 0.9) / 0.7);
  ctx.globalAlpha = rise;
  ctx.textAlign = "center";
  ctx.fillStyle = card.ink;
  ctx.font = `600 ${5.2 * u}px ${FONT}`;
  ctx.fillText(card.name, W / 2, words0 + (1 - rise) * 2 * u, W - 16 * u);
  const count = ease((t - 1) / 1.3);
  const m = (v) => `${Math.round(v * count).toLocaleString()} m`;
  const numbers = [
    ["Distance", `${((card.distance * count) / 1000).toFixed(card.digits)} km`],
    ["Climb", m(card.climb)],
    ["Highest point", m(card.top)],
  ];
  const column = Math.min((W - 12 * u) / 3, 34 * u);
  numbers.forEach(([label, value], i) => {
    const x = W / 2 + (i - 1) * column;
    ctx.globalAlpha = rise;
    ctx.font = `600 ${5.6 * u}px ${FONT}`;
    ctx.fillText(value, x, words0 + 12 * u, column - 2 * u);
    ctx.globalAlpha = rise * 0.65;
    ctx.font = `500 ${3 * u}px ${FONT}`;
    ctx.fillText(label, x, words0 + 17 * u, column - 2 * u);
  });
  ctx.restore();
}
