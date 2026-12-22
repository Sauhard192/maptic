// The land behind the video's last scene: contours for the whole frame, which
// is usually wider or taller than the area picked for the 3D view.
import { loadElevation, gridToLngLat } from "./elevation.js";
import { smoothGrid, traceContours } from "./contours.js";

const GRID = 1000; // cells on the long side: about two video pixels each
const LINES = 48; // at most this many heights, so the lines stay a backdrop
const STEPS = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000];

/** Contours over bounds { west, south, east, north }: { grid, levels }. */
export async function loadLand(bounds, signal) {
  const grid = await loadElevation(bounds, GRID, signal);
  const interval = STEPS.find((s) => (grid.max - grid.min) / s <= LINES) ?? STEPS[STEPS.length - 1];
  const values = smoothGrid(grid.values, grid.W, grid.H, 4);
  const levels = traceContours(values, grid.W, grid.H, interval).map(({ level, lines }) => ({ level, lines }));
  const { W, H, px0, py0, scale } = grid;
  return { grid: { W, H, px0, py0, scale }, levels };
}

/** The bounds of a box [x0, y0, x1, y1] in a grid's cells. */
export function boundsOf(grid, [x0, y0, x1, y1]) {
  const [west, north] = gridToLngLat(grid, x0, y0);
  const [east, south] = gridToLngLat(grid, x1, y1);
  return { west, east, south: Math.max(-85, south), north: Math.min(85, north) };
}
