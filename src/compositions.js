// Saved compositions: the whole state of the app (area, camera, every
// setting, pins and routes) under a name, kept in localStorage so they
// can be opened again later. Each: { id, name, at, thumb, state }.

const KEY = "maptic:compositions:v1";

function load() {
  try {
    const list = JSON.parse(localStorage.getItem(KEY));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

// Throws when the browser's storage is full, so the caller can say so.
function store(list) {
  localStorage.setItem(KEY, JSON.stringify(list));
}

export const compositions = {
  list: load,

  /** Saves a new composition, newest first. Returns it. */
  add({ name, thumb, state }) {
    const entry = { id: Date.now(), name, at: Date.now(), thumb, state };
    store([entry, ...load()]);
    return entry;
  },

  /** Saves over one, keeping its name. It moves to the top. */
  update(id, { thumb, state }) {
    const list = load();
    const c = list.find((x) => x.id === id);
    if (!c) return;
    store([{ ...c, at: Date.now(), thumb, state }, ...list.filter((x) => x.id !== id)]);
  },

  rename(id, name) {
    const list = load();
    const c = list.find((x) => x.id === id);
    if (!c) return;
    c.name = name;
    store(list);
  },

  remove(id) {
    store(load().filter((x) => x.id !== id));
  },

  /** Puts a removed composition back where it was (for undoing a delete). */
  restore(entry, index) {
    const list = load().filter((x) => x.id !== entry.id);
    list.splice(Math.min(index, list.length), 0, entry);
    store(list);
  },
};
