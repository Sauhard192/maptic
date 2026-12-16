// Recently searched places and recently used contour areas, kept in
// localStorage so they survive reloads.

const KEY = "maptic:recent:v1";
const MAX = 6;

function load() {
  try {
    const data = JSON.parse(localStorage.getItem(KEY));
    return { places: data?.places ?? [], areas: data?.areas ?? [] };
  } catch {
    return { places: [], areas: [] };
  }
}

function save(data) {
  try {
    localStorage.setItem(KEY, JSON.stringify(data));
  } catch {
    // Storage full or blocked: history is a convenience, so carry on.
  }
}

const centre = (b) => [(b.west + b.east) / 2, (b.south + b.north) / 2];
const contains = (b, [x, y]) => x >= b.west && x <= b.east && y >= b.south && y <= b.north;

export const recent = {
  get: load,

  // place: { name, detail, bounds: { west, south, east, north } }
  addPlace(place) {
    const data = load();
    data.places = [place, ...data.places.filter((p) => p.name !== place.name || p.detail !== place.detail)].slice(0, MAX);
    save(data);
  },

  /**
   * Records an area. If it covers the same spot as the latest one (the user
   * resized it), it replaces that entry instead of adding another.
   * Returns the stored entry's id so its name can be filled in later.
   */
  addArea(bounds, name) {
    const data = load();
    const c = centre(bounds);
    const latest = data.areas[0];
    const id = latest && (contains(latest.bounds, c) || contains(bounds, centre(latest.bounds))) ? latest.id : Date.now();
    const keptName = latest?.id === id ? latest.name : null;
    const entry = { id, name: name ?? keptName, bounds, at: Date.now() };
    data.areas = [entry, ...data.areas.filter((a) => a.id !== id)].slice(0, MAX);
    save(data);
    return id;
  },

  nameArea(id, name) {
    const data = load();
    const a = data.areas.find((x) => x.id === id);
    if (!a) return;
    a.name = name;
    save(data);
  },

  // The most recent searched place that contains this area's centre, if any.
  placeFor(bounds) {
    const c = centre(bounds);
    return load().places.find((p) => p.bounds && contains(p.bounds, c)) ?? null;
  },

  clear() {
    save({ places: [], areas: [] });
  },
};
