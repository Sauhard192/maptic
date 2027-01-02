// The colour picker: one floating panel, shared by every colour in the app.
// A square for saturation and brightness, a hue slider, an eyedropper where
// the browser has one, exact values, and swatches to pick from. Lines can take a
// gradient instead: a bar of stops, where the square edits the selected one.
import { PHONE } from "./phone.js";
import { MAX_STOPS, colourAt, gradientCss, gradientKey } from "./gradient.js";

const HEX = /^#[0-9a-f]{6}$/;
/** "#abc", "ABC" or "aabbcc" as "#aabbcc", or null. */
export function toHex(text) {
  let t = String(text).trim().replace(/^#/, "").toLowerCase();
  if (/^[0-9a-f]{3}$/.test(t)) t = [...t].map((c) => c + c).join("");
  return HEX.test(`#${t}`) ? `#${t}` : null;
}
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const rgbToHex = (rgb) => `#${rgb.map((v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, "0")).join("")}`;
function rgbToHsv([r, g, b]) {
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d) h = 60 * (max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4);
  return [h, max ? d / max : 0, max / 255];
}
function hsvToRgb([h, s, v]) {
  const f = (n) => { const k = (n + h / 60) % 6; return 255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1))); };
  return [f(5), f(3), f(1)];
}
function hsvToHsl([h, s, v]) {
  const l = v * (1 - s / 2);
  return [h, l === 0 || l === 1 ? 0 : (v - l) / Math.min(l, 1 - l), l];
}
function hslToHsv([h, s, l]) {
  const v = l + s * Math.min(l, 1 - l);
  return [h, v ? 2 * (1 - l / v) : 0, v];
}

const icon = (d) => `<svg class="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="${d}" /></svg>`;
export const SAVE_ICON = icon("M12.5 7.5V14L8 11l-4.5 3V3.5A1.5 1.5 0 0 1 5 2h3M12 1.5v4M10 3.5h4");
export const REMOVE_ICON = icon("M2.5 4.5h11M6 4.5V3a.75.75 0 0 1 .75-.75h2.5A.75.75 0 0 1 10 3v1.5M4 4.5l.6 8.3a1 1 0 0 0 1 .95h4.8a1 1 0 0 0 1-.95l.6-8.3M6.75 7v4M9.25 7v4");
const CLOSE_ICON = icon("m4 4 8 8M12 4l-8 8");
const ADD_ICON = icon("M8 3.5v9M3.5 8h9");
const LESS_ICON = icon("M3.5 8h9");
const FLIP_ICON = icon("M2.5 5.5h10.5M10.5 3 13 5.5 10.5 8M13.5 10.5H3M5.5 8 3 10.5 5.5 13");
const DROPPER_ICON = icon("m9 4.5 2.5 2.5M8 5.5 3.5 10 2.75 13.25 6 12.5 10.5 8M9.5 4l1.4-1.4a1.6 1.6 0 0 1 2.5 2.5L12 6.5");

/**
 * saved, savedGradients: { list(), has(it), toggle(it), full() }, of hexes and
 * of stops. open(trigger, target) shows the panel for one colour: target is
 * { title, get() -> { colour, byHeight, gradient }, pick(hex), presets:
 * [{ name, colour }] } and, where a gradient can be used, pickGradient(stops),
 * gradients: [{ name, stops }] and heightAt(t) -> text, or null.
 */
export function createColourPicker({ saved, savedGradients }) {
  const el = document.createElement("div");
  el.className = "colour-picker";
  el.setAttribute("role", "dialog");
  el.tabIndex = -1;
  el.hidden = true;
  el.innerHTML = `
    <div class="cp-head">
      <strong class="cp-title"></strong>
      <div class="choices cp-kind" role="group" aria-label="Colour type">
        <button type="button" class="choice-option" data-kind="solid">Solid</button>
        <button type="button" class="choice-option" data-kind="height">Gradient</button>
      </div>
      <button type="button" class="cp-icon cp-close" aria-label="Close" data-tip="Close">${CLOSE_ICON}</button>
    </div>
    <div class="cp-gradient">
      <div class="cp-bar"><i></i></div>
      <div class="cp-range"><span></span><span></span></div>
      <p class="cp-note">Lines are coloured by their height, from lowest to highest.</p>
      <div class="cp-stop-list"><div class="cp-section"><span>Stops</span><span class="cp-tools">
        <button type="button" class="cp-icon cp-flip" aria-label="Flip the gradient" data-tip="Flip the gradient">${FLIP_ICON}</button>
        <button type="button" class="cp-icon cp-add" aria-label="Add a stop" data-tip="Add a stop">${ADD_ICON}</button>
      </span></div>
      <div class="cp-stops"></div></div>
    </div>
    <div class="cp-solid">
      <div class="cp-area" tabindex="0" role="slider" aria-label="Saturation and brightness"><i class="cp-dot"></i></div>
      <div class="cp-row">
        <button type="button" class="cp-icon cp-dropper" aria-label="Pick a colour from the screen" data-tip="Pick a colour from the screen">${DROPPER_ICON}</button>
        <input type="range" class="cp-hue" min="0" max="359" step="1" aria-label="Hue" />
      </div>
      <div class="cp-row cp-values">
        <select class="cp-format" aria-label="Colour format"><option value="hex">Hex</option><option value="rgb">RGB</option><option value="hsl">HSL</option></select>
        <div class="cp-fields"></div>
      </div>
      <div class="cp-own"><div class="cp-section"><span>Saved colours</span></div><div class="cp-swatches"></div></div>
      <div class="cp-section"><span>Presets</span></div>
      <div class="cp-swatches cp-presets"></div>
      <div class="cp-section"><span>Saved</span><button type="button" class="cp-icon cp-save"></button></div>
      <div class="cp-swatches cp-saved"></div>
      <p class="cp-none"></p>
    </div>`;
  document.querySelector(".app").append(el); // in the app: it needs the bottom bar's height
  const $ = (q) => el.querySelector(q);
  const area = $(".cp-area");
  const hue = $(".cp-hue");
  const fields = $(".cp-fields");
  const format = $(".cp-format");
  if (!window.EyeDropper) $(".cp-dropper").remove();

  let target = null;
  let trigger = null;
  let hsv = [0, 0, 0]; // kept apart from the hex: greys and black would lose their hue
  let frame = 0;
  let stops = null; // the gradient being edited, or null for one colour
  let chosen = 0; // the stop the square edits
  const hexNow = () => rgbToHex(hsvToRgb(hsv));

  // Colours change many times a second while dragging; pass on one a frame.
  function change(next) {
    hsv = next;
    if (stops) stops = stops.map((s, i) => (i === chosen ? { ...s, colour: hexNow() } : s));
    paint();
    send();
  }
  const give = () => { if (stops) target?.pickGradient(stops); else target?.pick(hexNow()); };
  function send() { frame ||= requestAnimationFrame(() => { frame = 0; give(); }); }

  /* ---------- Drawing ---------- */
  const VALUES = {
    hex: { labels: ["Hex"], read: () => [hexNow().slice(1).toUpperCase()] },
    rgb: { labels: ["Red", "Green", "Blue"], max: [255, 255, 255], read: () => hsvToRgb(hsv).map(Math.round) },
    hsl: { labels: ["Hue", "Saturation", "Lightness"], max: [360, 100, 100], read: () => { const [h, s, l] = hsvToHsl(hsv); return [h, s * 100, l * 100].map(Math.round); } },
  };
  function drawFields() {
    fields.replaceChildren(...VALUES[format.value].labels.map((label) => {
      const input = Object.assign(document.createElement("input"), { type: "text", spellcheck: false, autocomplete: "off" });
      input.setAttribute("aria-label", label);
      if (format.value !== "hex") input.inputMode = "numeric";
      return input;
    }));
  }
  function paint() {
    const hex = hexNow();
    el.style.setProperty("--cp-hue", `hsl(${hsv[0]} 100% 50%)`);
    el.style.setProperty("--cp-colour", hex);
    $(".cp-dot").style.left = `${hsv[1] * 100}%`;
    $(".cp-dot").style.top = `${(1 - hsv[2]) * 100}%`;
    area.setAttribute("aria-valuenow", String(Math.round(hsv[1] * 100)));
    area.setAttribute("aria-valuetext", `Saturation ${Math.round(hsv[1] * 100)}%, brightness ${Math.round(hsv[2] * 100)}%`);
    hue.value = hsv[0];
    const values = VALUES[format.value].read();
    [...fields.children].forEach((input, i) => { if (input !== document.activeElement) input.value = values[i]; });
    for (const b of el.querySelectorAll(".cp-swatches [data-colour]")) b.setAttribute("aria-pressed", String(b.dataset.colour === hex));
    if (stops) paintStops();
    const kept = stops ? savedGradients.has(stops) : saved.has(hex);
    const what = stops ? "gradient" : "colour";
    const btn = $(".cp-save");
    if (btn.dataset.kept !== String(kept)) { btn.dataset.kept = String(kept); btn.innerHTML = kept ? REMOVE_ICON : SAVE_ICON; }
    btn.dataset.tip = `${kept ? "Remove" : "Save"} this ${what}`;
    btn.setAttribute("aria-label", btn.dataset.tip);
    btn.disabled = !kept && (stops
      ? savedGradients.full() || target.gradients.some((g) => gradientKey(g.stops) === gradientKey(stops))
      : saved.full() || target.presets.some((p) => p.colour === hex));
  }
  function swatch(colour, name) {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.colour = colour;
    b.dataset.tip = name;
    b.setAttribute("aria-label", name);
    b.style.setProperty("--swatch", colour);
    return b;
  }
  function gradientSwatch(list, name) {
    const b = swatch("", name);
    delete b.dataset.colour;
    b.dataset.gradient = gradientKey(list);
    b.style.setProperty("--swatch", gradientCss(list));
    b.addEventListener("click", () => setStops(list, 0));
    return b;
  }
  function drawSwatches() {
    const colours = () => saved.list().map((c) => swatch(c, c.slice(1).toUpperCase()));
    const kept = stops ? savedGradients.list().map((g) => gradientSwatch(g, "Saved gradient")) : colours();
    $(".cp-presets").replaceChildren(...(stops ? target.gradients.map((g) => gradientSwatch(g.stops, g.name)) : target.presets.map((p) => swatch(p.colour, p.name))));
    $(".cp-saved").replaceChildren(...kept);
    $(".cp-saved").hidden = !kept.length;
    $(".cp-none").hidden = !!kept.length;
    $(".cp-none").textContent = `Save a ${stops ? "gradient" : "colour"} to use it again anywhere.`;
    // Your own colours, for the stops too.
    $(".cp-own .cp-swatches").replaceChildren(...(stops ? colours() : []));
    $(".cp-own").hidden = !stops || !saved.list().length;
  }

  /* ---------- The gradient's stops ---------- */
  const bar = $(".cp-bar");
  const rows = $(".cp-stops");
  const percent = (s) => `${Math.round(s.at * 100)}%`;
  // Handles and rows are only made anew when their number changes, so a drag
  // or a focused field isn't cut off.
  function paintStops() {
    bar.firstElementChild.style.background = gradientCss(stops);
    while (bar.children.length > stops.length + 1) bar.lastElementChild.remove();
    while (bar.children.length < stops.length + 1) {
      const b = Object.assign(document.createElement("button"), { type: "button", className: "cp-stop" });
      b.append(document.createElement("i"));
      bar.append(b);
    }
    while (rows.children.length > stops.length) rows.lastElementChild.remove();
    while (rows.children.length < stops.length) {
      const row = document.createElement("div");
      row.className = "cp-stop-row";
      row.innerHTML = `<input type="text" inputmode="numeric" autocomplete="off" /><button type="button" class="cp-stop-pick"><i></i><span></span><small></small></button><button type="button" class="cp-icon cp-less" data-tip="Remove this stop">${LESS_ICON}</button>`;
      rows.append(row);
    }
    stops.forEach((s, i) => {
      const height = target.heightAt?.(s.at) ?? "";
      const label = `Stop ${i + 1}, ${percent(s)}${height && `, ${height}`}, ${s.colour.slice(1).toUpperCase()}`;
      const b = bar.children[i + 1];
      b.style.left = `${s.at * 100}%`;
      b.style.setProperty("--swatch", s.colour);
      b.setAttribute("aria-pressed", String(i === chosen));
      b.setAttribute("aria-label", label);
      const row = rows.children[i];
      const [at, pick, less] = row.children;
      row.classList.toggle("is-chosen", i === chosen);
      if (at !== document.activeElement) at.value = percent(s);
      at.setAttribute("aria-label", `Position of stop ${i + 1}`);
      pick.style.setProperty("--swatch", s.colour);
      pick.children[1].textContent = s.colour.slice(1).toUpperCase();
      pick.children[2].textContent = height;
      pick.setAttribute("aria-label", `Edit ${label}`);
      less.setAttribute("aria-label", `Remove stop ${i + 1}`);
      less.disabled = stops.length <= 2;
    });
    $(".cp-add").disabled = stops.length >= MAX_STOPS;
    const key = gradientKey(stops);
    for (const b of el.querySelectorAll("[data-gradient]")) b.setAttribute("aria-pressed", String(b.dataset.gradient === key));
  }
  function setHsv(hex) {
    if (hex === hexNow()) return;
    const next = rgbToHsv(hexToRgb(hex));
    if (!next[1]) next[0] = hsv[0]; // a grey has no hue of its own
    hsv = next;
  }
  function choose(i) {
    chosen = clamp(i, 0, stops.length - 1);
    setHsv(stops[chosen].colour);
    paint();
  }
  function setStops(next, i = chosen) {
    stops = next;
    choose(i);
    send();
  }
  function moveStop(at) {
    const moved = { ...stops[chosen], at: clamp(at, 0, 1) };
    const next = stops.map((s, i) => (i === chosen ? moved : s)).sort((a, b) => a.at - b.at);
    setStops(next, next.indexOf(moved)); // past a neighbour: they swap places
  }
  function addStop(at) {
    if (stops.length >= MAX_STOPS) return;
    const added = { at, colour: colourAt(stops, at) };
    const next = [...stops, added].sort((a, b) => a.at - b.at);
    setStops(next, next.indexOf(added));
  }
  function removeStop(i) {
    if (stops.length <= 2) return;
    setStops(stops.filter((_, k) => k !== i), i < chosen || chosen === stops.length - 1 ? chosen - 1 : chosen);
  }
  const barAt = (e) => { const r = bar.getBoundingClientRect(); return clamp((e.clientX - r.left) / r.width, 0, 1); };
  let grabbed = null; // how far from the stop's middle it was taken
  bar.addEventListener("pointerdown", (e) => {
    // A value still being typed belongs to the stop chosen until now.
    if (el.contains(document.activeElement)) document.activeElement.blur();
    const i = [...bar.children].indexOf(e.target.closest(".cp-stop")) - 1;
    if (i >= 0) choose(i);
    else if (stops.length >= MAX_STOPS) return;
    else addStop(barAt(e));
    grabbed = stops[chosen].at - barAt(e);
    bar.setPointerCapture(e.pointerId);
  });
  // Dragged well away from the bar, a stop comes off.
  const away = (e) => { const r = bar.getBoundingClientRect(); return stops.length > 2 && (e.clientY < r.top - 36 || e.clientY > r.bottom + 36); };
  bar.addEventListener("pointermove", (e) => {
    if (grabbed == null || !bar.hasPointerCapture(e.pointerId)) return;
    if (Math.abs(barAt(e) + grabbed - stops[chosen].at) > 0.002) moveStop(barAt(e) + grabbed);
    [...bar.children].forEach((b, i) => b.classList.toggle("is-leaving", i === chosen + 1 && away(e)));
  });
  bar.addEventListener("pointerup", (e) => { if (grabbed != null && away(e)) removeStop(chosen); });
  bar.addEventListener("lostpointercapture", () => { grabbed = null; for (const b of bar.children) b.classList.remove("is-leaving"); });
  bar.addEventListener("focusin", (e) => { const i = [...bar.children].indexOf(e.target) - 1; if (i >= 0 && i !== chosen) choose(i); });
  bar.addEventListener("keydown", (e) => {
    const step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
    const gone = e.key === "Delete" || e.key === "Backspace";
    if (!step && !gone) return;
    e.preventDefault();
    e.stopPropagation();
    if (gone) removeStop(chosen);
    else moveStop(stops[chosen].at + step * (e.shiftKey ? 0.1 : 0.01));
    bar.children[chosen + 1]?.focus();
  });
  const rowOf = (e) => [...rows.children].indexOf(e.target.closest(".cp-stop-row"));
  rows.addEventListener("click", (e) => {
    if (e.target.closest(".cp-less")) removeStop(rowOf(e));
    else if (e.target.closest(".cp-stop-pick")) choose(rowOf(e));
  });
  rows.addEventListener("focusin", (e) => { if (e.target.matches("input")) { choose(rowOf(e)); e.target.select(); } });
  rows.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches("input")) e.target.blur(); });
  rows.addEventListener("change", (e) => {
    const at = parseFloat(e.target.value);
    choose(rowOf(e));
    e.target.blur();
    if (Number.isFinite(at)) moveStop(at / 100); else paint();
  });
  $(".cp-flip").addEventListener("click", () => setStops(stops.map((s) => ({ ...s, at: 1 - s.at })).reverse(), stops.length - 1 - chosen));
  // A new stop goes into the widest gap, where there's room for it.
  $(".cp-add").addEventListener("click", () => {
    const edges = [0, ...stops.map((s) => s.at), 1];
    let best = 1;
    for (let i = 1; i < edges.length; i++) if (edges[i] - edges[i - 1] > edges[best] - edges[best - 1]) best = i;
    addStop((edges[best] + edges[best - 1]) / 2);
  });

  /** Follows a change made elsewhere (undo, reset, the hex in the panel). */
  function sync() {
    if (!target) return;
    const { colour, byHeight, gradient } = target.get();
    if (!frame) {
      if (!byHeight) stops = null;
      else if (!stops || gradientKey(stops) !== gradientKey(gradient)) { stops = gradient; chosen = Math.min(chosen, stops.length - 1); }
      setHsv(stops ? stops[chosen].colour : colour.toLowerCase());
    }
    el.classList.toggle("is-gradient", !!stops);
    $(".cp-gradient").hidden = $(".cp-stop-list").hidden = !stops;
    for (const b of el.querySelectorAll("[data-kind]")) b.setAttribute("aria-pressed", String((b.dataset.kind === "height") === !!stops));
    if (stops) ["Lowest", "Highest"].forEach((word, i) => { $(".cp-range").children[i].textContent = target.heightAt?.(i) ?? word; });
    drawSwatches();
    paint();
  }

  /* ---------- Controls ---------- */
  const pointAt = (e) => {
    const r = area.getBoundingClientRect();
    change([hsv[0], clamp((e.clientX - r.left) / r.width, 0, 1), 1 - clamp((e.clientY - r.top) / r.height, 0, 1)]);
  };
  area.addEventListener("pointerdown", (e) => { area.setPointerCapture(e.pointerId); pointAt(e); });
  area.addEventListener("pointermove", (e) => { if (area.hasPointerCapture(e.pointerId)) pointAt(e); });
  area.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 0.1 : 0.01;
    const by = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] }[e.key];
    if (!by) return;
    e.preventDefault();
    e.stopPropagation(); // arrows turn the 3D view elsewhere
    change([hsv[0], clamp(hsv[1] + by[0], 0, 1), clamp(hsv[2] + by[1], 0, 1)]);
  });
  hue.addEventListener("input", () => change([+hue.value, hsv[1], hsv[2]]));
  format.addEventListener("change", () => { drawFields(); paint(); });
  function readFields() {
    const kind = format.value;
    const texts = [...fields.children].map((i) => i.value);
    if (kind === "hex") {
      const hex = toHex(texts[0]);
      return hex && rgbToHsv(hexToRgb(hex));
    }
    const n = texts.map((t, i) => (t.trim() === "" ? NaN : clamp(parseFloat(t), 0, VALUES[kind].max[i])));
    if (n.some(Number.isNaN)) return null;
    return kind === "rgb" ? rgbToHsv(n) : hslToHsv([n[0] % 360, n[1] / 100, n[2] / 100]);
  }
  fields.addEventListener("focusin", (e) => e.target.select());
  fields.addEventListener("change", () => {
    const next = readFields();
    document.activeElement?.blur();
    if (next) change(next); else paint(); // not a colour: back to the one in use
  });
  $(".cp-dropper")?.addEventListener("click", async () => {
    try {
      const { sRGBHex } = await new EyeDropper().open();
      const hex = toHex(sRGBHex) ?? rgbToHex(sRGBHex.match(/\d+/g).slice(0, 3).map(Number));
      change(rgbToHsv(hexToRgb(hex)));
    } catch {} // cancelled
  });
  $(".cp-save").addEventListener("click", () => { if (stops) savedGradients.toggle(stops); else saved.toggle(hexNow()); });
  el.addEventListener("click", (e) => {
    const b = e.target.closest(".cp-swatches [data-colour]");
    if (b) change(rgbToHsv(hexToRgb(b.dataset.colour)));
    const kind = e.target.closest("[data-kind]")?.dataset.kind;
    if (kind === "height" && !stops) target.pickGradient(target.get().gradient);
    if (kind === "solid" && stops) target.pick(target.get().colour);
  });
  $(".cp-close").addEventListener("click", () => close(true));

  /* ---------- Opening, closing, moving ---------- */
  const phone = matchMedia(PHONE);
  function place(left, top) {
    if (phone.matches) { el.style.left = el.style.top = ""; return; } // a sheet: see the styles
    el.style.left = `${Math.round(clamp(left, 8, innerWidth - el.offsetWidth - 8))}px`;
    el.style.top = `${Math.round(clamp(top, 8, innerHeight - el.offsetHeight - 8))}px`;
  }
  function open(from, next) {
    if (!el.hidden && target === next) { close(); return; }
    trigger?.setAttribute("aria-expanded", "false");
    trigger = from;
    target = next;
    trigger.setAttribute("aria-expanded", "true");
    el.setAttribute("aria-label", next.title);
    $(".cp-title").textContent = next.title;
    $(".cp-title").hidden = !!next.pickGradient;
    $(".cp-kind").hidden = !next.pickGradient;
    stops = null;
    chosen = 0;
    el.hidden = false;
    drawFields();
    sync();
    // Beside the panel, level with the colour it changes.
    const row = from.getBoundingClientRect();
    const panel = (from.closest(".panel") ?? from).getBoundingClientRect();
    place(panel.left - el.offsetWidth - 8, row.top - 48);
    el.focus({ preventScroll: true });
  }
  function close(refocus = false) {
    if (el.hidden) return;
    if (frame) { cancelAnimationFrame(frame); frame = 0; give(); }
    el.hidden = true;
    trigger?.setAttribute("aria-expanded", "false");
    if (refocus) trigger?.focus({ preventScroll: true });
    target = trigger = null;
  }
  const head = $(".cp-head");
  head.addEventListener("pointerdown", (e) => {
    if (phone.matches || e.target.closest("button")) return;
    const r = el.getBoundingClientRect();
    const [dx, dy] = [e.clientX - r.left, e.clientY - r.top];
    head.setPointerCapture(e.pointerId);
    const move = (ev) => place(ev.clientX - dx, ev.clientY - dy);
    head.addEventListener("pointermove", move);
    head.addEventListener("lostpointercapture", () => head.removeEventListener("pointermove", move), { once: true });
  });
  document.addEventListener("pointerdown", (e) => {
    if (!el.hidden && !el.contains(e.target) && !trigger?.closest(".colour-field").contains(e.target)) close();
  }, { capture: true });
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || el.hidden) return;
    e.stopPropagation();
    close(true);
  }, { capture: true });
  // It grows with each stop and saved colour: keep it on screen.
  new ResizeObserver(() => { if (!el.hidden) place(el.offsetLeft, el.offsetTop); }).observe(el);
  // Phones show the square right under the bar; the list of stops comes after.
  const arrange = () => { if (phone.matches) $(".cp-values").after($(".cp-stop-list")); else $(".cp-gradient").append($(".cp-stop-list")); };
  phone.addEventListener("change", arrange);
  arrange();
  window.addEventListener("resize", () => { if (!el.hidden) place(el.offsetLeft, el.offsetTop); });

  return { open, close, sync };
}
