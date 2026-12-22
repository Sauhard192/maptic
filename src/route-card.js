// The video's last scene: the 3D land gives way to flat contours, the route
// draws itself over them, and its distance counts up over a fade of the
// background colour. Drawn on a 2D canvas, so the player and the video show
// the same thing.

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

const isWide = (W, H) => W / H > 1.45;
const isTall = (W, H) => H / W > 1.4;

/** Where the route goes in a W × H frame: beside the words, or above them. */
function routeBox(W, H) {
  if (isWide(W, H)) return [W * 0.44, H * 0.1, W * 0.5, H * 0.78];
  if (isTall(W, H)) return [W * 0.12, H * 0.13, W * 0.76, H * 0.46];
  return [W * 0.17, H * 0.08, W * 0.66, H * 0.5];
}
/** Fits the shape in its box: { k, x, y }, a point p landing at p·k + (x, y). */
function place(shape, W, H) {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of shape) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  const [bx, by, bw, bh] = routeBox(W, H);
  const k = Math.min(bw / (x1 - x0 || 1e-6), bh / (y1 - y0 || 1e-6));
  return { k, x: bx + bw / 2 - ((x0 + x1) / 2) * k, y: by + bh / 2 - ((y0 + y1) / 2) * k };
}
/** What the whole frame shows, in the shape's own units: [x0, y0, x1, y1]. */
export function cardView(shape, W, H) {
  const { k, x, y } = place(shape, W, H);
  return [-x / k, -y / k, (W - x) / k, (H - y) / k];
}

const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const isDark = (hex) => {
  const [r, g, b] = rgb(hex);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
};

// The ground and its contours don't change while the scene plays: drawn once
// per size, then copied into every frame.
function ground(card, W, H, scale) {
  const key = `${W}|${H}|${scale}`;
  if (card.ground?.key === key) return card.ground.canvas;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(W * scale);
  canvas.height = Math.round(H * scale);
  const ctx = canvas.getContext("2d");
  ctx.scale(scale, scale);
  const u = Math.min(W, H) / 100;
  if (card.land) {
    const at = place(card.shape, W, H);
    // From the land's own cells to the shape's units, then to the frame.
    const { k: lk, x: lx, y: ly } = card.land;
    const k = lk * at.k;
    const x = lx * at.k + at.x;
    const y = ly * at.k + at.y;
    ctx.lineCap = ctx.lineJoin = "round";
    ctx.lineWidth = 0.2 * u;
    ctx.globalAlpha = isDark(card.background) ? 0.62 : 0.42;
    for (const { level, lines } of card.land.levels) {
      ctx.strokeStyle = card.land.colour(level);
      ctx.beginPath();
      for (const line of lines) {
        const n = line.length - 1;
        ctx.moveTo(line[0][0] * k + x, line[0][1] * k + y);
        // Curves through the middles, so corners don't show at this size.
        for (let i = 1; i < n; i++) {
          const [px, py] = line[i];
          const [qx, qy] = line[i + 1];
          ctx.quadraticCurveTo(px * k + x, py * k + y, ((px + qx) / 2) * k + x, ((py + qy) / 2) * k + y);
        }
        ctx.lineTo(line[n][0] * k + x, line[n][1] * k + y);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    // Land that stops inside the frame fades out at its edges.
    if (card.land.size) {
      const [w, h] = card.land.size;
      const [x0, y0, x1, y1] = [x, y, x + w * k, y + h * k];
      const soft = 14 * u;
      ctx.globalCompositeOperation = "destination-in";
      for (const [a, b, across] of [[x0, x1, true], [y0, y1, false]]) {
        const g = across ? ctx.createLinearGradient(a, 0, b, 0) : ctx.createLinearGradient(0, a, 0, b);
        const s = Math.min(0.5, soft / (b - a));
        g.addColorStop(0, "rgba(0,0,0,0)");
        g.addColorStop(s, "#000");
        g.addColorStop(1 - s, "#000");
        g.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, W, H);
      }
    }
  }
  ctx.globalCompositeOperation = "destination-over";
  ctx.fillStyle = card.background;
  ctx.fillRect(0, 0, W, H);
  card.ground = { key, canvas };
  return canvas;
}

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
 * Draws the scene t seconds in, over a W × H frame. card: { shape, colour,
 * name, distance, climb, top (metres), digits (of the km), ink, background,
 * land }. land: { levels, k, x, y (its cells to the shape's units),
 * colour(level), size: [w, h] in cells when it doesn't fill the frame }.
 */
export function drawCard(ctx, W, H, t, card) {
  const u = Math.min(W, H) / 100;
  ctx.save();
  ctx.globalAlpha = easeBoth(t / CARD_COVERS);
  ctx.drawImage(ground(card, W, H, ctx.getTransform().a), 0, 0, W, H);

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

  // The route draws itself from start to finish, clear of the contours.
  const at = place(card.shape, W, H);
  const px = card.shape.map(([x, y]) => [x * at.k + at.x, y * at.k + at.y]);
  const steps = [0];
  for (let i = 1; i < px.length; i++) steps.push(steps[i - 1] + Math.hypot(px[i][0] - px[i - 1][0], px[i][1] - px[i - 1][1]));
  const reach = easeBoth((t - 0.45) / 1.5) * steps[steps.length - 1];
  if (reach > 0) {
    let end = px[0];
    const path = new Path2D();
    path.moveTo(...px[0]);
    for (let i = 1; i < px.length; i++) {
      if (steps[i] <= reach) end = px[i];
      else {
        const f = (reach - steps[i - 1]) / (steps[i] - steps[i - 1] || 1);
        end = [px[i - 1][0] + (px[i][0] - px[i - 1][0]) * f, px[i - 1][1] + (px[i][1] - px[i - 1][1]) * f];
      }
      path.lineTo(...end);
      if (steps[i] > reach) break;
    }
    ctx.globalAlpha = 1;
    ctx.lineCap = ctx.lineJoin = "round";
    ctx.strokeStyle = card.background;
    ctx.lineWidth = 2.6 * u;
    ctx.stroke(path);
    ctx.strokeStyle = card.colour;
    ctx.lineWidth = 1.15 * u;
    ctx.stroke(path);
    const dot = ([x, y], size, fill) => {
      ctx.beginPath();
      ctx.arc(x, y, size * u, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
    };
    // Finish: a solid dot that leads the line. Start: a ring, on top, so it
    // still shows where a loop closes.
    dot(end, 2.3, card.background);
    dot(end, 1.7, card.colour);
    dot(px[0], 2.5, card.background);
    dot(px[0], 1.9, card.colour);
    dot(px[0], 0.8, card.background);
  }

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
