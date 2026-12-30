// Gradients for colouring lines by height: a list of stops, { at, colour },
// with at from 0 (the lowest line) to 1 (the highest), in order. Never
// changed in place: an edit makes a new list, so undo and defaults stay true.
const HEX = /^#[0-9a-f]{6}$/i;
export const MAX_STOPS = 10;

export const GRADIENTS = [
  { name: "Terrain", stops: ["#0b47ad", "#1c7a4c", "#b5700a", "#6e1520"] },
  { name: "Heat", stops: ["#2b0a3d", "#8a1c5a", "#e5533d", "#f5a742"] },
  { name: "Dusk", stops: ["#1b1464", "#7a2a8f", "#e0567a", "#f2a65a"] },
  { name: "Ice", stops: ["#0b1f4d", "#1668c7", "#43b0c9"] },
  { name: "Forest", stops: ["#12372a", "#3f7d4e", "#b08b2e"] },
  { name: "Ink", stops: ["#b4bac6", "#16181d"] },
].map(({ name, stops }) => ({ name, stops: stops.map((colour, i) => ({ at: i / (stops.length - 1), colour })) }));
export const DEFAULT_GRADIENT = GRADIENTS[0].stops;

/** Stops read from storage or a file: tidied and in order, or null if they aren't a gradient. */
export function cleanStops(list) {
  if (!Array.isArray(list)) return null;
  const stops = list
    .filter((s) => s && Number.isFinite(s.at) && HEX.test(s.colour))
    .map((s) => ({ at: Math.max(0, Math.min(1, s.at)), colour: s.colour.toLowerCase() }))
    .sort((a, b) => a.at - b.at)
    .slice(0, MAX_STOPS);
  return stops.length >= 2 ? stops : null;
}
/** The same for gradients that look the same. */
export const gradientKey = (stops) => stops.map((s) => `${s.at.toFixed(3)}${s.colour.toLowerCase()}`).join();
export const gradientCss = (stops) => `linear-gradient(90deg, ${stops.map((s) => `${s.colour} ${(s.at * 100).toFixed(1)}%`).join(", ")})`;

const rgb = new Map(); // parsed colours: this runs for every point of dense lines
function parse(hex) {
  let v = rgb.get(hex);
  if (v === undefined) {
    if (rgb.size > 500) rgb.clear();
    rgb.set(hex, (v = parseInt(hex.slice(1), 16)));
  }
  return v;
}
/** The colour at t, 0 to 1. */
export function colourAt(stops, t) {
  if (!(t > stops[0].at)) return stops[0].colour;
  let i = 1;
  while (i < stops.length && stops[i].at < t) i++;
  if (i === stops.length) return stops[i - 1].colour;
  const from = stops[i - 1];
  const f = (t - from.at) / (stops[i].at - from.at || 1);
  const a = parse(from.colour);
  const b = parse(stops[i].colour);
  const ch = (shift) => Math.round(((a >> shift) & 255) * (1 - f) + ((b >> shift) & 255) * f);
  return `#${((ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).padStart(6, "0")}`;
}
