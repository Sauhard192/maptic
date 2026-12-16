import { defineConfig } from "vite";

// MapLibre 6 loads its worker relative to its own module URL, which Vite's
// dependency pre-bundling breaks; serve it as-is instead.
// Builds use relative paths, so the site works from any folder, such as
// GitHub Pages' /maptic/.
export default defineConfig(({ command }) => ({
  base: command === "build" ? "./" : "/",
  optimizeDeps: { exclude: ["maplibre-gl"] },
}));
