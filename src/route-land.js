// The land behind the video's last scene. The area picked for the 3D view
// rarely fills the frame from above, so a wider piece is loaded and drawn by a
// second 3D view, in the same style (contours, ridgelines, dither) and from
// the same camera the flight ends on: the two pictures line up exactly.
import { loadElevation, gridToLngLat } from "./elevation.js";
import { smoothGrid, traceContours } from "./contours.js";

const MAX_CELLS = matchMedia("(pointer: coarse)").matches ? 700 : 1100; // on the long side; phones have less memory
const MARGIN = 0.06; // loaded past the frame, so small resizes need nothing new

/** The bounds of a box [x0, y0, x1, y1] in a grid's cells. */
function boundsOf(grid, [x0, y0, x1, y1]) {
  const [west, north] = gridToLngLat(grid, x0, y0);
  const [east, south] = gridToLngLat(grid, x1, y1);
  return { west, east, south: Math.max(-85, south), north: Math.min(85, north) };
}
const inside = (a, b) => a.west >= b.west && a.east <= b.east && a.south >= b.south && a.north <= b.north;

/**
 * look: { interval, indexEvery, smoothing, options (the 3D view's), style (its
 * setStyle), boost (the area's, so heights match) }. closing: the 3D view's getClosing(). grid, cellMetres: the
 * area's, which closing is measured in.
 */
export function createRouteLand(createView3D) {
  let land = null; // { bounds, grid }
  let load = null; // { bounds, abort, done }
  let view = null;
  let box = null;
  let shown = ""; // the lines the second view holds
  let picture = null; // { key, canvas }

  // What the traced lines depend on. Only contours are traced: ridgelines and
  // dither are drawn from the heights.
  const linesKey = ({ interval, indexEvery, smoothing, options }) =>
    JSON.stringify([smoothing, options.lineStyle === "contours" && [interval, indexEvery]]);
  function* trace(g, { interval, indexEvery, smoothing, options }) {
    const values = smoothGrid(g.values, g.W, g.H, smoothing);
    if (options.lineStyle !== "contours") return { values, levels: [] };
    yield;
    const levels = traceContours(values, g.W, g.H, interval).map(({ level, fineLines }) => ({
      level,
      lines: fineLines,
      index: indexEvery > 0 && Math.abs(Math.round(level / interval)) % indexEvery === 0,
    }));
    return { values, levels };
  }
  const breath = () => new Promise((r) => setTimeout(r, 30));
  function open() {
    if (view) return;
    box = document.createElement("div");
    box.setAttribute("aria-hidden", "true");
    box.style.cssText = "position:fixed;left:-20000px;top:0;width:16px;height:16px;visibility:hidden;pointer-events:none";
    document.body.append(box);
    view = createView3D(box);
  }
  let dressed = "";
  const looksKey = ({ options, style: { colorFor, ...plain }, range }) => JSON.stringify([options, plain, range]);
  function dress(look) {
    const key = looksKey(look);
    if (dressed === key) return; // setting a style builds every line again
    dressed = key;
    view.setStyle(look.style);
    view.setOptions({ ...look.options, edgeFade: 0, exportAspect: "view", spin: false });
  }

  /** Is the land for this closing view here? */
  const covers = (closing, grid) => !!land && inside(boundsOf(grid, closing.box), land.bounds);

  return {
    covers,
    /** Loads it if it isn't. Resolves either way; true when something new came. */
    async load(closing, grid) {
      if (covers(closing, grid)) return false;
      const need = boundsOf(grid, closing.box);
      if (load && inside(need, load.bounds)) return load.done;
      load?.abort.abort();
      const [x0, y0, x1, y1] = closing.box;
      const [mx, my] = [(x1 - x0) * MARGIN, (y1 - y0) * MARGIN];
      const bounds = boundsOf(grid, [x0 - mx, y0 - my, x1 + mx, y1 + my]);
      // The area's own detail, or halves of it: whole zoom levels, so the
      // heights are the very same ones where they can be.
      let cells = Math.max(x1 - x0 + 2 * mx, y1 - y0 + 2 * my);
      while (cells > MAX_CELLS) cells /= 2;
      const mine = { bounds, abort: new AbortController() };
      load = mine;
      mine.done = loadElevation(bounds, cells, mine.abort.signal)
        .then((got) => {
          if (load !== mine) return false;
          land = { bounds, grid: got };
          shown = "";
          picture = null;
          return true;
        })
        .catch((err) => {
          if (!mine.abort.signal.aborted) console.warn("The ending keeps to the area's own land", err);
          return false;
        })
        .finally(() => { if (load === mine) load = null; });
      return mine.done;
    },
    /**
     * Gets the picture's lines ready in short steps, so playback doesn't
     * stutter while it happens. go(): false gives up (things changed again).
     */
    async prepare(grid, cellMetres, look, go) {
      const g = land?.grid;
      const lines = linesKey(look);
      if (!g || shown === lines) return;
      const steps = trace(g, look);
      for (;;) {
        const { value, done } = steps.next();
        await breath();
        if (land?.grid !== g || !go()) return;
        if (!done) continue;
        open();
        dress(look); // first, so the lines are only built once
        view.setData({ grid: g, ...value, cellMetres: (cellMetres * grid.scale) / g.scale, boost: look.boost });
        shown = lines;
        view.build();
        await breath();
        return;
      }
    },
    /** The whole frame, W × H CSS px at k device px each, or null without land. */
    picture(closing, grid, cellMetres, look, W, H, k) {
      if (!land) return null;
      const g = land.grid;
      const lines = linesKey(look);
      const key = JSON.stringify([lines, looksKey(look), closing.eye, closing.at, closing.fov, W, H, k]);
      if (picture?.key === key) return picture.canvas;
      open();
      box.style.width = `${W}px`;
      box.style.height = `${H}px`;
      const f = g.scale / grid.scale; // this land's cells per cell of the area's
      dress(look);
      if (shown !== lines) {
        const steps = trace(g, look);
        let step = steps.next();
        while (!step.done) step = steps.next();
        view.setData({ grid: g, ...step.value, cellMetres: cellMetres / f, boost: look.boost });
        shown = lines;
      }
      const here = ([gx, gy, e]) => [(gx + grid.px0 + 0.5) * f - g.px0 - 0.5, (gy + grid.py0 + 0.5) * f - g.py0 - 0.5, e];
      const canvas = view.still({ fov: closing.fov, eye: here(closing.eye), at: here(closing.at) }, k);
      picture = { key, canvas };
      return canvas;
    },
    dispose() {
      load?.abort.abort();
      load = land = picture = null;
      shown = dressed = "";
      view?.dispose();
      box?.remove();
      view = box = null;
    },
  };
}
