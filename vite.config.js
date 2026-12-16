import { defineConfig } from "vite";

// MapLibre 6 loads its worker relative to its own module URL, which Vite's
// dependency pre-bundling breaks; serve it as-is instead.
export default defineConfig({
  optimizeDeps: { exclude: ["maplibre-gl"] },
});
