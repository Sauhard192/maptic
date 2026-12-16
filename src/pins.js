// Pins: places the user marks on the map, shown on the map, in 3D and in
// exports. Every icon becomes an image URL (presets are SVG drawn in the
// pin's colour; uploads are small PNGs), so all views draw them the same way.

// Preset icons, 24×24, filled. Each sits on its bottom centre point.
export const ICONS = {
  pin: { name: "Pin", d: "M12 23s8-8.2 8-14.5A8 8 0 0 0 4 8.5C4 14.8 12 23 12 23Zm0-11.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z" },
  flag: { name: "Flag", d: "M5 23V2h2v1h13l-3 5 3 5H7v10H5Z" },
  star: { name: "Star", d: "m12 2 3 6.6 7.2.8-5.4 4.9 1.5 7.1L12 17.8l-6.3 3.6 1.5-7.1L1.8 9.4 9 8.6 12 2Z" },
  camp: { name: "Camp", d: "M12 3 2 21h7l3-6 3 6h7L12 3Z" },
  home: { name: "Home", d: "M12 3 2 11.5h3V21h5.5v-6h3v6H19v-9.5h3L12 3Z" },
  view: { name: "Viewpoint", d: "M12 5C6.5 5 2.5 9.5 1 12c1.5 2.5 5.5 7 11 7s9.5-4.5 11-7c-1.5-2.5-5.5-7-11-7Zm0 11a4 4 0 1 1 0-8 4 4 0 0 1 0 8Z" },
  dot: { name: "Dot", d: "M12 20a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z" },
};

export const PIN_COLOURS = ["#e5484d", "#1668f2", "#2f8a4c", "#f2a516", "#1d1b1f"];

/** Image URL for a pin's icon: a preset key, or an uploaded data URL. */
export function iconUrl(icon, colour) {
  if (icon?.startsWith("data:")) return icon;
  const d = (ICONS[icon] ?? ICONS.pin).d;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-2 -2 28 28" width="56" height="56">` +
    `<path d="${d}" fill="${colour}" fill-rule="evenodd" stroke="#fff" stroke-width="2" stroke-linejoin="round" paint-order="stroke"/></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** Shrinks an uploaded image (PNG, JPG, SVG…) to a small square PNG data URL. */
export async function readIconFile(file, size = 96) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const w = img.naturalWidth || size;
    const h = img.naturalHeight || size;
    const k = size / Math.max(w, h);
    const canvas = Object.assign(document.createElement("canvas"), { width: size, height: size });
    canvas.getContext("2d").drawImage(img, (size - w * k) / 2, (size - h * k) / 2, w * k, h * k);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Drawn size of a pin icon, in CSS px, in every view and export.
export const PIN_SIZE = 26;

/**
 * Reads coordinates from what people paste: "27.7172, 85.3240" (Google's
 * lat, lng order), "27.7172° N, 85.3240° E", "27°43'02"N 85°19'26"E",
 * or a Google Maps link (…/@27.71,85.32,14z, ?q=27.71,85.32, !3d27.71!4d85.32).
 * Returns { lat, lon } or null.
 */
export function parseCoordinates(text) {
  const t = text.trim();
  if (!t) return null;
  const ok = (lat, lon) =>
    Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;

  // Google Maps links. The pin (!3d…!4d…) beats the view centre (@…).
  const pinned = t.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
  if (pinned) return ok(+pinned[1], +pinned[2]);
  const query = t.match(/[?&](?:q|query|ll|center|destination)=(-?\d+(?:\.\d+)?)(?:,|%2C)\s*(?:\+)?(-?\d+(?:\.\d+)?)/i);
  if (query) return ok(+query[1], +query[2]);
  const at = t.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (at) return ok(+at[1], +at[2]);

  // Degrees, optionally minutes and seconds, with N/S/E/W on either side.
  const part = String.raw`([NSEW])?\s*(-?\d+(?:\.\d+)?)\s*(?:°|º|deg|\s)?\s*(?:(\d+(?:\.\d+)?)\s*['′’m]\s*)?(?:(\d+(?:\.\d+)?)\s*(?:"|″|”|''|s)\s*)?([NSEW])?`;
  const m = t.match(new RegExp(String.raw`^${part}\s*[,;\s]\s*${part}$`, "i"));
  if (!m) return null;
  const read = (h1, d, min, sec, h2) => {
    let v = Math.abs(+d) + (+min || 0) / 60 + (+sec || 0) / 3600;
    const hemi = (h1 || h2 || "").toUpperCase();
    if (d.startsWith("-") || hemi === "S" || hemi === "W") v = -v;
    return { v, hemi };
  };
  const a = read(m[1], m[2], m[3], m[4], m[5]);
  const b = read(m[6], m[7], m[8], m[9], m[10]);
  // Lat comes first unless the letters say otherwise, or the first value
  // can't be a latitude (people paste "lng, lat" too).
  const swap = "EW".includes(a.hemi || "x") || "NS".includes(b.hemi || "x") || (!a.hemi && !b.hemi && Math.abs(a.v) > 90);
  return swap ? ok(b.v, a.v) : ok(a.v, b.v);
}
